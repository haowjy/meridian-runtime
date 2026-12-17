import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:os";
import { posix } from "node:path";
import { KILLED, runCommand, type StopCommand, untilEnded } from "../command.js";
import {
  type Sandbox,
  type SandboxBackend,
  SandboxEndedError,
  type SandboxMount,
  type SandboxRef,
  type SandboxSpec,
} from "../index.js";
import { mountOf } from "../mounts.js";

export interface DockerSandboxBackendOptions {
  /** Docker CLI binary to invoke. Default: `"docker"`. */
  dockerBinary?: string;
  /**
   * Prefix applied to Docker container labels so multiple backends or test runs on the same
   * daemon do not collide. Default: `"meridian.sandbox."`.
   */
  labelNamespace?: string;
}

/** How long a killed command's process group has after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Exit codes reserved by our container file helper scripts. */
const EXIT_MISSING = 44;
const EXIT_TOO_LARGE = 45;

/**
 * A Linux container `SandboxBackend` backed by the local Docker CLI.
 *
 * Each sandbox is a detached container (`sleep infinity`) with `--init`. `read-only` mounts are
 * mounted as read-only tmpfs so even root inside the container cannot write to them. Only
 * `network: none` isolates; `internet`, `hosts` and `ipv4` use the default bridge network with
 * full egress, which Docker cannot filter. Commands report their `docker exec` process group id
 * before `exec bash -c` so timeouts, aborts, early reader stops and `destroy()` kill the whole
 * process group inside the container.
 */
export function createDockerSandboxBackend(
  options: DockerSandboxBackendOptions = {},
): SandboxBackend {
  const docker = options.dockerBinary ?? "docker";
  const rawNs = options.labelNamespace ?? "meridian.sandbox.";
  const ns = rawNs.endsWith(".") ? rawNs : `${rawNs}.`;
  const managedLabel = `${ns}managed`;
  const labelPrefix = `${ns}label.`;
  const live = new Map<string, Sandbox>();

  return {
    async create(spec, signal) {
      signal?.throwIfAborted();
      const baseName = sanitizeContainerName(spec.name);
      const containerName = `${baseName}-${randomBytes(4).toString("hex")}`;
      const workdir = posix.resolve("/", spec.workdir ?? "/");
      const mounts = spec.mounts.map((mount) => ({
        ...mount,
        path: posix.resolve("/", mount.path),
      }));

      const id = await startContainer(
        docker,
        containerName,
        spec,
        workdir,
        mounts,
        managedLabel,
        labelPrefix,
        signal,
      );

      try {
        const writableDirs = [
          workdir,
          ...mounts.filter((mount) => mount.access === "read-write").map((mount) => mount.path),
        ];
        await runDockerChecked(docker, ["exec", id, "mkdir", "-p", "--", ...writableDirs], {
          signal,
        });
      } catch (error) {
        await runDocker(docker, ["rm", "-f", id]).catch(() => {});
        throw error;
      }

      const sandbox = createDockerSandbox(docker, id, workdir, mounts, spec, () => live.delete(id));
      live.set(id, sandbox);
      return sandbox;
    },

    async *list(labels, signal) {
      signal?.throwIfAborted();
      const ps = await runDockerChecked(
        docker,
        ["ps", "--no-trunc", "-q", "--filter", `label=${managedLabel}=1`],
        { signal },
      );
      const ids = ps.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (ids.length === 0) return;

      const inspected = await runDockerChecked(
        docker,
        ["inspect", "--format", "{{json .}}", ...ids],
        { signal },
      );
      const lines = inspected.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      for (const line of lines) {
        signal?.throwIfAborted();
        const info = JSON.parse(line) as {
          Id: string;
          Config?: { Labels?: Record<string, string> | null };
        };
        const rawLabels = info.Config?.Labels ?? {};
        const parsedLabels: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawLabels)) {
          if (k.startsWith(labelPrefix)) {
            parsedLabels[k.slice(labelPrefix.length)] = v;
          }
        }
        if (!Object.entries(labels).every(([k, v]) => parsedLabels[k] === v)) continue;

        const existing = live.get(info.Id);
        if (existing) {
          yield existing satisfies SandboxRef;
        } else {
          yield createContainerRef(docker, info.Id, parsedLabels);
        }
      }
    },
  };
}

