# @meridian-flow/runtime

What an AI product needs to run language models, as one npm package. Meridian Flow built it and is
its first user. Each part is its own subpath entry.

```sh
npm install @meridian-flow/runtime
```

Node 22 or newer, ESM only.

## Entries

| Entry                                        | What it is                                                                                                                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@meridian-flow/runtime/gateway`             | One streaming `Gateway` over Anthropic, OpenAI, Gemini and OpenAI-compatible providers: retries, deadlines, usage normalization and a credential per call.                                         |
| `@meridian-flow/runtime/gateway/shapes`      | The gateway's usage, provider-error and JSON types. No Node built-ins and no SDKs, so a browser bundle can import them.                                                                            |
| `@meridian-flow/runtime/gateway/mock`        | A mock provider server for tests and local development (needs `node:http`).                                                                                                                        |
| `@meridian-flow/runtime/gateway/mock-script` | The zod schemas of the mock's scripts.                                                                                                                                                             |
| `@meridian-flow/runtime/loop`                | The agent-run contract shared by the built-in loop and external harnesses: `RuntimeEvent`, `AgentRunner`, `resolveRunnerStart` (resume or rebuild context), and `runAgentLoop`. No Node built-ins. |
| `@meridian-flow/runtime/history`             | `projectHistoryForRunner`: stored turns rendered for the next runner, as loop messages or an external harness's transcript. Pure and byte-deterministic. No Node built-ins.                        |
| `@meridian-flow/runtime/harnesses/claude`    | `createClaudeHarnessRunner`: an `AgentRunner` over unmodified `claude -p --output-format stream-json` inside any sandbox, metering each model call. No Node built-ins.                             |
| `@meridian-flow/runtime/mcp`                 | A client for MCP servers over stdio and Streamable HTTP: list, call and check, with replies read off the wire, plus pure functions that pin tools and turn replies into message parts. Needs Node.                         |
| `@meridian-flow/runtime/script`              | The script port: JavaScript a model wrote, run once with host functions, returning one JSON value. No Node built-ins.                                                                              |
| `@meridian-flow/runtime/script/quickjs`      | `createQuickJsRunner`: runs a script in QuickJS compiled to WebAssembly, in a worker thread (Node 22 or newer).                                                                                    |
| `@meridian-flow/runtime/script/testing`      | The conformance suite every script runner passes, and a scripted fake runner (needs `vitest`).                                                                                                     |
| `@meridian-flow/runtime/sandbox`             | The sandbox port: create a Linux machine, run commands, read and write its files, list and end it. No Node built-ins.                                                                              |
| `@meridian-flow/runtime/sandbox/local`       | `createUnisolatedLocalBackend`: commands as child processes in a temporary directory, with no isolation. For development and tests.                                                                |
| `@meridian-flow/runtime/sandbox/testing`     | The conformance suite every sandbox backend passes, and an in-memory fake backend (needs `vitest`).                                                                                                |
| `@meridian-flow/runtime/web`                 | Search and page-reading contracts, provider errors and attempt records. No Node built-ins.                                                                                                         |
| `@meridian-flow/runtime/web/chain`           | Run ordered providers with per-provider cooldowns. No Node built-ins.                                                                                                                              |
| `@meridian-flow/runtime/web/public-fetch`    | Fetch public URLs with DNS and redirect checks. Needs Node.                                                                                                                                        |
| `@meridian-flow/runtime/web/search`          | Search through TinySearch, DeepSeek, Parallel or Exa. No Node built-ins.                                                                                                                           |
| `@meridian-flow/runtime/web/read`            | Read HTML or Markdown, download PDFs and raster images, or fall back to TinyFetch, Exa Contents or Parallel Extract. Needs Node.                                                                   |
| `@meridian-flow/runtime/web/testing`         | Fake search providers, fetch providers and readers. No Node built-ins.                                                                                                                             |

The package reads no environment variable: keys, URLs and policy come in through config or the call.

## Example

A gateway with one provider and a credential chosen per call. The model row (limits, input
kinds, reasoning levels, cache lifetimes) is yours to declare; this one follows
[models.dev](https://models.dev) for Claude Sonnet 5.5.

```ts
import { createGateway, user } from "@meridian-flow/runtime/gateway";

