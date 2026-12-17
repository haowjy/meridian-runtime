import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type SpawnOptions, SpritesClient } from "@fly/sprites";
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

const SPRITES_API_VERSION = "2026-12-01";
const DEFAULT_BASE_URL = "https://api.sprites.dev";
const MAX_SPRITE_NAME_BYTES = 64;
const GOLDEN_HASH_LENGTH = 12;
const RANDOM_SUFFIX_BYTES = 4; // 8 hex chars
const DEFAULT_KEEP_GOLDENS = 2;
const DEFAULT_SMOKE_TIMEOUT_SECONDS = 60;
const DELETE_WAIT_TIMEOUT_MS = 30_000;
const DELETE_POLL_MS = 500;

/**
 * Name segments under `namePrefix`:
 * - `<prefix>s-<name>-<rand>` — disposable sandboxes (listed by `list()`)
 * - `<prefix>g-<key>` — golden image Sprites (managed by `prepareImage()`)
 * - `<prefix>v-<volume>` — reserved for persistent volume Sprites
 */
const SANDBOX_SEGMENT = "s-";
const GOLDEN_SEGMENT = "g-";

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

export interface FlySpriteConfig {
  readonly imageUrl?: string;
  readonly cpus?: number;
  readonly ramGiB?: number;
}

export interface FlySpriteInfo {
  readonly name: string;
  readonly id?: string;
  readonly status?: string;
  readonly labels: readonly string[];
  readonly config?: FlySpriteConfig;
  readonly createdAtMs?: number;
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
  /**
   * Deployment scope prefix applied to Sprite names. Sandboxes live under `<namePrefix>s-`,
   * goldens under `<namePrefix>g-`, and `<namePrefix>v-` is reserved for persistent volumes.
   */
  namePrefix?: string;
  /** Injectable Sprites 2 client for deterministic testing without live credentials. */
  client?: FlySpritesClientLike;
}

export interface FlyGoldenCheckResult {
  ready: boolean;
  goldenName: string;
  checkpointId?: string;
  reason?: string;
}

export interface FlySpritesSandboxBackend extends SandboxBackend {
  /**
   * Cheap check (for server boot) that the golden Sprite for `image` exists, has a checkpoint, and
   * (when `cpu`/`memoryMiB` are given) matches the requested resources. Populates the in-process
   * checkpoint cache when ready.
   */
  checkImage(
    image: string,
    opts?: { cpu?: number; memoryMiB?: number; signal?: AbortSignal },
  ): Promise<FlyGoldenCheckResult>;
}

export interface PrepareFlySpritesImageOptions {
  /** OCI image reference (for example, `ghcr.io/org/image:1.0.0`). */
  image: string;
  /** vCPUs baked into the golden Sprite (1–16). */
  cpu: number;
  /** Memory in MiB baked into the golden Sprite (`max_ram_gb = memoryMiB / 1024`). */
  memoryMiB: number;
  /** Deployment scope prefix matching `createFlySpritesSandboxBackend({ namePrefix })`. */
  namePrefix?: string;
  /** Optional `key:value` labels applied to the golden Sprite. */
  labels?: Record<string, string>;
  /**
   * Shell command run inside the golden Sprite before checkpointing. Must exit 0 for the golden to
   * be considered ready. Default: `"true"`.
   */
  smokeCommand?: string;
  /** Timeout for `smokeCommand` in seconds. Default: `60`. */
  smokeTimeoutSeconds?: number;
  /** Number of newest golden Sprites to keep in `<namePrefix>g-`. Default: `2`. */
  keepGoldens?: number;
  /** Unrestricted Fly Sprites API token. Required unless `client` is provided. */
  token?: string;
  /** Base URL for the Sprites API. Default: `"https://api.sprites.dev"`. */
  baseUrl?: string;
  /** HTTP request timeout in milliseconds. */
  timeoutMs?: number;
  /** Injectable Sprites 2 client for deterministic testing without live credentials. */
  client?: FlySpritesClientLike;
  signal?: AbortSignal;
}

export interface PrepareFlySpritesImageResult {
  goldenName: string;
  checkpointId: string;
  created: boolean;
  pruned: string[];
}

/** Deterministic golden Sprite name `<namePrefix>g-<12-hex>` for an OCI image reference. */
export function goldenSpriteName(image: string, namePrefix = ""): string {
  const hash = createHash("sha256").update(image).digest("hex").slice(0, GOLDEN_HASH_LENGTH);
  const name = `${namePrefix}${GOLDEN_SEGMENT}${hash}`;
  assertValidSpriteName(name);
  return name;
}

