import { posix } from "node:path";
import { KILLED, runCommand, type StopCommand, untilEnded } from "../command.js";
import {
  type ExecRequest,
  type Sandbox,
  type SandboxBackend,
  SandboxEndedError,
  type SandboxSpec,
} from "../index.js";
import { mountOf } from "../mounts.js";

/** What a fake command is handed. `signal` fires when the command is killed; stop then. */
export interface FakeExecIo {
  sandbox: FakeSandbox;
  signal: AbortSignal;
  stdout(data: string): void;
  stderr(data: string): void;
}

/** Runs one command and resolves with its exit code. */
export type FakeExec = (request: ExecRequest, io: FakeExecIo) => Promise<number>;

export interface FakeSandbox extends Sandbox {
  readonly spec: SandboxSpec;
  /** Every request `exec` started, in order. */
  readonly requests: ExecRequest[];
}

export interface FakeSandboxBackend extends SandboxBackend {
  /** Every sandbox `create` made, in order, ended ones included. */
  readonly sandboxes: FakeSandbox[];
  /** Removes a sandbox behind its handle's back, as if the provider ended or forgot it. */
  evict(id: string): void;
  /** Makes status queries (`exitCode`) encounter a transient backend error while set. */
  setStatusError(error: Error | null): void;
}

/**
 * An in-memory `SandboxBackend` for a product's own tests. Files live in a map; mounts are empty
 * directories and `read-only` ones refuse writes. Commands run through `exec`, by default
 * `fakeShell`. A destroyed sandbox exits 137.
 */
export function createFakeSandboxBackend(options: { exec?: FakeExec } = {}): FakeSandboxBackend {
  const run = options.exec ?? fakeShell;
  const sandboxes: FakeSandbox[] = [];
  const live = new Set<FakeSandbox>();
  const evicted = new Set<string>();
  let statusError: Error | null = null;

  return {
    sandboxes,
    evict(id) {
      evicted.add(id);
      for (const box of live) {
        if (box.id === id) live.delete(box);
      }
    },
    setStatusError(error) {
      statusError = error;
    },
    async create(spec, signal) {
      signal?.throwIfAborted();
      const sandbox = createSandbox(
        spec,
        run,
        () => live.delete(sandbox),
        () => evicted.has(sandbox.id),
        () => statusError,
      );
      sandboxes.push(sandbox);
      live.add(sandbox);
      return sandbox;
    },
    async *list(labels, signal) {
      for (const sandbox of [...live]) {
        signal?.throwIfAborted();
        if (Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value)) {
          yield sandbox;
        }
      }
    },
  };
}

