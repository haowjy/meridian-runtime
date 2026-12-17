import type { Readable, Writable } from "node:stream";
import { type SpawnOptions, SpritesClient } from "@fly/sprites";

const SPRITES_API_VERSION = "2026-12-01";
export const DEFAULT_BASE_URL = "https://api.sprites.dev";

export interface FlyPolicyRule {
  domain?: string;
  action: "allow" | "deny";
}

export interface FlyNetworkPolicy {
  rules: FlyPolicyRule[];
}

export interface FlySpriteInfo {
  readonly name: string;
  readonly status?: string;
  readonly createdAtMs?: number;
}

/** Subset of `@fly/sprites` `SpriteCommand` used by this backend. */
export interface FlySpriteCommandLike {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** -1 when the connection closed without the command's exit. */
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
  listSprites(prefix: string, signal?: AbortSignal): Promise<FlySpriteInfo[]>;
  deleteSprite(name: string, signal?: AbortSignal): Promise<void>;
  createCheckpoint(spriteName: string, id: string, signal?: AbortSignal): Promise<void>;
  /** Rejects with a 404 error when the Sprite or the checkpoint does not exist. */
  getCheckpoint(spriteName: string, id: string, signal?: AbortSignal): Promise<void>;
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

export function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { statusCode?: number; status?: number; code?: string };
  return e.statusCode === 404 || e.status === 404 || e.code === "not_found";
}

export function resolveClient(options: {
  client?: FlySpritesClientLike;
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
}): FlySpritesClientLike {
  if (options.client) return options.client;
  if (!options.token) {
    throw new Error("Fly Sprites requires either `token` or `client`");
  }
  return createHttpFlySpritesClient({
    token: options.token,
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
    timeoutMs: options.timeoutMs,
  });
}

/** REST with the Sprites 2 version header for the control plane; `@fly/sprites` WebSocket exec. */
function createHttpFlySpritesClient(config: {
  token: string;
  baseUrl: string;
  timeoutMs?: number;
}): FlySpritesClientLike {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const sdkClient = new SpritesClient(config.token, {
    baseURL: baseUrl,
    ...(config.timeoutMs !== undefined && { timeout: config.timeoutMs }),
  });
  const sprite = (name: string) => `/v1/sprites/${encodeURIComponent(name)}`;

  const request = async (
    method: string,
    path: string,
    opts: { body?: RequestInit["body"]; contentType?: string; signal?: AbortSignal } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.token}`,
      "Sprites-Api-Version": SPRITES_API_VERSION,
    };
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
  const json = (body: unknown) => ({
    body: JSON.stringify(body),
    contentType: "application/json",
  });

  return {
    async createSprite(name, options, signal) {
      const spriteConfig: Record<string, unknown> = {};
      if (options.imageUrl) spriteConfig.image_url = options.imageUrl;
      if (options.cpus !== undefined) spriteConfig.max_cpus = options.cpus;
      if (options.ramGiB !== undefined) spriteConfig.max_ram_gb = options.ramGiB;
      const body: Record<string, unknown> = { name };
      if (options.labels && options.labels.length > 0) body.labels = options.labels;
      if (Object.keys(spriteConfig).length > 0) body.config = spriteConfig;
      const response = await request("POST", "/v1/sprites", { ...json(body), signal });
      return toSpriteInfo((await response.json()) as RawSpriteResponse);
    },

    async getSprite(name, signal) {
      const response = await request("GET", sprite(name), { signal });
      return toSpriteInfo((await response.json()) as RawSpriteResponse);
    },

    async listSprites(prefix, signal) {
      const all: FlySpriteInfo[] = [];
      let continuationToken: string | undefined;
      for (;;) {
        const params = new URLSearchParams({ prefix });
        if (continuationToken) params.set("continuation_token", continuationToken);
        const response = await request("GET", `/v1/sprites?${params.toString()}`, { signal });
        const page = (await response.json()) as {
          sprites?: RawSpriteResponse[];
          has_more?: boolean;
          next_continuation_token?: string | null;
        };
        for (const raw of page.sprites ?? []) all.push(toSpriteInfo(raw));
        if (!page.has_more || !page.next_continuation_token) break;
        continuationToken = page.next_continuation_token;
      }
      return all;
    },

    async deleteSprite(name, signal) {
      await request("DELETE", sprite(name), { signal });
    },

    async createCheckpoint(spriteName, id, signal) {
      const response = await request("POST", `${sprite(spriteName)}/checkpoint`, {
        ...json({ id }),
        signal,
      });
      // A 200 can still carry a failure as a streamed `error` event.
      for (const event of parseNdjson(await response.text())) throwIfStreamError(event);
    },

    async getCheckpoint(spriteName, id, signal) {
      await request("GET", `${sprite(spriteName)}/checkpoints/${encodeURIComponent(id)}`, {
        signal,
      });
    },

    async forkSprite(sourceName, checkpointId, newSpriteName, signal) {
      const response = await request("POST", `${sprite(sourceName)}/fork`, {
        ...json({ id: checkpointId, new_sprite_name: newSpriteName }),
        signal,
      });
      let forked: FlySpriteInfo | undefined;
      for (const event of parseNdjson(await response.text())) {
        throwIfStreamError(event);
        if (event.type === "fork" && event.sprite && typeof event.sprite === "object") {
          forked = toSpriteInfo(event.sprite as RawSpriteResponse);
        }
      }
      return forked ?? { name: newSpriteName };
    },

    async updateNetworkPolicy(spriteName, policy, signal) {
      await request("POST", `${sprite(spriteName)}/policy/network`, { ...json(policy), signal });
    },

    async writeFile(spriteName, path, bytes, signal) {
      const params = new URLSearchParams({ path, mkdirParents: "true" });
      await request("PUT", `${sprite(spriteName)}/fs/write?${params.toString()}`, {
        body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        contentType: "application/octet-stream",
        signal,
      });
    },

    spawn(spriteName, command, args, options) {
      return sdkClient.sprite(spriteName).spawn(command, args, options);
    },
  };
}

interface RawSpriteResponse {
  name: string;
  status?: string;
  created_at_ms?: number;
}

function toSpriteInfo(raw: RawSpriteResponse): FlySpriteInfo {
  return { name: raw.name, status: raw.status, createdAtMs: raw.created_at_ms };
}

export function combineSignals(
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
  const body = err && typeof err === "object" ? (err as { code?: string; message?: string }) : {};
  const message = body.message ?? (typeof err === "string" ? err : "Sprites API stream error");
  const code = body.code ?? (typeof event.code === "string" ? event.code : undefined);
  throw new FlySpritesApiError(message, 500, code);
}
