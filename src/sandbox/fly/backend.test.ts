import { EventEmitter } from "node:events";
import { posix } from "node:path";
import { PassThrough } from "node:stream";
import { beforeAll, describe, expect, it } from "vitest";
import type { SandboxSpec } from "../index.js";
import { describeSandboxBackend, type FakeSandbox, fakeShell } from "../testing/index.js";
import {
  createFlySpritesSandboxBackend,
  type FlyCheckpointInfo,
  type FlyNetworkPolicy,
  type FlySpriteCommandLike,
  type FlySpriteConfig,
  type FlySpriteInfo,
  FlySpritesApiError,
  type FlySpritesClientLike,
  goldenSpriteName,
  prepareImage,
  toNetworkPolicy,
} from "./index.js";

interface MockSpriteRecord {
  name: string;
  config?: FlySpriteConfig;
  labels: string[];
  status: string;
  createdAtMs: number;
  networkPolicy?: FlyNetworkPolicy;
  checkpoints: FlyCheckpointInfo[];
  files: Map<string, Buffer>;
  dirs: Set<string>;
  modes: Map<string, number>;
}

class MockSpritesClient implements FlySpritesClientLike {
  readonly sprites = new Map<string, MockSpriteRecord>();
  readonly deleted: string[] = [];
  readonly created: string[] = [];
  readonly forked: { source: string; checkpointId: string; target: string }[] = [];
  listCheckpointsCalls = 0;
  statusError: Error | null = null;
  private clock = 1_700_000_000_000;

  async createSprite(
    name: string,
    options: { imageUrl?: string; labels?: string[]; cpus?: number; ramGiB?: number },
  ): Promise<FlySpriteInfo> {
    if (this.sprites.has(name)) {
      throw new FlySpritesApiError(`Sprite ${name} already exists`, 409, "already_exists");
    }
    this.clock += 1_000;
    const record: MockSpriteRecord = {
      name,
      config: {
        imageUrl: options.imageUrl,
        cpus: options.cpus,
        ramGiB: options.ramGiB,
      },
      labels: [...(options.labels ?? [])],
      status: "running",
      createdAtMs: this.clock,
      checkpoints: [],
      files: new Map(),
      dirs: new Set(["/"]),
      modes: new Map(),
    };
    this.sprites.set(name, record);
    this.created.push(name);
    return toInfo(record);
  }

