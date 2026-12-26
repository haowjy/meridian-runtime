import { MockAgent } from "undici";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createExaContentsProvider,
  createParallelExtractProvider,
  createTinyFetchProvider,
  createWebReader,
} from "./read/index.js";
import { createFakeFetchFallback } from "./testing.js";

const origin = "https://example.org";
let dispatcher: MockAgent;
beforeEach(() => {
  dispatcher = new MockAgent();
  dispatcher.disableNetConnect();
});
afterEach(async () => {
  try {
    dispatcher.assertNoPendingInterceptors();
  } finally {
    await dispatcher.close();
  }
});

function html(path: string, body: string, status = 200) {
  dispatcher
    .get(origin)
    .intercept({ path })
    .reply(status, body, { headers: { "content-type": "text/html" } });
}

function noRobots() {
  return createWebReader({ dispatcher, honorRobotsTxt: false });
}

it("keeps headings and GFM tables, resolves links and images, and omits comments", async () => {
  html(
    "/news/story",
    `<!doctype html><html><head><title>Dispatch</title></head>
    <body><article><h1>The Story</h1><p>This is a short note. <a href="../source">Source</a></p>
    <!-- secret comment --><img src="//cdn.example.org/cat.png" alt="cat">
    <table><tr><th>Writer</th><th>City</th></tr><tr><td>Ada</td><td>London</td></tr></table>
    </article></body></html>`,
  );
  const result = await noRobots().read(`${origin}/news/story#ignored`);
  expect(result).toMatchObject({
    kind: "page",
    readAs: "whole",
    title: "Dispatch",
    finalUrl: `${origin}/news/story`,
    links: [`${origin}/source`],
    imageUrls: ["https://cdn.example.org/cat.png"],
    markdown: expect.stringContaining("# The Story"),
  });
  if (result.kind !== "page") throw new Error("Expected a page");
  expect(result.markdown).toContain("| Writer | City");
  expect(result.markdown).toContain(`[Source](${origin}/source)`);
  expect(result.markdown).toContain("![cat](https://cdn.example.org/cat.png)");
  expect(result.markdown).not.toContain("secret comment");
});

it.each([
  ["text/html; charset=gbk", "<p>", [0xc4, 0xe3, 0xba, 0xc3], "</p>", "你好"],
  ["text/html", '<meta charset="gbk"><p>', [0xc4, 0xe3, 0xba, 0xc3], "</p>", "你好"],
  [
    "text/html; charset=x-bogus",
    '<meta charset="gbk"><p>',
    [0xc4, 0xe3, 0xba, 0xc3],
    "</p>",
    "你好",
  ],
  ["text/plain; charset=iso-8859-1", "caf", [0xe9], "", "café"],
  [
    "text/html; charset=iso-8859-1",
    "",
    [0xef, 0xbb, 0xbf, 0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xc3, 0xa9, 0x3c, 0x2f, 0x70, 0x3e],
    "",
    "café",
  ],
  ["text/html", '<meta charset="utf-16"><p>Hello world</p>', [], "", "Hello world"],
] as const)("decodes %s in the page text", async (contentType, start, encoded, end, markdown) => {
  const bytes = Buffer.concat([Buffer.from(start), Buffer.from(encoded), Buffer.from(end)]);
  dispatcher
    .get(origin)
    .intercept({ path: "/encoded" })
    .reply(200, bytes, { headers: { "content-type": contentType } });
  expect(await noRobots().read(`${origin}/encoded`)).toMatchObject({ kind: "page", markdown });
});

it("prefers the main article when it has enough text and supports a whole-page view", async () => {
  const prose =
    "An archive records the correspondence between Ada Lovelace and her collaborators. ".repeat(15);
  const document = `<html><head><title>Archive</title></head><body><nav>Site navigation</nav>
    <article><h1>An archive</h1><p>${prose}</p></article><footer>Site footer</footer></body></html>`;
  html("/main", document);
  html("/whole", document);
  const reader = noRobots();
  const first = await reader.read(`${origin}/main`);
  expect(first).toMatchObject({
    kind: "page",
    readAs: "main",
    markdown: expect.stringContaining("correspondence"),
  });
  if (first.kind === "page") expect(first.markdown).not.toContain("Site navigation");
  expect(await reader.read(`${origin}/whole`, { view: "whole" })).toMatchObject({
    kind: "page",
    readAs: "whole",
    markdown: expect.stringContaining("Site navigation"),
  });
});

it("negotiates and passes through site Markdown, including reference links and autolinks", async () => {
  const markdown = "# Title\n\n[Source][s]\n\nhttps://example.net\n\n[s]: /source\n";
  dispatcher
    .get(origin)
    .intercept({
      path: "/doc",
      headers: { accept: "text/markdown, text/html;q=0.9", "user-agent": "StoryReader/2.0" },
    })
    .reply(200, markdown, { headers: { "content-type": "text/markdown; charset=UTF-8" } });
  const reader = createWebReader({
    dispatcher,
    honorRobotsTxt: false,
    userAgent: "StoryReader/2.0",
  });
  expect(await reader.read(`${origin}/doc`)).toMatchObject({
    kind: "page",
    readAs: "site_markdown",
    markdown,
    links: [`${origin}/source`, "https://example.net/"],
  });
});

