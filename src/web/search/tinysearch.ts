import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { recencyMinutes, snippetResults } from "./results.js";

export function createTinySearchProvider(options: ProviderHttpOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.search.tinyfish.ai", {
    "X-API-Key": options.apiKey,
  });
  return {
    id: "tinysearch",
    async search({ query, site, recency, count }, signal) {
      const url = client.url("/");
      url.searchParams.set("query", query);
      if (site) url.searchParams.set("include_domains", site);
      if (recency) url.searchParams.set("recency_minutes", String(recencyMinutes(recency)));
      const results = await client.json(url, snippetResults, signal);
      return results.slice(0, count);
    },
  };
}
