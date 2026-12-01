import type { FetchFallbackProvider, SearchProvider, WebReader } from "./index.js";

export function createFakeSearchProvider(
  search: SearchProvider["search"] = async () => [],
  id = "fake-search",
): SearchProvider {
  return { id, search };
}

export function createFakeFetchFallback(
  fetchPage: FetchFallbackProvider["fetchPage"] = async () => ({ kind: "no_text" }),
  id = "fake-fetch",
): FetchFallbackProvider {
  return { id, fetchPage };
}

export function createFakeWebReader(
  read: WebReader["read"] = async (finalUrl) => ({ kind: "no_text", finalUrl, attempts: [] }),
): WebReader {
  return { read };
}
