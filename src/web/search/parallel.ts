import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { decodeResults, recencyDate, result } from "./results.js";

const parallelResults = decodeResults(
  result.extend({
    excerpts: z.array(z.string()).nullish(),
    publish_date: z.string().nullish(),
  }),
  (item) => ({
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.excerpts?.join("\n\n") ?? "",
    published: item.publish_date ?? undefined,
  }),
);

export function createParallelSearchProvider(options: ProviderHttpOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.parallel.ai", {
    "x-api-key": options.apiKey,
  });
  return {
    id: "parallel",
    search({ query, site, recency, count }, signal) {
      return client.json(client.url("/v1beta/search"), parallelResults, signal, {
        objective: query,
        search_queries: [query],
        max_results: count,
        source_policy:
          site || recency
            ? {
                include_domains: site ? [site] : undefined,
                after_date: recency ? recencyDate(recency).slice(0, 10) : undefined,
              }
            : undefined,
      });
    },
  };
}
