import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import rehypeParse from "rehype-parse";
import rehypeRemark from "rehype-remark";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import type { ReadAddressOptions } from "../index.js";
import { markdownAddresses, webAddress } from "./markdown.js";

const toMarkdown = unified()
  .use(rehypeParse, { fragment: true })
  .use(rehypeRemark)
  .use(remarkGfm)
  .use(remarkStringify)
  .freeze();

type Page = ReturnType<typeof parseHTML>["document"];

export interface ExtractRequest {
  html: string;
  finalUrl: string;
  view?: ReadAddressOptions["view"];
}

export interface ExtractedPage {
  markdown: string;
  title?: string;
  readAs: "main" | "whole";
  links: string[];
  imageUrls: string[];
}

/** A page is `no_text` when nothing readable is left, also when extraction ran out of time. */
export type Extraction = ExtractedPage | "bot_check" | "no_text";

function isChallenge(html: string): boolean {
  return /(?:<title>\s*Just a moment[.!…\s]*<\/title>|\b(?:window\.)?_cf_chl_opt\s*=|<script[^>]+\/cdn-cgi\/challenge-platform\/|<(?:script|iframe)[^>]+captcha-delivery\.com\/)/i.test(
    html,
  );
}

export function extractHtml({ html, finalUrl, view }: ExtractRequest): Extraction {
  if (isChallenge(html)) return "bot_check";
  let { document } = parseHTML(html);
  if (document.documentElement?.localName !== "html") {
    ({ document } = parseHTML(`<html><head></head><body>${html}</body></html>`));
  }

  for (const element of document.querySelectorAll("script, style, template, noscript, base, svg")) {
    element.remove();
  }
  const comments = document.createTreeWalker(document, 128);
  const discard = [];
  for (let comment = comments.nextNode(); comment; comment = comments.nextNode()) {
    discard.push(comment);
  }
  for (const comment of discard) comment.parentNode?.removeChild(comment);

  for (const [tag, attribute] of [
    ["a", "href"],
    ["img", "src"],
  ] as const) {
    for (const element of document.querySelectorAll(`${tag}[${attribute}]`)) {
      const url = webAddress(element.getAttribute(attribute) ?? "", finalUrl);
      if (url) element.setAttribute(attribute, url);
      else element.removeAttribute(attribute);
    }
  }

  const title = document.title.trim() || undefined;
  const body = document.body;
  const wholeLength = body.textContent.trim().length;
  const article = view === "whole" ? null : new Readability(articleSource(document)).parse();
  const mainLength = article?.textContent?.trim().length ?? 0;
  const main = article !== null && mainLength >= Math.max(500, wholeLength / 10);
  const markdown = String(
    toMarkdown.processSync(main ? (article.content ?? "") : body.innerHTML),
  ).trim();
  if (!markdown) return "no_text";
  return {
    markdown,
    title: main ? article.title || title : title,
    readAs: main ? "main" : "whole",
    ...markdownAddresses(markdown, finalUrl),
  };
}

/**
 * Readability drops a small box that is mostly links, so a heading that shares one with its "edit"
 * link or permalink goes with it. Such a heading gets a box of its own, a copy because Readability
 * also judges a box by its class and whether it is hidden.
 */
function articleSource(document: Page): Page {
  const source = document.cloneNode(true) as Page;
  for (const heading of source.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const box = heading.parentElement;
    if (box?.localName !== "div") continue;
    // Before the copy below: the box can be the whole page.
    if ([...box.children].some((child) => child !== heading && !child.matches("a, span"))) continue;
    const beside = box.cloneNode(true) as typeof box;
    beside.querySelector(heading.localName)?.remove();
    for (const link of beside.querySelectorAll("a")) link.remove();
    if (beside.querySelector(":not(span)") || /[\p{L}\p{N}]/u.test(beside.textContent ?? ""))
      continue;
    const own = box.cloneNode(false) as typeof box;
    if (box.firstElementChild === heading) box.before(own);
    else box.after(own);
    own.append(heading);
  }
  return source;
}
