import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  type CreateSpriteOptions,
  type Dirent,
  type NetworkPolicy,
  type PolicyRule,
  type SpawnOptions,
  SpritesClient,
  type Stats,
} from "@fly/sprites";
import { KILLED, runCommand, type StopCommand, timerMs, untilEnded } from "../command.js";
import {
  type Sandbox,
  type SandboxBackend,
  SandboxEndedError,
  type SandboxMount,
  type SandboxNetwork,
  type SandboxRef,
  type SandboxSpec,
} from "../index.js";
import { mountOf } from "../mounts.js";

/** Subset of `@fly/sprites` `SpriteCommand` used by this backend. */
export interface FlySpriteCommandLike {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  wait(): Promise<number>;
  kill(signal?: string): void;
  close(): void;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "spawn", listener: () => void): this;
}

/** Subset of `@fly/sprites` `SpriteFilesystem` used by this backend. */
export interface FlySpriteFilesystemLike {
  readFile(path: string, encoding?: null): Promise<Buffer>;
  writeFile(path: string, data: string | Buffer, options?: { mode?: number }): Promise<void>;
  readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  stat(path: string): Promise<Stats>;
  chmod(path: string, mode: number, options?: { recursive?: boolean }): Promise<void>;
}

/** Subset of `@fly/sprites` `Sprite` used by this backend. */
export interface FlySpriteLike {
  readonly name: string;
  id?: string;
  status?: string;
  labels: string[];
  spawn(command: string, args?: string[], options?: SpawnOptions): FlySpriteCommandLike;
  updateNetworkPolicy(policy: NetworkPolicy): Promise<void>;
  filesystem(workingDir?: string): FlySpriteFilesystemLike;
  delete(): Promise<void>;
}

/** Subset of `@fly/sprites` `SpritesClient` used by this backend; injectable for tests. */
export interface FlySpritesClientLike {
  createSprite(name: string, options?: CreateSpriteOptions): Promise<FlySpriteLike>;
  getSprite(name: string): Promise<FlySpriteLike>;
  listAllSprites(prefix?: string): Promise<FlySpriteLike[]>;
  deleteSprite(name: string): Promise<void>;
  sprite(name: string): FlySpriteLike;
}

export interface FlySpritesSandboxBackendOptions {
  /** Fly Sprites API token. Required unless `client` is provided. */
  token?: string;
  /** Base URL for the Sprites API. Default: `"https://api.sprites.dev"`. */
  baseUrl?: string;
  /** HTTP request timeout in milliseconds. */
  timeoutMs?: number;
  /** Enable multiplexed WebSocket control mode. */
  controlMode?: boolean;
  /** Optional prefix applied to Sprite names and used to scope `list()`. */
  namePrefix?: string;
  /**
   * Whether `destroy()` permanently deletes the Sprite on Fly. Default: `true`.
   *
   * Set to `false` for persistent Sprites: `destroy()` stops running commands and releases local
   * handles so Fly's auto-sleep pauses compute billing while keeping the Sprite's disk intact.
   * Use `deletePersistent(name)` for permanent teardown.
   */
  deleteOnDestroy?: boolean;
  /**
   * When `true`, `create()` uses `spec.name` (plus `namePrefix`) without a random suffix and
   * attaches to an existing Sprite if one already exists. Default: `false`.
   */
  reuseExisting?: boolean;
  /** Injectable Sprites client for deterministic testing without live credentials. */
  client?: FlySpritesClientLike;
}

export interface FlySpritesSandboxBackend extends SandboxBackend {
  /**
   * Permanently deletes a Sprite by its name, the `id` of its `Sandbox` or `SandboxRef` (useful
   * when `deleteOnDestroy` is `false`).
   */
  deletePersistent(name: string, signal?: AbortSignal): Promise<void>;
}

/** How long a killed remote command has after SIGTERM before SIGKILL + close. */
const KILL_GRACE_MS = 2_000;

/**
 * A cloud `SandboxBackend` backed by Fly.io Sprites (`@fly/sprites`).
 *
 * Maps `SandboxSpec.labels` to Sprite `labels` (`key=value` entries), `SandboxSpec.network` to
 * Fly's host-enforced network policy, commands to `sprite.spawn("bash", ["-c", ...])`, and file
 * operations to `sprite.filesystem("/")`.
 */
