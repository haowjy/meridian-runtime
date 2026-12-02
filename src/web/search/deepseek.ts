import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { decodeResults, recencyDate, result } from "./results.js";

const deepSeekResults = decodeResults(
  result.extend({
    snippet: z.string().nullish(),
    date: z.string().nullish(),
    author: z.string().nullish(),
    site_name: z.string().nullish(),
  }),
  (item) => ({
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.snippet ?? "",
    published: item.date ?? undefined,
    authors: item.author == null ? undefined : [item.author],
    siteName: item.site_name ?? undefined,
  }),
);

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
      return client.json(client.url("/v1/tools/search"), deepSeekResults, signal, {
        query: terms.join(" "),
        count,
      });
    },
  };
}
