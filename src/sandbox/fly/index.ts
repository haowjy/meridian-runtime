import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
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
import {
  combineSignals,
  type FlyNetworkPolicy,
  type FlyPolicyRule,
  type FlySpriteCommandLike,
  type FlySpritesClientLike,
  isNotFoundError,
  resolveClient,
} from "./client.js";

export {
  type FlyNetworkPolicy,
  type FlyPolicyRule,
  type FlySpriteCommandLike,
  type FlySpriteInfo,
  FlySpritesApiError,
  type FlySpritesClientLike,
} from "./client.js";

const MAX_SPRITE_NAME_BYTES = 64;
const GOLDEN_HASH_LENGTH = 12;
const DEFAULT_SMOKE_TIMEOUT_SECONDS = 60;
const DELETE_WAIT_TIMEOUT_MS = 30_000;
const DELETE_POLL_MS = 500;
const EXEC_CONNECT_TIMEOUT_MS = 15_000;

/**
 * The checkpoint every golden is forked from. `prepareImage` creates it only after the smoke
 * command passed, so its existence is what makes a golden ready.
 */
const GOLDEN_CHECKPOINT = "golden";

/** Name segments under `namePrefix`; `v-` is reserved for kept volume Sprites. */
const SANDBOX_SEGMENT = "s-";
const GOLDEN_SEGMENT = "g-";

/** How long a killed remote command has after SIGTERM before SIGKILL + close. */
const KILL_GRACE_MS = 2_000;

/** Exit codes reserved by our remote file helper scripts. */
const EXIT_MISSING = 44;
const EXIT_TOO_LARGE = 45;

export interface FlySpritesSandboxBackendOptions {
  /** Fly Sprites API token. Required unless `client` is provided. */
  token?: string;
  /** Base URL for the Sprites API. Default: `"https://api.sprites.dev"`. */
  baseUrl?: string;
  /** HTTP request timeout in milliseconds. */
  timeoutMs?: number;
  /**
   * Deployment scope: empty, or ending in `-`. Sandboxes live under `<namePrefix>s-`, goldens
   * under `<namePrefix>g-`, and `<namePrefix>v-` is reserved for kept volume Sprites.
   */
  namePrefix?: string;
  /** Injectable Sprites 2 client for deterministic testing without live credentials. */
  client?: FlySpritesClientLike;
}

/** What a golden is built from; a sandbox spec forks the golden with the same three. */
export interface FlyGoldenKey {
  /** OCI image reference (for example, `ghcr.io/org/image:1.0.0`). */
  image: string;
  /** vCPUs baked into the golden (a narrowed token cannot change them on a fork). */
  cpu: number;
  /** Memory in MiB baked into the golden (`max_ram_gb = memoryMiB / 1024`). */
  memoryMiB: number;
}

export interface FlyGoldenCheckResult {
  ready: boolean;
  goldenName: string;
  reason?: string;
}

export interface FlySpritesSandboxBackend extends SandboxBackend {
  /** Whether the golden `create` would fork for `key` is ready; never throws. For server boot. */
  checkImage(key: FlyGoldenKey, signal?: AbortSignal): Promise<FlyGoldenCheckResult>;
}

export interface PrepareFlySpritesImageOptions extends FlyGoldenKey {
  /** Deployment scope prefix matching `createFlySpritesSandboxBackend({ namePrefix })`. */
  namePrefix?: string;
  /** Optional `key:value` labels applied to the golden Sprite (and inherited by its forks). */
  labels?: Record<string, string>;
  /** Run in the golden before its checkpoint; must exit 0. Default: `"true"`. */
  smokeCommand?: string;
  /** Timeout for `smokeCommand` in seconds. Default: `60`. */
  smokeTimeoutSeconds?: number;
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
  created: boolean;
}