export function createFlySpritesSandboxBackend(
  options: FlySpritesSandboxBackendOptions,
): FlySpritesSandboxBackend {
  const client = resolveClient(options);
  const namePrefix = options.namePrefix ?? "";
  const deleteOnDestroy = options.deleteOnDestroy ?? true;
  const reuseExisting = options.reuseExisting ?? false;
  const live = new Map<string, Sandbox>();

  return {
    async create(spec, signal) {
      signal?.throwIfAborted();
      const baseName = sanitizeSpriteName(spec.name);
      const spriteName = reuseExisting
        ? `${namePrefix}${baseName}`
        : `${namePrefix}${baseName}-${randomBytes(4).toString("hex")}`;
      const workdir = posix.resolve("/", spec.workdir ?? "/");
      const mounts = spec.mounts.map((mount) => ({
        ...mount,
        path: posix.resolve("/", mount.path),
      }));

      let sprite: FlySpriteLike;
      let createdFresh = false;
      const createOpts: CreateSpriteOptions = {
        config: {
          ...(spec.memoryMiB > 0 && { ramMB: Math.round(spec.memoryMiB) }),
          ...(spec.cpu > 0 && { cpus: spec.cpu }),
        },
        ...(spec.env && Object.keys(spec.env).length > 0 && { environment: spec.env }),
        labels: encodeLabels(spec.labels),
      };

      if (reuseExisting) {
        const existing = await client.getSprite(spriteName).catch((error: unknown) => {
          if (isNotFoundError(error)) return undefined;
          throw error;
        });
        if (existing) {
          sprite = existing;
        } else {
          sprite = await client.createSprite(spriteName, createOpts);
          createdFresh = true;
        }
      } else {
        sprite = await client.createSprite(spriteName, createOpts);
        createdFresh = true;
      }

      try {
        signal?.throwIfAborted();
        await sprite.updateNetworkPolicy(toNetworkPolicy(spec.network));
        const fs = sprite.filesystem("/");
        await fs.mkdir(workdir, { recursive: true });
        for (const mount of mounts) {
          await fs.mkdir(mount.path, { recursive: true });
        }
        for (const mount of mounts) {
          if (mount.access === "read-only") {
            await fs.chmod(mount.path, 0o555);
          }
        }
      } catch (error) {
        if (createdFresh && deleteOnDestroy) {
          await client.deleteSprite(sprite.name).catch(() => {});
        }
        throw error;
      }

      const sandbox = createFlySandbox(client, sprite, workdir, mounts, spec, deleteOnDestroy, () =>
        live.delete(sprite.name),
      );
      live.set(sprite.name, sandbox);
      return sandbox;
    },

    async *list(labels, signal) {
      signal?.throwIfAborted();
      const sprites = await client.listAllSprites(namePrefix || undefined);
      for (const sprite of sprites) {
        signal?.throwIfAborted();
        if (isEndedStatus(sprite.status)) continue;
        const parsedLabels = decodeLabels(sprite.labels);
        if (!Object.entries(labels).every(([k, v]) => parsedLabels[k] === v)) continue;

        const existing = live.get(sprite.name);
        if (existing) {
          yield existing satisfies SandboxRef;
        } else {
          yield createSpriteRef(client, sprite.name, parsedLabels, deleteOnDestroy);
        }
      }
    },

    async deletePersistent(name, signal) {
      signal?.throwIfAborted();
      const existing = live.get(name);
      if (existing) {
        await existing.destroy({ wait: true, signal });
      }
      await client.deleteSprite(name).catch((error: unknown) => {
        if (!isNotFoundError(error)) throw error;
      });
    },
  };
}

function resolveClient(options: FlySpritesSandboxBackendOptions): FlySpritesClientLike {
  if (options.client) return options.client;
  if (!options.token) {
    throw new Error("createFlySpritesSandboxBackend requires either `token` or `client`");
  }
  return new SpritesClient(options.token, {
    ...(options.baseUrl !== undefined && { baseURL: options.baseUrl }),
    ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs }),
    ...(options.controlMode !== undefined && { controlMode: options.controlMode }),
  });
}

