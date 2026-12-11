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
 * makes `maxAttempts` real for reasoning-first providers.
 */
import {
  createModelAttemptSignal,
  DEFAULT_ATTEMPT_CEILING_MS,
  DEFAULT_ATTEMPT_STALL_MS,
  getModelAttemptTimeout,
  type ModelAttemptTimeouts,
  modelAttemptTimeoutEvent,
} from "./deadline.js";
import {
  type ContentPart,
  type GatewayConfig,
  type GenerateRequest,
  type GenerateResult,
  type ModelInfo,
  resolveCall,
  type StreamEvent,
  type ToolCall,
} from "./domain/index.js";
import { hasBillableTokenUsage, withMissingUsageMetering } from "./domain/metering.js";
import { parseToolCallArguments } from "./helpers/parse-tool-arguments.js";
import type { ProviderAdapter } from "./ports/provider-adapter.js";
import type { Usage } from "./shapes/index.js";
import { isCommittedOutputEvent, isFirstTokenEvent } from "./stream-events.js";

const MAX_BUFFERED_BYTES = 1_048_576;
/** Grace window after a terminal timeout for an adapter's immediate `end` event (streamProvider yields on the next microtask). */
const TIMEOUT_DRAIN_MS = 50;
const DRAIN_TIMED_OUT = Symbol("drain_timed_out");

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

function hasPartialResult(result: GenerateResult): boolean {
  return result.content.length > 0 || hasBillableTokenUsage(result.usage);
}

/**
 * Fallback accumulator for custom/scripted adapters that return or hang on timeout without
 * yielding an `end` event. Real `streamProvider` adapters always yield `end` on abort and win
 * over this fallback so provider metadata (signatures, block ordering, `outputUsageIncomplete`)
 * stays intact.
 */
function createFallbackAccumulator(defaultModel: string, defaultProvider: string) {
  let model = defaultModel;
  let provider = defaultProvider;
  const content: ContentPart[] = [];
  const toolCalls = new Map<string, { id: string; name: string; arguments: string }>();
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };

  return {
    record(event: StreamEvent): void {
      switch (event.type) {
        case "start":
          model = event.model;
          provider = event.provider;
          return;
        case "text.delta":
        case "reasoning.delta": {
          if (!event.text) return;
          const kind = event.type === "text.delta" ? "text" : "reasoning";
          const last = content.at(-1);
          if (last?.type === kind) last.text += event.text;
          else content.push({ type: kind, text: event.text });
          return;
        }
        case "tool_call.delta": {
          const entry = toolCalls.get(event.id) ?? {
            id: event.id,
            name: event.name,
            arguments: "",
          };
          if (event.name) entry.name = event.name;
          entry.arguments += event.argumentsDelta;
          toolCalls.set(event.id, entry);
          return;
        }
        case "usage":
          usage = event.usage;
          return;
      }
    },
    build(): GenerateResult {
      const parts: ContentPart[] = [...content];
      const calls: ToolCall[] = [];
      for (const entry of toolCalls.values()) {
        const parsed = parseToolCallArguments(entry.arguments);
        const input = parsed.ok ? parsed.arguments : {};
        const parseError = parsed.ok ? undefined : { raw: parsed.raw, message: parsed.message };
        parts.push({
          type: "tool_use",
          toolCallId: entry.id,
          toolName: entry.name,
          input,
          ...(parseError ? { inputParseError: parseError } : {}),
        });
        calls.push({
          id: entry.id,
          name: entry.name,
          arguments: input,
          ...(parseError ? { argumentsParseError: parseError } : {}),
        });
      }
      return {
        content: parts,
        toolCalls: calls,
        finishReason: "error",
        usage,
        model,
        provider,
      };
    },
  };
}

/**
 * After a terminal timeout, let a cooperating adapter (e.g. `streamProvider`) emit its immediate
 * `end` with the full accumulated result, bounded so a hung adapter cannot block teardown.
 */