export interface PruneFlySpritesGoldensOptions {
  /** Deployment scope prefix matching `createFlySpritesSandboxBackend({ namePrefix })`. */
  namePrefix?: string;
  /** Golden names or `{ image, cpu, memoryMiB }` specs to keep; every other golden in the prefix is deleted. */
  keep: readonly (string | FlyGoldenKey)[];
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

export interface PruneFlySpritesGoldensResult {
  pruned: string[];
}

/** Deterministic golden Sprite name `<namePrefix>g-<12-hex>` for an image and its resources. */
export function goldenSpriteName(key: FlyGoldenKey, namePrefix = ""): string {
  const hash = createHash("sha256")
    .update(`${key.image}\n${key.cpu}\n${key.memoryMiB}`)
    .digest("hex")
    .slice(0, GOLDEN_HASH_LENGTH);
  const name = `${namePrefix}${GOLDEN_SEGMENT}${hash}`;
  assertValidSpriteName(name);
  return name;
}

/**
 * Ensures the golden `<namePrefix>g-<hash>` for `image`, `cpu` and `memoryMiB` exists, passed
 * `smokeCommand` and has its checkpoint. A golden without the checkpoint (a prepare that died
 * part-way) or in `error` is deleted and made again.
 *
 * Requires an unrestricted token: only such a token may choose `image_url` and resources.
 * Two concurrent prepares for the same golden conflict (409); callers should serialize them.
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
  const namePrefix = checkNamePrefix(options.namePrefix ?? "");
  const goldenName = goldenSpriteName(options, namePrefix);

  const existing = await client.getSprite(goldenName, signal).catch((error: unknown) => {
    if (isNotFoundError(error)) return undefined;
    throw error;
  });
  if (existing) {
    const usable = existing.status !== "error" && existing.status !== "deleting";
    if (usable && (await hasGoldenCheckpoint(client, goldenName, signal))) {
      return { goldenName, created: false };
    }
    if (existing.status !== "deleting") {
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
      ramGiB: options.memoryMiB / 1024,
      ...(options.labels && { labels: encodeLabels(options.labels) }),
    },
    signal,
  );
  try {
    const smokeSeconds = options.smokeTimeoutSeconds ?? DEFAULT_SMOKE_TIMEOUT_SECONDS;
    const smokeTimeoutMs = timerMs(smokeSeconds);
    const smoke = await runHelperExec(
      client,
      goldenName,
      options.smokeCommand ?? "true",
      [],
      combineSignals(signal, smokeTimeoutMs),
      smokeTimeoutMs,
    );
    if (smoke.code !== 0) {
      throw new Error(
        `Smoke command failed on golden Sprite "${goldenName}" (exit ${smoke.code}): ${smoke.stderr.trim() || smoke.stdout.trim()}`,
      );
    }
    await client.createCheckpoint(goldenName, GOLDEN_CHECKPOINT, signal);
  } catch (error) {
    await client.deleteSprite(goldenName).catch(() => {});
    throw error;
  }
  return { goldenName, created: true };
}

/**
 * Deletes every golden `<namePrefix>g-<hash>` in `namePrefix` not listed in `keep`. Each entry in
 * `keep` may be a golden Sprite name or a `{ image, cpu, memoryMiB }` spec.
 */
export async function pruneGoldens(
  options: PruneFlySpritesGoldensOptions,
): Promise<PruneFlySpritesGoldensResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const client = resolveClient(options);
  const namePrefix = checkNamePrefix(options.namePrefix ?? "");
  const keepNames = new Set(
    options.keep.map((entry) =>
      typeof entry === "string" ? entry : goldenSpriteName(entry, namePrefix),
    ),
  );

  const goldenPrefix = `${namePrefix}${GOLDEN_SEGMENT}`;
  const isGolden = (name: string) =>
    name.length === goldenPrefix.length + GOLDEN_HASH_LENGTH &&
    /^[0-9a-f]+$/.test(name.slice(goldenPrefix.length));

  const targets = (await client.listSprites(goldenPrefix, signal)).filter(
    (sprite) =>
      sprite.name.startsWith(goldenPrefix) &&
      isGolden(sprite.name) &&
      sprite.status !== "deleting" &&
      !keepNames.has(sprite.name),
  );

  const pruned: string[] = [];
  for (const old of targets) {
    signal?.throwIfAborted();
    await client.deleteSprite(old.name, signal).catch((error: unknown) => {
      if (!isNotFoundError(error)) throw error;
    });
    pruned.push(old.name);
  }
  return { pruned };
}

/**
 * A disposable cloud `SandboxBackend` backed by Fly.io Sprites 2.
 *
 * Each `create()` forks the golden that `prepareImage()` made for the spec's image, `cpu` and
 * `memoryMiB` into `<namePrefix>s-<name>-<rand>`, and `destroy()` deletes it. `list()` returns
 * the Sprites in `<namePrefix>s-` that are not being deleted, `error` ones included.
 */
