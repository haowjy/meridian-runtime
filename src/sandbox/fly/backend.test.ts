import { EventEmitter } from "node:events";
import { posix } from "node:path";
import { PassThrough } from "node:stream";
import {
  APIError,
  type CreateSpriteOptions,
  type Dirent,
  FilesystemError,
  type NetworkPolicy,
  type SpawnOptions,
  type Stats,
} from "@fly/sprites";
import { describe, expect, it } from "vitest";
import type { SandboxSpec } from "../index.js";
import { describeSandboxBackend, type FakeSandbox, fakeShell } from "../testing/index.js";
import {
  createFlySpritesSandboxBackend,
  type FlySpriteCommandLike,
  type FlySpriteFilesystemLike,
  type FlySpriteLike,
  type FlySpritesClientLike,
  toNetworkPolicy,
} from "./index.js";

interface MockSpriteRecord {
  name: string;
  labels: string[];
  status: string;
  networkPolicy?: NetworkPolicy;
  files: Map<string, Buffer>;
  dirs: Set<string>;
  modes: Map<string, number>;
}

class MockSpritesClient implements FlySpritesClientLike {
  readonly sprites = new Map<string, MockSpriteRecord>();
  readonly deleted: string[] = [];
  readonly created: string[] = [];

  async createSprite(name: string, options?: CreateSpriteOptions): Promise<FlySpriteLike> {
    if (this.sprites.has(name)) {
      throw new APIError(`Sprite ${name} already exists`, { statusCode: 409 });
    }
    const record: MockSpriteRecord = {
      name,
      labels: [...(options?.labels ?? [])],
      status: "running",
      files: new Map(),
      dirs: new Set(["/"]),
      modes: new Map(),
    };
    this.sprites.set(name, record);
    this.created.push(name);
    return this.wrap(record);
  }

  async getSprite(name: string): Promise<FlySpriteLike> {
    const record = this.sprites.get(name);
    if (!record) {
      throw new APIError(`Sprite ${name} not found`, { statusCode: 404 });
    }
    return this.wrap(record);
  }

  async listAllSprites(prefix?: string): Promise<FlySpriteLike[]> {
    const out: FlySpriteLike[] = [];
    for (const record of this.sprites.values()) {
      if (prefix && !record.name.startsWith(prefix)) continue;
      out.push(this.wrap(record));
    }
    return out;
  }

  async deleteSprite(name: string): Promise<void> {
    if (!this.sprites.has(name)) {
      throw new APIError(`Sprite ${name} not found`, { statusCode: 404 });
    }
    this.sprites.delete(name);
    this.deleted.push(name);
  }

  sprite(name: string): FlySpriteLike {
    const record = this.sprites.get(name);
    if (!record) {
      throw new APIError(`Sprite ${name} not found`, { statusCode: 404 });
    }
    return this.wrap(record);
  }

