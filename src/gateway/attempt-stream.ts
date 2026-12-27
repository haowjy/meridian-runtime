/**
 * Per-attempt stream driver: runs one provider adapter with retry/backoff and
 * per-attempt timeouts. Isolated from gateway composition (routing,
 * settlement) so the retry/deadline contract has one testable home.
 *
 * Timeout policy:
 * - Stall timeout aborts only when the stream makes no progress; every event
 *   re-arms it, so a slow-but-streaming model is never killed.
 * - Absolute ceiling bounds the pathological streaming-forever case.
 *
 * Retry gate: retry only before committed output (visible text or a tool call)
 * has reached the caller. Reasoning-only attempts are retryable, which is what
 * makes `maxAttempts` real for reasoning-first providers. An attempt given up for a
 * retry reports its output and usage in `attempt.discarded`, since the provider may
 * have charged for it.
 */
import {
  createModelAttemptSignal,
  DEFAULT_ATTEMPT_CEILING_MS,
  DEFAULT_ATTEMPT_STALL_MS,
  type ModelAttemptTimeouts,
  modelAttemptTimeoutEvent,
} from "./deadline.js";
import {
  type GatewayConfig,
  type GenerateRequest,
  type GenerateResult,
  type ModelInfo,
  resolveCall,
  type StreamEvent,
} from "./domain/index.js";
import {
  hasBillableTokenUsage,
  hasPartialOutput,
  withMissingUsageMetering,
} from "./domain/metering.js";
import type { ProviderAdapter } from "./ports/provider-adapter.js";
import { isCommittedOutputEvent, isFirstTokenEvent } from "./stream-events.js";

const MAX_BUFFERED_BYTES = 1_048_576;

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

interface ArrivingEvent {
  event: StreamEvent;
  arrivedAt: number;
  estimatedBytes: number;
  arrivedBeforeBackpressure: boolean;
}

/**
 * Eagerly collected provider events are bounded so persistence lag cannot
 * retain an unbounded stream. One oversized event is allowed through an empty
 * buffer so a large provider chunk can always make progress.
 */
class EventBuffer {
  private readonly events: ArrivingEvent[] = [];
  private bytes = 0;
  private closed = false;
  private failure: unknown;
  private reader:
    | {
        resolve: (result: IteratorResult<ArrivingEvent>) => void;
        reject: (error: unknown) => void;
      }
    | undefined;
  private spaceAvailable: (() => void) | undefined;

  async push(event: ArrivingEvent, onBackpressure: () => void): Promise<boolean> {
    let waiting = false;
    while (
      !this.closed &&
      this.events.length > 0 &&
      this.bytes + event.estimatedBytes > MAX_BUFFERED_BYTES
    ) {
      if (!waiting) {
        waiting = true;
        onBackpressure();
      }
      await new Promise<void>((resolve) => {
        this.spaceAvailable = resolve;
      });
    }
    if (this.closed) return false;

    if (this.reader) {
      const reader = this.reader;
      this.reader = undefined;
      reader.resolve({ done: false, value: event });
    } else {
      this.events.push(event);
      this.bytes += event.estimatedBytes;
    }
    return true;
  }

  next(): Promise<IteratorResult<ArrivingEvent>> {
    const event = this.events.shift();
    if (event) {
      this.bytes -= event.estimatedBytes;
      this.spaceAvailable?.();
      this.spaceAvailable = undefined;
      return Promise.resolve({ done: false, value: event });
    }
    if (this.closed) {
      return this.failure === undefined
        ? Promise.resolve({ done: true, value: undefined })
        : Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      this.reader = { resolve, reject };
    });
  }

  finish(error?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    this.spaceAvailable?.();
    this.spaceAvailable = undefined;
    if (this.events.length === 0 && this.reader) {
      const reader = this.reader;
      this.reader = undefined;
      if (error === undefined) reader.resolve({ done: true, value: undefined });
      else reader.reject(error);
    }
  }
}