it.each([
  ["application/pdf", Buffer.from("%PDF-1.7\n")],
  ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff])],
  ["image/gif", Buffer.from("GIF89a")],
  ["image/webp", Buffer.from("RIFF0000WEBP")],
  ["image/avif", Buffer.from("\x00\x00\x00\x0cftypavif")],
  ["image/tiff", Buffer.from([0x49, 0x49, 0x2a, 0])],
  ["image/bmp", Buffer.from("BM000000000000")],
  ["image/heic", Buffer.from("\x00\x00\x00\x0cftypheic")],
] as const)(
  "returns %s from its signature despite a generic content type",
  async (mediaType, bytes) => {
    dispatcher
      .get(origin)
      .intercept({ path: "/asset" })
      .reply(200, bytes, { headers: { "content-type": "application/octet-stream" } });
    expect(await noRobots().read(`${origin}/asset`)).toMatchObject({
      kind: "file",
      mediaType,
      filename: "asset",
      bytes: new Uint8Array(bytes),
      attempts: [],
    });
  },
);

it("keeps SVG, missing content and oversize bodies out of fallbacks", async () => {
  dispatcher.get(origin).intercept({ path: "/vector" }).reply(200, '<?xml version="1.0"?><svg/>');
  html("/gone", "", 410);
  dispatcher
    .get(origin)
    .intercept({ path: "/large" })
    .reply(200, "a".repeat(10 * 1024 * 1024 + 1), { headers: { "content-type": "text/plain" } });
  const reader = createWebReader({
    dispatcher,
    honorRobotsTxt: false,
    fallbacks: [
      createFakeFetchFallback(async (url) => ({ kind: "page", markdown: "Hosted", finalUrl: url })),
    ],
  });
  expect(await reader.read(`${origin}/vector`)).toMatchObject({
    kind: "unsupported",
    mediaType: "image/svg+xml",
    attempts: [],
  });
  expect(await reader.read(`${origin}/gone`)).toMatchObject({ kind: "not_found", attempts: [] });
  expect(await reader.read(`${origin}/large`)).toMatchObject({ kind: "too_large", attempts: [] });
});

it("honors specific robots groups and longest Allow rules; caches them by origin", async () => {
  dispatcher
    .get(origin)
    .intercept({ path: "/robots.txt", headers: { "user-agent": "StoryReader/2.0" } })
    .reply(
      200,
      [
        "User-agent: *",
        "Disallow: /",
        "User-agent: StoryReader",
        "Disallow: /private",
        "Allow: /private/public$",
        "Disallow: /article/*.pdf$",
      ].join("\n"),
    );
  html("/private/public", "<p>A public page.</p>");
  html("/open", "<p>Open.</p>");
  const reader = createWebReader({
    dispatcher,
    userAgent: "StoryReader/2.0",
    fallbacks: [
      createFakeFetchFallback(async (url) => ({ kind: "page", markdown: "Hosted", finalUrl: url })),
    ],
  });
  expect(await reader.read(`${origin}/private`)).toMatchObject({
    kind: "refused",
    reason: "robots",
    attempts: [],
  });
  expect(await reader.read(`${origin}/private/public`)).toMatchObject({ kind: "page" });
  expect(await reader.read(`${origin}/article/a.pdf`)).toMatchObject({
    kind: "refused",
    reason: "robots",
  });
  expect(await reader.read(`${origin}/open`)).toMatchObject({ kind: "page" });
});

it("fails open on missing robots but honors robots at the redirected destination", async () => {
  const redirected = "https://example.net";
  dispatcher.get(origin).intercept({ path: "/robots.txt" }).reply(404);
  dispatcher
    .get(origin)
    .intercept({ path: "/article" })
    .reply(302, "", { headers: { location: `${redirected}/private` } });
  dispatcher
    .get(redirected)
    .intercept({ path: "/robots.txt" })
    .reply(200, "User-agent: *\nDisallow: /private");
  const reader = createWebReader({ dispatcher });
  expect(await reader.read(`${origin}/article`)).toMatchObject({
    kind: "refused",
    reason: "robots",
    finalUrl: `${redirected}/private`,
  });
});

it("reads any public port and reports a rate limit with the wait the site asked for", async () => {
  const site = "https://example.org:8443";
  const pool = dispatcher.get(site);
  for (const [path, status, headers] of [
    ["/busy", 429, { "retry-after": "30" }],
    ["/down", 503, { "retry-after": "Wed, 21 Oct 2099 07:28:00 GMT" }],
    ["/broken", 503, {}],
  ] as const) {
    pool
      // Sites such as web.archive.org answer 429 to any request carrying sec-fetch-mode.
      .intercept({ path, headers: (sent) => !("sec-fetch-mode" in sent) })
      .reply(status, "", { headers });
  }
  const reader = noRobots();
  expect(await reader.read(`${site}/busy`)).toEqual({
    kind: "rate_limited",
    retryAfterMs: 30_000,
    finalUrl: `${site}/busy`,
    attempts: [],
  });
  expect(await reader.read(`${site}/down`)).toMatchObject({
    kind: "rate_limited",
    retryAfterMs: expect.any(Number),
  });
  expect(await reader.read(`${site}/broken`)).toMatchObject({ kind: "unreachable" });
});