  private wrap(record: MockSpriteRecord): FlySpriteLike {
    const client = this;
    const resolvePath = (workingDir: string, p: string) =>
      p.startsWith("/") ? posix.resolve("/", p) : posix.resolve("/", workingDir, p);

    const addDir = (dir: string) => {
      for (let cur = dir; !record.dirs.has(cur); cur = posix.dirname(cur)) {
        record.dirs.add(cur);
      }
    };

    const isReadOnly = (target: string): boolean => {
      let cur = target;
      for (;;) {
        const mode = record.modes.get(cur);
        if (mode !== undefined && (mode & 0o200) === 0) return true;
        const parent = posix.dirname(cur);
        if (parent === cur) return false;
        cur = parent;
      }
    };

    const makeFs = (workingDir = "/"): FlySpriteFilesystemLike => ({
      async mkdir(p) {
        addDir(resolvePath(workingDir, p));
      },
      async chmod(p, mode) {
        record.modes.set(resolvePath(workingDir, p), mode);
      },
      async writeFile(p, data) {
        const target = resolvePath(workingDir, p);
        if (isReadOnly(target)) {
          throw new FilesystemError(
            `EACCES: permission denied, open '${target}'`,
            "EACCES",
            target,
          );
        }
        addDir(posix.dirname(target));
        const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
        record.files.set(target, buf);
      },
      async stat(p): Promise<Stats> {
        const target = resolvePath(workingDir, p);
        const now = new Date();
        const file = record.files.get(target);
        if (file) {
          return {
            size: file.byteLength,
            mode: record.modes.get(target) ?? 0o644,
            mtime: now,
            atime: now,
            birthtime: now,
            isDirectory: () => false,
            isFile: () => true,
            isSymbolicLink: () => false,
          };
        }
        if (record.dirs.has(target)) {
          return {
            size: 0,
            mode: record.modes.get(target) ?? 0o755,
            mtime: now,
            atime: now,
            birthtime: now,
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
          };
        }
        throw new FilesystemError(
          `ENOENT: no such file or directory, stat '${target}'`,
          "ENOENT",
          target,
        );
      },
      async readFile(p): Promise<Buffer> {
        const target = resolvePath(workingDir, p);
        const file = record.files.get(target);
        if (!file) {
          throw new FilesystemError(
            `ENOENT: no such file or directory, open '${target}'`,
            "ENOENT",
            target,
          );
        }
        return Buffer.from(file);
      },
      async readdir(p): Promise<Dirent[]> {
        const dir = resolvePath(workingDir, p);
        if (!record.dirs.has(dir)) {
          throw new FilesystemError(`ENOENT: no such directory, scandir '${dir}'`, "ENOENT", dir);
        }
        const entries: Dirent[] = [];
        for (const child of record.dirs) {
          if (child !== dir && posix.dirname(child) === dir) {
            entries.push({
              name: posix.basename(child),
              parentPath: dir,
              isDirectory: () => true,
              isFile: () => false,
              isSymbolicLink: () => false,
            });
          }
        }
        for (const child of record.files.keys()) {
          if (posix.dirname(child) === dir) {
            entries.push({
              name: posix.basename(child),
              parentPath: dir,
              isDirectory: () => false,
              isFile: () => true,
              isSymbolicLink: () => false,
            });
          }
        }
        return entries;
      },
    });

    const spriteObj: FlySpriteLike = {
      name: record.name,
      get status() {
        return record.status;
      },
      get labels() {
        return record.labels;
      },
      async updateNetworkPolicy(policy: NetworkPolicy) {
        record.networkPolicy = policy;
      },
      filesystem(workingDir = "/") {
        return makeFs(workingDir);
      },
      async delete() {
        record.status = "destroyed";
        client.sprites.delete(record.name);
        client.deleted.push(record.name);
      },
      spawn(
        _command: string,
        args: string[] = [],
        options: SpawnOptions = {},
      ): FlySpriteCommandLike {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const emitter = new EventEmitter();
        const killed = new AbortController();
        let open = false;
        setTimeout(() => {
          open = true;
          emitter.emit("spawn");
        }, 5);
        const shellCmd = args[1] ?? "";
        const cwd = options.cwd ?? "/";
        const fs = makeFs("/");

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
          // Like the SDK: input or EOF sent before the socket opens ('spawn') is an error or lost.
          stdin.on("data", (chunk: Buffer | string) => {
            if (!open) emitter.emit("error", new Error("WebSocket not open"));
            else chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
          });
          stdin.once("end", () => {
            if (open) finish();
          });
          killed.signal.addEventListener("abort", finish, { once: true });
        });

        const fakeBox = {
          spec: { workdir: cwd } as SandboxSpec,
          async writeFile(p: string, bytes: Uint8Array) {
            await fs.writeFile(p, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          },
        } as unknown as FakeSandbox;

        const exitPromise = (async () => {
          const input = await stdinReady;
          try {
            const code = await fakeShell(
              { command: shellCmd, timeoutSeconds: 60, stdin: input },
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
            return code;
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
          once(event: string, listener: (error: Error) => void) {
            emitter.once(event, listener);
            return cmd;
          },
        };
        return cmd;
      },
    };
    return spriteObj;
  }
}

describe("fly sprites sandbox backend", () => {
  const sharedClient = new MockSpritesClient();

  describeSandboxBackend("fly sprites (mock client)", () =>
    createFlySpritesSandboxBackend({ client: sharedClient }),
  );

  it("maps SandboxNetwork to Fly network policy rules", () => {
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

  it("applies network policy on create and supports persistent mode (deleteOnDestroy: false, reuseExisting: true)", async () => {
    const client = new MockSpritesClient();
    const backend = createFlySpritesSandboxBackend({
      client,
      namePrefix: "writer-",
      deleteOnDestroy: false,
      reuseExisting: true,
    });
    const spec: SandboxSpec = {
      name: "alice",
      labels: { role: "writer" },
      image: "",
      cpu: 2,
      memoryMiB: 1024,
      network: { kind: "hosts", hosts: ["api.anthropic.com"] },
      mounts: [],
      workdir: "/work",
      lifetimeSeconds: 600,
    };

    const first = await backend.create(spec);
    expect(first.id).toBe("writer-alice");
    expect(client.sprites.get("writer-alice")?.networkPolicy).toEqual({
      rules: [
        { domain: "api.anthropic.com", action: "allow" },
        { domain: "*", action: "deny" },
      ],
    });

    await first.writeFile("/work/draft.md", new TextEncoder().encode("chapter 1"));
    await first.destroy();
    // Persistent mode: destroy() does NOT delete the Sprite on Fly.
    expect(client.deleted).toEqual([]);
    expect(client.sprites.has("writer-alice")).toBe(true);

    // Re-attaching reuses the existing Sprite and its files.
    const second = await backend.create(spec);
    expect(second.id).toBe("writer-alice");
    expect(client.created).toEqual(["writer-alice"]);
    const read = await second.readFile("/work/draft.md", { maxBytes: 100 });
    expect(read.ok && new TextDecoder().decode(read.bytes)).toBe("chapter 1");

    // Explicit permanent deletion removes the Sprite.
    await backend.deletePersistent("writer-alice");
    expect(client.deleted).toEqual(["writer-alice"]);
    expect(client.sprites.has("writer-alice")).toBe(false);
  });

  it("requires either token or client", () => {
    expect(() => createFlySpritesSandboxBackend({})).toThrow(/token.*client/i);
  });
});
