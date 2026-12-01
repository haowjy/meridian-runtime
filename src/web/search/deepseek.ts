import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { recencyDate, snippetResults } from "./results.js";

export function createDeepSeekSearchProvider(options: ProviderHttpOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.deepseek.com", {
    Authorization: `Bearer ${options.apiKey}`,
  });
  return {
    id: "deepseek",
    search({ query, site, recency, count }, signal) {
      const terms = [query];
      if (site) terms.push(`site:${site}`);
      if (recency) terms.push(`after:${recencyDate(recency).slice(0, 10)}`);
      return client.json(client.url("/v1/tools/search"), snippetResults, signal, {
        query: terms.join(" "),
        count,
      });
    },
  };
}