it.each(["header", "markers", "shell", "forbidden", "rate limit"])(
  "tries a hosted provider for a direct %s failure",
  async (entry) => {
    if (entry === "header") {
      dispatcher
        .get(origin)
        .intercept({ path: "/page" })
        .reply(503, "", { headers: { "cf-mitigated": "challenge" } });
    } else if (entry === "markers") {
      html(
        "/page",
        "<html><head><title>Just a moment...</title></head><body><div>Checking...</div></body></html>",
      );
    } else if (entry === "shell") {
      html(
        "/page",
        '<html><body><div id="app"></div><script src="/app.js"></script></body></html>',
      );
    } else if (entry === "forbidden") {
      html("/page", "<p>Forbidden</p>", 403);
    } else {
      html("/page", "<p>Too many requests</p>", 429);
    }
    const reader = createWebReader({
      dispatcher,
      honorRobotsTxt: false,
      fallbacks: [
        createFakeFetchFallback(async () => ({
          kind: "page",
          markdown: "[Reference](./ref) ![Photo](/pic.png)",
          finalUrl: `${origin}/path/page`,
        })),
      ],
    });
    expect(await reader.read(`${origin}/page`)).toMatchObject({
      kind: "page",
      readAs: "rendered",
      provider: "fake-fetch",
      finalUrl: `${origin}/path/page`,
      links: [`${origin}/path/ref`],
      imageUrls: [`${origin}/pic.png`],
      attempts: [{ provider: "fake-fetch", outcome: "success" }],
    });
  },
);

it("does not cool TinyFetch down for per-URL errors, but does for its HTTP 429", async () => {
  const replies = [
    Response.json({ results: [], errors: [{ error: "bot_protection_challenge" }] }),
    Response.json({ results: [], errors: [{ error: "DNS_NOT_FOUND" }] }),
    new Response(null, { status: 429, headers: { "retry-after": "60" } }),
  ];
  const tiny = createTinyFetchProvider({
    apiKey: "tiny",
    fetch: async (input, init) => {
      expect(new URL(String(input)).origin).toBe("https://api.fetch.tinyfish.ai");
      expect(new Headers(init?.headers).get("x-api-key")).toBe("tiny");
      expect(JSON.parse(String(init?.body))).toEqual({
        urls: [`${origin}/page`],
        format: "markdown",
        ttl: 0,
      });
      const response = replies.shift();
      if (!response) throw new Error("Expected TinyFetch to be in cooldown");
      return response;
    },
  });
  const exa = createExaContentsProvider({
    apiKey: "exa",
    fetch: async (input, init) => {
      expect(String(input)).toBe("https://api.exa.ai/contents");
      expect(JSON.parse(String(init?.body))).toEqual({ urls: [`${origin}/page`], text: true });
      return Response.json({
        results: [{ url: `${origin}/page`, text: "Hosted content", title: "Page" }],
      });
    },
  });
  const reader = createWebReader({
    dispatcher,
    honorRobotsTxt: false,
    fallbacks: [tiny, exa],
    now: () => 0,
  });
  for (let call = 0; call < 4; call++) html("/page", "", 403);
  const results = [];
  for (let call = 0; call < 4; call++) results.push(await reader.read(`${origin}/page`));
  expect(
    results.map(({ attempts }) =>
      attempts.map(({ provider, outcome, errorKind, message }) => [
        provider,
        outcome,
        errorKind ?? message,
      ]),
    ),
  ).toEqual([
    [
      ["tinyfetch", "page_failure", "bot_check"],
      ["exa", "success", undefined],
    ],
    [
      ["tinyfetch", "page_failure", "unreachable"],
      ["exa", "success", undefined],
    ],
    [
      ["tinyfetch", "error", "rate_limited"],
      ["exa", "success", undefined],
    ],
    [["exa", "success", undefined]],
  ]);
  expect(results.every((result) => result.kind === "page" && result.provider === "exa")).toBe(true);
});

it("maps Parallel Extract Markdown excerpts", async () => {
  const provider = createParallelExtractProvider({
    apiKey: "parallel",
    fetch: async (input, init) => {
      expect(String(input)).toBe("https://api.parallel.ai/v1beta/extract");
      expect(JSON.parse(String(init?.body))).toEqual({ urls: [`${origin}/page`] });
      return Response.json({
        results: [{ url: `${origin}/page`, excerpts: ["First", "Second"], title: "Title" }],
      });
    },
  });
  expect(await provider.fetchPage(`${origin}/page`, {})).toEqual({
    kind: "page",
    markdown: "First\n\nSecond",
    finalUrl: `${origin}/page`,
    title: "Title",
  });
});