function createFlySandbox(
  client: FlySpritesClientLike,
  sprite: FlySpriteLike,
  workdir: string,
  mounts: SandboxMount[],
  spec: SandboxSpec,
  deleteOnDestroy: boolean,
  forget: () => void,
): Sandbox {
  const fs = sprite.filesystem("/");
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
        if (deleteOnDestroy) {
          await client.deleteSprite(sprite.name).catch((error: unknown) => {
            if (!isNotFoundError(error)) throw error;
          });
        }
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
    id: sprite.name,
    labels: { ...spec.labels },
    async exitCode() {
      if (exitCode !== null) return exitCode;
      return querySpriteExitCode(client, sprite.name);
    },
    async destroy({ wait = true, signal } = {}) {
      const ended = end();
      if (wait) await untilEnded(ended, signal);
    },
    exec(request, signal) {
      return runCommand(request, signal, running, (output) => {
        assertLive();
        const env = { ...spec.env, ...request.env };
        const cmd = sprite.spawn("bash", ["-c", request.command], {
          cwd: workdir,
          ...(Object.keys(env).length > 0 && { env }),
        });
        cmd.stdin.on("error", () => {});
        // The SDK drops EOF and fails on input written before its WebSocket opens ('spawn').
        cmd.once("spawn", () => {
          if (request.stdin !== undefined) cmd.stdin.end(request.stdin);
          else cmd.stdin.end();
        });
        cmd.stdout.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stdout", data });
        });
        cmd.stderr.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stderr", data });
        });

        let killed = false;
        const done = new Promise<number>((resolve, reject) => {
          cmd.once("error", (error) => {
            if (killed) resolve(KILLED);
            else reject(error);
          });
          cmd.wait().then(resolve, (error: unknown) => {
            if (killed) resolve(KILLED);
            else reject(error);
          });
        });

        return {
          done,
          kill() {
            if (killed) return;
            killed = true;
            cmd.stdin.destroy();
            cmd.kill("SIGTERM");
            const escalate = setTimeout(() => {
              cmd.kill("SIGKILL");
              cmd.close();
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
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      await fs.writeFile(target, data);
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      const info = await fs.stat(target).catch(missingFsAsUndefined);
      if (!info?.isFile()) return { ok: false, reason: "missing" };
      if (info.size > maxBytes) return { ok: false, reason: "too_large" };
      const buf = await fs.readFile(target, null).catch(missingFsAsUndefined);
      if (!buf) return { ok: false, reason: "missing" };
      if (buf.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return {
        ok: true,
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    },
    async listDirectory(path, { limit, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      const found = await fs.readdir(target, { withFileTypes: true }).catch(missingFsAsUndefined);
      if (!found) return { ok: false, reason: "missing" };
      const entries = [...found]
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

function createSpriteRef(
  client: FlySpritesClientLike,
  name: string,
  labels: Record<string, string>,
  deleteOnDestroy: boolean,
): SandboxRef {
  let ending: Promise<void> | undefined;
  return {
    id: name,
    labels,
    async exitCode() {
      return querySpriteExitCode(client, name);
    },
    async destroy({ wait = true, signal } = {}) {
      ending ??= (async () => {
        if (deleteOnDestroy) {
          await client.deleteSprite(name).catch((error: unknown) => {
            if (!isNotFoundError(error)) throw error;
          });
        }
      })();
      if (wait) await untilEnded(ending, signal);
    },
  };
}

async function querySpriteExitCode(
  client: FlySpritesClientLike,
  name: string,
): Promise<number | null> {
  try {
    const sprite = await client.getSprite(name);
    return isEndedStatus(sprite.status) ? KILLED : null;
  } catch (error: unknown) {
    if (isNotFoundError(error)) return KILLED;
    return KILLED;
  }
}

export function toNetworkPolicy(network: SandboxNetwork): NetworkPolicy {
  const rules: PolicyRule[] = [];
  if (network.kind === "hosts") {
    for (const domain of network.hosts) {
      rules.push({ domain, action: "allow" });
    }
  } else if (network.kind === "ipv4") {
    rules.push({ domain: network.address, action: "allow" });
  }
  rules.push({ domain: "*", action: "deny" });
  return { rules };
}

function encodeLabels(labels: Record<string, string>): string[] {
  return Object.entries(labels).map(
    ([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`,
  );
}

function decodeLabels(raw: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const entry of raw) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    try {
      out[decodeURIComponent(entry.slice(0, eq))] = decodeURIComponent(entry.slice(eq + 1));
    } catch {
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return out;
}

function sanitizeSpriteName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "sandbox";
}

function isEndedStatus(status: string | undefined): boolean {
  return status === "destroyed" || status === "deleted";
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: number; status?: number; code?: string };
  return e.statusCode === 404 || e.status === 404 || e.code === "ENOENT";
}

function missingFsAsUndefined(error: unknown): undefined {
  if (error && typeof error === "object") {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
  }
  throw error;
}
