import { EventEmitter } from "node:events";
import { posix } from "node:path";
import { PassThrough } from "node:stream";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SandboxEndedError, type SandboxSpec } from "../index.js";
import { describeSandboxBackend, type FakeSandbox, fakeShell } from "../testing/index.js";
import {
  createFlySpritesSandboxBackend,
  type FlyNetworkPolicy,
  type FlySpriteCommandLike,
  type FlySpriteInfo,
  FlySpritesApiError,
  type FlySpritesClientLike,
  goldenSpriteName,
  prepareImage,
  pruneGoldens,
  toNetworkPolicy,
} from "./index.js";

interface MockSpriteRecord {
  name: string;
  config?: { imageUrl?: string; cpus?: number; ramGiB?: number };
  labels: string[];
  status: string;
  networkPolicy?: FlyNetworkPolicy;
  checkpoints: string[];
  files: Map<string, Buffer>;
  dirs: Set<string>;
}

class MockSpritesClient implements FlySpritesClientLike {
  readonly sprites = new Map<string, MockSpriteRecord>();
  readonly deleted: string[] = [];
  readonly created: string[] = [];
  readonly forked: { source: string; checkpointId: string; target: string }[] = [];
  statusError: Error | null = null;

  async createSprite(
    name: string,
    options: { imageUrl?: string; labels?: string[]; cpus?: number; ramGiB?: number },
  ): Promise<FlySpriteInfo> {
    if (this.sprites.has(name)) {
      throw new FlySpritesApiError(`Sprite ${name} already exists`, 409, "already_exists");
    }
    const record: MockSpriteRecord = {
      name,
      config: {
        imageUrl: options.imageUrl,
        cpus: options.cpus,
        ramGiB: options.ramGiB,
      },
      labels: [...(options.labels ?? [])],
      status: "running",
      checkpoints: [],
      files: new Map(),
      dirs: new Set(["/"]),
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

  async createCheckpoint(spriteName: string, id: string): Promise<void> {
    const record = this.sprites.get(spriteName);
    if (!record) {
      throw new FlySpritesApiError(`Sprite ${spriteName} not found`, 404, "not_found");
    }
    record.checkpoints.push(id);
  }

  async getCheckpoint(spriteName: string, id: string): Promise<void> {
    if (!this.sprites.get(spriteName)?.checkpoints.includes(id)) {
      throw new FlySpritesApiError(`Checkpoint ${id} not found`, 404, "checkpoint_not_found");
    }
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
    if (!source.checkpoints.includes(checkpointId)) {
      throw new FlySpritesApiError(`Checkpoint ${checkpointId} not found`, 404, "not_found");
    }
    if (this.sprites.has(newSpriteName)) {
      throw new FlySpritesApiError(`Sprite ${newSpriteName} already exists`, 409, "already_exists");
    }
    const record: MockSpriteRecord = {
      name: newSpriteName,
      config: source.config ? { ...source.config } : undefined,
      labels: [...source.labels],
      status: "running",
      checkpoints: [],
      files: new Map([...source.files.entries()].map(([k, v]) => [k, Buffer.from(v)])),
      dirs: new Set(source.dirs),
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
    if (record.status === "deleting" || record.status === "error") {
      throw new FlySpritesApiError(`Sprite ${spriteName} is ${record.status}`, 500);
    }
    const target = posix.resolve("/", path);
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
      if (!record || record.status === "deleting" || record.status === "error") {
        // Real `@fly/sprites` emits 'error' multiple times on a failed WebSocket handshake.
        emitter.emit("error", new Error("WebSocket error: Unexpected server response: 404"));
        emitter.emit("error", new Error("WebSocket closed before open: code=1006 reason=none"));
        return;
      }
      open = true;
      emitter.emit("spawn");
    }, 5);

    let script = args[1] ?? "";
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
      let input = await stdinReady;
      if (script.startsWith("IFS= read") && input) {
        const end = input.indexOf(0);
        if (end < 0) return 1;
        script = Buffer.from(input.subarray(0, end)).toString("utf8");
        input = input.subarray(end + 1);
      }
      if (!record || record.status === "deleting") return 1;
      try {
        if (script === "true") return 0;
        if (script === "false") return 1;
        if (script === 'mkdir -p -- "$1"') {
          addDir(record, posix.resolve("/", scriptArgs[0] ?? "/"));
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
  return { name: record.name, status: record.status };
}

function addDir(record: MockSpriteRecord, dir: string): void {
  for (let cur = dir; !record.dirs.has(cur); cur = posix.dirname(cur)) {
    record.dirs.add(cur);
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
    expect(() => toNetworkPolicy({ kind: "ipv4", address: "10.0.0.1" })).toThrow(/hosts/);
  });

  it("prepares goldens with smoke check, redoes half-made goldens, keys them by resources, and prunes explicitly", async () => {
    const client = new MockSpritesClient();
    const prefix = "flow-staging-";
    const backend = createFlySpritesSandboxBackend({ client, namePrefix: prefix });
    const v1 = { image: "ghcr.io/haowjy/meridian-writer-distro:1.0.0", cpu: 2, memoryMiB: 2048 };
    const v2 = { ...v1, image: "ghcr.io/haowjy/meridian-writer-distro:2.0.0" };
    const v3 = { ...v1, image: "ghcr.io/haowjy/meridian-writer-distro:3.0.0" };
    const g1 = goldenSpriteName(v1, prefix);

    // Boot check reports not ready before prepareImage.
    expect(await backend.checkImage(v1)).toMatchObject({ ready: false, goldenName: g1 });

    // Smoke failure deletes the golden and throws.
    await expect(
      prepareImage({ client, namePrefix: prefix, ...v1, smokeCommand: "false" }),
    ).rejects.toThrow(/Smoke command failed/);
    expect(client.sprites.has(g1)).toBe(false);

    // Half-made golden (exists without its checkpoint) is deleted and redone.
    await client.createSprite(g1, { imageUrl: v1.image, cpus: 2, ramGiB: 2 });
    const prep1 = await prepareImage({
      client,
      namePrefix: prefix,
      ...v1,
      labels: { app: "meridian-flow", env: "staging" },
      smokeCommand: "true",
    });
    expect(prep1).toEqual({ goldenName: g1, created: true });
    expect(client.sprites.get(g1)?.labels).toEqual(["app:meridian-flow", "env:staging"]);

    // Idempotent second call does nothing.
    expect(await prepareImage({ client, namePrefix: prefix, ...v1 })).toEqual({
      goldenName: g1,
      created: false,
    });

    // Other resources are another golden, so neither check nor create finds one for them.
    expect(await backend.checkImage(v1)).toEqual({ ready: true, goldenName: g1 });
    expect(goldenSpriteName({ ...v1, cpu: 4 }, prefix)).not.toBe(g1);
    expect(await backend.checkImage({ ...v1, cpu: 4 })).toMatchObject({ ready: false });
    const spec = { network: { kind: "internet" as const } };
    await expect(backend.create({ name: "writer", ...v1, cpu: 4, ...spec })).rejects.toThrow(
      /prepareImage/,
    );

    const box = await backend.create({
      name: "writer--with__very_long_name_that_exceeds_sixty_four_bytes_easily_1234567890",
      ...v1,
      ...spec,
      workdir: "/workspace",
    });
    expect(box.id.startsWith(`${prefix}s-`)).toBe(true);
    expect(Buffer.byteLength(box.id, "utf8")).toBeLessThanOrEqual(64);
    expect(box.id).not.toContain("--");
    expect(client.sprites.get(box.id)?.networkPolicy).toBeUndefined();

    // Preparing v2 and v3 never prunes existing goldens.
    const prep2 = await prepareImage({ client, namePrefix: prefix, ...v2 });
    const prep3 = await prepareImage({ client, namePrefix: prefix, ...v3 });
    expect(client.sprites.has(g1)).toBe(true);
    expect(client.sprites.has(prep2.goldenName)).toBe(true);
    expect(client.sprites.has(prep3.goldenName)).toBe(true);

    // Explicit prune keeps goldens named by string or {image, cpu, memoryMiB} and leaves non-goldens/other prefixes alone.
    await client.createSprite(`${prefix}g-000000000000`, {});
    const deletingRec = client.sprites.get(`${prefix}g-000000000000`);
    if (deletingRec) deletingRec.status = "deleting";
    await client.createSprite("flow-staging-2-g-abcdef123456", {});

    const pruned = await pruneGoldens({
      client,
      namePrefix: prefix,
      keep: [prep3.goldenName, v2],
    });
    expect(pruned).toEqual({ pruned: [g1] });
    expect(client.sprites.has(g1)).toBe(false);
    expect(client.sprites.has(prep2.goldenName)).toBe(true);
    expect(client.sprites.has(prep3.goldenName)).toBe(true);
    expect(client.sprites.has(box.id)).toBe(true);
    expect(client.sprites.has("flow-staging-2-g-abcdef123456")).toBe(true);

    await box.destroy();
  });

  it("times out exec when the WebSocket never opens, failing with SandboxEndedError only if the Sprite is gone", async () => {
    const client = new MockSpritesClient();
    const prefix = "flow-timeout-";
    const key = { image: TEST_IMAGE, cpu: 1, memoryMiB: 512 };
    await prepareImage({ client, namePrefix: prefix, ...key });

    const backend = createFlySpritesSandboxBackend({ client, namePrefix: prefix });
    const box = await backend.create({
      name: "box",
      ...key,
      network: { kind: "internet" },
    });

    let closedCount = 0;
    const origSpawn = client.spawn.bind(client);
    let hangSpawn = true;
    client.spawn = (...args) => {
      if (!hangSpawn) return origSpawn(...args);
      const emitter = new EventEmitter();
      const cmd: FlySpriteCommandLike = {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        wait: () => new Promise<number>(() => {}),
        kill() {},
        close() {
          closedCount += 1;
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
    };

    vi.useFakeTimers();
    try {
      // Live Sprite: readFile, listDirectory, exec, and create's directory setup fail with a plain error.
      const readP = box.readFile("/a.txt", { maxBytes: 100 });
      const readAssert = expect(readP).rejects.toThrow(/timed out connecting to Sprite/);
      await vi.advanceTimersByTimeAsync(15_000);
      await readAssert;
      await expect(readP).rejects.not.toBeInstanceOf(SandboxEndedError);

      const listP = box.listDirectory("/", { limit: 10 });
      const listAssert = expect(listP).rejects.toThrow(/timed out connecting to Sprite/);
      await vi.advanceTimersByTimeAsync(15_000);
      await listAssert;

      const execP = (async () => {
        for await (const _chunk of box.exec({ command: "echo hi", timeoutSeconds: 60 })) {
          // drain
        }
      })();
      const execAssert = expect(execP).rejects.toThrow(/timed out connecting to Sprite/);
      await vi.advanceTimersByTimeAsync(15_000);
      await execAssert;

      const createP = backend.create({
        name: "dir-hang",
        ...key,
        workdir: "/workspace",
        network: { kind: "internet" },
      });
      const createAssert = expect(createP).rejects.toThrow(/timed out connecting to Sprite/);
      await vi.advanceTimersByTimeAsync(15_000);
      await createAssert;
      expect(closedCount).toBe(4);

      // Gone Sprite: fails with SandboxEndedError.
      await client.deleteSprite(box.id);
      const goneP = box.readFile("/a.txt", { maxBytes: 100 });
      const goneAssert = expect(goneP).rejects.toBeInstanceOf(SandboxEndedError);
      await vi.advanceTimersByTimeAsync(15_000);
      await goneAssert;
    } finally {
      hangSpawn = false;
      vi.useRealTimers();
    }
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

    // A live handle whose Sprite entered `error` status reports ended and raises SandboxEndedError
    // so callers can invalidate and retry on a fresh Sprite.
    await prepareImage({ client, namePrefix: prefix, image: TEST_IMAGE, cpu: 1, memoryMiB: 512 });
    const box = await backend.create({
      name: "errored",
      image: TEST_IMAGE,
      cpu: 1,
      memoryMiB: 512,
      network: { kind: "internet" },
    });
    const boxRec = client.sprites.get(box.id);
    if (boxRec) boxRec.status = "error";
    expect(await box.exitCode()).toBe(137);
    await expect(box.writeFile("/x.txt", new Uint8Array([1]))).rejects.toBeInstanceOf(
      SandboxEndedError,
    );
    await expect(
      (async () => {
        for await (const _chunk of box.exec({ command: "echo hi", timeoutSeconds: 10 })) {
          // drain
        }
      })(),
    ).rejects.toBeInstanceOf(SandboxEndedError);
  });

  it("validates backend options (token/client and namePrefix)", () => {
    expect(() => createFlySpritesSandboxBackend({})).toThrow(/token.*client/i);
    const client = new MockSpritesClient();
    expect(() => createFlySpritesSandboxBackend({ client, namePrefix: "flow--staging-" })).toThrow(
      /namePrefix/,
    );
    expect(() =>
      createFlySpritesSandboxBackend({ client, namePrefix: `${"a".repeat(50)}-` }),
    ).toThrow(/namePrefix/);
  });
});