/**
 * Ensures a golden Sprite `<namePrefix>g-<hash>` exists for `image` with baked `cpu`/`memoryMiB`,
 * passes `smokeCommand`, and has a checkpoint. Half-made goldens (missing checkpoint, `error`
 * status, or mismatched resources) are deleted and recreated. Keeps the newest `keepGoldens`
 * (default 2) goldens in `<namePrefix>g-` and deletes older ones.
 *
 * Requires an unrestricted token allowed to choose `image_url` and resource parameters.
 */
export async function prepareImage(
  options: PrepareFlySpritesImageOptions,
): Promise<PrepareFlySpritesImageResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!options.image.trim()) {
    throw new Error("prepareImage requires a non-empty OCI image reference");
  }
  if (!(options.cpu > 0) || !(options.memoryMiB > 0)) {
    throw new Error("prepareImage requires positive cpu and memoryMiB");
  }

  const client = resolveClient(options);
  const namePrefix = options.namePrefix ?? "";
  const keepGoldens = Math.max(1, options.keepGoldens ?? DEFAULT_KEEP_GOLDENS);
  const smokeCommand = options.smokeCommand ?? "true";
  const smokeTimeoutSeconds = options.smokeTimeoutSeconds ?? DEFAULT_SMOKE_TIMEOUT_SECONDS;
  const goldenName = goldenSpriteName(options.image, namePrefix);
  const ramGiB = options.memoryMiB / 1024;

  const existing = await client.getSprite(goldenName, signal).catch((error: unknown) => {
    if (isNotFoundError(error)) return undefined;
    throw error;
  });

  if (existing) {
    const healthy =
      !isEndedStatus(existing.status) &&
      existing.status !== "error" &&
      resourcesMatch(existing.config, options.cpu, options.memoryMiB);
    if (healthy) {
      const checkpoints = await client.listCheckpoints(goldenName, signal).catch(() => []);
      const latest = latestCheckpoint(checkpoints);
      if (latest) {
        const pruned = await pruneOldGoldens(client, namePrefix, goldenName, keepGoldens, signal);
        return { goldenName, checkpointId: latest.id, created: false, pruned };
      }
    }

    // Half-made, errored, or mismatched golden: delete it and wait until gone before recreating.
    if (!isEndedStatus(existing.status)) {
      await client.deleteSprite(goldenName, signal).catch((error: unknown) => {
        if (!isNotFoundError(error)) throw error;
      });
    }
    await waitUntilSpriteDeleted(client, goldenName, signal);
  }

  await client.createSprite(
    goldenName,
    {
      imageUrl: options.image,
      cpus: options.cpu,
      ramGiB,
      ...(options.labels && Object.keys(options.labels).length > 0
        ? { labels: encodeLabels(options.labels) }
        : {}),
    },
    signal,
  );

  let checkpoint: FlyCheckpointInfo;
  try {
    const smokeSignal = combineSignals(signal, timerMs(smokeTimeoutSeconds));
    const smoke = await runHelperExec(client, goldenName, smokeCommand, [], smokeSignal);
    if (smoke.code !== 0) {
      throw new Error(
        `Smoke command failed on golden Sprite "${goldenName}" (exit ${smoke.code}): ${smoke.stderr.trim() || smoke.stdout.trim()}`,
      );
    }
    checkpoint = await client.createCheckpoint(goldenName, signal);
  } catch (error) {
    await client.deleteSprite(goldenName).catch(() => {});
    throw error;
  }

  const pruned = await pruneOldGoldens(client, namePrefix, goldenName, keepGoldens, signal);
  return { goldenName, checkpointId: checkpoint.id, created: true, pruned };
}

interface CachedGolden {
  checkpointId: string;
  config?: FlySpriteConfig;
}

/**
 * A disposable cloud `SandboxBackend` backed by Fly.io Sprites 2.
 *
 * Control-plane calls and `writeFile` go over HTTP with `Sprites-Api-Version: 2026-12-01`; command
 * execution (plus `readFile`, `listDirectory` and directory setup) runs over `@fly/sprites`
 * WebSocket exec. Each `create()` forks the golden checkpoint prepared by `prepareImage()` into
 * `<namePrefix>s-<name>-<rand>`, and `destroy()` permanently deletes it. `list()` returns live and
 * `error`-status Sprites in `<namePrefix>s-` (skipping `deleting`, goldens, and reserved volume
 * Sprites).
 */
