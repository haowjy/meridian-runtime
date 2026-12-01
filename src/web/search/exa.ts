import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { decodeResults, recencyDate, result } from "./results.js";

const exaResults = decodeResults(
  result.extend({
    highlights: z.array(z.string()).nullish(),
    text: z.string().nullish(),
    publishedDate: z.string().nullish(),
  }),
  (item) => ({
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.highlights?.join("\n\n") || item.text || "",
    published: item.publishedDate ?? undefined,
    author: item.author ?? undefined,
  }),
);

export function createExaSearchProvider(options: ProviderHttpOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.exa.ai", {
    "x-api-key": options.apiKey,
  });
  return {
    id: "exa",
    search({ query, site, recency, count }, signal) {
      return client.json(client.url("/search"), exaResults, signal, {
        query,
        numResults: count,
        type: "auto",
        includeDomains: site ? [site] : undefined,
        startPublishedDate: recency ? recencyDate(recency) : undefined,
        contents: { highlights: true },
      });
    },
  };
}
