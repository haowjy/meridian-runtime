import { CooldownTracker, runFallbackChain } from "../chain.js";
import type { ChainOptions, FetchFallbackProvider, WebReader } from "../index.js";
import { isPublicHost } from "../public-transport.js";
import { TEXT_LIMIT } from "./body.js";
import { allowedAddress, createDirectReader, type DirectReaderOptions } from "./direct.js";

export {
  createExaContentsProvider,
  createParallelExtractProvider,
  createTinyFetchProvider,
  type FetchProviderOptions,
} from "./fallbacks.js";

export interface WebReaderOptions extends ChainOptions, DirectReaderOptions {
  fallbacks?: readonly FetchFallbackProvider[];
}

export function createWebReader(opts: WebReaderOptions = {}): WebReader {
  const direct = createDirectReader(opts, opts.now ?? Date.now);
  const cooldowns = new CooldownTracker(opts.now);
  const fallbacks = opts.fallbacks ?? [];

  return {
    async read(address, options = {}, signal) {
      const first = await direct(address, options, signal);
      if (signal?.aborted) return { kind: "aborted", finalUrl: first.finalUrl };
      if (
        !fallbacks.length ||
        (first.kind !== "bot_check" &&
          first.kind !== "no_text" &&
          first.kind !== "rate_limited" &&
          !(first.kind === "refused" && first.reason === "http"))
      ) {
        return first;
      }

      const outcome = await runFallbackChain(
        fallbacks,
        async (provider, signal) => {
          const result = await provider.fetchPage(first.finalUrl, options, signal);
          if (result.kind !== "page") return result.kind;
          const url = URL.parse(result.finalUrl);
          if (!url || !allowedAddress(url) || !isPublicHost(url.hostname)) {
            return "unreachable" as const;
          }
          url.hash = "";
          if (Buffer.byteLength(result.markdown) > TEXT_LIMIT) return "too_large" as const;
          if (!result.markdown.trim()) return "no_text" as const;
          return { markdown: result.markdown, title: result.title, finalUrl: url.href };
        },
        {
          ...opts,
          cooldowns,
          signal,
          pageFailure: (value) => (typeof value === "string" ? value : undefined),
        },
      );

      if (signal?.aborted || outcome.kind === "aborted") {
        return { kind: "aborted", finalUrl: first.finalUrl };
      }
      if (outcome.kind === "found" && typeof outcome.value !== "string") {
        return {
          kind: "page",
          ...outcome.value,
          readAs: "rendered",
          provider: outcome.provider,
        };
      }
      return first;
    },
  };
}
