import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type SpawnOptions, SpritesClient } from "@fly/sprites";
import { KILLED, runCommand, type StopCommand, untilEnded } from "../command.js";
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

const SPRITES_API_VERSION = "2026-12-01";
const DEFAULT_BASE_URL = "https://api.sprites.dev";
const MAX_SPRITE_NAME_BYTES = 64;
const GOLDEN_HASH_LENGTH = 12;
const RANDOM_SUFFIX_BYTES = 4; // 8 hex chars

/** How long a killed remote command has after SIGTERM before SIGKILL + close. */
const KILL_GRACE_MS = 2_000;

/** Exit codes reserved by our remote file helper scripts. */
const EXIT_MISSING = 44;
const EXIT_TOO_LARGE = 45;

export interface FlyPolicyRule {
  domain?: string;
  action: "allow" | "deny";
}

export interface FlyNetworkPolicy {
  rules: FlyPolicyRule[];
}

export interface FlySpriteInfo {
  readonly name: string;
  readonly id?: string;
  readonly status?: string;
  readonly labels: readonly string[];
}

export interface FlyCheckpointInfo {
  readonly id: string;
  readonly createTime?: string | null;
}

/** Subset of `@fly/sprites` `SpriteCommand` used by this backend. */
export interface FlySpriteCommandLike {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  wait(): Promise<number>;
  kill(signal?: string): void;
  close(): void;
  on(event: "error", listener: (error: Error) => void): this;
  once(event: "spawn", listener: () => void): this;
}

/** Control-plane and exec seam for Fly Sprites 2; injectable for deterministic tests. */
export interface FlySpritesClientLike {
  createSprite(
    name: string,
    options: { imageUrl?: string; labels?: string[]; cpus?: number; ramGiB?: number },
    signal?: AbortSignal,
  ): Promise<FlySpriteInfo>;
  getSprite(name: string, signal?: AbortSignal): Promise<FlySpriteInfo>;
  listSprites(prefix?: string, signal?: AbortSignal): Promise<FlySpriteInfo[]>;
  deleteSprite(name: string, signal?: AbortSignal): Promise<void>;
  createCheckpoint(spriteName: string, signal?: AbortSignal): Promise<FlyCheckpointInfo>;
  listCheckpoints(spriteName: string, signal?: AbortSignal): Promise<FlyCheckpointInfo[]>;
  forkSprite(
    sourceName: string,
    checkpointId: string,
    newSpriteName: string,
    signal?: AbortSignal,
  ): Promise<FlySpriteInfo>;
  updateNetworkPolicy(
    spriteName: string,
    policy: FlyNetworkPolicy,
    signal?: AbortSignal,
  ): Promise<void>;
  writeFile(
    spriteName: string,
    path: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void>;
  spawn(
    spriteName: string,
    command: string,
    args: string[],
    options?: Pick<SpawnOptions, "cwd" | "env">,
  ): FlySpriteCommandLike;
}

export class FlySpritesApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "FlySpritesApiError";
    this.status = status;
    this.code = code;
  }
}

export interface FlySpritesSandboxBackendOptions {
  /** Fly Sprites API token. Required unless `client` is provided. */
  token?: string;
  /** Base URL for the Sprites API. Default: `"https://api.sprites.dev"`. */
  baseUrl?: string;
  /** HTTP request timeout in milliseconds. */
  timeoutMs?: number;
  /** Enable multiplexed WebSocket control mode for exec. */
  controlMode?: boolean;
  /** Optional prefix applied to Sprite names and used to scope `list()`. */
  namePrefix?: string;
  /** Injectable Sprites 2 client for deterministic testing without live credentials. */
  client?: FlySpritesClientLike;
}

export interface FlySpritesSandboxBackend extends SandboxBackend {
  /**
   * Ensures a golden Sprite `<namePrefix>image-<hash>` exists for `image` with `labels` and at
   * least one checkpoint. Requires a token allowed to choose images and set labels. Idempotent:
   * does nothing if the golden Sprite already has a checkpoint.
   */
  prepareImage(image: string, labels: Record<string, string>, signal?: AbortSignal): Promise<void>;
}

/** Deterministic golden Sprite name for an OCI image reference and optional `namePrefix`. */
export function goldenSpriteName(image: string, namePrefix = ""): string {
  const hash = createHash("sha256").update(image).digest("hex").slice(0, GOLDEN_HASH_LENGTH);
  const name = `${namePrefix}image-${hash}`;
  assertValidSpriteName(name);
  return name;
}