export function createFlySpritesSandboxBackend(
  options: FlySpritesSandboxBackendOptions,
): FlySpritesSandboxBackend {
  const client = resolveClient(options);
  const namePrefix = options.namePrefix ?? "";
  const sandboxPrefix = `${namePrefix}${SANDBOX_SEGMENT}`;
  const live = new Map<string, Sandbox>();
  const goldenCache = new Map<string, CachedGolden>();

  async function fetchGolden(goldenName: string, signal?: AbortSignal): Promise<CachedGolden> {
    const [sprite, checkpoints] = await Promise.all([
      client.getSprite(goldenName, signal),
      client.listCheckpoints(goldenName, signal),
    ]);
    if (isEndedStatus(sprite.status) || sprite.status === "error") {
      throw new Error(
        `Golden Sprite "${goldenName}" is in status "${sprite.status}"; run prepareImage() first`,
      );
    }
    const latest = latestCheckpoint(checkpoints);
    if (!latest) {
      throw new Error(`Golden Sprite "${goldenName}" has no checkpoints; run prepareImage() first`);
    }
    const entry: CachedGolden = { checkpointId: latest.id, config: sprite.config };
    goldenCache.set(goldenName, entry);
    return entry;
  }

  async function resolveGolden(
    image: string,
    cpu: number,
    memoryMiB: number,
    signal?: AbortSignal,
  ): Promise<{ goldenName: string; checkpointId: string }> {
    const goldenName = goldenSpriteName(image, namePrefix);
    let cached = goldenCache.get(goldenName);
    if (!cached) {
      cached = await fetchGolden(goldenName, signal).catch((error: unknown) => {
        if (isNotFoundError(error)) {
          throw new Error(
            `Golden Sprite "${goldenName}" for image "${image}" does not exist; run prepareImage() first`,
          );
        }
        throw error;
      });
    }
    assertResourcesMatch(goldenName, cached.config, cpu, memoryMiB);
    return { goldenName, checkpointId: cached.checkpointId };
  }

  return {
    async checkImage(image, opts = {}) {
      opts.signal?.throwIfAborted();
      const goldenName = goldenSpriteName(image, namePrefix);
      try {
        const entry = await fetchGolden(goldenName, opts.signal);
        if (
          opts.cpu !== undefined &&
          opts.memoryMiB !== undefined &&
          !resourcesMatch(entry.config, opts.cpu, opts.memoryMiB)
        ) {
          return {
            ready: false,
            goldenName,
            checkpointId: entry.checkpointId,
            reason: resourceMismatchMessage(goldenName, entry.config, opts.cpu, opts.memoryMiB),
          };
        }
        return { ready: true, goldenName, checkpointId: entry.checkpointId };
      } catch (error) {
        return {
          ready: false,
          goldenName,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async create(spec, signal) {
      signal?.throwIfAborted();
      if (!spec.image.trim()) {
        throw new Error(
          "Fly Sprites backend requires spec.image; prepare the image first with prepareImage()",
        );
      }

      let golden = await resolveGolden(spec.image, spec.cpu, spec.memoryMiB, signal);
      const spriteName = buildSpriteName(sandboxPrefix, spec.name);
      const workdir = posix.resolve("/", spec.workdir ?? "/");
      const mounts = spec.mounts.map((mount) => ({
        ...mount,
        path: posix.resolve("/", mount.path),
      }));

      let sprite: FlySpriteInfo;
      try {
        sprite = await client.forkSprite(
          golden.goldenName,
          golden.checkpointId,
          spriteName,
          signal,
        );
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        // Cached checkpoint or golden may have been rotated; refresh once and retry.
        goldenCache.delete(golden.goldenName);
        golden = await resolveGolden(spec.image, spec.cpu, spec.memoryMiB, signal);
        sprite = await client.forkSprite(
          golden.goldenName,
          golden.checkpointId,
          spriteName,
          signal,
        );
      }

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

    async *list(signal) {
      signal?.throwIfAborted();
      const sprites = await client.listSprites(sandboxPrefix, signal);
      for (const sprite of sprites) {
        signal?.throwIfAborted();
        if (!sprite.name.startsWith(sandboxPrefix)) continue;
        if (isEndedStatus(sprite.status)) continue;

        const existing = live.get(sprite.name);
        if (existing) {
          yield existing satisfies SandboxRef;
        } else {
          yield createSpriteRef(client, sprite.name);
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

function createSpriteRef(client: FlySpritesClientLike, name: string): SandboxRef {
  let ending: Promise<void> | undefined;
  return {
    id: name,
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

async function pruneOldGoldens(
  client: FlySpritesClientLike,
  namePrefix: string,
  currentGoldenName: string,
  keepGoldens: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const goldenPrefix = `${namePrefix}${GOLDEN_SEGMENT}`;
  const all = await client.listSprites(goldenPrefix, signal);
  const others = all
    .filter(
      (sprite) =>
        isGoldenSpriteName(sprite.name, namePrefix) &&
        sprite.name !== currentGoldenName &&
        !isEndedStatus(sprite.status),
    )
    .sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));

  const toDelete = others.slice(Math.max(0, keepGoldens - 1));
  const pruned: string[] = [];
  for (const old of toDelete) {
    signal?.throwIfAborted();
    await client.deleteSprite(old.name, signal).catch((error: unknown) => {
      if (!isNotFoundError(error)) throw error;
    });
    pruned.push(old.name);
  }
  return pruned;
}

async function waitUntilSpriteDeleted(
  client: FlySpritesClientLike,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + DELETE_WAIT_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const sprite = await client.getSprite(name, signal).catch((error: unknown) => {
      if (isNotFoundError(error)) return undefined;
      throw error;
    });
    if (!sprite) return;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for golden Sprite "${name}" to finish deleting`);
    }
    await sleep(DELETE_POLL_MS, signal);
  }
}

function resourcesMatch(
  config: FlySpriteConfig | undefined,
  cpu: number,
  memoryMiB: number,
): boolean {
  if (!config) return true;
  if (config.cpus !== undefined && config.cpus !== cpu) return false;
  if (config.ramGiB !== undefined && Math.abs(config.ramGiB - memoryMiB / 1024) > 0.01) {
    return false;
  }
  return true;
}

function resourceMismatchMessage(
  goldenName: string,
  config: FlySpriteConfig | undefined,
  cpu: number,
  memoryMiB: number,
): string {
  const actualCpu = config?.cpus ?? "unknown";
  const actualMiB = config?.ramGiB !== undefined ? Math.round(config.ramGiB * 1024) : "unknown";
  return `Golden Sprite "${goldenName}" has cpu=${actualCpu}, memoryMiB=${actualMiB} but spec requested cpu=${cpu}, memoryMiB=${memoryMiB}; re-run prepareImage() with matching resources`;
}

function assertResourcesMatch(
  goldenName: string,
  config: FlySpriteConfig | undefined,
  cpu: number,
  memoryMiB: number,
): void {
  if (!resourcesMatch(config, cpu, memoryMiB)) {
    throw new Error(resourceMismatchMessage(goldenName, config, cpu, memoryMiB));
  }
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

function sanitizeSpriteSegment(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "sandbox";
}

function buildSpriteName(sandboxPrefix: string, specName: string): string {
  const suffix = randomBytes(RANDOM_SUFFIX_BYTES).toString("hex");
  const maxBaseLen = MAX_SPRITE_NAME_BYTES - sandboxPrefix.length - 1 - suffix.length;
  if (maxBaseLen < 1) {
    throw new Error(
      `namePrefix "${sandboxPrefix}" is too long for Sprites' ${MAX_SPRITE_NAME_BYTES}-byte name limit`,
    );
  }
  const base = sanitizeSpriteSegment(specName).slice(0, maxBaseLen).replace(/-+$/, "") || "s";
  const full = `${sandboxPrefix}${base}-${suffix}`;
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
  const goldenPrefix = `${namePrefix}${GOLDEN_SEGMENT}`;
  if (!name.startsWith(goldenPrefix)) return false;
  const hash = name.slice(goldenPrefix.length);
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

function resolveClient(options: {
  client?: FlySpritesClientLike;
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  controlMode?: boolean;
}): FlySpritesClientLike {
  if (options.client) return options.client;
  if (!options.token) {
    throw new Error("Fly Sprites requires either `token` or `client`");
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
  created_at?: string;
  created_at_ms?: number;
  config?: {
    image_url?: string;
    max_cpus?: number;
    max_ram_gb?: number;
  };
}

function toSpriteInfo(raw: RawSpriteResponse): FlySpriteInfo {
  const createdAtMs =
    raw.created_at_ms ?? (raw.created_at ? Date.parse(raw.created_at) : undefined);
  return {
    name: raw.name,
    id: raw.id,
    status: raw.status,
    labels: raw.labels ?? [],
    createdAtMs: Number.isNaN(createdAtMs) ? undefined : createdAtMs,
    ...(raw.config && {
      config: {
        imageUrl: raw.config.image_url,
        cpus: raw.config.max_cpus,
        ramGiB: raw.config.max_ram_gb,
      },
    }),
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
