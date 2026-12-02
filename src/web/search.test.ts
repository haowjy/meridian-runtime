import { expect, it, vi } from "vitest";
import type { SearchProvider } from "./index.js";
import {
  createDeepSeekSearchProvider,
  createExaSearchProvider,
  createParallelSearchProvider,
  createTinySearchProvider,
} from "./search/index.js";

const row = {
  title: "Story",
  url: "https://example.org/story",
  snippet: "A sample",
  date: "2026-01-01",
  site_name: "example.org",
};
const common = { title: row.title, url: row.url };
const request = { query: "story", site: "example.org", recency: "week", count: 2 } as const;
const date = /^\d{4}-\d{2}-\d{2}$/;
const apiKey = "key";

function mocked(
  json: unknown,
  check: (url: URL, headers: Headers, body: unknown) => void,
): typeof fetch {
  return async (input, init) => {
    check(
      new URL(String(input)),
      new Headers(init?.headers),
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    );
    return Response.json({ results: [json] });
  };
}

it("maps TinySearch query parameters and results", async () => {
  const provider = createTinySearchProvider({
    apiKey,
    fetch: mocked({ ...row, author: "Ada" }, (url, headers, body) => {
      expect(url.origin).toBe("https://api.search.tinyfish.ai");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        query: "story",
        include_domains: "example.org",
        recency_minutes: "10080",
      });
      expect(headers.get("x-api-key")).toBe(apiKey);
      expect(body).toBeUndefined();
    }),
  });
  expect(await provider.search(request)).toEqual([
    {
      ...common,
      snippet: row.snippet,
      published: row.date,
      authors: ["Ada"],
      siteName: row.site_name,
    },
  ]);
});

it("uses the UTC cutoff year and maps TinySearch paper metadata", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-01-08T00:00:00+01:00"));
  try {
    const paper = {
      ...row,
      authors: ["Ada Lovelace", "Mary Somerville"],
      venue: "Journal of Examples",
      year: 2026,
      cited_by_count: 0,
      pdf_url: "https://example.org/story.pdf",
    };
    const provider = createTinySearchProvider({
      apiKey,
      domainType: "research_paper",
      fetch: mocked(paper, (url) => {
        expect(Object.fromEntries(url.searchParams)).toEqual({
          query: "story",
          include_domains: "example.org",
          domain_type: "research_paper",
          pub_year_min: "2025",
        });
      }),
    });
    expect(await provider.search(request)).toMatchObject([
      {
        ...common,
        snippet: paper.snippet,
        siteName: paper.site_name,
        authors: paper.authors,
        venue: paper.venue,
        published: "2026",
        citations: 0,
        pdfUrl: paper.pdf_url,
      },
    ]);
  } finally {
    clock.mockRestore();
  }
});

it("maps DeepSeek site and date operators, count, and results", async () => {
  const provider = createDeepSeekSearchProvider({
    apiKey,
    fetch: mocked(row, (url, headers, body) => {
      expect(url.href).toBe("https://api.deepseek.com/v1/tools/search");
      expect(headers.get("authorization")).toBe("Bearer key");
      expect(body).toEqual({
        query: expect.stringMatching(/^story site:example\.org after:\d{4}-\d{2}-\d{2}$/),
        count: 2,
      });
    }),
  });
  expect(await provider.search(request)).toMatchObject([
    { ...common, snippet: row.snippet, published: row.date, siteName: row.site_name },
  ]);
});

it("maps Parallel source policy, excerpts and publication date", async () => {
  const provider = createParallelSearchProvider({
    apiKey,
    fetch: mocked(
      { ...common, excerpts: ["one", "two"], publish_date: row.date },
      (url, headers, body) => {
        expect(url.href).toBe("https://api.parallel.ai/v1beta/search");
        expect(headers.get("x-api-key")).toBe(apiKey);
        expect(body).toEqual({
          objective: "story",
          search_queries: ["story"],
          max_results: 2,
          source_policy: {
            include_domains: ["example.org"],
            after_date: expect.stringMatching(date),
          },
        });
      },
    ),
  });
  expect(await provider.search(request)).toMatchObject([
    { ...common, snippet: "one\n\ntwo", published: row.date },
  ]);
});

