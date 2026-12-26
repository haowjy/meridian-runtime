import { CooldownTracker, runFallbackChain } from "../chain.js";
import type { ChainOptions, FetchFallbackProvider, WebReader } from "../index.js";
import { isPublicHost } from "../public-transport.js";
import { TEXT_LIMIT } from "./body.js";
import { allowedAddress, createDirectReader, type DirectReaderOptions } from "./direct.js";
import { extractInWorker } from "./extract-in-worker.js";
import { markdownAddresses, parseUrl } from "./markdown.js";

export {
  createExaContentsProvider,
  createParallelExtractProvider,
  createTinyFetchProvider,
  type FetchProviderOptions,
} from "./fallbacks.js";
export { extractMarkdownLinks } from "./markdown.js";

export interface WebReaderOptions extends ChainOptions, DirectReaderOptions {
  fallbacks?: readonly FetchFallbackProvider[];
}

export function createWebReader(opts: WebReaderOptions = {}): WebReader {
  const direct = createDirectReader(opts, opts.now ?? Date.now);
  const cooldowns = new CooldownTracker(opts.now);
  const fallbacks = opts.fallbacks ?? [];
  const extractTimeout = opts.extractionTimeoutMs ?? 3_000;

  return {
    async read(address, options = {}, signal) {
      const first = await direct(address, options, signal);
      if (signal?.aborted)
        return { kind: "aborted", finalUrl: first.finalUrl, attempts: first.attempts };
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
          const url = parseUrl(result.finalUrl);
          if (!url || !allowedAddress(url) || !isPublicHost(url.hostname)) {
            return "unreachable" as const;
          }
          url.hash = "";
          const finalUrl = url.href;
          if ("html" in result) {
            if (Buffer.byteLength(result.html) > TEXT_LIMIT) return "too_large" as const;
            const page = await extractInWorker(
              { html: result.html, finalUrl, view: options.view },
              extractTimeout,
              signal,
            );
            return typeof page === "string"
              ? page
              : { ...page, title: result.title ?? page.title, finalUrl };
          }
          if (Buffer.byteLength(result.markdown) > TEXT_LIMIT) return "too_large" as const;
          if (!result.markdown.trim()) return "no_text" as const;
          return {
            markdown: result.markdown,
            title: result.title,
            finalUrl,
            ...markdownAddresses(result.markdown, finalUrl),
          };
        },
        {
          ...opts,
          cooldowns,
          signal,
          pageFailure: (value) => (typeof value === "string" ? value : undefined),
        },
      );

      const { attempts } = outcome;
      if (signal?.aborted || attempts.at(-1)?.errorKind === "aborted") {
        return { kind: "aborted", finalUrl: first.finalUrl, attempts };
      }
      if (outcome.kind === "found" && typeof outcome.value !== "string") {
        return {
          kind: "page",
          ...outcome.value,
          readAs: "rendered",
          provider: outcome.provider,
          attempts,
        };
      }
      return { ...first, attempts };
    },
  };
}
