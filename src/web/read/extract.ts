import { Readability } from "@mozilla/readability";
import type { Element as HastElement } from "hast";
import { fromDom } from "hast-util-from-dom";
import { parseHTML } from "linkedom";
import { parse, serialize } from "parse5";
import rehypeRemark from "rehype-remark";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";
import { unified } from "unified";
import type { ReadAddressOptions } from "../index.js";

const toMarkdown = unified().use(rehypeRemark).use(remarkGfm).use(remarkStringify).freeze();

type Page = ReturnType<typeof parseHTML>["document"];
type Element = ReturnType<Page["createElement"]>;

export interface ExtractRequest {
  html: string;
  finalUrl: string;
  view?: ReadAddressOptions["view"];
}

export interface ExtractedPage {
  markdown: string;
  title?: string;
  readAs: "main" | "whole";
}

/** A page is `no_text` when nothing readable is left, also when extraction ran out of time. */
export type Extraction = ExtractedPage | "bot_check" | "no_text";

function isChallenge(html: string): boolean {
  // `[^<>]`, not `[^>]`: a page can repeat `<script` without closing it, and each one would then be
  // searched to the end of the page, which took seconds on 128 KB.
  return /(?:<title>\s*Just a moment[.!…\s]*<\/title>|\b(?:window\.)?_cf_chl_opt\s*=|<script[^<>]+\/cdn-cgi\/challenge-platform\/|<(?:script|iframe)[^<>]+captcha-delivery\.com\/)/i.test(
    html,
  );
}

export function extractHtml({ html, finalUrl, view }: ExtractRequest): Extraction {
  if (isChallenge(html)) return "bot_check";
  let document = readPage(html, finalUrl);
  const title = document.title.trim() || undefined;
  const wholeLength = document.body.textContent.trim().length;
  const article =
    view === "whole"
      ? null
      : new Readability(articleSource(document), { serializer: (box) => box }).parse();
  const mainLength = article?.textContent?.trim().length ?? 0;
  // A main box much shorter than the page is an article among menus, promos and comments, or an
  // index's introduction without its list. Its size and what surrounds it look the same in both,
  // but an article states when it was published.
  const enough = article?.publishedTime ? 500 : Math.max(500, wholeLength / 3);
  const main = mainLength >= enough ? article?.content : undefined;
  // Readability takes the page apart as it reads it. Parsing again, instead of giving it a copy,
  // keeps one page in memory at a time, which is what lets a long page fit the worker's limit.
  if (article && !main) document = readPage(html, finalUrl);
  const box = (main ?? document.body) as unknown as Parameters<typeof fromDom>[0];
  const tree = toMarkdown.runSync({ type: "root", children: [fromDom(box) as HastElement] });
  const markdown = toMarkdown.stringify(tree).trim();
  if (!markdown) return "no_text";
  return {
    markdown,
    title: main ? article?.title || title : title,
    readAs: main ? "main" : "whole",
  };
}

function readPage(html: string, finalUrl: string): Page {
  // linkedom keeps the tags as written, so a page that leaves out `<body>` or `<html>`, as HTML
  // allows, would have an empty body. parse5 adds them as a browser does.
  const { document } = parseHTML(serialize(parse(html)));
  for (const element of document.querySelectorAll("script, style, template, noscript, base, svg")) {
    // Readability reads the title and date from JSON-LD. In the head it isn't counted as page text.
    if (element.getAttribute("type") === "application/ld+json") document.head.append(element);
    else element.remove();
  }
  const comments = document.createTreeWalker(document, 128);
  const discard = [];
  for (let comment = comments.nextNode(); comment; comment = comments.nextNode()) {
    discard.push(comment);
  }
  for (const comment of discard) comment.parentNode?.removeChild(comment);
  // Old pages wrap the whole page in `<font>`. Readability makes it a `<span>` and the page one
  // paragraph, run together; it only sets the typeface, so its text stands without it.
  for (const font of document.querySelectorAll("font")) font.replaceWith(...font.childNodes);
  // Inner tables first, so an outer table sees what its cells hold once they are read as text.
  for (const table of [...document.querySelectorAll("table")].reverse()) unwrapLayout(table);

  for (const [tag, attribute] of [
    ["a", "href"],
    ["img", "src"],
  ] as const) {
    for (const element of document.querySelectorAll(`${tag}[${attribute}]`)) {
      const url = URL.parse(element.getAttribute(attribute) ?? "", finalUrl);
      if (url?.protocol === "http:" || url?.protocol === "https:")
        element.setAttribute(attribute, url.href);
      else element.removeAttribute(attribute);
    }
  }
  return document;
}

/**
 * Old hand-written sites lay a page out with tables, and a Markdown table cell can't hold a
 * heading or several paragraphs: such a page read as one table row, or Readability kept one cell
 * of it. A table without a header whose cells hold blocks is layout, so it reads as its cells in
 * order. A table with a header is data and stays a table, whatever its cells hold.
 */
function unwrapLayout(table: Element) {
  const cells = [];
  for (const part of table.children) {
    if (part.localName === "caption" || part.localName === "thead") return;
    const rows = part.localName === "tr" ? [part] : [...part.children];
    for (const row of rows) {
      for (const cell of row.children) {
        if (cell.localName === "th") return;
        cells.push(cell);
      }
    }
  }
  if (!cells.some(holdsBlocks)) return;
  for (const cell of cells) {
    const box = table.ownerDocument.createElement("div");
    box.append(...cell.childNodes);
    table.before(box);
  }
  table.remove();
}

// One paragraph fits a Markdown cell: Google Docs and Word export every cell of a table that way.
function holdsBlocks(cell: Element) {
  return (
    cell.querySelector("h1, h2, h3, h4, h5, h6, ul, ol, dl, blockquote, pre, table") !== null ||
    cell.querySelectorAll("p").length > 1
  );
}

/**
 * Readability drops a small box that is mostly links, so a heading that shares one with its "edit"
 * link or permalink goes with it. Such a heading gets a box of its own, a copy because Readability
 * also judges a box by its class and whether it is hidden.
 */
function articleSource(document: Page): Page {
  for (const heading of document.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const box = heading.parentElement;
    if (box?.localName !== "div") continue;
    // Before the copy below, and stopping at the first other child: the box can be the whole page,
    // and linkedom walks all of a box to list its children.
    let other = box.firstElementChild;
    while (other && (other === heading || other.matches("a, span")))
      other = other.nextElementSibling;
    if (other) continue;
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
  return document;
}
