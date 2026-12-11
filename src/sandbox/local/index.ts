import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { KILLED, runCommand, type StopCommand, timerMs, untilEnded } from "../command.js";
import {
  type Sandbox,
  type SandboxBackend,
  SandboxEndedError,
  type SandboxMount,
  type SandboxRef,
  type SandboxSpec,
} from "../index.js";

export interface UnisolatedLocalBackendOptions {
  /** Where each sandbox's directory is made. Default: the OS temporary directory. */
  rootDir?: string;
}

/** How long a killed command's group has after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Resolves a sandbox-internal path to its host filesystem path under `rootDir`. */
export function localSandboxPath(rootDir: string, sandboxId: string, sandboxPath: string): string {
  return join(rootDir, sandboxId, posix.resolve("/", sandboxPath));
}

/**
 * Commands run as child processes of this one, as this user, with this process's environment
 * (plus the spec's and the request's `env`) and full network: no isolation at all. For
 * development, tests and a runner on the user's own machine.
 *
 * Each sandbox is a temporary directory, and a sandbox path `/a/b` is `<directory>/a/b`; commands
 * start in the directory of `workdir` and see the host's filesystem, so they reach mounts by
 * relative paths. Each mount is an empty directory there (its `prefix` is ignored); a
 * `read-only` one refuses `writeFile` and is made unwritable. `image`, `cpu`, `memoryMiB`,
 * `gpu`, `network` and `idleSeconds` are ignored; `lifetimeSeconds` ends the sandbox.
 */
export function createUnisolatedLocalBackend(
  options: UnisolatedLocalBackendOptions = {},
): SandboxBackend {
  const rootDir = options.rootDir ?? tmpdir();
  const live = new Map<string, Sandbox>();

  return {
    async create(spec, signal) {
      signal?.throwIfAborted();
      const dir = await mkdtemp(join(rootDir, `${spec.name.replace(/[^\w.-]/g, "-")}-`));
      try {
        const sandbox = await createSandbox(rootDir, basename(dir), spec, () =>
          live.delete(sandbox.id),
        );
        live.set(sandbox.id, sandbox);
        return sandbox;
      } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    },
    async *list(labels, signal) {
      for (const sandbox of [...live.values()]) {
        signal?.throwIfAborted();
        if (Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value)) {
          yield sandbox satisfies SandboxRef;
        }
      }
    },
  };
}

async function createSandbox(
  rootDir: string,
  id: string,
  spec: SandboxSpec,
  forget: () => void,
): Promise<Sandbox> {
  const dir = join(rootDir, id);
  const local = (path: string) => localSandboxPath(rootDir, id, path);
  const workdir = local(spec.workdir ?? "/");
  const mounts = spec.mounts.map((mount) => ({ ...mount, path: posix.resolve("/", mount.path) }));
  const readOnly = mounts.filter((mount) => mount.access === "read-only");
  await mkdir(workdir, { recursive: true });
  for (const mount of mounts) await mkdir(local(mount.path), { recursive: true });
  for (const mount of readOnly) await chmod(local(mount.path), 0o555);

  const running = new Set<StopCommand>();
  let ending: Promise<void> | undefined;
  let exitCode: number | null = null;

  const assertLive = () => {
    if (ending) throw new SandboxEndedError();
  };
  const end = () => {
    ending ??= (async () => {
      try {
        clearTimeout(lifetime);
        await Promise.all([...running].map((stop) => stop(KILLED)));
        for (const mount of readOnly) await chmod(local(mount.path), 0o755).catch(() => {});
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      } finally {
        exitCode = KILLED;
        forget();
      }
    })();
    return ending;
  };
  const lifetime = setTimeout(() => void end(), timerMs(spec.lifetimeSeconds));
  lifetime.unref();

  return {
    id,
    labels: { ...spec.labels },
    async exitCode() {
      return exitCode;
    },
    async destroy({ wait = true, signal } = {}) {
      const ended = end();
      if (wait) await untilEnded(ended, signal);
    },
    exec(request, signal) {
      return runCommand(request, signal, running, (output) => {
        assertLive();
        const env = Object.entries({ ...spec.env, ...request.env }).map(([k, v]) => `${k}=${v}`);
        // `env` adds the variables without this package reading `process.env`; the child
        // inherits the rest.
        const child = spawn("env", [...env, "bash", "-c", request.command], {
          cwd: workdir,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        // A command that exits without reading stdin closes the pipe (EPIPE); not a host error.
        child.stdin.on("error", () => {});
        if (request.stdin !== undefined) child.stdin.end(request.stdin);
        else child.stdin.end();
        child.stdout.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stdout", data });
        });
        child.stderr.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stderr", data });
        });
        const done = new Promise<number>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signalName) => {
            resolve(code ?? 128 + (signalName ? constants.signals[signalName] : 0));
          });
        });
        let killed = false;
        return {
          done,
          kill() {
            if (killed || child.pid === undefined) return;
            killed = true;
            child.stdin?.destroy();
            const group = -child.pid;
            signalGroup(group, "SIGTERM");
            // Only while the command still holds its output open: once it has closed, the
            // group's id may belong to someone else.
            const escalate = setTimeout(() => signalGroup(group, "SIGKILL"), KILL_GRACE_MS);
            void done.finally(() => clearTimeout(escalate)).catch(() => {});
          },
        };
      });
    },
    async writeFile(path, bytes, signal) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      if (mountOf(mounts, target)?.access === "read-only") {
        throw new Error(`${target} is in a read-only mount`);
      }
      await mkdir(dirname(local(target)), { recursive: true });
      await writeFile(local(target), bytes, { signal });
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const file = local(path);
      const info = await stat(file).catch(missingAsUndefined);
      if (!info?.isFile()) return { ok: false, reason: "missing" };
      if (info.size > maxBytes) return { ok: false, reason: "too_large" };
      const bytes = await readFile(file, { signal });
      if (bytes.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return { ok: true, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    },
    async listDirectory(path, { limit, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const found = await readdir(local(path), { withFileTypes: true }).catch(missingAsUndefined);
      if (!found) return { ok: false, reason: "missing" };
      const entries = found
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .slice(0, limit)
        .map((entry) => ({
          name: entry.name,
          kind: entry.isDirectory() ? ("directory" as const) : ("file" as const),
        }));
      return { ok: true, entries, more: found.length > limit };
    },
  };
}

/** The innermost mount holding `path`. */
function mountOf(mounts: SandboxMount[], path: string): SandboxMount | undefined {
  return mounts
    .filter(
      (mount) => mount.path === "/" || path === mount.path || path.startsWith(`${mount.path}/`),
    )
    .sort((a, b) => b.path.length - a.path.length)[0];
}

function missingAsUndefined(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
}

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(group, signal);
  } catch (error) {
    // Gone already; macOS answers EPERM for a group left with only zombies.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}