it.each([undefined, "lite"] as const)("maps Exa options and results (type %s)", async (type) => {
  const provider = createExaSearchProvider({
    apiKey,
    type,
    fetch: mocked(
      {
        ...common,
        highlights: ["one"],
        text: "not the highlight",
        publishedDate: row.date,
        author: "Lovelace, Ada",
      },
      (url, headers, body) => {
        expect(url.href).toBe("https://api.exa.ai/search");
        expect(headers.get("x-api-key")).toBe(apiKey);
        expect(body).toEqual({
          query: "story",
          numResults: 2,
          type: type ?? "auto",
          includeDomains: ["example.org"],
          startPublishedDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          contents: { highlights: true },
        });
      },
    ),
  });
  expect(await provider.search(request)).toEqual([
    { ...common, snippet: "one", published: row.date, authors: ["Lovelace, Ada"] },
  ]);
});

it.each(["302", "opaqueredirect"])("rejects redirect responses (%s) as transient", async (kind) => {
  const body = new ReadableStream();
  const response =
    kind === "302"
      ? new Response(body, { status: 302, headers: { Location: "https://example.org/redirect" } })
      : Object.defineProperty(Response.error(), "type", { value: "opaqueredirect" });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response);
  const provider = createExaSearchProvider({ apiKey, fetch });
  await expect(provider.search(request)).rejects.toMatchObject({
    name: "WebProviderError",
    kind: "transient",
  });
  expect(fetch).toHaveBeenCalledWith(
    expect.any(URL),
    expect.objectContaining({ redirect: "manual" }),
  );
  if (kind === "302") expect(response.bodyUsed).toBe(true);
});

it.each([
  [429, "rate_limited"],
  [402, "quota_exhausted"],
  [401, "auth_failed"],
  [403, "auth_failed"],
  [400, "bad_request"],
  [503, "transient"],
])("classifies HTTP %s for every search adapter", async (status, kind) => {
  const providerFactories: ((options: {
    apiKey: string;
    fetch: typeof fetch;
  }) => SearchProvider)[] = [
    createTinySearchProvider,
    createDeepSeekSearchProvider,
    createParallelSearchProvider,
    createExaSearchProvider,
  ];
  for (const create of providerFactories) {
    const provider = create({
      apiKey,
      fetch: async () => new Response(null, { status, headers: { "Retry-After": "13" } }),
    });
    await expect(provider.search(request)).rejects.toMatchObject({
      name: "WebProviderError",
      kind,
      retryAfterMs: status === 429 ? 13_000 : undefined,
    });
  }
});

it("handles HTTP-date retry windows and distinguishes network, timeouts and caller aborts", async () => {
  const retryAfter = new Date(Date.now() + 60_000).toUTCString();
  const limited = createDeepSeekSearchProvider({
    apiKey,
    fetch: async () => new Response(null, { status: 429, headers: { "Retry-After": retryAfter } }),
  });
  const network = createExaSearchProvider({
    apiKey,
    fetch: async () => {
      throw new TypeError("network error");
    },
  });
  const stalled = createTinySearchProvider({
    apiKey,
    timeoutMs: 1,
    fetch: async () => new Promise(() => {}),
  });
  await expect(limited.search(request)).rejects.toMatchObject({
    kind: "rate_limited",
    retryAfterMs: expect.any(Number),
  });
  await expect(network.search(request)).rejects.toMatchObject({ kind: "transient" });
  await expect(stalled.search(request)).rejects.toMatchObject({
    kind: "transient",
    message: "Provider request timed out",
  });
  await expect(stalled.search(request, AbortSignal.abort())).rejects.toMatchObject({
    kind: "aborted",
  });
});
