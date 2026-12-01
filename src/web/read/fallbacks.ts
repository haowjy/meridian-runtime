import { z } from "zod";
import type { FetchFallbackProvider, FetchFallbackResult } from "../index.js";
import { createProviderClient, type ProviderHttpOptions } from "../provider-http.js";

export type FetchProviderOptions = ProviderHttpOptions;

const text = z.string().nullish();
const result = z.object({ title: text, url: z.string(), text });
const tiny = z
  .object({
    results: z.array(result.extend({ final_url: text })).optional(),
    errors: z.array(z.object({ error: z.string(), status: z.number().optional() })).optional(),
  })
  .refine((response) => response.results !== undefined || response.errors !== undefined);
const exa = z.object({
  results: z.array(result),
  statuses: z
    .array(
      z.object({
        error: z.object({ tag: text, httpStatusCode: z.number().nullish() }).nullish(),
      }),
    )
    .optional(),
});
const parallel = z.object({
  results: z.array(result.extend({ full_content: text, excerpts: z.array(z.string()).nullish() })),
  errors: z
    .array(
      z.object({
        error_type: text,
        status_code: z.number().nullish(),
      }),
    )
    .optional(),
});

function page(
  markdown: string | null | undefined,
  finalUrl: string,
  title?: string | null,
): FetchFallbackResult {
  return markdown?.trim()
    ? { kind: "page", markdown, finalUrl, title: title ?? undefined }
    : { kind: "no_text" };
}

function pageFailure(code?: string | null, status?: number | null): FetchFallbackResult {
  if (status === 404 || status === 410 || code === "page_not_found") return { kind: "not_found" };
  switch (code?.toLowerCase()) {
    case "bot_protection_challenge":
    case "bot_blocked":
      return { kind: "bot_check" };
    case "dns_not_found":
    case "target_unreachable":
    case "crawl_timeout":
    case "timeout":
    case "invalid_url":
    case "invalid_redirect_url":
      return { kind: "unreachable" };
    default:
      return { kind: status === 403 ? "bot_check" : "no_text" };
  }
}

export function createTinyFetchProvider(options: FetchProviderOptions): FetchFallbackProvider {
  const client = createProviderClient(options, "https://api.fetch.tinyfish.ai", {
    "X-API-Key": options.apiKey,
  });
  return {
    id: "tinyfetch",
    fetchPage(url, _options, signal) {
      return client.json(
        client.url("/"),
        (json) => {
          const payload = tiny.parse(json);
          const item = payload.results?.[0];
          if (item) return page(item.text, item.final_url ?? item.url, item.title);
          const failure = payload.errors?.[0];
          return pageFailure(failure?.error, failure?.status);
        },
        signal,
        { urls: [url], format: "markdown", ttl: 0 },
      );
    },
  };
}

export function createExaContentsProvider(options: FetchProviderOptions): FetchFallbackProvider {
  const client = createProviderClient(options, "https://api.exa.ai", {
    "x-api-key": options.apiKey,
  });
  return {
    id: "exa",
    fetchPage(url, _options, signal) {
      return client.json(
        client.url("/contents"),
        (json) => {
          const payload = exa.parse(json);
          const item = payload.results[0];
          if (item) return page(item.text, item.url, item.title);
          const failure = payload.statuses?.[0]?.error;
          return pageFailure(failure?.tag, failure?.httpStatusCode);
        },
        signal,
        { urls: [url], text: true },
      );
    },
  };
}

export function createParallelExtractProvider(
  options: FetchProviderOptions,
): FetchFallbackProvider {
  const client = createProviderClient(options, "https://api.parallel.ai", {
    "x-api-key": options.apiKey,
  });
  return {
    id: "parallel",
    fetchPage(url, _options, signal) {
      return client.json(
        client.url("/v1beta/extract"),
        (json) => {
          const payload = parallel.parse(json);
          const item = payload.results[0];
          if (item)
            return page(item.full_content ?? item.excerpts?.join("\n\n"), item.url, item.title);
          const failure = payload.errors?.[0];
          return pageFailure(failure?.error_type, failure?.status_code);
        },
        signal,
        { urls: [url] },
      );
    },
  };
}
