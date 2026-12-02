import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import { decodeResults, recencyDate, recencyMinutes, result } from "./results.js";

export interface TinySearchProviderOptions extends ProviderHttpOptions {
  /**
   * `"research_paper"` searches TinyFish's paper index. That mode takes no date filter finer
   * than a publication year, so `recency` becomes "published in or after the cutoff's year".
   */
  domainType?: "web" | "research_paper";
}

const tinyFishResults = decodeResults(
  result.extend({
    snippet: z.string().nullish(),
    date: z.string().nullish(),
    site_name: z.string().nullish(),
    authors: z.array(z.string()).nullish(),
    venue: z.string().nullish(),
    year: z.number().nullish(),
    cited_by_count: z.number().nullish(),
    pdf_url: z.string().nullish(),
  }),
  (item) => ({
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.snippet ?? "",
    published: item.date ?? (item.year == null ? undefined : String(item.year)),
    siteName: item.site_name ?? undefined,
    authors: item.authors ?? undefined,
    venue: item.venue ?? undefined,
    citations: item.cited_by_count ?? undefined,
    pdfUrl: item.pdf_url ?? undefined,
  }),
);

export function createTinySearchProvider(options: TinySearchProviderOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.search.tinyfish.ai", {
    "X-API-Key": options.apiKey,
  });
  const domainType = options.domainType ?? "web";
  return {
    id: "tinysearch",
    async search({ query, site, recency, count }, signal) {
      const url = client.url("/");
      url.searchParams.set("query", query);
      if (site) url.searchParams.set("include_domains", site);
      url.searchParams.set("domain_type", domainType);
      if (recency) {
        if (domainType === "research_paper") {
          url.searchParams.set("pub_year_min", recencyDate(recency).slice(0, 4));
        } else {
          url.searchParams.set("recency_minutes", String(recencyMinutes(recency)));
        }
      }
      const results = await client.json(url, tinyFishResults, signal);
      return results.slice(0, count);
    },
  };
}
