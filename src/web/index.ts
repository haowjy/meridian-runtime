export interface SearchRequest {
  query: string;
  site?: string;
  recency?: "day" | "week" | "month" | "year";
  count?: number;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  published?: string;
  /** Each entry is the provider's author string as given; it may hold several names. */
  authors?: string[];
  siteName?: string;
  venue?: string;
  citations?: number;
  pdfUrl?: string;
}

export type SearchOutcome =
  | { kind: "found"; results: SearchResult[]; provider: string }
  | { kind: "unavailable"; message: string };

export interface SearchProvider {
  readonly id: string;
  search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult[]>;
}

export interface ReadAddressOptions {
  view?: "main" | "whole";
}

export type FetchFallbackOptions = ReadAddressOptions;

export type FetchFallbackResult =
  | { kind: "page"; markdown: string; finalUrl: string; title?: string }
  | { kind: "bot_check" | "no_text" | "unreachable" | "not_found" };

export interface FetchFallbackProvider {
  readonly id: string;
  fetchPage(
    url: string,
    options: FetchFallbackOptions,
    signal?: AbortSignal,
  ): Promise<FetchFallbackResult>;
}

export type ReadOutcome =
  | {
      kind: "page";
      markdown: string;
      title?: string;
      finalUrl: string;
      readAs: "site_markdown" | "main" | "whole" | "rendered";
      provider?: string;
    }
  /**
   * Text that isn't Markdown or HTML, such as JSON, CSV or source code, exactly as the site sent
   * it. `markdown` holds that text, and `mediaType` is the type the site declared.
   */
  | {
      kind: "page";
      markdown: string;
      title?: undefined;
      finalUrl: string;
      readAs: "plain_text";
      mediaType: string;
      provider?: undefined;
    }
  | { kind: "file"; bytes: Uint8Array; mediaType: string; finalUrl: string; filename?: string }
  | { kind: "unsupported"; mediaType: string; finalUrl: string }
  | { kind: "refused"; reason: "robots" | "http" | "address"; finalUrl: string }
  /** The site answered 429, or 503 with `Retry-After`; `retryAfterMs` is the wait it asked for. */
  | { kind: "rate_limited"; finalUrl: string; retryAfterMs?: number }
  | {
      kind: "not_found" | "too_large" | "unreachable" | "bot_check" | "no_text" | "aborted";
      finalUrl: string;
    };

export interface WebReader {
  read(url: string, options?: ReadAddressOptions, signal?: AbortSignal): Promise<ReadOutcome>;
}

export type WebProviderErrorKind =
  | "rate_limited"
  | "quota_exhausted"
  | "auth_failed"
  | "transient"
  | "bad_request"
  | "aborted";

export class WebProviderError extends Error {
  constructor(
    readonly kind: WebProviderErrorKind,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "WebProviderError";
  }
}

export interface ProviderAttempt {
  provider: string;
  durationMs: number;
  outcome: "success" | "error" | "page_failure";
  errorKind?: WebProviderErrorKind;
  message?: string;
}

export interface ChainOptions {
  now?: () => number;
  onAttempt?: (attempt: ProviderAttempt) => void;
}