export function createFlySpritesSandboxBackend(
  options: FlySpritesSandboxBackendOptions,
): FlySpritesSandboxBackend {
  const client = resolveClient(options);
  const namePrefix = checkNamePrefix(options.namePrefix ?? "");
  const sandboxPrefix = `${namePrefix}${SANDBOX_SEGMENT}`;
  const live = new Map<string, Sandbox>();

  return {
    async checkImage(key, signal) {
      const goldenName = goldenSpriteName(key, namePrefix);
      try {
        const ready = await hasGoldenCheckpoint(client, goldenName, signal);
        return ready
          ? { ready, goldenName }
          : { ready, goldenName, reason: `Golden Sprite "${goldenName}" is not prepared` };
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
      const policy = toNetworkPolicy(spec.network);
      const goldenName = goldenSpriteName(spec, namePrefix);
      const spriteName = buildSpriteName(sandboxPrefix, spec.name);
      const workdir = posix.resolve("/", spec.workdir ?? "/");
      const mounts = spec.mounts.map((mount) => ({
        ...mount,
        path: posix.resolve("/", mount.path),
      }));

      const sprite = await client
        .forkSprite(goldenName, GOLDEN_CHECKPOINT, spriteName, signal)
        .catch((error: unknown) => {
          if (!isNotFoundError(error)) throw error;
          throw new Error(
            `No prepared golden Sprite "${goldenName}" for image "${spec.image}" (cpu ${spec.cpu}, memoryMiB ${spec.memoryMiB}); run prepareImage() first`,
            { cause: error },
          );
        });

      try {
        signal?.throwIfAborted();
        if (policy) await client.updateNetworkPolicy(sprite.name, policy, signal);
        const dirs = [...new Set([workdir, ...mounts.map((mount) => mount.path)])].filter(
          (dir) => dir !== "/",
        );
        const readOnly = mounts.filter((m) => m.access === "read-only").map((m) => m.path);
        if (dirs.length > 0) {
          const res = await runHelperExec(
            client,
            sprite.name,
            `mkdir -p -- "$@" && shift ${dirs.length} && if [ "$#" -gt 0 ]; then chmod 555 -- "$@"; fi`,
            [...dirs, ...readOnly],
            signal,
          );
          if (res.code !== 0) {
            throw new Error(
              `preparing directories failed (exit ${res.code}): ${res.stderr.trim()}`,
            );
          }
        }
      } catch (error) {
        await client.deleteSprite(sprite.name).catch(() => {});
        throw error;
      }

      const sandbox = createFlySandbox(client, sprite.name, workdir, mounts, spec, () =>
        live.delete(sprite.name),
      );
      live.set(sprite.name, sandbox);
      return sandbox;
    },

    async *list(signal) {
      signal?.throwIfAborted();
      for (const sprite of await client.listSprites(sandboxPrefix, signal)) {
        signal?.throwIfAborted();
        if (!sprite.name.startsWith(sandboxPrefix) || sprite.status === "deleting") continue;
        yield live.get(sprite.name) ?? createSpriteRef(client, sprite.name);
      }
    },
  };
}

function createFlySandbox(
  client: FlySpritesClientLike,
  name: string,
  workdir: string,
  mounts: SandboxMount[],
  spec: SandboxSpec,
  forget: () => void,
): Sandbox {
  const running = new Set<StopCommand>();
  const ref = createSpriteRef(client, name);
  let ending: Promise<void> | undefined;

  const assertLive = () => {
    if (ending) throw new SandboxEndedError();
  };

  return {
    id: name,
    exitCode: () => (ending ? Promise.resolve(KILLED) : ref.exitCode()),
    async destroy({ wait = true, signal } = {}) {
      ending ??= (async () => {
        try {
          await Promise.all([...running].map((stop) => stop(KILLED)));
          await ref.destroy();
        } finally {
          forget();
        }
      })();
      if (wait) await untilEnded(ending, signal);
    },
    exec(request, signal) {
      return runCommand(request, signal, running, (output) => {
        assertLive();
        const env = { ...spec.env, ...request.env };
        const cmd = client.spawn(name, "bash", ["-c", request.command], {
          cwd: workdir,
          ...(Object.keys(env).length > 0 && { env }),
        });
        cmd.stdout.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stdout", data });
        });
        cmd.stderr.setEncoding("utf8").on("data", (data: string) => {
          output({ type: "stderr", data });
        });
        let killed = false;
        const done = settleCommand(client, name, cmd, request.stdin, () => killed).then(
          (code) => code,
          (error: unknown) => {
            if (killed) return KILLED;
            throw error;
          },
        );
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
        await client.writeFile(name, target, bytes, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        // A write to a Sprite being deleted answers 500, not 404.
        if (isNotFoundError(error) || (await isSpriteGone(client, name).catch(() => false))) {
          throw new SandboxEndedError();
        }
        throw error;
      }
    },
    async readFile(path, { maxBytes, signal }) {
      assertLive();
      const res = await runHelperExec(
        client,
        name,
        `if [ ! -f "$1" ]; then exit ${EXIT_MISSING}; fi; size=$(wc -c < "$1"); if [ "$size" -gt "$2" ]; then exit ${EXIT_TOO_LARGE}; fi; base64 < "$1"`,
        [posix.resolve("/", path), String(maxBytes)],
        signal,
      );
      if (res.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (res.code === EXIT_TOO_LARGE) return { ok: false, reason: "too_large" };
      if (res.code !== 0) {
        throw new Error(`fly readFile failed (exit ${res.code}): ${res.stderr.trim()}`);
      }
      const buf = Buffer.from(res.stdout, "base64");
      if (buf.byteLength > maxBytes) return { ok: false, reason: "too_large" };
      return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
    },
    async listDirectory(path, { limit, signal }) {
      assertLive();
      const res = await runHelperExec(
        client,
        name,
        `if [ ! -d "$1" ]; then exit ${EXIT_MISSING}; fi; shopt -s nullglob dotglob; cd -- "$1" || exit ${EXIT_MISSING}; for f in *; do if [ -d "$f" ]; then printf 'd\\0%s\\0' "$f"; else printf 'f\\0%s\\0' "$f"; fi; done`,
        [posix.resolve("/", path)],
        signal,
      );
      if (res.code === EXIT_MISSING) return { ok: false, reason: "missing" };
      if (res.code !== 0) {
        throw new Error(`fly listDirectory failed (exit ${res.code}): ${res.stderr.trim()}`);
      }
      const tokens = res.stdout.length === 0 ? [] : res.stdout.split("\0");
      const all: { name: string; kind: "file" | "directory" }[] = [];
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const entry = tokens[i + 1];
        if (entry) all.push({ name: entry, kind: tokens[i] === "d" ? "directory" : "file" });
      }
      return { ok: true, entries: all.slice(0, limit), more: all.length > limit };
    },
  };
}

function createSpriteRef(client: FlySpritesClientLike, name: string): SandboxRef {
  let ending: Promise<void> | undefined;
  return {
    id: name,
    async exitCode() {
      try {
        const sprite = await client.getSprite(name);
        return sprite.status === "deleting" ? KILLED : null;
      } catch (error: unknown) {
        return isNotFoundError(error) ? KILLED : null;
      }
    },
    async destroy({ wait = true, signal } = {}) {
      ending ??= client.deleteSprite(name).catch((error: unknown) => {
        if (!isNotFoundError(error)) throw error;
      });
      if (wait) await untilEnded(ending, signal);
    },
  };
}

/**
 * Sends `stdin` (then EOF) once the command's WebSocket is open and settles with its exit code.
 * A failure before it opened is `SandboxEndedError` when the Sprite is gone, since nothing ran;
 * a connection that closes without the exit rejects, because the command may still have run.
 */
function settleCommand(
  client: FlySpritesClientLike,
  name: string,
  cmd: FlySpriteCommandLike,
  stdin: string | Uint8Array | undefined,
  killed: () => boolean,
  connectTimeoutMs = EXEC_CONNECT_TIMEOUT_MS,
): Promise<number> {
  let spawned = false;
  cmd.stdin.on("error", () => {});
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (spawned || killed()) {
        reject(error);
        return;
      }
      if (isNotFoundError(error)) {
        reject(new SandboxEndedError());
        return;
      }
      isSpriteGone(client, name).then(
        (gone) => reject(gone ? new SandboxEndedError() : error),
        () => reject(error),
      );
    };
    const connectTimer = setTimeout(() => {
      if (spawned || settled) return;
      cmd.stdin.destroy();
      cmd.close();
      fail(new Error(`timed out connecting to Sprite "${name}"`));
    }, connectTimeoutMs);
    // The SDK fails on input written before its WebSocket opens ('spawn'), and ignores kill()
    // while connecting, so if the caller already killed the command signal it as soon as it opens.
    cmd.once("spawn", () => {
      spawned = true;
      clearTimeout(connectTimer);
      if (killed()) {
        cmd.kill("SIGTERM");
        return;
      }
      if (stdin !== undefined) cmd.stdin.end(stdin);
      else cmd.stdin.end();
    });
    // `@fly/sprites` emits 'error' several times on a failed handshake; keep listening so a later
    // one is not an unhandled 'error' event.
    cmd.on("error", fail);
    cmd.wait().then((code) => {
      if (code === -1 && !killed()) {
        fail(new Error(`lost the connection to Sprite "${name}" before the command exited`));
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      resolve(code);
    }, fail);
  });
}