/**
 * A disposable cloud `SandboxBackend` backed by Fly.io Sprites 2.
 *
 * Control-plane calls and `writeFile` go over HTTP with `Sprites-Api-Version: 2026-12-01`; command
 * execution (plus `readFile`, `listDirectory` and directory setup) runs over `@fly/sprites`
 * WebSocket exec. Each `create()` forks the golden checkpoint prepared by `prepareImage()` into a
 * fresh Sprite with a random suffix, and `destroy()` permanently deletes it.
 */
export function createFlySpritesSandboxBackend(
  options: FlySpritesSandboxBackendOptions,
): FlySpritesSandboxBackend {
  const client = resolveClient(options);
  const namePrefix = options.namePrefix ?? "";
  const live = new Map<string, Sandbox>();

  return {
    async prepareImage(image, labels, signal) {
      signal?.throwIfAborted();
      if (!image.trim()) {
        throw new Error("prepareImage requires a non-empty OCI image reference");
      }
      const goldenName = goldenSpriteName(image, namePrefix);
      const existing = await client.getSprite(goldenName, signal).catch((error: unknown) => {
        if (isNotFoundError(error)) return undefined;
        throw error;
      });

      if (existing) {
        if (isEndedStatus(existing.status)) {
          throw new Error(`Golden Sprite "${goldenName}" is currently ${existing.status}`);
        }
        const checkpoints = await client.listCheckpoints(goldenName, signal);
        if (checkpoints.length > 0) return;
        await client.createCheckpoint(goldenName, signal);
        return;
      }

      await client.createSprite(
        goldenName,
        {
          imageUrl: image,
          labels: encodeLabels(labels),
        },
        signal,
      );
      try {
        await client.createCheckpoint(goldenName, signal);
      } catch (error) {
        await client.deleteSprite(goldenName).catch(() => {});
        throw error;
      }
    },

    async create(spec, signal) {
      signal?.throwIfAborted();
      if (!spec.image.trim()) {
        throw new Error(
          "Fly Sprites backend requires spec.image; prepare the image first with prepareImage()",
        );
      }

      const goldenName = goldenSpriteName(spec.image, namePrefix);
      const checkpoints = await client
        .listCheckpoints(goldenName, signal)
        .catch((error: unknown) => {
          if (isNotFoundError(error)) {
            throw new Error(
              `Golden Sprite "${goldenName}" for image "${spec.image}" does not exist; call prepareImage() first`,
            );
          }
          throw error;
        });

      const checkpoint = latestCheckpoint(checkpoints);
      if (!checkpoint) {
        throw new Error(
          `Golden Sprite "${goldenName}" for image "${spec.image}" has no checkpoints; call prepareImage() first`,
        );
      }

      const spriteName = buildSpriteName(namePrefix, spec.name);
      const workdir = posix.resolve("/", spec.workdir ?? "/");
      const mounts = spec.mounts.map((mount) => ({
        ...mount,
        path: posix.resolve("/", mount.path),
      }));

      const sprite = await client.forkSprite(goldenName, checkpoint.id, spriteName, signal);

      try {
        signal?.throwIfAborted();
        const policy = toNetworkPolicy(spec.network);
        if (policy) {
          await client.updateNetworkPolicy(sprite.name, policy, signal);
        }

        const dirsToCreate = [workdir, ...mounts.map((mount) => mount.path)].filter(
          (dir, index, all) => dir !== "/" && all.indexOf(dir) === index,
        );
        const readOnlyDirs = mounts
          .filter((mount) => mount.access === "read-only")
          .map((mount) => mount.path);

        if (dirsToCreate.length > 0) {
          const res = await runHelperExec(
            client,
            sprite.name,
            'mkdir -p -- "$@"',
            dirsToCreate,
            signal,
          );
          if (res.code !== 0) {
            throw new Error(`mkdir failed (exit ${res.code}): ${res.stderr.trim()}`);
          }
        }
        if (readOnlyDirs.length > 0) {
          const res = await runHelperExec(
            client,
            sprite.name,
            'chmod 555 -- "$@"',
            readOnlyDirs,
            signal,
          );
          if (res.code !== 0) {
            throw new Error(`chmod failed (exit ${res.code}): ${res.stderr.trim()}`);
          }
        }
      } catch (error) {
        await client.deleteSprite(sprite.name).catch(() => {});
        throw error;
      }

      const sandbox = createFlySandbox(client, sprite, workdir, mounts, spec, () =>
        live.delete(sprite.name),
      );
      live.set(sprite.name, sandbox);
      return sandbox;
    },

    async *list(labels, signal) {
      signal?.throwIfAborted();
      const sprites = await client.listSprites(namePrefix || undefined, signal);
      for (const sprite of sprites) {
        signal?.throwIfAborted();
        if (isEndedStatus(sprite.status)) continue;
        if (isGoldenSpriteName(sprite.name, namePrefix)) continue;
        const parsedLabels = decodeLabels(sprite.labels);
        if (!Object.entries(labels).every(([k, v]) => parsedLabels[k] === v)) continue;

        const existing = live.get(sprite.name);
        if (existing) {
          yield existing satisfies SandboxRef;
        } else {
          yield createSpriteRef(client, sprite.name, parsedLabels);
        }
      }
    },
  };
}

