import type { ExecChunk, ExecRequest } from "./index.js";

/** A started command. `kill` ends it and everything it started; `done` then settles. */
export interface Running {
  done: Promise<number>;
  kill(): void;
}

/** Ends a running command with `code` as its exit, and resolves once it has stopped. */
export type StopCommand = (code: number) => Promise<void>;

export const KILLED = 137;

/**
 * The exec rules every backend here shares: output in order and one exit chunk last; a timeout
 * exits 124, the signal 143, and a sandbox ending (`running`'s stops, called by `destroy`) 137;
 * a reader that stops early waits until the command has stopped. `start` runs on the first read,
 * so the error of a sandbox that has ended surfaces while iterating.
 */
export async function* runCommand(
  request: ExecRequest,
  signal: AbortSignal | undefined,
  running: Set<StopCommand>,
  start: (output: (chunk: Extract<ExecChunk, { type: "stdout" | "stderr" }>) => void) => Running,
): AsyncGenerator<ExecChunk> {
  const queue: ExecChunk[] = [];
  let failure: { error: unknown } | undefined;
  let wake = () => {};
  const push = (chunk: ExecChunk) => {
    queue.push(chunk);
    wake();
  };

  const command = start(push);
  let reason: number | undefined;
  let finished = false;
  const stop: StopCommand = (code) => {
    reason ??= code;
    if (!finished) command.kill();
    return settled;
  };
  const onAbort = () => void stop(143);
  const timer = setTimeout(() => void stop(124), timerMs(request.timeoutSeconds));
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    running.delete(stop);
  };
  const settled = command.done.then(
    (code) => {
      finished = true;
      cleanup();
      push({ type: "exit", code: reason ?? code });
    },
    (error: unknown) => {
      finished = true;
      cleanup();
      failure = { error };
      wake();
    },
  );
  running.add(stop);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      const chunk = queue.shift();
      if (chunk) {
        yield chunk;
        if (chunk.type === "exit") return;
      } else if (failure) {
        throw failure.error;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    cleanup();
    await stop(KILLED);
  }
}

/** A delay for `setTimeout`, which fires at once for anything past 2^31 - 1 ms, `Infinity` included. */
export function timerMs(seconds: number): number {
  return Math.min(seconds * 1000, 2 ** 31 - 1);
}

/** Waits for `ending`, unless `signal` fires first; the ending goes on either way. */
export async function untilEnded(ending: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return ending;
  signal.throwIfAborted();
  let onAbort = () => {};
  try {
    await Promise.race([
      ending,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