async function runHelperExec(
  client: FlySpritesClientLike,
  spriteName: string,
  script: string,
  args: string[],
  signal?: AbortSignal,
  connectTimeoutMs = EXEC_CONNECT_TIMEOUT_MS,
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal?.throwIfAborted();
  const cmd = client.spawn(spriteName, "bash", ["-c", script, "_", ...args]);
  const stdout: string[] = [];
  const stderr: string[] = [];
  cmd.stdout.setEncoding("utf8").on("data", (data: string) => stdout.push(data));
  cmd.stderr.setEncoding("utf8").on("data", (data: string) => stderr.push(data));
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    cmd.stdin.destroy();
    cmd.kill("SIGKILL");
    cmd.close();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const code = await settleCommand(
      client,
      spriteName,
      cmd,
      undefined,
      () => aborted,
      connectTimeoutMs,
    );
    signal?.throwIfAborted();
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function hasGoldenCheckpoint(
  client: FlySpritesClientLike,
  goldenName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await client.getCheckpoint(goldenName, GOLDEN_CHECKPOINT, signal);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function waitUntilSpriteDeleted(
  client: FlySpritesClientLike,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + DELETE_WAIT_TIMEOUT_MS;
  while (!(await isSpriteGone(client, name, { deletingIsGone: false, signal }))) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for golden Sprite "${name}" to finish deleting`);
    }
    await sleep(DELETE_POLL_MS, signal);
  }
}

/** Whether the provider no longer has the Sprite; `deleting` counts unless told otherwise. */
async function isSpriteGone(
  client: FlySpritesClientLike,
  name: string,
  { deletingIsGone = true, signal }: { deletingIsGone?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  try {
    const sprite = await client.getSprite(name, signal);
    return deletingIsGone && sprite.status === "deleting";
  } catch (error: unknown) {
    if (isNotFoundError(error)) return true;
    throw error;
  }
}

/**
 * Maps `SandboxNetwork` to a Sprites 2 network policy. `internet` sets none: no rules means open
 * internet, and any policy makes an idle Sprite warm-stop instead of suspending. Sprites 2 address
 * rules need a protocol and a port, so `ipv4` ("any protocol, to one address") has no mapping.
 */
export function toNetworkPolicy(network: SandboxNetwork): FlyNetworkPolicy | undefined {
  switch (network.kind) {
    case "internet":
      return undefined;
    case "none":
      return { rules: [{ domain: "*", action: "deny" }] };
    case "hosts":
      return {
        rules: [
          ...network.hosts.map((domain): FlyPolicyRule => ({ domain, action: "allow" })),
          { domain: "*", action: "deny" },
        ],
      };
    case "ipv4":
      throw new Error(
        "Fly Sprites cannot allow every protocol to one address; use `hosts` or `internet`",
      );
  }
}

function encodeLabels(labels: Record<string, string>): string[] {
  return Object.entries(labels).map(([key, value]) => `${key}:${value}`);
}

function checkNamePrefix(prefix: string): string {
  if (prefix === "") return prefix;
  const maxPrefixBytes = MAX_SPRITE_NAME_BYTES - GOLDEN_SEGMENT.length - GOLDEN_HASH_LENGTH;
  if (
    !/^[a-z0-9][a-z0-9._-]*-$/.test(prefix) ||
    prefix.includes("--") ||
    Buffer.byteLength(prefix, "utf8") > maxPrefixBytes
  ) {
    throw new Error(
      `namePrefix "${prefix}" must be empty or <= ${maxPrefixBytes} bytes of lowercase letters, digits, ".", "_" or "-", without "--", ending in "-"`,
    );
  }
  return prefix;
}

function buildSpriteName(sandboxPrefix: string, specName: string): string {
  const suffix = randomBytes(4).toString("hex");
  const maxBaseLen = MAX_SPRITE_NAME_BYTES - sandboxPrefix.length - 1 - suffix.length;
  if (maxBaseLen < 1) {
    throw new Error(
      `namePrefix "${sandboxPrefix}" is too long for Sprites' ${MAX_SPRITE_NAME_BYTES}-byte name limit`,
    );
  }
  const cleaned = specName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .slice(0, maxBaseLen)
    .replace(/-+$/, "");
  const full = `${sandboxPrefix}${cleaned || "sandbox".slice(0, maxBaseLen)}-${suffix}`;
  assertValidSpriteName(full);
  return full;
}

function assertValidSpriteName(name: string): void {
  if (
    Buffer.byteLength(name, "utf8") > MAX_SPRITE_NAME_BYTES ||
    name.includes("--") ||
    !/^[a-z0-9][a-z0-9._-]*$/.test(name)
  ) {
    throw new Error(
      `Sprite name "${name}" is not valid on Sprites 2 (at most ${MAX_SPRITE_NAME_BYTES} bytes, no "--")`,
    );
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
