import type { Dispatcher, Response } from "undici";
import type { ReadAddressOptions, ReadOutcome } from "../index.js";
import { retryAfterMs } from "../provider-http.js";
import {
  PrivateAddressError,
  type PublicFetchPolicy,
  walkPublicRedirects,
} from "../public-transport.js";
import { BodyTooLargeError, decodeText, readBytes, readMedia } from "./body.js";
import { extractInWorker } from "./extract-in-worker.js";
import { markdownAddresses, parseUrl } from "./markdown.js";
import { HostQueue } from "./queue.js";
import { createRobotsCheck } from "./robots.js";

export interface DirectReaderOptions {
  userAgent?: string;
  honorRobotsTxt?: boolean;
  maxConcurrentPerHost?: number;
  timeoutMs?: number;
  robotsTimeoutMs?: number;
  extractionTimeoutMs?: number;
  /** A trusted dispatcher, e.g. createPublicDispatcher with the host's TLS options. */
  dispatcher?: Dispatcher;
}

class AddressRefusal extends Error {}
class RobotsRefusal extends Error {}

export function allowedAddress(url: URL): boolean {
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
}

const policy: PublicFetchPolicy = {
  check(url) {
    if (!allowedAddress(url)) throw new AddressRefusal();
  },
  maxRedirects: 5,
  redirectRefusal: () => new AddressRefusal(),
};

function isChallenge(html: string): boolean {
  return /(?:<title>\s*Just a moment[.!…\s]*<\/title>|\b(?:window\.)?_cf_chl_opt\s*=|<script[^>]+\/cdn-cgi\/challenge-platform\/|<(?:script|iframe)[^>]+captcha-delivery\.com\/)/i.test(
    html,
  );
}

function isPrivateError(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof PrivateAddressError) return true;
  }
  return false;
}

function filenameFor(url: URL): string | undefined {
  const name = url.pathname.split("/").pop();
  if (!name) return;
  try {
    const path = decodeURIComponent(name);
    if (path && !/[/\\]/.test(path) && !/\p{Cc}/u.test(path) && path !== "." && path !== "..")
      return path;
  } catch {
    return undefined;
  }
}

type WireOutcome =
  | { kind: "body"; body: Awaited<ReturnType<typeof readMedia>> }
  | { kind: "not_found" | "bot_check" | "unreachable" }
  | { kind: "refused"; reason: "http" }
  | { kind: "rate_limited"; retryAfterMs?: number };

async function readResponse(response: Response): Promise<WireOutcome> {
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { kind: "not_found" };
  }
  if (
    response.headers.get("cf-mitigated") === "challenge" ||
    response.headers.get("x-vercel-mitigated") === "challenge"
  ) {
    await response.body?.cancel();
    return { kind: "bot_check" };
  }
  if (response.status === 403) {
    await response.body?.cancel();
    return { kind: "refused", reason: "http" };
  }
  const retryAfter = response.headers.get("retry-after");
  if (response.status === 429 || (response.status === 503 && retryAfter !== null)) {
    await response.body?.cancel();
    return { kind: "rate_limited", retryAfterMs: retryAfterMs(retryAfter) };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: "unreachable" };
  }
  return { kind: "body", body: await readMedia(response) };
}

export function createDirectReader(opts: DirectReaderOptions, now: () => number) {
  const userAgent = opts.userAgent ?? "MeridianRuntime/1.0";
  const headers = { "user-agent": userAgent, accept: "text/markdown, text/html;q=0.9" };
  const queue = new HostQueue(opts.maxConcurrentPerHost ?? 2);
  const extractTimeout = opts.extractionTimeoutMs ?? 3_000;
  const fetchTimeout = opts.timeoutMs ?? 15_000;
  const robotsTimeout = opts.robotsTimeoutMs ?? 3_000;

  const queued = <T>(
    url: URL,
    work: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) =>
    queue.run(url, signal, () => {
      const timeout = AbortSignal.timeout(timeoutMs);
      return work(signal ? AbortSignal.any([signal, timeout]) : timeout);
    });

  const allows =
    opts.honorRobotsTxt === false
      ? undefined
      : createRobotsCheck(
          async (url) => {
            try {
              return await walkPublicRedirects(
                url,
                policy,
                { headers: { "user-agent": userAgent } },
                opts.dispatcher,
                async (response) => {
                  if (!response.ok) {
                    await response.body?.cancel();
                    return;
                  }
                  return new TextDecoder().decode(await readBytes(response, () => 512 * 1024));
                },
                (hop, visit) => queued(hop, visit, robotsTimeout),
              );
            } catch {
              return undefined;
            }
          },
          userAgent,
          now,
        );

  return async function direct(
    address: string,
    options: ReadAddressOptions,
    signal?: AbortSignal,
  ): Promise<ReadOutcome> {
    const url = parseUrl(address);
    if (!url) return { kind: "refused", reason: "address", finalUrl: address, attempts: [] };
    url.hash = "";
    let target = url;
    const attempts: ReadOutcome["attempts"] = [];
    try {
      const outcome = await walkPublicRedirects(
        url,
        {
          ...policy,
          check(hop) {
            target = hop;
            policy.check(hop);
          },
        },
        { headers },
        opts.dispatcher,
        readResponse,
        async (hop, visit) => {
          if (allows && !(await allows(hop, signal))) throw new RobotsRefusal();
          return queued(hop, visit, fetchTimeout, signal);
        },
      );
      const finalUrl = target.href;
      if (outcome.kind !== "body") return { ...outcome, finalUrl, attempts };
      const { kind, mediaType, bytes, charset } = outcome.body;
      if (kind === "file")
        return { kind, mediaType, bytes, finalUrl, filename: filenameFor(target), attempts };
      if (kind === "unsupported") return { kind, mediaType, finalUrl, attempts };

      const text = decodeText(bytes, charset);
      if (kind === "html") {
        if (isChallenge(text)) return { kind: "bot_check", finalUrl, attempts };
        const page = await extractInWorker(
          { html: text, finalUrl, view: options.view },
          extractTimeout,
          signal,
        );
        return page
          ? { kind: "page", ...page, finalUrl, attempts }
          : { kind: "no_text", finalUrl, attempts };
      }
      if (!text.trim()) return { kind: "no_text", finalUrl, attempts };
      return {
        kind: "page",
        markdown: text,
        finalUrl,
        readAs: kind === "markdown" ? "site_markdown" : "plain_text",
        ...markdownAddresses(text, finalUrl),
        attempts,
      };
    } catch (cause) {
      const finalUrl = target.href;
      if (signal?.aborted) return { kind: "aborted", finalUrl, attempts };
      if (cause instanceof RobotsRefusal)
        return { kind: "refused", reason: "robots", finalUrl, attempts };
      if (cause instanceof AddressRefusal)
        return { kind: "refused", reason: "address", finalUrl, attempts };
      if (cause instanceof BodyTooLargeError) return { kind: "too_large", finalUrl, attempts };
      if (
        isPrivateError(cause) ||
        cause instanceof TypeError ||
        (cause instanceof Error && cause.name === "TimeoutError")
      ) {
        return { kind: "unreachable", finalUrl, attempts };
      }
      throw cause;
    }
  };
}
