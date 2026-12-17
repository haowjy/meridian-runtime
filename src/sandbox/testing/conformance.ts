import { afterEach, describe, expect, it } from "vitest";
import {
  type ExecChunk,
  type Sandbox,
  type SandboxBackend,
  SandboxEndedError,
  type SandboxSpec,
} from "../index.js";

/** The suite's cases, by the id a backend names to declare one it cannot meet. */
export type SandboxCase =
  | "output"
  | "stdin"
  | "timeout"
  | "abort"
  | "early-stop"
  | "files"
  | "list-directory"
  | "read-only-write-file"
  | "read-only-command"
  | "network-none"
  | "list"
  | "destroy"
  | "destroy-no-wait"
  | "destroy-signal"
  | "forgotten"
  | "status-error"
  | "gone";

export interface SandboxConformanceOptions {
  /** What the backend needs in every spec (an `image`, say). */
  spec?: Partial<SandboxSpec>;
  /** Cases the backend cannot meet, each with the reason; the suite skips and prints them. */
  unsupported?: Partial<Record<SandboxCase, string>>;
  /**
   * Removes `box` at the provider behind its handle's back, used by the `"gone"` case.
   */
  removeExternally?: (box: Sandbox) => Promise<void>;
  /**
   * Causes status queries (`exitCode`) for `box` to hit a transient backend error while `fn` runs,
   * used by the `"status-error"` case.
   */
  failStatus?: (box: Sandbox, fn: () => Promise<void>) => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const text = new TextDecoder();

async function collect(chunks: AsyncIterable<ExecChunk>): Promise<ExecChunk[]> {
  const out: ExecChunk[] = [];
  for await (const chunk of chunks) out.push(chunk);
  return out;
}

function output(chunks: ExecChunk[], type: "stdout" | "stderr"): string {
  return chunks.map((chunk) => (chunk.type === type ? chunk.data : "")).join("");
}

async function eventually(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`not true within ${ms} ms`);
    await sleep(100);
  }
}

/** Written two seconds in by a child the command started, unless the child was killed first. */
const LATE_CHILD = "(sleep 2; echo late > late.txt)";

/**
 * One case per promise of the sandbox port in the design. Every `SandboxBackend` passes it,
 * declaring with a reason the cases it cannot meet. Commands use a small part of bash (`;`, `&`,
 * `( ... )`, `echo` and `cat` with `>&2` or `> file`, `sleep`, `exit`), the part `fakeShell` runs,
 * and reach files by paths relative to the spec's `workdir`, `/work`.
 */