function createFlySandbox(
  client: FlySpritesClientLike,
  sprite: FlySpriteInfo,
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
        await client.deleteSprite(sprite.name).catch((error: unknown) => {
          if (!isNotFoundError(error)) throw error;
        });
      } finally {
        exitCode = KILLED;
        forget();
      }
    })();
    return ending;
  };

  return {
    id: sprite.name,
    labels: decodeLabels(sprite.labels),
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
        const cmd = client.spawn(sprite.name, "bash", ["-c", request.command], {
          cwd: workdir,
          ...(Object.keys(env).length > 0 && { env }),
        });
        cmd.stdin.on("error", () => {});
        let spawned = false;
        // The SDK drops EOF and fails on input written before its WebSocket opens ('spawn').
        cmd.once("spawn", () => {
          spawned = true;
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
        const handleError = async (error: unknown): Promise<number> => {
          if (killed) return KILLED;
          if (!spawned) {
            if (isNotFoundError(error) || (await isSpriteGone(client, sprite.name))) {
              throw new SandboxEndedError();
            }
          }
          throw error;
        };

        const done = new Promise<number>((resolve, reject) => {
          let settled = false;
          const onError = (error: unknown) => {
            if (settled) return;
            settled = true;
            handleError(error).then(resolve, reject);
          };
          // `@fly/sprites` emits 'error' multiple times on a failed WebSocket handshake
          // (ws error, ws close, and start() rejection); keep a listener attached so later
          // emissions don't crash the process as unhandled 'error' events.
          cmd.on("error", onError);
          cmd.wait().then((code) => {
            if (settled) return;
            settled = true;
            resolve(code);
          }, onError);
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
      try {
        await client.writeFile(sprite.name, target, bytes, signal);
      } catch (error) {
        if (isNotFoundError(error)) throw new SandboxEndedError();
        throw error;
      }
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      signal?.throwIfAborted();
      const target = posix.resolve("/", path);
      const res = await runHelperExec(
        client,
        sprite.name,
        `if [ ! -f "$1" ]; then exit ${EXIT_MISSING}; fi; size=$(wc -c < "$1"); if [ "$size" -gt "$2" ]; then exit ${EXIT_TOO_LARGE}; fi; base64 < "$1"`,
        [target, String(maxBytes)],
        signal,
      );
      if (res.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (res.code === EXIT_TOO_LARGE) return { ok: false, reason: "too_large" };
      if (res.code !== 0) {
        throw new Error(`fly readFile failed (exit ${res.code}): ${res.stderr.trim()}`);
      }
      const buf = Buffer.from(res.stdout, "base64");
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
      const res = await runHelperExec(
        client,
        sprite.name,
        `if [ ! -d "$1" ]; then exit ${EXIT_MISSING}; fi; shopt -s nullglob dotglob; cd -- "$1" || exit ${EXIT_MISSING}; for f in *; do if [ -d "$f" ]; then printf 'd\\0%s\\0' "$f"; else printf 'f\\0%s\\0' "$f"; fi; done`,
        [target],
        signal,
      );
      if (res.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (res.code !== 0) {
        throw new Error(`fly listDirectory failed (exit ${res.code}): ${res.stderr.trim()}`);
      }
      const tokens = res.stdout.length === 0 ? [] : res.stdout.split("\0");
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

function createSpriteRef(
  client: FlySpritesClientLike,
  name: string,
  labels: Record<string, string>,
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
        await client.deleteSprite(name).catch((error: unknown) => {
          if (!isNotFoundError(error)) throw error;
        });
      })();
      if (wait) await untilEnded(ending, signal);
    },
  };
}

async function runHelperExec(
  client: FlySpritesClientLike,
  spriteName: string,
  script: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal?.throwIfAborted();
  const cmd = client.spawn(spriteName, "bash", ["-c", script, "_", ...args]);
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let spawned = false;

  cmd.stdin.on("error", () => {});
  cmd.once("spawn", () => {
    spawned = true;
    cmd.stdin.end();
  });
  cmd.stdout.setEncoding("utf8").on("data", (data: string) => stdoutChunks.push(data));
  cmd.stderr.setEncoding("utf8").on("data", (data: string) => stderrChunks.push(data));

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      cmd.stdin.destroy();
      cmd.kill("SIGKILL");
      cmd.close();
      reject(signal?.reason);
    };
    const onError = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!spawned) {
        if (isNotFoundError(error)) {
          reject(new SandboxEndedError());
          return;
        }
        isSpriteGone(client, spriteName).then(
          (gone) => reject(gone ? new SandboxEndedError() : error),
          () => reject(error),
        );
        return;
      }
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    cmd.on("error", onError);
    cmd.wait().then((code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        stdout: stdoutChunks.join(""),
        stderr: stderrChunks.join(""),
      });
    }, onError);
  });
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
    return null;
  }
}