function estimatedEventBytes(event: StreamEvent): number {
  switch (event.type) {
    case "text.delta":
    case "reasoning.delta":
      return 64 + event.text.length * 2;
    case "tool_call.delta":
      return 64 + (event.id.length + event.name.length + event.argumentsDelta.length) * 2;
    case "start":
      return 64 + (event.provider.length + event.model.length) * 2;
    case "usage":
      return 128;
    case "error":
    case "attempt.discarded":
      return 128 + estimatedUnknownBytes(event.result);
    case "end":
      return (
        256 +
        estimatedUnknownBytes(event.result.content) +
        estimatedUnknownBytes(event.result.toolCalls)
      );
  }
}

function estimatedUnknownBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : serialized.length * 2;
  } catch {
    // An unmeasurable provider payload is treated as oversized and admitted
    // only when the queue is empty, rather than escaping the queue's budget.
    return MAX_BUFFERED_BYTES + 1;
  }
}

function elapsedMs(startedAt: number, endedAt: number): number {
  return Math.max(0, Math.round(endedAt - startedAt));
}

/** A timeout carries the adapter's partial result when it holds output or provider usage. */
function withPartialResult(timeout: ErrorEvent, result: GenerateResult | undefined): ErrorEvent {
  if (!result || !hasPartialOutput(result)) return timeout;
  return { ...timeout, result: { ...result, finishReason: "error" } };
}

/** Gateway-level timeout policy. */
export interface ModelAttemptTimeoutOverrides {
  attemptStallMs?: number;
  attemptCeilingMs?: number;
}

/** The effective timeouts for an attempt: gateway policy, then the process default. */
export function resolveAttemptTimeouts(
  gateway: ModelAttemptTimeoutOverrides,
): ModelAttemptTimeouts {
  return {
    stallMs: gateway.attemptStallMs ?? DEFAULT_ATTEMPT_STALL_MS,
    ceilingMs: gateway.attemptCeilingMs ?? DEFAULT_ATTEMPT_CEILING_MS,
  };
}

