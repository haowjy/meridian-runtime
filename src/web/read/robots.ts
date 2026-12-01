import { abortable } from "../chain.js";

interface Rule {
  pattern: string;
  allow: boolean;
  length: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const CACHE_ENTRIES = 256;

function normalizePath(path: string): string {
  return path.replace(/[\u0080-\u{10FFFF}]+/gu, encodeURI).replace(/%[\da-f]{2}/gi, (octet) => {
    const character = String.fromCharCode(Number.parseInt(octet.slice(1), 16));
    return /^[\w.~-]$/.test(character) ? character : octet.toUpperCase();
  });
}

function matches(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith("$");
  const [first, ...parts] = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(first)) return false;
  if (!parts.length) return !anchored || first.length === path.length;
  const last = anchored ? (parts.pop() ?? "") : "";
  if (!path.endsWith(last)) return false;
  const end = path.length - last.length;
  let offset = first.length;
  for (const part of parts) {
    const position = path.indexOf(part, offset);
    if (position < 0 || position + part.length > end) return false;
    offset = position + part.length;
  }
  return offset <= end;
}

function rulesFor(text: string, userAgent: string): Rule[] {
  const specific: Rule[] = [];
  const generic: Rule[] = [];
  let exact = false;
  let wildcard = false;
  let inRules = false;
  let hasExactGroup = false;
  // RFC 9309 matches the crawler's product token, not its complete HTTP User-Agent value.
  const agent = userAgent.split(/[\s/]/, 1)[0].toLowerCase();
  for (const line of text.split(/\r?\n/)) {
    const field = /^\s*([\w-]+)\s*:\s*([^#]*)/.exec(line);
    if (!field) continue;
    const name = field[1].toLowerCase();
    const value = field[2].trim();
    if (name === "user-agent") {
      if (inRules) {
        exact = wildcard = inRules = false;
      }
      if (agent === value.toLowerCase()) exact = hasExactGroup = true;
      if (value === "*") wildcard = true;
    } else if (name === "allow" || name === "disallow") {
      inRules = true;
      if (!value.startsWith("/")) continue;
      const pattern = normalizePath(value);
      const rule = {
        allow: name === "allow",
        pattern,
        length: pattern.replace(/%[\dA-F]{2}/g, ".").length,
      };
      if (exact) specific.push(rule);
      if (wildcard) generic.push(rule);
    }
  }
  return (hasExactGroup ? specific : generic).sort(
    (a, b) => b.length - a.length || Number(b.allow) - Number(a.allow),
  );
}

export function createRobotsCheck(
  load: (url: URL) => Promise<string | undefined>,
  userAgent: string,
  now: () => number,
) {
  const cache = new Map<string, { rules: Promise<Rule[]>; expires: number }>();
  return async (url: URL, signal?: AbortSignal): Promise<boolean> => {
    signal?.throwIfAborted();
    let entry = cache.get(url.origin);
    cache.delete(url.origin);
    if (!entry || entry.expires <= now()) {
      entry = {
        rules: load(new URL("/robots.txt", url)).then((text) =>
          text === undefined ? [] : rulesFor(text, userAgent),
        ),
        expires: now() + CACHE_TTL_MS,
      };
    }
    cache.set(url.origin, entry);
    if (cache.size > CACHE_ENTRIES) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    const rules = await abortable(() => entry.rules, signal);
    const path = normalizePath(url.pathname + url.search);
    return rules.find(({ pattern }) => matches(path, pattern))?.allow ?? true;
  };
}
