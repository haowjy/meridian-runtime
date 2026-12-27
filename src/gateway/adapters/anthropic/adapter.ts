/**
 * Anthropic provider adapter: implements the provider-adapter port by streaming
 * the Anthropic Messages SDK and translating to/from canonical gateway types.
 * Owns the Anthropic-specific wiring; the only place the @anthropic-ai SDK is
 * driven for streaming. The shared stream envelope is `../provider-stream.ts`.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ProviderConfig, ProviderCredential } from "../../domain/index.js";
import type { ProviderAdapter } from "../../ports/provider-adapter.js";
import { appendAnthropicBeta, bearerClientOptions, clientForRequest } from "../credentials.js";
import {
  ANTHROPIC_ENV_OPTOUT,
  type ProviderErrorPatterns,
  providerClientOptions,
  providerFetch,
} from "../provider-http-error.js";
import { streamProvider } from "../provider-stream.js";
import { toAnthropicMessageParams } from "./request-map.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromAnthropicStreamEvent,
} from "./stream-collect.js";

/**
 * Anthropic also reports a filtered request as "blocked". The word must be "blocked",
 * not "block": "invalid content block" is a malformed request, not a filter.
 */
export const ANTHROPIC_ERROR_PATTERNS: Partial<ProviderErrorPatterns> = {
  contentFiltered: /content[\s\S]*(?:filter|blocked)|(?:filter|blocked)[\s\S]*content/,
};

// The SDK's betas option would replace the configured header rather than appending to it.
const anthropicFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  appendAnthropicBeta(headers, "thinking-binding-controls-2026-08-01");
  return providerFetch(input, { ...init, headers });
};

/**
 * A token goes through the shared `bearerFetch` (with Anthropic's OAuth beta header) instead of
 * the SDK's `credentials`, because the SDK's one 401 refresh needs `maxRetries` above 0, which
 * would also retry 5xx and 429 inside a call. `authToken: null` stops the SDK's environment
 * lookup; with a key set, it never reads a profile or federation config from disk.
 */
function authOptions(credential: ProviderCredential | undefined) {
  return { authToken: null, ...bearerClientOptions(credential, anthropicFetch, "anthropic") };
}

/**
 * Wraps an SSE response body in a byte-for-byte passthrough stream that notifies `onProgress`
 * whenever an `event: ping` line arrives. `@anthropic-ai/sdk` silently drops `ping` frames
 * inside `Stream.fromSSEResponse`, so without this hook long silent thinking trips the stall timer.
 */
function withSsePingProgress(baseFetch: typeof fetch, onProgress: () => void): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")
    ) {
      return response;
    }
    const decoder = new TextDecoder();
    let pending = "";
    const checkLine = (raw: string) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "event: ping" || line === "event:ping") onProgress();
    };
    const passthrough = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        pending += decoder.decode(chunk, { stream: true });
        let newline = pending.indexOf("\n");
        while (newline !== -1) {
          checkLine(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          newline = pending.indexOf("\n");
        }
      },
      flush() {
        pending += decoder.decode();
        if (pending.length > 0) checkLine(pending);
      },
    });
    return new Response(response.body.pipeThrough(passthrough), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

export function createAnthropicAdapter(config: ProviderConfig): ProviderAdapter {
  const ownAuth = authOptions(config.auth);
  const own = new Anthropic({
    ...providerClientOptions(config, "https://api.anthropic.com"),
    ...ANTHROPIC_ENV_OPTOUT,
    ...ownAuth,
  });
  const clientFor = clientForRequest(
    config,
    { client: own, fetch: ownAuth.fetch },
    (credential) => {
      const opts = authOptions(credential);
      return { client: own.withOptions(opts), fetch: opts.fetch };
    },
  );
  const providerId = config.id;

  return {
    stream(request, model, call, options) {
      const acc = createStreamAccumulator(model.id, providerId, call.longCacheWrites);
      const { client, fetch: baseFetch } = clientFor(request);
      const attemptClient = options?.onProgress
        ? client.withOptions({ fetch: withSsePingProgress(baseFetch, options.onProgress) })
        : client;
      return streamProvider({
        start: { type: "start", model: model.id, provider: providerId },
        signal: request.signal,
        errorPatterns: ANTHROPIC_ERROR_PATTERNS,
        open: () =>
          attemptClient.beta.messages.create(toAnthropicMessageParams(request, model, call), {
            signal: request.signal,
          }),
        events: (event) => eventsFromAnthropicStreamEvent(event, acc),
        result: () => buildGenerateResult(acc),
      });
    },
  };
}