const gateway = createGateway({
  // Your ladder of reasoning levels, lowest first: how a level a model lacks is matched to its nearest.
  reasoningLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  providers: [
    {
      id: "anthropic",
      adapter: "anthropic",
      models: [
        {
          id: "claude-sonnet-5-5",
          provider: "anthropic",
          displayName: "Claude Sonnet 5.5",
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
          tokenizer: "anthropic",
          inputModalities: ["text", "image", "pdf"],
          reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"] },
          promptCache: { kind: "explicit", shortTtlSeconds: 300, longTtlSeconds: 3600 },
        },
      ],
    },
  ],
});

const apiKey = "key-for-this-tenant"; // read it wherever your product keeps keys

for await (const event of gateway.stream({
  model: "claude-sonnet-5-5",
  messages: [user("Say hello.")],
  reasoning: "high", // a level name; leave it out for the model's own default
  promptCacheRetention: "none",
  auth: { anthropic: { apiKey } },
})) {
  if (event.type === "text.delta") process.stdout.write(event.text);
}
```

`auth` is keyed by provider id and replaces that provider's own credential for this call only.
Instead of `{ apiKey }`, a credential can be `{ accessToken }`, a function that returns a token
and its expiry.

## Web search and reading

Pass providers in priority order. Empty search results are successful; rate limits and provider
failures can move a request to the next provider.

```ts
import { createSearchChain, createExaSearchProvider } from "@meridian-flow/runtime/web/search";
import { createWebReader } from "@meridian-flow/runtime/web/read";

const { search } = createSearchChain([createExaSearchProvider({ apiKey: "key-from-your-host" })]);
const reader = createWebReader();

const result = await search({ query: "Ada Lovelace letters", count: 3 });
if (result.kind === "found" && result.results[0]) {
  const page = await reader.read(result.results[0].url);
  if (page.kind === "page") console.log(page.markdown);
}
```

Exa defaults to `type: "auto"`; pass `type: "lite"` to use Exa's Lite search. TinySearch defaults
to `domainType: "web"`; pass `domainType: "research_paper"` to search papers. TinySearch paper
search applies recency by publication year, starting with the UTC year of the cutoff, so
`"day"` there means papers from this calendar year.

Each search result has `title`, `url` and `snippet`, with optional `published`, `authors`
(each entry the provider's author string as given) and `siteName`. Paper results can also include `venue`, `citations` and
`pdfUrl`; for these results `published` can be a year string such as `"2010"`.

For your own search adapter, use `createProviderClient` to share timeouts, redirect refusal and
HTTP error handling with the built-in adapters. This example assumes a provider that returns
an array of URL strings:

```ts
import type { SearchProvider } from "@meridian-flow/runtime/web";
import {
  createProviderClient,
  type SearchProviderOptions,
} from "@meridian-flow/runtime/web/search";

function createExampleSearch(options: SearchProviderOptions): SearchProvider {
  const client = createProviderClient(options, "https://search.example.com", {
    Authorization: `Bearer ${options.apiKey}`,
  });
  return {
    id: "example",
    search({ query, count }, signal) {
      return client.json(
        client.url("/search"),
        (json) => {
          if (!Array.isArray(json)) throw new Error("Expected an array of URLs");
          return json
            .map((url: unknown) => {
              if (typeof url !== "string") throw new Error("Expected a URL string");
              return { title: url, url, snippet: "" };
            })
            .slice(0, count);
        },
        signal,
        { query },
      );
    },
  };
}
```

The reader checks robots.txt by default. It reads directly unless you supply hosted fallbacks,
which receive the URL only for a bot check, an empty extract, or HTTP 403.

Licensed under [Apache-2.0](LICENSE).
