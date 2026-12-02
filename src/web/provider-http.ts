import { abortable, providerError } from "./chain.js";
import { WebProviderError } from "./index.js";

export interface ProviderHttpOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

function retryAfter(value: string | null): number | undefined {
  if (value === null) return;
  const ms = /^\d+(?:\.\d+)?$/.test(value)
    ? Math.ceil(Number(value) * 1_000)
    : Date.parse(value) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, ms);
}

export function createProviderClient(
  options: ProviderHttpOptions,
  baseUrl: string,
  auth: Record<string, string>,
) {
  const fetch = options.fetch ?? globalThis.fetch;
  const base = new URL(options.baseUrl ?? baseUrl);
  const timeoutMs = options.timeoutMs ?? 15_000;
  return {
    url: (path: string): URL => new URL(path, base),
    async json<T>(
      url: URL,
      decode: (json: unknown) => T,
      signal?: AbortSignal,
      body?: unknown,
    ): Promise<T> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        return await abortable(async () => {
          const headers = new Headers(auth);
          if (body !== undefined) headers.set("content-type", "application/json");
          const response = await fetch(url, {
            method: body === undefined ? "GET" : "POST",
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: "manual",
            signal: deadline,
          });
          const { status } = response;
          const redirect = response.type === "opaqueredirect" || (status >= 300 && status < 400);
          if (redirect || !response.ok) {
            await response.body?.cancel();
            if (redirect) throw new WebProviderError("transient", "Provider returned a redirect");
            const message = `Provider returned HTTP ${status}`;
            if (status === 429) {
              throw new WebProviderError(
                "rate_limited",
                message,
                retryAfter(response.headers.get("retry-after")),
              );
            }
            if (status === 402) throw new WebProviderError("quota_exhausted", message);
            if (status === 401 || status === 403)
              throw new WebProviderError("auth_failed", message);
            throw new WebProviderError(
              status >= 500 || status === 408 ? "transient" : "bad_request",
              message,
            );
          }
          return decode(await response.json());
        }, deadline);
      } catch (cause) {
        if (timeout.aborted && !signal?.aborted) {
          throw new WebProviderError("transient", "Provider request timed out");
        }
        throw providerError(cause, signal);
      }
    },
  };
}