async function isSpriteGone(client: FlySpritesClientLike, name: string): Promise<boolean> {
  try {
    const sprite = await client.getSprite(name);
    return isEndedStatus(sprite.status);
  } catch (error: unknown) {
    return isNotFoundError(error);
  }
}

/**
 * Maps `SandboxNetwork` to a Sprites 2 network policy. Returns `undefined` for `{ kind: "internet" }`
 * because Sprites 2 grants open internet when no policy is set (and setting a policy forces warm stops).
 */
export function toNetworkPolicy(network: SandboxNetwork): FlyNetworkPolicy | undefined {
  if (network.kind === "internet") return undefined;
  const rules: FlyPolicyRule[] = [];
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
  return Object.entries(labels).map(([key, value]) => `${key}:${value}`);
}

function decodeLabels(raw: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const entry of raw) {
    const sep = entry.indexOf(":");
    if (sep <= 0) continue;
    out[entry.slice(0, sep)] = entry.slice(sep + 1);
  }
  return out;
}

function sanitizeSpriteSegment(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "sandbox";
}

function buildSpriteName(namePrefix: string, specName: string): string {
  const suffix = randomBytes(RANDOM_SUFFIX_BYTES).toString("hex");
  const maxBaseLen = MAX_SPRITE_NAME_BYTES - namePrefix.length - 1 - suffix.length;
  if (maxBaseLen < 1) {
    throw new Error(
      `namePrefix "${namePrefix}" is too long for Sprites' ${MAX_SPRITE_NAME_BYTES}-byte name limit`,
    );
  }
  const base = sanitizeSpriteSegment(specName).slice(0, maxBaseLen).replace(/-+$/, "") || "s";
  const full = `${namePrefix}${base}-${suffix}`;
  assertValidSpriteName(full);
  return full;
}

function assertValidSpriteName(name: string): void {
  if (Buffer.byteLength(name, "utf8") > MAX_SPRITE_NAME_BYTES) {
    throw new Error(`Sprite name "${name}" exceeds ${MAX_SPRITE_NAME_BYTES} bytes`);
  }
  if (name.includes("--")) {
    throw new Error(`Sprite name "${name}" must not contain "--"`);
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error(`Sprite name "${name}" is not a valid Sprites 2 name`);
  }
}

function isGoldenSpriteName(name: string, namePrefix: string): boolean {
  if (!name.startsWith(namePrefix)) return false;
  const rest = name.slice(namePrefix.length);
  if (!rest.startsWith("image-")) return false;
  const hash = rest.slice("image-".length);
  return hash.length === GOLDEN_HASH_LENGTH && /^[0-9a-f]+$/.test(hash);
}