/** Abort-aware sleep for backoff between retry attempts: resolves early on abort. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function* streamWithRetry(
  adapter: ProviderAdapter,
  request: GenerateRequest,
  model: ModelInfo,
  reasoningLevels: GatewayConfig["reasoningLevels"],
  retry: GatewayConfig["retry"],
  timeouts: ModelAttemptTimeouts,
  options: { now?: () => number } = {},
): AsyncGenerator<StreamEvent> {
  const now = options.now ?? (() => performance.now());
  const maxAttempts = retry?.maxAttempts ?? 1;
  let delay = retry?.initialDelayMs ?? 500;
  const maxDelay = retry?.maxDelayMs ?? 10_000;
  const call = resolveCall(request, model, reasoningLevels);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // A stop that landed before this attempt started made no call, so it leaves no response.
    if (request.signal?.aborted) return;
    let failure: { event: ErrorEvent; arrival?: ArrivingEvent } | undefined;
    let emittedCommittedOutput = false;
    const attemptSignal = createModelAttemptSignal(request.signal, timeouts);
    const startedAt = now();
    const requestStartedAt = new Date().toISOString();
    const iterator = adapter
      .stream({ ...request, signal: attemptSignal.signal }, model, call, {
        onProgress: () => {
          if (!attemptSignal.signal.aborted) attemptSignal.notifyProgress();
        },
      })
      [Symbol.asyncIterator]();
    const buffer = new EventBuffer();
    let backpressured = false;
    let firstTokenAt: number | undefined;
    let firstTokenArrivedBeforeBackpressure = false;

    const pump = async () => {
      try {
        while (true) {
          const next = await iterator.next();
          if (next.done) {
            buffer.finish();
            return;
          }
          if (!attemptSignal.signal.aborted) attemptSignal.notifyProgress();
          const event = next.value;
          // The provider has finished: a timer firing now would discard a complete result.
          if ((event.type === "end" || event.type === "error") && !attemptSignal.signal.aborted) {
            attemptSignal.cleanup();
          }
          const arrivedAt = now();
          const arrivedBeforeBackpressure = !backpressured;
          if (firstTokenAt === undefined && isFirstTokenEvent(event)) {
            firstTokenAt = arrivedAt;
            firstTokenArrivedBeforeBackpressure = arrivedBeforeBackpressure;
          }
          const accepted = await buffer.push(
            {
              event,
              arrivedAt,
              estimatedBytes: estimatedEventBytes(event),
              arrivedBeforeBackpressure,
            },
            () => {
              backpressured = true;
            },
          );
          if (!accepted) return;
        }
      } catch (error) {
        buffer.finish(error);
      }
    };
    void pump();

    const timeTerminalEvent = (arrival: ArrivingEvent): StreamEvent => {
      if (arrival.event.type !== "end" && arrival.event.type !== "error") return arrival.event;
      const terminal = arrival.event.result;
      if (!terminal) return arrival.event;
      // A stopped call's finish reason is the adapter's default, not what happened. Any terminal
      // result without provider usage (a stop or stall before the final usage chunk, or a provider
      // that never sends one) is unmetered, not free: mark it so every adapter's result is settled.
      let result = terminal;
      if (arrival.event.type === "end" && request.signal?.aborted) {
        result = { ...result, finishReason: null };
      }
      if (!hasBillableTokenUsage(result.usage)) {
        result = withMissingUsageMetering(result);
      }
      return {
        ...arrival.event,
        result: {
          ...result,
          timing: {
            requestStartedAt,
            latencyMs: arrival.arrivedBeforeBackpressure
              ? elapsedMs(startedAt, arrival.arrivedAt)
              : null,
            timeToFirstTokenMs:
              firstTokenAt === undefined || !firstTokenArrivedBeforeBackpressure
                ? null
                : elapsedMs(startedAt, firstTokenAt),
            generationMs:
              firstTokenAt === undefined || backpressured
                ? null
                : elapsedMs(firstTokenAt, arrival.arrivedAt),
          },
        },
      };
    };
    try {
      // Every production adapter runs in `streamProvider`, which ends at once after an abort with
      // what accumulated, so a timeout is read here as an `end` (or error) like any other event.
      while (true) {
        const next = await buffer.next();
        if (next.done) {
          const timeout = modelAttemptTimeoutEvent(attemptSignal.signal);
          if (timeout) failure = { event: timeout };
          break;
        }
        if (!attemptSignal.signal.aborted) attemptSignal.notifyProgress();
        const { event } = next.value;
        if (event.type === "end" || event.type === "error") {
          // A timer abort makes the adapter end with what accumulated: that is the timeout, not
          // success, but its partial result is real output and usage the caller keeps and bills.
          const timeout = modelAttemptTimeoutEvent(attemptSignal.signal);
          if (timeout) {
            failure = { event: withPartialResult(timeout, event.result), arrival: next.value };
            break;
          }
          if (event.type === "end") {
            yield timeTerminalEvent(next.value);
            return;
          }
          failure = { event, arrival: next.value };
          break;
        }
        emittedCommittedOutput ||= isCommittedOutputEvent(event);
        yield event;
      }
    } catch (error) {
      failure = {
        event: modelAttemptTimeoutEvent(attemptSignal.signal) ?? {
          type: "error",
          code: "provider_error",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        },
      };
    } finally {
      buffer.finish();
      // Aborting first releases an SDK stream hung on a pending next(), which return() would queue behind.
      attemptSignal.abort();
      attemptSignal.cleanup();
      // A stuck next() can prevent return() from ever settling. Observe teardown
      // rejection without letting provider cleanup hold the run or retry hostage.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
    }

    if (!failure) return;
    const terminal = timeTerminalEvent(
      failure.arrival
        ? { ...failure.arrival, event: failure.event }
        : {
            event: failure.event,
            arrivedAt: now(),
            arrivedBeforeBackpressure: !backpressured,
            estimatedBytes: 0,
          },
    );
    if (failure.event.retryable && !emittedCommittedOutput && attempt < maxAttempts) {
      // Before the wait: a stop during it ends the stream with no further event.
      if (terminal.type === "error" && terminal.result) {
        yield { type: "attempt.discarded", result: terminal.result };
      }
      // Exponential backoff: wait before retrying, respecting parent abort.
      await sleep(
        Math.min(Math.max(delay, failure.event.retryAfterMs ?? 0), 60_000),
        request.signal,
      );
      delay = Math.min(delay * 2, maxDelay);
      continue;
    }
    yield terminal;
    return;
  }
}