export function describeSandboxBackend(
  name: string,
  create: () => SandboxBackend,
  options: SandboxConformanceOptions = {},
): void {
  describe(`SandboxBackend conformance: ${name}`, () => {
    const runLabel = crypto.randomUUID();
    const made: Sandbox[] = [];
    const sandbox = async (overrides: Partial<SandboxSpec> = {}, backend = create()) => {
      const spec: SandboxSpec = {
        name: "conformance",
        image: "",
        cpu: 1,
        memoryMiB: 512,
        network: { kind: "none" },
        mounts: [
          { path: "/work/inputs", access: "read-only" },
          { path: "/work/outputs", access: "read-write" },
        ],
        workdir: "/work",
        ...options.spec,
        ...overrides,
        labels: { conformance: runLabel, ...overrides.labels },
      };
      const created = await backend.create(spec);
      made.push(created);
      return created;
    };
    const lateChildWasKilled = async (box: Sandbox, started: number) => {
      await sleep(Math.max(0, started + 3_000 - Date.now()));
      expect(await box.readFile("/work/late.txt", { maxBytes: 100 })).toEqual({
        ok: false,
        reason: "missing",
      });
    };
    const check = (id: SandboxCase, title: string, run: () => Promise<void>) => {
      const reason = options.unsupported?.[id];
      if (reason === undefined) return it(title, run, 30_000);
      console.info(`${name}: skipping "${title}": ${reason}`);
      it.skip(`${title} (unsupported: ${reason})`, run);
    };

    afterEach(async () => {
      await Promise.all(made.splice(0).map((box) => box.destroy().catch(() => {})));
    });

    describe("commands", () => {
      check("output", "streams output in order, then one exit chunk last", async () => {
        const box = await sandbox();
        const chunks = await collect(
          box.exec({
            command: "echo one; echo two >&2; echo three; echo four > note.txt; exit 3",
            timeoutSeconds: 30,
          }),
        );
        expect(chunks.at(-1)).toEqual({ type: "exit", code: 3 });
        expect(chunks.filter((chunk) => chunk.type === "exit")).toHaveLength(1);
        expect(output(chunks, "stdout")).toBe("one\nthree\n");
        expect(output(chunks, "stderr")).toBe("two\n");
        const note = await box.readFile("/work/note.txt", { maxBytes: 100 });
        expect(note.ok && text.decode(note.bytes)).toBe("four\n");

        await collect(box.exec({ command: `${LATE_CHILD} & echo started`, timeoutSeconds: 30 }));
        await eventually(async () => (await box.readFile("/work/late.txt", { maxBytes: 100 })).ok);
      });

      check("stdin", "delivers stdin intact and ignores unread stdin on early exit", async () => {
        const box = await sandbox();
        // Well past OS pipe buffers and per-variable env limits (~560 KB UTF-8).
        const large = `${"aé😀".repeat(80_000)}\n`;
        const echoed = await collect(
          box.exec({ command: "cat", stdin: large, timeoutSeconds: 30 }),
        );
        expect(echoed.at(-1)).toEqual({ type: "exit", code: 0 });
        expect(output(echoed, "stdout")).toBe(large);

        const bytes = Uint8Array.from({ length: 1024 }, (_, i) => i % 256);
        const written = await collect(
          box.exec({ command: "cat > from-stdin.bin", stdin: bytes, timeoutSeconds: 30 }),
        );
        expect(written.at(-1)).toEqual({ type: "exit", code: 0 });
        expect(await box.readFile("/work/from-stdin.bin", { maxBytes: 1024 })).toEqual({
          ok: true,
          bytes,
        });

        const ignored = await collect(
          box.exec({ command: "echo done", stdin: large, timeoutSeconds: 30 }),
        );
        expect(ignored.at(-1)).toEqual({ type: "exit", code: 0 });
        expect(output(ignored, "stdout")).toBe("done\n");
      });

      check("timeout", "exits 124 on its timeout and kills the command's children", async () => {
        const box = await sandbox();
        const started = Date.now();
        const chunks = await collect(
          box.exec({ command: `${LATE_CHILD} & sleep 30`, timeoutSeconds: 1 }),
        );
        expect(chunks.at(-1)).toEqual({ type: "exit", code: 124 });
        expect(Date.now() - started).toBeLessThan(10_000);
        await lateChildWasKilled(box, started);
      });

      check("abort", "exits 143 on the signal and kills the command's children", async () => {
        const box = await sandbox();
        const controller = new AbortController();
        const started = Date.now();
        setTimeout(() => controller.abort(), 500);
        const chunks = await collect(
          box.exec({ command: `${LATE_CHILD} & sleep 30`, timeoutSeconds: 30 }, controller.signal),
        );
        expect(chunks.at(-1)).toEqual({ type: "exit", code: 143 });
        expect(Date.now() - started).toBeLessThan(10_000);
        await lateChildWasKilled(box, started);
      });

      check("early-stop", "leaves nothing running when the reader stops early", async () => {
        const box = await sandbox();
        const started = Date.now();
        for await (const chunk of box.exec({
          command: `echo ready; ${LATE_CHILD} & sleep 30`,
          timeoutSeconds: 30,
        })) {
          expect(chunk).toEqual({ type: "stdout", data: "ready\n" });
          break;
        }
        expect(Date.now() - started).toBeLessThan(10_000);
        await lateChildWasKilled(box, started);
      });

      check("network-none", "reaches nothing with network none, DNS included", async () => {
        const box = await sandbox({ network: { kind: "none" } });
        for (const target of ["/dev/tcp/1.1.1.1/53", "/dev/tcp/example.com/80"]) {
          const chunks = await collect(
            box.exec({ command: `exec 3<>${target}`, timeoutSeconds: 15 }),
          );
          expect(chunks.at(-1)).not.toEqual({ type: "exit", code: 0 });
        }
      });
    });

    describe("files", () => {
      check(
        "files",
        "reads back the bytes written, and answers missing and too_large",
        async () => {
          const box = await sandbox();
          const bytes = Uint8Array.from({ length: 1024 }, (_, i) => i % 256);
          await box.writeFile("/work/outputs/deep/er/data.bin", bytes);
          expect(await box.readFile("/work/outputs/deep/er/data.bin", { maxBytes: 1024 })).toEqual({
            ok: true,
            bytes,
          });
          expect(await box.readFile("/work/outputs/deep/er/data.bin", { maxBytes: 1023 })).toEqual({
            ok: false,
            reason: "too_large",
          });
          expect(await box.readFile("/work/outputs/absent.bin", { maxBytes: 1024 })).toEqual({
            ok: false,
            reason: "missing",
          });
        },
      );

      check("list-directory", "lists the first limit entries of a directory", async () => {
        const box = await sandbox();
        const one = new Uint8Array([1]);
        for (const file of ["a.txt", "b.txt", "c.txt", "sub/d.txt"]) {
          await box.writeFile(`/work/outputs/list/${file}`, one);
        }
        const all = await box.listDirectory("/work/outputs/list", { limit: 10 });
        expect(all.ok && all.more).toBe(false);
        expect(all.ok && [...all.entries].sort((a, b) => (a.name < b.name ? -1 : 1))).toEqual([
          { name: "a.txt", kind: "file" },
          { name: "b.txt", kind: "file" },
          { name: "c.txt", kind: "file" },
          { name: "sub", kind: "directory" },
        ]);
        const some = await box.listDirectory("/work/outputs/list", { limit: 2 });
        expect(some.ok && some.more).toBe(true);
        expect(some.ok && some.entries).toHaveLength(2);
        expect(await box.listDirectory("/work/outputs/absent", { limit: 10 })).toEqual({
          ok: false,
          reason: "missing",
        });
      });

      check("read-only-write-file", "refuses writeFile into a read-only mount", async () => {
        const box = await sandbox();
        await expect(box.writeFile("/work/inputs/x.txt", new Uint8Array([1]))).rejects.toThrow();
        expect(await box.readFile("/work/inputs/x.txt", { maxBytes: 10 })).toEqual({
          ok: false,
          reason: "missing",
        });
      });

      check("read-only-command", "fails a command's write into a read-only mount", async () => {
        const box = await sandbox();
        const chunks = await collect(
          box.exec({ command: "echo x > inputs/x.txt", timeoutSeconds: 30 }),
        );
        expect(chunks.at(-1)).not.toEqual({ type: "exit", code: 0 });
        expect(await box.readFile("/work/inputs/x.txt", { maxBytes: 10 })).toEqual({
          ok: false,
          reason: "missing",
        });
      });
    });

    describe("lifecycle", () => {
      const ids = async (backend: SandboxBackend, labels: Record<string, string>) => {
        const found: string[] = [];
        for await (const ref of backend.list(labels)) found.push(ref.id);
        return found;
      };

      check("list", "lists by every given label, and everything for {}", async () => {
        const backend = create();
        const a = await sandbox({ labels: { which: "a" } }, backend);
        const b = await sandbox({ labels: { which: "b" } }, backend);
        expect(a.labels).toEqual({ conformance: runLabel, which: "a" });
        expect(await ids(backend, { conformance: runLabel, which: "a" })).toEqual([a.id]);
        expect(await ids(backend, {})).toEqual(expect.arrayContaining([a.id, b.id]));
      });

      check("destroy", "destroy() returns once ended, and ends what was running", async () => {
        const backend = create();
        const box = await sandbox({}, backend);
        expect(await box.exitCode()).toBeNull();
        const reader = box.exec({ command: "echo ready; sleep 30", timeoutSeconds: 60 });
        const iterator = reader[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({ type: "stdout", data: "ready\n" });
        const rest = (async () => {
          const chunks: ExecChunk[] = [];
          for (;;) {
            const next = await iterator.next();
            if (next.done) return chunks;
            chunks.push(next.value);
          }
        })();

        await box.destroy();
        expect(await box.exitCode()).toEqual(expect.any(Number));
        expect((await rest.catch(() => [])).filter((c) => c.type !== "exit")).toEqual([]);
        expect(await ids(backend, {})).not.toContain(box.id);
        await expect(collect(box.exec({ command: "echo x", timeoutSeconds: 5 }))).rejects.toThrow(
          SandboxEndedError,
        );
        await expect(box.writeFile("/work/x", new Uint8Array())).rejects.toThrow(SandboxEndedError);
        await expect(box.readFile("/work/x", { maxBytes: 1 })).rejects.toThrow(SandboxEndedError);
        await expect(box.listDirectory("/work", { limit: 1 })).rejects.toThrow(SandboxEndedError);
      });

      check(
        "destroy-no-wait",
        "destroy({ wait: false }) returns, and the sandbox ends",
        async () => {
          const box = await sandbox();
          await box.destroy({ wait: false });
          await eventually(async () => (await box.exitCode()) !== null);
        },
      );

      check("destroy-signal", "a signal stops destroy's wait, not the ending", async () => {
        const box = await sandbox();
        await box.destroy({ signal: AbortSignal.abort() }).catch(() => {});
        await eventually(async () => (await box.exitCode()) !== null);
      });

      check("forgotten", "exitCode() of a sandbox the backend forgot is a number", async () => {
        const backend = create();
        const box = await sandbox({ labels: { which: "forgotten" } }, backend);
        const refs = [];
        for await (const ref of backend.list({})) {
          if (ref.id === box.id) refs.push(ref);
        }
        expect(refs.map((ref) => ref.id)).toEqual([box.id]);
        await box.destroy();
        expect(await ids(backend, {})).not.toContain(box.id);
        expect(await refs[0]?.exitCode()).toEqual(expect.any(Number));
      });

      check(
        "status-error",
        "exitCode() returns null on a transient status error rather than reporting ended",
        async () => {
          if (!options.failStatus) {
            throw new Error('Pass options.failStatus or mark "status-error" unsupported');
          }
          const box = await sandbox();
          await options.failStatus(box, async () => {
            expect(await box.exitCode()).toBeNull();
          });
          const chunks = await collect(box.exec({ command: "echo ok", timeoutSeconds: 15 }));
          expect(chunks.at(-1)).toEqual({ type: "exit", code: 0 });
        },
      );

      check(
        "gone",
        "raises SandboxEndedError when the provider no longer has the sandbox",
        async () => {
          if (!options.removeExternally) {
            throw new Error('Pass options.removeExternally or mark "gone" unsupported');
          }
          const box = await sandbox();
          await options.removeExternally(box);
          expect(await box.exitCode()).toEqual(expect.any(Number));
          await expect(
            collect(box.exec({ command: "echo x", timeoutSeconds: 10 })),
          ).rejects.toThrow(SandboxEndedError);
          await expect(box.writeFile("/work/x", new Uint8Array([1]))).rejects.toThrow(
            SandboxEndedError,
          );
          await expect(box.readFile("/work/x", { maxBytes: 10 })).rejects.toThrow(
            SandboxEndedError,
          );
          await expect(box.listDirectory("/work", { limit: 10 })).rejects.toThrow(
            SandboxEndedError,
          );
        },
      );
    });
  });
}