function latestCheckpoint(
  checkpoints: readonly FlyCheckpointInfo[],
): FlyCheckpointInfo | undefined {
  if (checkpoints.length === 0) return undefined;
  const withTime = checkpoints.filter((c) => c.createTime);
  if (withTime.length === checkpoints.length) {
    return [...checkpoints].sort((a, b) => ((a.createTime ?? "") < (b.createTime ?? "") ? -1 : 1))[
      checkpoints.length - 1
    ];
  }
  return checkpoints[checkpoints.length - 1];
}

function isEndedStatus(status: string | undefined): boolean {
  return status === "deleting" || status === "destroyed" || status === "deleted";
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: number; status?: number; code?: string };
  return e.statusCode === 404 || e.status === 404 || e.code === "not_found" || e.code === "ENOENT";
}

function resolveClient(options: FlySpritesSandboxBackendOptions): FlySpritesClientLike {
  if (options.client) return options.client;
  if (!options.token) {
    throw new Error("createFlySpritesSandboxBackend requires either `token` or `client`");
  }
  return createHttpFlySpritesClient({
    token: options.token,
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
    timeoutMs: options.timeoutMs,
    controlMode: options.controlMode,
  });
}

function createHttpFlySpritesClient(config: {
  token: string;
  baseUrl: string;
  timeoutMs?: number;
  controlMode?: boolean;
}): FlySpritesClientLike {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const sdkClient = new SpritesClient(config.token, {
    baseURL: baseUrl,
    ...(config.timeoutMs !== undefined && { timeout: config.timeoutMs }),
    ...(config.controlMode !== undefined && { controlMode: config.controlMode }),
  });

  const baseHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${config.token}`,
    "Sprites-Api-Version": SPRITES_API_VERSION,
  });

  const request = async (
    method: string,
    path: string,
    opts: { body?: RequestInit["body"]; contentType?: string; signal?: AbortSignal } = {},
  ): Promise<Response> => {
    const headers = baseHeaders();
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: opts.body,
      signal: combineSignals(opts.signal, config.timeoutMs),
    });
    if (!response.ok) {
      throw await parseHttpError(response);
    }
    return response;
  };

  const client: FlySpritesClientLike = {
    async createSprite(name, options, signal) {
      const spriteConfig: Record<string, unknown> = {};
      if (options.imageUrl) spriteConfig.image_url = options.imageUrl;
      if (options.cpus !== undefined && options.cpus > 0) spriteConfig.max_cpus = options.cpus;
      if (options.ramGiB !== undefined && options.ramGiB > 0) {
        spriteConfig.max_ram_gb = options.ramGiB;
      }
      const body: Record<string, unknown> = { name };
      if (options.labels && options.labels.length > 0) body.labels = options.labels;
      if (Object.keys(spriteConfig).length > 0) body.config = spriteConfig;
      const response = await request("POST", "/v1/sprites", {
        body: JSON.stringify(body),
        contentType: "application/json",
        signal,
      });
      return toSpriteInfo((await response.json()) as RawSpriteResponse);
    },

    async getSprite(name, signal) {
      const response = await request("GET", `/v1/sprites/${encodeURIComponent(name)}`, { signal });
      return toSpriteInfo((await response.json()) as RawSpriteResponse);
    },

    async listSprites(prefix, signal) {
      const all: FlySpriteInfo[] = [];
      let continuationToken: string | undefined;
      for (;;) {
        const params = new URLSearchParams();
        if (prefix) params.set("prefix", prefix);
        if (continuationToken) params.set("continuation_token", continuationToken);
        const query = params.toString();
        const response = await request("GET", `/v1/sprites${query ? `?${query}` : ""}`, { signal });
        const page = (await response.json()) as {
          sprites?: RawSpriteResponse[];
          has_more?: boolean;
          next_continuation_token?: string | null;
        };
        for (const sprite of page.sprites ?? []) {
          all.push(toSpriteInfo(sprite));
        }
        if (!page.has_more || !page.next_continuation_token) break;
        continuationToken = page.next_continuation_token;
      }
      return all;
    },

    async deleteSprite(name, signal) {
      await request("DELETE", `/v1/sprites/${encodeURIComponent(name)}`, { signal });
    },

    async createCheckpoint(spriteName, signal) {
      const response = await request(
        "POST",
        `/v1/sprites/${encodeURIComponent(spriteName)}/checkpoint`,
        {
          body: JSON.stringify({}),
          contentType: "application/json",
          signal,
        },
      );
      const events = parseNdjson(await response.text());
      let checkpointId: string | undefined;
      for (const event of events) {
        throwIfStreamError(event);
        if (event.type === "info" && typeof event.data === "string") {
          const match = event.data.match(/^\s*ID:\s*(\S+)/);
          if (match?.[1]) checkpointId = match[1];
        }
      }
      if (checkpointId) return { id: checkpointId };
      const checkpoints = await client.listCheckpoints(spriteName, signal);
      const latest = latestCheckpoint(checkpoints);
      if (!latest) {
        throw new Error(`Checkpoint created on "${spriteName}" but no checkpoint ID was returned`);
      }
      return latest;
    },

    async listCheckpoints(spriteName, signal) {
      const response = await request(
        "GET",
        `/v1/sprites/${encodeURIComponent(spriteName)}/checkpoints`,
        { signal },
      );
      const raw = (await response.json()) as { id: string; create_time?: string | null }[];
      return raw.map((cp) => ({ id: cp.id, createTime: cp.create_time }));
    },

    async forkSprite(sourceName, checkpointId, newSpriteName, signal) {
      const response = await request("POST", `/v1/sprites/${encodeURIComponent(sourceName)}/fork`, {
        body: JSON.stringify({ id: checkpointId, new_sprite_name: newSpriteName }),
        contentType: "application/json",
        signal,
      });
      const events = parseNdjson(await response.text());
      let forked: FlySpriteInfo | undefined;
      let forkedName: string | undefined;
      for (const event of events) {
        throwIfStreamError(event);
        if (event.type === "fork") {
          if (event.sprite && typeof event.sprite === "object") {
            forked = toSpriteInfo(event.sprite as RawSpriteResponse);
          }
          if (typeof event.sprite_name === "string") {
            forkedName = event.sprite_name;
          }
        }
      }
      if (forked) return forked;
      return client.getSprite(forkedName ?? newSpriteName, signal);
    },

    async updateNetworkPolicy(spriteName, policy, signal) {
      await request("POST", `/v1/sprites/${encodeURIComponent(spriteName)}/policy/network`, {
        body: JSON.stringify(policy),
        contentType: "application/json",
        signal,
      });
    },

    async writeFile(spriteName, path, bytes, signal) {
      const params = new URLSearchParams({ path, mkdirParents: "true" });
      await request(
        "PUT",
        `/v1/sprites/${encodeURIComponent(spriteName)}/fs/write?${params.toString()}`,
        {
          body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          contentType: "application/octet-stream",
          signal,
        },
      );
    },

    spawn(spriteName, command, args, options) {
      return sdkClient.sprite(spriteName).spawn(command, args, options);
    },
  };

  return client;
}

interface RawSpriteResponse {
  name: string;
  id?: string;
  status?: string;
  labels?: string[];
}

function toSpriteInfo(raw: RawSpriteResponse): FlySpriteInfo {
  return {
    name: raw.name,
    id: raw.id,
    status: raw.status,
    labels: raw.labels ?? [],
  };
}

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (signal) signals.push(signal);
  if (timeoutMs !== undefined && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

async function parseHttpError(response: Response): Promise<FlySpritesApiError> {
  const text = await response.text().catch(() => "");
  let code: string | undefined;
  let message = text || `Sprites API error (${response.status})`;
  try {
    const parsed = JSON.parse(text) as {
      code?: string;
      error?: string | { code?: string; message?: string };
      message?: string;
    };
    if (typeof parsed.error === "object" && parsed.error !== null) {
      code = parsed.error.code ?? parsed.code;
      message = parsed.error.message ?? message;
    } else {
      code = parsed.code;
      message = parsed.message ?? (typeof parsed.error === "string" ? parsed.error : message);
    }
  } catch {
    // Non-JSON error body; keep raw text.
  }
  return new FlySpritesApiError(message, response.status, code);
}

function parseNdjson(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object") out.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore non-JSON progress lines.
    }
  }
  return out;
}

function throwIfStreamError(event: Record<string, unknown>): void {
  if (event.type !== "error") return;
  const err = event.error;
  if (err && typeof err === "object") {
    const body = err as { code?: string; message?: string };
    throw new FlySpritesApiError(
      body.message ?? "Sprites API stream error",
      500,
      body.code ?? (typeof event.code === "string" ? event.code : undefined),
    );
  }
  const message = typeof err === "string" ? err : "Sprites API stream error";
  const code = typeof event.code === "string" ? event.code : undefined;
  throw new FlySpritesApiError(message, 500, code);
}
