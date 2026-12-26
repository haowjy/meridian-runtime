import { CooldownTracker, runFallbackChain } from "../chain.js";
import type { ChainOptions, SearchOutcome, SearchProvider, SearchRequest } from "../index.js";

export {
  createProviderClient,
  type ProviderClient,
  type ProviderHttpOptions as SearchProviderOptions,
} from "../provider-http.js";
export { createDeepSeekSearchProvider } from "./deepseek.js";
export { createExaSearchProvider, type ExaSearchProviderOptions } from "./exa.js";
export { createParallelSearchProvider } from "./parallel.js";
export { createTinySearchProvider, type TinySearchProviderOptions } from "./tinysearch.js";

export function createSearchChain(providers: readonly SearchProvider[], opts: ChainOptions = {}) {
  const cooldowns = new CooldownTracker(opts.now);
  return {
    async search(request: SearchRequest, signal?: AbortSignal): Promise<SearchOutcome> {
      const outcome = await runFallbackChain(
        providers,
        (provider, signal) => provider.search(request, signal),
        {
          ...opts,
          cooldowns,
          signal,
        },
      );
      if (outcome.kind !== "found") return { kind: "unavailable", message: outcome.message };
      const { kind, value: results, provider } = outcome;
      return { kind, results, provider };
    },
  };
}
