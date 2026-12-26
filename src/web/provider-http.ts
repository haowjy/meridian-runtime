import { abortable, providerError } from "./chain.js";
import { WebProviderError } from "./index.js";

export interface ProviderHttpOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

export function retryAfterMs(value: string | null): number | undefined {
  if (value === null) return;
  const ms = /^\d+(?:\.\d+)?$/.test(value)
    ? Math.ceil(Number(value) * 1_000)
    : Date.parse(value) - Date.now();
  if (Number.isFinite(ms)) return Math.max(0, ms);
}

export interface ProviderClient {
  /**
   * Resolves `path` like `new URL(path, base)`: a path starting with `/` replaces any path in
   * the base URL, so `"/search"` on `https://proxy.example/api/` is `https://proxy.example/search`.
   */
  url(path: string): URL;
  /**
   * Sends a GET, or a JSON POST when `body` is not undefined. `decode` receives the parsed
   * response as `unknown`; validate it before returning the adapter's result.
   * Rejects with `WebProviderError`: `aborted` on caller cancellation, a status-based kind
   * (including `rate_limited` with `Retry-After` when valid), or `transient` for redirects,
   * timeouts, network failures and invalid responses. A `WebProviderError` from `decode`
   * keeps its kind unless the request was canceled or timed out.
   */
  json<T>(url: URL, decode: (json: unknown) => T, signal?: AbortSignal, body?: unknown): Promise<T>;
}

/**
 * Creates a JSON client for a provider API. `options.baseUrl` overrides `baseUrl`.
 * The adapter supplies `auth` headers; use only trusted provider URLs because every request
 * sends those headers. An invalid base URL throws `TypeError`.
 */
export function createProviderClient(
  options: ProviderHttpOptions,
  baseUrl: string,
  auth: Record<string, string>,
): ProviderClient {
  const fetch = options.fetch ?? globalThis.fetch;
  const base = new URL(options.baseUrl ?? baseUrl);
  const timeoutMs = options.timeoutMs ?? 15_000;
  return {
    url: (path) => new URL(path, base),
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
          if (!response.ok) {
            await response.body?.cancel();
            const { status } = response;
            if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
              throw new WebProviderError("transient", "Provider returned a redirect");
            }
            const message = `Provider returned HTTP ${status}`;
            if (status === 429) {
              throw new WebProviderError(
                "rate_limited",
                message,
                retryAfterMs(response.headers.get("retry-after")),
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