async function drainTimeoutResult(
  buffer: EventBuffer,
  fallback: ReturnType<typeof createFallbackAccumulator>,
  timeoutMs: number,
): Promise<{ result: GenerateResult; arrival: ArrivingEvent } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof DRAIN_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(DRAIN_TIMED_OUT), timeoutMs);
  });
  try {
    while (true) {
      const next = await Promise.race([buffer.next(), deadline]);
      if (next === DRAIN_TIMED_OUT || next.done) return undefined;
      const { event } = next.value;
      if (event.type === "end") return { result: event.result, arrival: next.value };
      if (event.type === "error" && event.result)
        return { result: event.result, arrival: next.value };
      fallback.record(event);
    }
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
    let sawError: StreamEvent | undefined;
    let emittedCommittedOutput = false;
    const fallback = createFallbackAccumulator(model.id, model.provider);
    const attemptSignal = createModelAttemptSignal(request.signal, timeouts);
    const startedAt = now();
    const requestStartedAt = new Date().toISOString();
    const iterator = adapter
      .stream({ ...request, signal: attemptSignal.signal }, model, call)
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

    // A timeout ends the attempt at once with its error; a caller's stop ends in the adapter's `end`.
    let timedOut!: (error: unknown) => void;
    const stopped = new Promise<{ kind: "timeout"; error: unknown }>((resolve) => {
      timedOut = (error) => resolve({ kind: "timeout", error });
    });
    const onAbort = () => {
      const timeout = getModelAttemptTimeout(attemptSignal.signal);
      if (timeout) timedOut(timeout);
    };
    attemptSignal.signal.addEventListener("abort", onAbort, { once: true });
    const read = async (): Promise<IteratorResult<ArrivingEvent>> => {
      const next = await Promise.race([stopped, buffer.next()]);
      if ("kind" in next) throw next.error;
      return next;
    };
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
    const attachPartial = (
      base: Extract<StreamEvent, { type: "error" }>,
      candidate: GenerateResult | undefined,
    ): Extract<StreamEvent, { type: "error" }> => {
      const resolved = candidate ?? fallback.build();
      if (!emittedCommittedOutput && !hasPartialResult(resolved)) return base;
      return { ...base, result: { ...resolved, finishReason: "error" } };
    };
    try {
      while (true) {
        const next = await read();
        if (next.done) break;
        if (!attemptSignal.signal.aborted) attemptSignal.notifyProgress();
        const { event } = next.value;
        // If the attempt was killed by a timer, surface that timeout event (retryable) instead of
        // whatever the SDK emitted — including an `end` that `streamProvider` yielded on abort.
        if (event.type === "error") {
          const base = modelAttemptTimeoutEvent(attemptSignal.signal) ?? event;
          sawError = attachPartial(base, event.result);
          if (emittedCommittedOutput || !sawError.retryable || attempt >= maxAttempts) {
            yield timeTerminalEvent({ ...next.value, event: sawError });
            return;
          }
          break;
        }
        if (event.type === "end") {
          const timeoutEvent = modelAttemptTimeoutEvent(attemptSignal.signal);
          if (timeoutEvent) {
            sawError = attachPartial(timeoutEvent, event.result);
            if (emittedCommittedOutput || attempt >= maxAttempts) {
              yield timeTerminalEvent({ ...next.value, event: sawError });
              return;
            }
            break;
          }
          yield timeTerminalEvent(next.value);
          return;
        }
        emittedCommittedOutput ||= isCommittedOutputEvent(event);
        fallback.record(event);
        yield event;
      }
    } catch (error) {
      const timeoutEvent = modelAttemptTimeoutEvent(attemptSignal.signal);
      if (timeoutEvent) {
        sawError = timeoutEvent;
        if (emittedCommittedOutput || attempt >= maxAttempts) {
          const drained = await drainTimeoutResult(buffer, fallback, TIMEOUT_DRAIN_MS);
          const terminalError = attachPartial(timeoutEvent, drained?.result);
          yield timeTerminalEvent({
            event: terminalError,
            arrivedAt: drained?.arrival.arrivedAt ?? now(),
            arrivedBeforeBackpressure: drained?.arrival.arrivedBeforeBackpressure ?? !backpressured,
            estimatedBytes: 0,
          });
          return;
        }
      } else {
        sawError = attachPartial(
          {
            type: "error",
            code: "provider_error",
            message: error instanceof Error ? error.message : String(error),
            retryable: false,
          },
          undefined,
        );
        yield timeTerminalEvent({
          event: sawError,
          arrivedAt: now(),
          arrivedBeforeBackpressure: !backpressured,
          estimatedBytes: 0,
        });
        return;
      }
    } finally {
      buffer.finish();
      attemptSignal.signal.removeEventListener("abort", onAbort);
      // Aborting first releases an SDK stream hung on a pending next(), which return() would queue behind.
      attemptSignal.abort();
      attemptSignal.cleanup();
      // A stuck next() can prevent return() from ever settling. Observe teardown
      // rejection without letting provider cleanup hold the run or retry hostage.
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => undefined);
    }

    if (sawError?.type === "error") {
      if (sawError.retryable && attempt < maxAttempts) {
        // Exponential backoff: wait before retrying, respecting parent abort.
        await sleep(Math.min(Math.max(delay, sawError.retryAfterMs ?? 0), 60_000), request.signal);
        delay = Math.min(delay * 2, maxDelay);
        continue;
      }
      yield sawError;
      return;
    }
    return;
  }
}