  async getSprite(name: string): Promise<FlySpriteInfo> {
    if (this.statusError) throw this.statusError;
    const record = this.sprites.get(name);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${name} not found`, 404, "not_found");
    }
    return toInfo(record);
  }

  async listSprites(prefix?: string): Promise<FlySpriteInfo[]> {
    const out: FlySpriteInfo[] = [];
    for (const record of this.sprites.values()) {
      if (prefix && !record.name.startsWith(prefix)) continue;
      out.push(toInfo(record));
    }
    return out;
  }

  async deleteSprite(name: string): Promise<void> {
    if (!this.sprites.has(name)) {
      throw new FlySpritesApiError(`Sprite ${name} not found`, 404, "not_found");
    }
    this.sprites.delete(name);
    this.deleted.push(name);
  }

  async createCheckpoint(spriteName: string): Promise<FlyCheckpointInfo> {
    const record = this.sprites.get(spriteName);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${spriteName} not found`, 404, "not_found");
    }
    this.clock += 100;
    const cp: FlyCheckpointInfo = {
      id: `v${record.checkpoints.length + 1}`,
      createTime: new Date(this.clock).toISOString(),
    };
    record.checkpoints.push(cp);
    return cp;
  }

  async listCheckpoints(spriteName: string): Promise<FlyCheckpointInfo[]> {
    this.listCheckpointsCalls++;
    const record = this.sprites.get(spriteName);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${spriteName} not found`, 404, "not_found");
    }
    return [...record.checkpoints];
  }

  async forkSprite(
    sourceName: string,
    checkpointId: string,
    newSpriteName: string,
  ): Promise<FlySpriteInfo> {
    const source = this.sprites.get(sourceName);
    if (!source) {
      throw new FlySpritesApiError(`Sprite ${sourceName} not found`, 404, "not_found");
    }
    if (!source.checkpoints.some((cp) => cp.id === checkpointId)) {
      throw new FlySpritesApiError(`Checkpoint ${checkpointId} not found`, 404, "not_found");
    }
    if (this.sprites.has(newSpriteName)) {
      throw new FlySpritesApiError(`Sprite ${newSpriteName} already exists`, 409, "already_exists");
    }
    this.clock += 1_000;
    const record: MockSpriteRecord = {
      name: newSpriteName,
      config: source.config ? { ...source.config } : undefined,
      labels: [...source.labels],
      status: "running",
      createdAtMs: this.clock,
      checkpoints: [],
      files: new Map([...source.files.entries()].map(([k, v]) => [k, Buffer.from(v)])),
      dirs: new Set(source.dirs),
      modes: new Map(source.modes),
    };
    this.sprites.set(newSpriteName, record);
    this.forked.push({ source: sourceName, checkpointId, target: newSpriteName });
    return toInfo(record);
  }

  async updateNetworkPolicy(spriteName: string, policy: FlyNetworkPolicy): Promise<void> {
    const record = this.sprites.get(spriteName);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${spriteName} not found`, 404, "not_found");
    }
    record.networkPolicy = policy;
  }

  async writeFile(spriteName: string, path: string, bytes: Uint8Array): Promise<void> {
    const record = this.sprites.get(spriteName);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${spriteName} not found`, 404, "not_found");
    }
    const target = posix.resolve("/", path);
    if (isReadOnly(record, target)) {
      throw new Error(`EACCES: permission denied, open '${target}'`);
    }
    addDir(record, posix.dirname(target));
    record.files.set(target, Buffer.from(bytes));
  }

  spawn(
    spriteName: string,
    _command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): FlySpriteCommandLike {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emitter = new EventEmitter();
    const killed = new AbortController();
    const record = this.sprites.get(spriteName);

    let open = false;
    setTimeout(() => {
      if (!record || record.status === "deleting") {
        // Real `@fly/sprites` emits 'error' multiple times on a failed WebSocket handshake.
        emitter.emit("error", new Error("WebSocket error: Unexpected server response: 404"));
        emitter.emit("error", new Error("WebSocket closed before open: code=1006 reason=none"));
        return;
      }
      open = true;
      emitter.emit("spawn");
    }, 5);

    const script = args[1] ?? "";
    const scriptArgs = args.slice(3);
    const cwd = options.cwd ?? "/";

    const stdinReady = new Promise<Uint8Array | undefined>((resolve) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const buf = Buffer.concat(chunks);
        resolve(
          buf.byteLength > 0
            ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
            : undefined,
        );
      };
      stdin.on("data", (chunk: Buffer | string) => {
        if (!open) emitter.emit("error", new Error("WebSocket not open"));
        else chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      });
      stdin.once("end", () => {
        if (open) finish();
      });
      killed.signal.addEventListener("abort", finish, { once: true });
    });

    const exitPromise = (async () => {
      const input = await stdinReady;
      if (!record || record.status === "deleting") return 1;
      try {
        if (script === "true") return 0;
        if (script === "false") return 1;
        if (script === 'mkdir -p -- "$@"') {
          for (const dir of scriptArgs) addDir(record, posix.resolve("/", dir));
          return 0;
        }
        if (script === 'chmod 555 -- "$@"') {
          for (const dir of scriptArgs) record.modes.set(posix.resolve("/", dir), 0o555);
          return 0;
        }
        if (script.includes('base64 < "$1"')) {
          const target = posix.resolve("/", scriptArgs[0] ?? "/");
          const maxBytes = Number(scriptArgs[1] ?? "0");
          const file = record.files.get(target);
          if (!file) return 44;
          if (file.byteLength > maxBytes) return 45;
          stdout.write(file.toString("base64"));
          return 0;
        }
        if (script.includes("shopt -s nullglob dotglob")) {
          const dir = posix.resolve("/", scriptArgs[0] ?? "/");
          if (!record.dirs.has(dir)) return 44;
          for (const child of record.dirs) {
            if (child !== dir && posix.dirname(child) === dir) {
              stdout.write(`d\0${posix.basename(child)}\0`);
            }
          }
          for (const child of record.files.keys()) {
            if (posix.dirname(child) === dir) {
              stdout.write(`f\0${posix.basename(child)}\0`);
            }
          }
          return 0;
        }

        const fakeBox = {
          spec: { workdir: cwd } as SandboxSpec,
          async writeFile(p: string, bytes: Uint8Array) {
            const target = posix.resolve("/", p);
            if (isReadOnly(record, target)) {
              throw new Error(`EACCES: permission denied, open '${target}'`);
            }
            addDir(record, posix.dirname(target));
            record.files.set(target, Buffer.from(bytes));
          },
        } as unknown as FakeSandbox;

        return await fakeShell(
          { command: script, timeoutSeconds: 60, stdin: input },
          {
            sandbox: fakeBox,
            signal: killed.signal,
            stdout: (data) => {
              if (!killed.signal.aborted) stdout.write(data);
            },
            stderr: (data) => {
              if (!killed.signal.aborted) stderr.write(data);
            },
          },
        );
      } catch {
        return killed.signal.aborted ? 137 : 1;
      } finally {
        stdout.end();
        stderr.end();
      }
    })();

    const cmd: FlySpriteCommandLike = {
      stdin,
      stdout,
      stderr,
      wait: () => exitPromise,
      kill() {
        if (!killed.signal.aborted) killed.abort();
      },
      close() {
        if (!killed.signal.aborted) killed.abort();
        stdout.end();
        stderr.end();
      },
      on(event: string, listener: (error: Error) => void) {
        emitter.on(event, listener);
        return cmd;
      },
      once(event: string, listener: () => void) {
        emitter.once(event, listener);
        return cmd;
      },
    };
    return cmd;
  }
}

function toInfo(record: MockSpriteRecord): FlySpriteInfo {
  return {
    name: record.name,
    status: record.status,
    labels: [...record.labels],
    config: record.config ? { ...record.config } : undefined,
    createdAtMs: record.createdAtMs,
  };
}

function addDir(record: MockSpriteRecord, dir: string): void {
  for (let cur = dir; !record.dirs.has(cur); cur = posix.dirname(cur)) {
    record.dirs.add(cur);
  }
}

function isReadOnly(record: MockSpriteRecord, target: string): boolean {
  let cur = target;
  for (;;) {
    const mode = record.modes.get(cur);
    if (mode !== undefined && (mode & 0o200) === 0) return true;
    const parent = posix.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

describe("fly sprites 2 sandbox backend", () => {
  const TEST_IMAGE = "ghcr.io/haowjy/meridian-writer-distro:test";
  const sharedClient = new MockSpritesClient();
  const sharedBackend = createFlySpritesSandboxBackend({
    client: sharedClient,
    namePrefix: "test-",
  });

  beforeAll(async () => {
    await prepareImage({
      client: sharedClient,
      namePrefix: "test-",
      image: TEST_IMAGE,
      cpu: 1,
      memoryMiB: 512,
    });
  });

  describeSandboxBackend("fly sprites 2 (mock client)", () => sharedBackend, {
    spec: { image: TEST_IMAGE },
    async removeExternally(box) {
      await sharedClient.deleteSprite(box.id);
    },
    async failStatus(_box, fn) {
      sharedClient.statusError = new FlySpritesApiError("Bad Gateway", 502);
      try {
        await fn();
      } finally {
        sharedClient.statusError = null;
      }
    },
  });

  it("maps SandboxNetwork to Sprites 2 network policy (undefined for internet)", () => {
    expect(toNetworkPolicy({ kind: "internet" })).toBeUndefined();
    expect(toNetworkPolicy({ kind: "none" })).toEqual({
      rules: [{ domain: "*", action: "deny" }],
    });
    expect(
      toNetworkPolicy({ kind: "hosts", hosts: ["api.anthropic.com", "api.openai.com"] }),
    ).toEqual({
      rules: [
        { domain: "api.anthropic.com", action: "allow" },
        { domain: "api.openai.com", action: "allow" },
        { domain: "*", action: "deny" },
      ],
    });
    expect(toNetworkPolicy({ kind: "ipv4", address: "10.0.0.1" })).toEqual({
      rules: [
        { domain: "10.0.0.1", action: "allow" },
        { domain: "*", action: "deny" },
      ],
    });
  });

  it("prepares goldens with smoke check, redoes half-made goldens, prunes to newest 2, and checks resources", async () => {
    const client = new MockSpritesClient();
    const prefix = "flow-staging-";
    const backend = createFlySpritesSandboxBackend({ client, namePrefix: prefix });
    const imageV1 = "ghcr.io/haowjy/meridian-writer-distro:1.0.0";
    const imageV2 = "ghcr.io/haowjy/meridian-writer-distro:2.0.0";
    const imageV3 = "ghcr.io/haowjy/meridian-writer-distro:3.0.0";

    // Boot check reports not ready before prepareImage.
    expect(await backend.checkImage(imageV1, { cpu: 2, memoryMiB: 2048 })).toMatchObject({
      ready: false,
      goldenName: goldenSpriteName(imageV1, prefix),
    });

    // Smoke failure deletes the golden and throws.
    await expect(
      prepareImage({
        client,
        namePrefix: prefix,
        image: imageV1,
        cpu: 2,
        memoryMiB: 2048,
        smokeCommand: "false",
      }),
    ).rejects.toThrow(/Smoke command failed/);
    expect(client.sprites.has(goldenSpriteName(imageV1, prefix))).toBe(false);

    // Half-made golden (exists without checkpoint) is deleted and redone.
    const g1 = goldenSpriteName(imageV1, prefix);
    await client.createSprite(g1, { imageUrl: imageV1, cpus: 2, ramGiB: 2 });
    const prep1 = await prepareImage({
      client,
      namePrefix: prefix,
      image: imageV1,
      cpu: 2,
      memoryMiB: 2048,
      labels: { app: "meridian-flow", env: "staging" },
      smokeCommand: "true",
    });
    expect(prep1).toEqual({ goldenName: g1, checkpointId: "v1", created: true, pruned: [] });
    expect(client.sprites.get(g1)?.labels).toEqual(["app:meridian-flow", "env:staging"]);

    // Idempotent second call does nothing.
    const prep1Again = await prepareImage({
      client,
      namePrefix: prefix,
      image: imageV1,
      cpu: 2,
      memoryMiB: 2048,
    });
    expect(prep1Again).toEqual({ goldenName: g1, checkpointId: "v1", created: false, pruned: [] });

    // Boot check passes and caches the checkpoint id.
    expect(await backend.checkImage(imageV1, { cpu: 2, memoryMiB: 2048 })).toEqual({
      ready: true,
      goldenName: g1,
      checkpointId: "v1",
    });
    expect(await backend.checkImage(imageV1, { cpu: 4, memoryMiB: 2048 })).toMatchObject({
      ready: false,
    });

    // create() rejects a spec whose resources don't match the golden.
    await expect(
      backend.create({
        name: "writer",
        image: imageV1,
        cpu: 4,
        memoryMiB: 2048,
        network: { kind: "internet" },
        mounts: [],
      }),
    ).rejects.toThrow(/prepareImage/);

    // create() uses cached checkpoint id without re-querying listCheckpoints.
    const callsBefore = client.listCheckpointsCalls;
    const box = await backend.create({
      name: "writer--with__very_long_name_that_exceeds_sixty_four_bytes_easily_1234567890",
      image: imageV1,
      cpu: 2,
      memoryMiB: 2048,
      network: { kind: "internet" },
      mounts: [],
      workdir: "/workspace",
    });
    expect(client.listCheckpointsCalls).toBe(callsBefore);
    expect(box.id.startsWith(`${prefix}s-`)).toBe(true);
    expect(Buffer.byteLength(box.id, "utf8")).toBeLessThanOrEqual(64);
    expect(box.id).not.toContain("--");
    expect(client.sprites.get(box.id)?.networkPolicy).toBeUndefined();

    // Preparing v2 and v3 keeps newest 2 goldens (v2, v3) and prunes v1.
    const prep2 = await prepareImage({
      client,
      namePrefix: prefix,
      image: imageV2,
      cpu: 2,
      memoryMiB: 2048,
    });
    expect(prep2.pruned).toEqual([]);
    const prep3 = await prepareImage({
      client,
      namePrefix: prefix,
      image: imageV3,
      cpu: 2,
      memoryMiB: 2048,
    });
    expect(prep3.pruned).toEqual([g1]);
    expect(client.sprites.has(g1)).toBe(false);
    expect(client.sprites.has(prep2.goldenName)).toBe(true);
    expect(client.sprites.has(prep3.goldenName)).toBe(true);

    await box.destroy();
  });

  it("list() returns only s- sandboxes (including error status), skipping g-, v-, sibling prefixes, and deleting", async () => {
    const client = new MockSpritesClient();
    const prefix = "flow-staging-";
    const backend = createFlySpritesSandboxBackend({ client, namePrefix: prefix });

    await client.createSprite(`${prefix}s-live-11111111`, {});
    const errRec = await client.createSprite(`${prefix}s-broken-22222222`, {});
    const delRec = await client.createSprite(`${prefix}s-dying-33333333`, {});
    await client.createSprite(`${prefix}g-abcdef123456`, {});
    await client.createSprite(`${prefix}v-claude-login`, {});
    await client.createSprite("flow-staging-2-s-other-44444444", {});

    const errSprite = client.sprites.get(errRec.name);
    if (errSprite) errSprite.status = "error";
    const delSprite = client.sprites.get(delRec.name);
    if (delSprite) delSprite.status = "deleting";

    const listed: string[] = [];
    for await (const ref of backend.list()) listed.push(ref.id);
    expect(listed.sort()).toEqual([`${prefix}s-broken-22222222`, `${prefix}s-live-11111111`]);
  });

  it("requires either token or client", () => {
    expect(() => createFlySpritesSandboxBackend({})).toThrow(/token.*client/i);
  });
});
