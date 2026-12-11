export type SandboxNetwork =
  | { kind: "none" }
  /** A TLS name allowlist. */
  | { kind: "hosts"; hosts: string[] }
  /** Any protocol, to one address. */
  | { kind: "ipv4"; address: string };

export interface SandboxMount {
  /** Absolute, in the sandbox. */
  path: string;
  /** A key prefix in the backend's bucket. */
  prefix: string;
  access: "read-only" | "read-write";
}

export interface SandboxSpec {
  /** The backend adds a random suffix, so a leftover never blocks a new one. */
  name: string;
  labels: Record<string, string>;
  /** A registry reference pinned by digest. */
  image: string;
  cpu: number;
  memoryMiB: number;
  gpu?: string;
  network: SandboxNetwork;
  mounts: SandboxMount[];
  env?: Record<string, string>;
  /** Absolute, in the sandbox; where commands start. */
  workdir?: string;
  /** The provider's safety net, not the real limit. */
  lifetimeSeconds: number;
  idleSeconds?: number;
}

export interface ExecRequest {
  /** Run under `bash -c`, in its own process group. */
  command: string;
  timeoutSeconds: number;
  env?: Record<string, string>;
  /** Written to the command's standard input, then closed (EOF). */
  stdin?: string | Uint8Array;
}

export type ExecChunk =
  | { type: "stdout" | "stderr"; data: string }
  /** Last. 124: timed out. 143 or 137: killed. */
  | { type: "exit"; code: number };

/** What a listing returns. */
export interface SandboxRef {
  id: string;
  labels: Record<string, string>;
  /** Null while it runs. A sandbox the provider no longer knows has ended: a number, never a throw. */
  exitCode(): Promise<number | null>;
  /**
   * Asks the provider to end the sandbox, then waits until the provider reports it ended.
   * `wait: false` returns once the provider has accepted the request. `signal` stops the wait,
   * never the ending.
   */
  destroy(opts?: { wait?: boolean; signal?: AbortSignal }): Promise<void>;
}

/** Paths are absolute, in the sandbox. */
export interface Sandbox extends SandboxRef {
  /**
   * Output in order, then one `exit` chunk. A timeout, the signal, or a reader that stops early
   * kills the command's whole process group. Errors (`SandboxEndedError` included) surface while
   * iterating, not from the call.
   */
  exec(request: ExecRequest, signal?: AbortSignal): AsyncIterable<ExecChunk>;
  /** Creates missing parent directories. Rejects for a path in a `read-only` mount. */
  writeFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** `missing` and `too_large` are answers, not errors. */
  readFile(
    path: string,
    opts: { maxBytes: number; signal?: AbortSignal },
  ): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "missing" | "too_large" }>;
  /** The first `limit` entries of a directory, in no promised order. */
  listDirectory(
    path: string,
    opts: { limit: number; signal?: AbortSignal },
  ): Promise<
    | { ok: true; entries: { name: string; kind: "file" | "directory" }[]; more: boolean }
    | { ok: false; reason: "missing" }
  >;
}

export interface SandboxBackend {
  /** Rejects with the provider's error, or with the abort; the package does not classify it. */
  create(spec: SandboxSpec, signal?: AbortSignal): Promise<Sandbox>;
  /** Live sandboxes carrying every given label; `{}` lists every sandbox of the backend. */
  list(labels: Record<string, string>, signal?: AbortSignal): AsyncIterable<SandboxRef>;
}

/**
 * The provider would not start the operation because the sandbox is ending. Nothing ran, so the
 * host may use another sandbox. An error from a command that did start is never this.
 */
export class SandboxEndedError extends Error {
  constructor(message = "the sandbox has ended") {
    super(message);
    this.name = "SandboxEndedError";
  }
}
