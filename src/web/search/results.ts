import { z } from "zod";
import type { SearchRequest, SearchResult } from "../index.js";

const minutes = { day: 1440, week: 10080, month: 43200, year: 525600 } as const;

export function recencyMinutes(recency: NonNullable<SearchRequest["recency"]>): number {
  return minutes[recency];
}

export function recencyDate(recency: NonNullable<SearchRequest["recency"]>): string {
  return new Date(Date.now() - recencyMinutes(recency) * 60_000).toISOString();
}

const string = z.string().nullish();
export const result = z.object({
  title: string,
  url: z.string(),
});

export function decodeResults<Schema extends z.ZodType>(
  schema: Schema,
  map: (item: z.output<Schema>) => SearchResult,
): (json: unknown) => SearchResult[] {
  const payload = z.object({ results: z.array(schema) });
  return (json) => payload.parse(json).results.map(map);
}

export const snippetResult = result.extend({
  snippet: string,
  date: string,
  author: string,
  site_name: string,
});

export function mapSnippetResult(item: z.output<typeof snippetResult>): SearchResult {
  return {
    title: item.title ?? item.url,
    url: item.url,
    snippet: item.snippet ?? "",
    published: item.date ?? undefined,
    authors: item.author == null ? undefined : [item.author],
    siteName: item.site_name ?? undefined,
  };
}

export const snippetResults = decodeResults(snippetResult, mapSnippetResult);
