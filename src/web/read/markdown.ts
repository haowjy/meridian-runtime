import type { Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

export function parseUrl(address: string, base?: string): URL | undefined {
  try {
    return new URL(address, base);
  } catch {
    return undefined;
  }
}

export function webAddress(address: string, base: string): string | undefined {
  const url = parseUrl(address, base);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : undefined;
}

export function markdownAddresses(markdown: string, finalUrl: string) {
  return treeAddresses(parser.parse(markdown), finalUrl);
}

export function treeAddresses(tree: Root, finalUrl: string) {
  const links = new Set<string>();
  const imageUrls = new Set<string>();
  const definitions = new Map<string, string>();
  visit(tree, "definition", ({ identifier, url }) => {
    if (!definitions.has(identifier)) definitions.set(identifier, url);
  });
  visit(tree, ["link", "linkReference", "image", "imageReference"] as const, (node) => {
    const raw = "url" in node ? node.url : definitions.get(node.identifier);
    const url = raw && webAddress(raw, finalUrl);
    if (url) (node.type.startsWith("image") ? imageUrls : links).add(url);
  });
  return { links: [...links], imageUrls: [...imageUrls] };
}

export function extractMarkdownLinks(markdown: string, finalUrl: string): string[] {
  return markdownAddresses(markdown, finalUrl).links;
}
