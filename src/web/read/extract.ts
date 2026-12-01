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

export function extractHtml({ html, finalUrl, view }: ExtractRequest): ExtractedPage | undefined {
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
  const article = view === "whole" ? null : new Readability(document.cloneNode(true)).parse();
  const mainLength = article?.textContent?.trim().length ?? 0;
  const main = article !== null && mainLength >= Math.max(500, wholeLength / 10);
  const markdown = String(
    toMarkdown.processSync(main ? (article.content ?? "") : body.innerHTML),
  ).trim();
  if (!markdown) return;
  return {
    markdown,
    title: main ? article.title || title : title,
    readAs: main ? "main" : "whole",
    ...markdownAddresses(markdown, finalUrl),
  };
}
