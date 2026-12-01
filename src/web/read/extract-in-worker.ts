import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { abortable } from "../chain.js";
import type { ExtractedPage, ExtractRequest } from "./extract.js";

const workerUrl = new URL("./extract-worker.js", import.meta.url);
const workerBuilt = existsSync(workerUrl);
const MAX_SYNC_CHARS = 128 * 1024;

export async function extractInWorker(
  request: ExtractRequest,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ExtractedPage | undefined> {
  signal?.throwIfAborted();
  if (!workerBuilt) {
    if (request.html.length > MAX_SYNC_CHARS) return;
    const { extractHtml } = await import("./extract.js");
    signal?.throwIfAborted();
    return extractHtml(request);
  }

  let worker: Worker;
  try {
    worker = new Worker(workerUrl, {
      workerData: request,
      // Do not inherit loaders, watch mode or debugging flags from the host process.
      execArgv: [],
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ERR_WORKER_INIT_FAILED")) {
      throw cause;
    }
    if (request.html.length > MAX_SYNC_CHARS) return;
    const { extractHtml } = await import("./extract.js");
    signal?.throwIfAborted();
    return extractHtml(request);
  }

  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  try {
    const result = new Promise<ExtractedPage | undefined>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => resolve(undefined));
    });
    return await abortable(() => result, deadline);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    await worker.terminate();
  }
}
