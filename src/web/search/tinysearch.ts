import { z } from "zod";
import type { SearchProvider } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";
import {
  decodeResults,
  mapSnippetResult,
  recencyDate,
  recencyMinutes,
  snippetResult,
  snippetResults,
} from "./results.js";

export interface TinySearchProviderOptions extends ProviderHttpOptions {
  /**
   * `"research_paper"` searches TinyFish's paper index. That mode takes no date filter finer
   * than a publication year, so `recency` becomes "published in or after the cutoff's year".
   */
  domainType?: "web" | "research_paper";
}

const paperResults = decodeResults(
  snippetResult.extend({
    authors: z.array(z.string()).nullish(),
    venue: z.string().nullish(),
    year: z.number().nullish(),
    cited_by_count: z.number().nullish(),
    pdf_url: z.string().nullish(),
  }),
  (item) => {
    const result = mapSnippetResult(item);
    return {
      ...result,
      authors: item.authors ?? result.authors,
      venue: item.venue ?? undefined,
      published: item.year == null ? result.published : String(item.year),
      citations: item.cited_by_count ?? undefined,
      pdfUrl: item.pdf_url ?? undefined,
    };
  },
);

export function createTinySearchProvider(options: TinySearchProviderOptions): SearchProvider {
  const client = createProviderClient(options, "https://api.search.tinyfish.ai", {
    "X-API-Key": options.apiKey,
  });
  const papers = options.domainType === "research_paper";
  return {
    id: "tinysearch",
    async search({ query, site, recency, count }, signal) {
      const url = client.url("/");
      url.searchParams.set("query", query);
      if (site) url.searchParams.set("include_domains", site);
      if (papers) {
        url.searchParams.set("domain_type", "research_paper");
        if (recency) url.searchParams.set("pub_year_min", recencyDate(recency).slice(0, 4));
      } else if (recency) {
        url.searchParams.set("recency_minutes", String(recencyMinutes(recency)));
      }
      const results = await client.json(url, papers ? paperResults : snippetResults, signal);
      return results.slice(0, count);
    },
  };
}
