#!/usr/bin/env node
// Every relative link in the repo's Markdown points at a file in the repo, and every `#heading` at a
// heading that exists. Links to other sites are not checked.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { headingOf, scan, withoutCode } from "./markdown.mjs";

const repo = resolve(import.meta.dirname, "..");
// Rendered from old PR bodies, whose links may name files that are gone.
const GENERATED = "CHANGELOG.md";
const LINK =
  /\]\(\s*(?:<([^>]*)>|((?:[^\s()]|\([^\s()]*\))+))|^ {0,3}\[(?!\^)[^\]]+\]:\s*(?:<([^>]*)>|(\S+))/g;
const OTHER_SITE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: repo,
    encoding: "utf8",
  },
)
  .split("\0")
  .filter((file) => file && existsSync(join(repo, file)));
// Not existsSync: macOS ignores case, and an ignored file exists only on this machine.
const paths = new Set(["."]);
for (const file of files) for (let p = file; p !== "."; p = dirname(p)) paths.add(p);

const rowsCache = new Map();
const rowsOf = (file) => {
  if (!rowsCache.has(file)) rowsCache.set(file, scan(readFileSync(join(repo, file), "utf8")));
  return rowsCache.get(file);
};

// The ids GitHub gives a file's headings.
function anchorsOf(file) {
  const ids = new Set();
  for (const row of rowsOf(file)) {
    const text = headingOf(row)?.[2];
    if (!text) continue;
    const slug = text
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\s-]/gu, "")
      .replace(/\s/g, "-");
    let id = slug;
    for (let n = 1; ids.has(id); n++) id = `${slug}-${n}`;
    ids.add(id);
  }
  return ids;
}

function problemWith(file, link) {
  if (OTHER_SITE.test(link)) return null;
  const [path, anchor] = decodeURI(link).split("#");
  const target = !path ? file : path.startsWith("/") ? join(".", path) : join(dirname(file), path);
  if (!paths.has(target.replace(/\/$/, ""))) return "no such file";
  if (anchor && target.endsWith(".md") && !anchorsOf(target).has(anchor)) return "no such heading";
  return null;
}

let checked = 0;
for (const file of files.filter((f) => f.endsWith(".md") && f !== GENERATED)) {
  for (const [i, { line, code }] of rowsOf(file).entries()) {
    if (code) continue;
    for (const [, ...forms] of withoutCode(line).matchAll(LINK)) {
      const link = forms.find((form) => form !== undefined);
      checked++;
      const problem = problemWith(file, link);
      if (!problem) continue;
      console.log(`${file}:${i + 1}: ${problem}: ${link}`);
      process.exitCode = 1;
    }
  }
}
console.log(`checked ${checked} links`);