function createSandbox(
  spec: SandboxSpec,
  run: FakeExec,
  forget: () => void,
  isEvicted: () => boolean,
  getStatusError: () => Error | null,
): FakeSandbox {
  const absolute = (path: string) => posix.resolve("/", path);
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const addDir = (path: string) => {
    for (let dir = path; !dirs.has(dir); dir = posix.dirname(dir)) dirs.add(dir);
  };
  const mounts = spec.mounts.map((mount) => ({ ...mount, path: absolute(mount.path) }));
  addDir(absolute(spec.workdir ?? "/"));
  for (const mount of mounts) addDir(mount.path);

  const requests: ExecRequest[] = [];
  const running = new Set<StopCommand>();
  let ending: Promise<void> | undefined;
  let exitCode: number | null = null;
  const assertLive = () => {
    if (ending || isEvicted()) throw new SandboxEndedError();
  };
  const end = () => {
    ending ??= (async () => {
      await Promise.all([...running].map((stop) => stop(KILLED)));
      await new Promise((resolve) => setTimeout(resolve, 10));
      exitCode = KILLED;
      forget();
    })();
    return ending;
  };

  const sandbox: FakeSandbox = {
    id: `${spec.name}-${crypto.randomUUID().slice(0, 8)}`,
    labels: { ...spec.labels },
    spec,
    requests,
    async exitCode() {
      if (exitCode !== null) return exitCode;
      if (getStatusError() !== null) return null;
      if (isEvicted()) return KILLED;
      return null;
    },
    async destroy({ wait = true, signal } = {}) {
      const ended = end();
      if (wait) await untilEnded(ended, signal);
    },
    exec(request, signal) {
      return runCommand(request, signal, running, (output) => {
        assertLive();
        requests.push(request);
        const killed = new AbortController();
        const io: FakeExecIo = {
          sandbox,
          signal: killed.signal,
          stdout: (data) => {
            if (!killed.signal.aborted) output({ type: "stdout", data });
          },
          stderr: (data) => {
            if (!killed.signal.aborted) output({ type: "stderr", data });
          },
        };
        const done = run(request, io).catch((error: unknown) => {
          if (killed.signal.aborted) return KILLED;
          throw error;
        });
        return { done, kill: () => killed.abort() };
      });
    },
    async writeFile(path, bytes, signal) {
      assertLive();
      signal?.throwIfAborted();
      const target = absolute(path);
      if (mountOf(mounts, target)?.access === "read-only") {
        throw new Error(`${target} is in a read-only mount`);
      }
      if (dirs.has(target)) throw new Error(`${target} is a directory`);
      addDir(posix.dirname(target));
      files.set(target, bytes.slice());
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const bytes = files.get(absolute(path));
      if (!bytes) return { ok: false, reason: "missing" };
      if (bytes.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return { ok: true, bytes: bytes.slice() };
    },
    async listDirectory(path, { limit, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const dir = absolute(path);
      if (!dirs.has(dir)) return { ok: false, reason: "missing" };
      const children = (paths: Iterable<string>, kind: "file" | "directory") =>
        [...paths]
          .filter((child) => child !== dir && posix.dirname(child) === dir)
          .map((child) => ({ name: posix.basename(child), kind }));
      const found = [...children(dirs, "directory"), ...children(files.keys(), "file")].sort(
        (a, b) => (a.name < b.name ? -1 : 1),
      );
      return { ok: true, entries: found.slice(0, limit), more: found.length > limit };
    },
  };
  return sandbox;
}

class Exit {
  constructor(readonly code: number) {}
}

type Step = { node: Node; background: boolean };
type Node =
  | { kind: "group"; steps: Step[] }
  | { kind: "command"; words: string[]; to?: { stderr: true } | { file: string } };

/**
 * The default `FakeExec`: a small part of bash, enough for the conformance suite and simple
 * product tests. Commands joined by `;` and `&`, `( ... )` groups, `echo [-n]` and `cat` (reading
 * `request.stdin`) with `>&2` or `> file`, `sleep <seconds>` and `exit <code>`; no quoting or
 * variables. Anything else prints `command not found` and exits 127. Like a real command whose
 * children hold its output open, it ends after its background jobs do.
 */
export const fakeShell: FakeExec = async (request, io) => {
  const workdir = posix.resolve("/", io.sandbox.spec.workdir ?? "/");
  const jobs: Promise<unknown>[] = [];
  let stdin = request.stdin;

  const writeTarget = async (file: string, bytes: Uint8Array): Promise<number> => {
    try {
      await io.sandbox.writeFile(posix.resolve(workdir, file), bytes);
      return 0;
    } catch {
      io.stderr(`bash: ${file}: Permission denied\n`);
      return 1;
    }
  };

  const runSteps = async (steps: Step[]) => {
    let status = 0;
    for (const { node, background } of steps) {
      io.signal.throwIfAborted();
      if (background) {
        jobs.push(runNode(node).catch(() => {}));
        status = 0;
      } else {
        status = await runNode(node);
      }
    }
    return status;
  };
  const runNode = async (node: Node): Promise<number> => {
    if (node.kind === "group") return runSteps(node.steps).catch(exitCode);
    const [name, ...args] = node.words;
    if (name === "sleep") {
      await sleep(Number(args[0]) * 1000, io.signal);
      return 0;
    }
    if (name === "exit") throw new Exit(Number(args[0] ?? 0));
    if (name === "cat") {
      const input = stdin;
      stdin = undefined;
      if (input === undefined) {
        return node.to && "file" in node.to ? writeTarget(node.to.file, new Uint8Array()) : 0;
      }
      if (node.to && "file" in node.to) {
        const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
        return writeTarget(node.to.file, bytes);
      }
      const text = typeof input === "string" ? input : new TextDecoder().decode(input);
      if (text.length > 0) {
        if (node.to && "stderr" in node.to) io.stderr(text);
        else io.stdout(text);
      }
      return 0;
    }
    if (name !== "echo") {
      io.stderr(`bash: ${name}: command not found\n`);
      return 127;
    }
    const noNewline = args[0] === "-n";
    const text = `${(noNewline ? args.slice(1) : args).join(" ")}${noNewline ? "" : "\n"}`;
    if (!node.to) io.stdout(text);
    else if ("stderr" in node.to) io.stderr(text);
    else return writeTarget(node.to.file, new TextEncoder().encode(text));
    return 0;
  };

  try {
    return await runSteps(parse(request.command)).catch(exitCode);
  } finally {
    while (jobs.length > 0) await jobs.shift();
  }
};

function exitCode(error: unknown): number {
  if (error instanceof Exit) return error.code;
  throw error;
}

function parse(command: string): Step[] {
  const tokens = command.match(/>&2|[();&>]|[^\s();&>]+/g) ?? [];
  let at = 0;
  const steps = (): Step[] => {
    const out: Step[] = [];
    while (at < tokens.length && tokens[at] !== ")") {
      let node: Node;
      if (tokens[at] === "(") {
        at++;
        node = { kind: "group", steps: steps() };
        if (tokens[at++] !== ")") throw new SyntaxError(`fakeShell: unclosed ( in ${command}`);
      } else {
        const words: string[] = [];
        let to: { stderr: true } | { file: string } | undefined;
        while (at < tokens.length && !/^[();&]$/.test(tokens[at] as string)) {
          const token = tokens[at++] as string;
          if (token === ">&2") to = { stderr: true };
          else if (token === ">") to = { file: tokens[at++] ?? "" };
          else words.push(token);
        }
        node = { kind: "command", words, to };
      }
      const separator = tokens[at];
      if (separator === ";" || separator === "&") at++;
      out.push({ node, background: separator === "&" });
    }
    return out;
  };
  const parsed = steps();
  if (at < tokens.length) throw new SyntaxError(`fakeShell: unexpected ) in ${command}`);
  return parsed;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