async function startContainer(
  docker: string,
  containerName: string,
  spec: SandboxSpec,
  workdir: string,
  mounts: SandboxMount[],
  managedLabel: string,
  labelPrefix: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const args = ["run", "-d", "--init", "--name", containerName, "--label", `${managedLabel}=1`];
  for (const [key, value] of Object.entries(spec.labels)) {
    args.push("--label", `${labelPrefix}${key}=${value}`);
  }
  if (spec.memoryMiB > 0) {
    args.push("--memory", `${Math.round(spec.memoryMiB)}m`);
  }
  if (spec.cpu > 0) {
    args.push("--cpus", String(spec.cpu));
  }
  if (spec.network.kind === "none") {
    args.push("--network", "none");
  }
  for (const mount of mounts) {
    if (mount.access === "read-only") {
      args.push("--mount", `type=tmpfs,destination=${mount.path},readonly`);
    }
  }
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    args.push("-e", `${key}=${value}`);
  }
  args.push("-w", workdir, spec.image, "sleep", "infinity");

  const result = await runDockerChecked(docker, args, { signal });
  return result.stdout.toString("utf8").trim();
}

function createDockerSandbox(
  docker: string,
  id: string,
  workdir: string,
  mounts: SandboxMount[],
  spec: SandboxSpec,
  forget: () => void,
): Sandbox {
  const running = new Set<StopCommand>();
  let ending: Promise<void> | undefined;
  let exitCode: number | null = null;

  const assertLive = () => {
    if (ending) throw new SandboxEndedError();
  };

  const end = () => {
    ending ??= (async () => {
      try {
        await Promise.all([...running].map((stop) => stop(KILLED)));
        await runDocker(docker, ["rm", "-f", id]).catch(() => {});
      } finally {
        exitCode = KILLED;
        forget();
      }
    })();
    return ending;
  };

  return {
    id,
    labels: { ...spec.labels },
    async exitCode() {
      if (exitCode !== null) return exitCode;
      return queryContainerExitCode(docker, id);
    },
    async destroy({ wait = true, signal } = {}) {
      const ended = end();
      if (wait) await untilEnded(ended, signal);
    },
    exec(request, signal) {
      return runCommand(request, signal, running, (output) => {
        assertLive();
        const args = ["exec", "-i", "-w", workdir];
        for (const [key, value] of Object.entries({ ...spec.env, ...request.env })) {
          args.push("-e", `${key}=${value}`);
        }
        // `docker exec` starts its process as a process group leader, and `exec` keeps that pid, so
        // `$$` is the command's process group. It arrives as the first line of stderr, which keeps
        // the container's filesystem untouched.
        args.push(id, "bash", "-c", 'echo $$ >&2; exec bash -c "$1"', "_", request.command);

        const child = spawn(docker, args, { stdio: ["pipe", "pipe", "pipe"] });
        child.stdin.on("error", () => {});
        if (request.stdin !== undefined) child.stdin.end(request.stdin);
        else child.stdin.end();
        child.stdout.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stdout", data });
        });

        let group: string | undefined;
        let head = "";
        let pending: "TERM" | "KILL" | undefined;
        const signalGroup = (sig: "TERM" | "KILL") => {
          if (group === undefined) pending = sig;
          else if (group) void killContainerGroup(docker, id, group, sig);
        };
        child.stderr.setEncoding("utf8").on("data", (data: string) => {
          if (group !== undefined) return output({ type: "stderr", data });
          head += data;
          const newline = head.indexOf("\n");
          if (newline < 0) return;
          const line = head.slice(0, newline);
          // Anything else first is docker's own error: the command never started.
          group = /^\d+$/.test(line) ? line : "";
          const rest = group ? head.slice(newline + 1) : head;
          if (group && rest) output({ type: "stderr", data: rest });
          if (pending) signalGroup(pending);
        });

        const done = new Promise<number>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signalName) => {
            if (!group) {
              if (code !== 0 && isDockerNotFound(head)) {
                reject(new SandboxEndedError());
                return;
              }
              if (head) output({ type: "stderr", data: head });
            }
            resolve(code ?? 128 + (signalName ? constants.signals[signalName] : 0));
          });
        });

        let killed = false;
        return {
          done,
          kill() {
            if (killed) return;
            killed = true;
            child.stdin.destroy();
            signalGroup("TERM");
            const escalate = setTimeout(() => {
              signalGroup("KILL");
              child.kill("SIGKILL");
            }, KILL_GRACE_MS);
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
      const result = await runDocker(
        docker,
        [
          "exec",
          "-i",
          id,
          "bash",
          "-c",
          'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
          "_",
          target,
        ],
        { stdin: bytes, signal },
      );
      if (result.code !== 0) {
        const stderr = result.stderr.toString("utf8").trim();
        if (isDockerNotFound(stderr)) throw new SandboxEndedError();
        throw new Error(`docker writeFile failed (exit ${result.code}): ${stderr}`);
      }
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      const result = await runDocker(
        docker,
        [
          "exec",
          id,
          "bash",
          "-c",
          `if [ ! -f "$1" ]; then exit ${EXIT_MISSING}; fi; size=$(wc -c < "$1"); if [ "$size" -gt "$2" ]; then exit ${EXIT_TOO_LARGE}; fi; cat -- "$1"`,
          "_",
          target,
          String(maxBytes),
        ],
        { signal },
      );
      if (result.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (result.code === EXIT_TOO_LARGE) return { ok: false, reason: "too_large" };
      if (result.code !== 0) {
        const stderr = result.stderr.toString("utf8").trim();
        if (isDockerNotFound(stderr)) throw new SandboxEndedError();
        throw new Error(`docker readFile failed (exit ${result.code}): ${stderr}`);
      }
      if (result.stdout.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return {
        ok: true,
        bytes: new Uint8Array(
          result.stdout.buffer,
          result.stdout.byteOffset,
          result.stdout.byteLength,
        ),
      };
    },
    async listDirectory(path, { limit, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      const result = await runDocker(
        docker,
        [
          "exec",
          id,
          "bash",
          "-c",
          `if [ ! -d "$1" ]; then exit ${EXIT_MISSING}; fi; shopt -s nullglob dotglob; cd -- "$1" || exit ${EXIT_MISSING}; for f in *; do if [ -d "$f" ]; then printf 'd\\0%s\\0' "$f"; else printf 'f\\0%s\\0' "$f"; fi; done`,
          "_",
          target,
        ],
        { signal },
      );
      if (result.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (result.code !== 0) {
        const stderr = result.stderr.toString("utf8").trim();
        if (isDockerNotFound(stderr)) throw new SandboxEndedError();
        throw new Error(`docker listDirectory failed (exit ${result.code}): ${stderr}`);
      }
      const raw = result.stdout.toString("utf8");
      const tokens = raw.length === 0 ? [] : raw.split("\0");
      const all: { name: string; kind: "file" | "directory" }[] = [];
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const kind = tokens[i] === "d" ? "directory" : "file";
        const name = tokens[i + 1];
        if (name !== undefined && name.length > 0) all.push({ name, kind });
      }
      all.sort((a, b) => (a.name < b.name ? -1 : 1));
      return {
        ok: true,
        entries: all.slice(0, limit),
        more: all.length > limit,
      };
    },
  };
}

function createContainerRef(
  docker: string,
  id: string,
  labels: Record<string, string>,
): SandboxRef {
  let ending: Promise<void> | undefined;
  return {
    id,
    labels,
    async exitCode() {
      return queryContainerExitCode(docker, id);
    },
    async destroy({ wait = true, signal } = {}) {
      ending ??= (async () => {
        await runDocker(docker, ["rm", "-f", id]).catch(() => {});
      })();
      if (wait) await untilEnded(ending, signal);
    },
  };
}

async function queryContainerExitCode(docker: string, id: string): Promise<number | null> {
  const result = await runDocker(docker, [
    "inspect",
    "--format",
    "{{.State.Running}} {{.State.ExitCode}}",
    id,
  ]).catch(() => undefined);
  if (!result) return null;
  if (result.code !== 0) {
    return isDockerNotFound(result.stderr.toString("utf8")) ? KILLED : null;
  }
  const parts = result.stdout.toString("utf8").trim().split(/\s+/);
  if (parts.length < 2) return null;
  if (parts[0] === "true") return null;
  const code = Number.parseInt(parts[1] ?? String(KILLED), 10);
  return Number.isNaN(code) ? KILLED : code;
}

function isDockerNotFound(stderr: string): boolean {
  return /no such (container|object)|is not running/i.test(stderr);
}

async function killContainerGroup(
  docker: string,
  id: string,
  group: string,
  sig: "TERM" | "KILL",
): Promise<void> {
  await runDocker(docker, [
    "exec",
    id,
    "bash",
    "-c",
    'kill -"$1" -- -"$2" 2>/dev/null; exit 0',
    "_",
    sig,
    group,
  ]).catch(() => {});
}

function sanitizeContainerName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "");
  return cleaned || "sandbox";
}

interface DockerRunResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runDocker(
  docker: string,
  args: string[],
  opts: { stdin?: Uint8Array; signal?: AbortSignal } = {},
): Promise<DockerRunResult> {
  const { stdin, signal } = opts;
  if (signal?.aborted) return Promise.reject(signal.reason);

  return new Promise<DockerRunResult>((resolve, reject) => {
    const child = spawn(docker, args, { stdio: ["pipe", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const onAbort = () => {
      child.kill("SIGKILL");
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdin.on("error", () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.once("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code, signalName) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return;
      resolve({
        code: code ?? 128 + (signalName ? constants.signals[signalName] : 0),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

async function runDockerChecked(
  docker: string,
  args: string[],
  opts: { stdin?: Uint8Array; signal?: AbortSignal } = {},
): Promise<DockerRunResult> {
  const result = await runDocker(docker, args, opts);
  if (result.code !== 0) {
    throw new Error(
      `docker ${args[0] ?? ""} failed (exit ${result.code}): ${result.stderr.toString("utf8").trim()}`,
    );
  }
  return result;
}
