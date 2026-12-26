import { type ChainOptions, type ProviderAttempt, WebProviderError } from "./index.js";

export class CooldownTracker {
  private readonly states = new Map<string, { until: number; failures: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  remaining(provider: string): number {
    const state = this.states.get(provider);
    return state ? Math.max(0, state.until - this.now()) : 0;
  }

  healthy(provider: string): void {
    this.states.delete(provider);
  }

  failed(provider: string, error: WebProviderError): void {
    if (error.kind === "aborted") return;
    const previous = this.states.get(provider);
    const failures = error.kind === "transient" ? (previous?.failures ?? 0) + 1 : 0;
    const cooldown = {
      rate_limited: error.retryAfterMs ?? 60_000,
      quota_exhausted: 900_000,
      auth_failed: 900_000,
      transient: failures >= 3 ? 30_000 : 0,
      bad_request: 0,
    }[error.kind];
    const until = Math.max(previous?.until ?? 0, this.now() + cooldown);
    this.states.set(provider, { until, failures });
  }
}

export type ChainResult<T> =
  | { kind: "found"; value: T; provider: string }
  | { kind: "aborted" | "unavailable"; message: string };

interface RunOptions<T> extends ChainOptions {
  signal?: AbortSignal;
  cooldowns: CooldownTracker;
  pageFailure?: (value: T) => string | undefined;
}

export async function runFallbackChain<T, P extends { readonly id: string }>(
  providers: readonly P[],
  call: (provider: P, signal?: AbortSignal) => Promise<T>,
  options: RunOptions<T>,
): Promise<ChainResult<T>> {
  const { cooldowns, now = Date.now, signal, onAttempt, pageFailure } = options;
  const aborted = { kind: "aborted", message: "Request aborted" } as const;
  if (signal?.aborted) return aborted;

  let soonest: P | undefined;
  let minWait = Infinity;
  const ready = providers.filter((provider) => {
    const wait = cooldowns.remaining(provider.id);
    if (wait < minWait) {
      minWait = wait;
      soonest = provider;
    }
    return wait === 0;
  });
  if (!ready.length && soonest) ready.push(soonest);

  for (const provider of ready) {
    if (signal?.aborted) return aborted;
    const start = now();
    const record = (attempt: Omit<ProviderAttempt, "provider" | "durationMs">) => {
      onAttempt?.({ provider: provider.id, durationMs: now() - start, ...attempt });
    };

    let value: T;
    try {
      value = await abortable(() => call(provider, signal), signal);
    } catch (cause) {
      const error = providerError(cause, signal);
      cooldowns.failed(provider.id, error);
      record({ outcome: "error", errorKind: error.kind, message: error.message });
      if (error.kind === "aborted") return aborted;
      continue;
    }

    cooldowns.healthy(provider.id);
    const failure = pageFailure?.(value);
    if (failure !== undefined) {
      record({ outcome: "page_failure", message: failure });
      continue;
    }
    record({ outcome: "success" });
    return { kind: "found", value, provider: provider.id };
  }

  return {
    kind: "unavailable",
    message: providers.length
      ? "No provider could complete the request"
      : "No providers configured",
  };
}

export function providerError(cause: unknown, signal?: AbortSignal): WebProviderError {
  if (signal?.aborted) {
    return new WebProviderError("aborted", "Request aborted");
  }
  if (cause instanceof WebProviderError) return cause;
  return new WebProviderError(
    "transient",
    cause instanceof Error ? cause.message : "Provider request failed",
  );
}

export async function abortable<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return call();
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    const canceled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    const work = async () => call();
    return await Promise.race([canceled, work()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
