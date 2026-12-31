/**
 * OpenAI-compatible (Chat Completions) provider adapter: implements the
 * provider-adapter port over any OpenAI-Chat-Completions-shaped endpoint
 * (gemini, mock, self-hosted). Owns the chat-completions streaming wiring. The
 * shared stream envelope is `../provider-stream.ts`.
 *
 * Its accumulator takes no `longCacheWrites`: this wire reports no cache writes.
 */
import OpenAI from "openai";
import type { ProviderConfig } from "../../domain/index.js";
import type { ProviderAdapter } from "../../ports/provider-adapter.js";
import { bearerClientOptions, clientForRequest } from "../credentials.js";
import {
  OPENAI_ENV_OPTOUT,
  providerClientOptions,
  providerFetch,
  withBodyProgress,
} from "../provider-http-error.js";
import { streamProvider } from "../provider-stream.js";
import { toOpenAIChatCompletionParams } from "./request-map.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromOpenAIChunk,
} from "./stream-collect.js";

export function createOpenAICompatibleAdapter(config: ProviderConfig): ProviderAdapter {
  const ownAuth = bearerClientOptions(config.auth, providerFetch);
  const own = new OpenAI({
    ...providerClientOptions(config, "https://api.openai.com/v1"),
    ...OPENAI_ENV_OPTOUT,
    ...ownAuth,
  });
  const clientFor = clientForRequest(
    config,
    { client: own, fetch: ownAuth.fetch },
    (credential) => {
      const opts = bearerClientOptions(credential, providerFetch);
      return { client: own.withOptions(opts), fetch: opts.fetch };
    },
  );
  const providerId = config.id;

  return {
    stream(request, model, call, options) {
      const acc = createStreamAccumulator(
        model.id,
        providerId,
        config.reasoningDetails && (model.providerModelId ?? model.id),
        config.reportsCostUsd,
      );
      const { client, fetch: baseFetch } = clientFor(request);
      const attemptClient = options?.onProgress
        ? client.withOptions({ fetch: withBodyProgress(baseFetch, options.onProgress) })
        : client;
      return streamProvider({
        start: { type: "start", model: model.id, provider: providerId },
        signal: request.signal,
        open: async () => {
          const { data, response } = await attemptClient.chat.completions
            .create(
              {
                ...toOpenAIChatCompletionParams(request, model, call, {
                  continuousUsageStats: config.continuousUsageStats,
                  promptCacheKeyField: config.promptCacheKeyField,
                  reasoningDetails: config.reasoningDetails,
                }),
                stream: true,
              },
              { signal: request.signal },
            )
            .withResponse();
          // OpenRouter names the generation before any chunk, so a call stopped before its first
          // chunk can still be looked up.
          acc.providerResponseId ??= response.headers.get("x-generation-id") ?? undefined;
          return data;
        },
        events: (chunk) => eventsFromOpenAIChunk(chunk, acc),
        result: () => buildGenerateResult(acc),
      });
    },
  };
}
