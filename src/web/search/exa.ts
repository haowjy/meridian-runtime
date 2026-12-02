import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { decodeResults, recencyDate, result } from "./results.js";

export interface ExaSearchProviderOptions extends ProviderHttpOptions {
  type?: "auto" | "lite";
}

const exaResults = decodeResults(
  result.extend({
    author: z.string().nullish(),
    highlights: z.array(z.string()).nullish(),
    text: z.string().nullish(),
    publishedDate: z.string().nullish(),
  }),
  (item) => ({
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.highlights?.join("\n\n") || item.text || "",
    published: item.publishedDate ?? undefined,
    authors: item.author == null ? undefined : [item.author],
  }),
);

export function createExaSearchProvider(options: ExaSearchProviderOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.exa.ai", {
    "x-api-key": options.apiKey,
  });
  return {
    id: "exa",
    search({ query, site, recency, count }, signal) {
      return client.json(client.url("/search"), exaResults, signal, {
        query,
        numResults: count,
        type: options.type ?? "auto",
        includeDomains: site ? [site] : undefined,
        startPublishedDate: recency ? recencyDate(recency) : undefined,
        contents: { highlights: true },
      });
    },
  };
}
