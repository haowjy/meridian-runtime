#!/usr/bin/env node
// A PR body follows .github/PULL_REQUEST_TEMPLATE.md: every `##` section is written, none
// of its `<placeholder>`s is left, `## Changelog` is one the release job can render, and a PR into main
// lists its spawns. Also fails a branch that edits CHANGELOG.md, which the release job owns.
//
// Usage: pnpm check:pr-body [body.md | -] [--base <branch>]
//   With no file it checks the open PR of the current branch. --base defaults to that PR's base, or
//   to main.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseNotes } from "./changelog.mjs";
import { sectionsOf, withoutCode } from "./markdown.mjs";

const repo = resolve(import.meta.dirname, "..");
const TEMPLATE = ".github/PULL_REQUEST_TEMPLATE.md";
const PLACEHOLDER = /<[^<>\n]+>/g;
const SPAWN_HEADER = ["spawn", "agent", "model", "role"];
const NO_SPAWNS = /^(?:[-*]\s+)?\**spawns:?\**:?\s*none\b[^a-z0-9<]+[a-z0-9]/i;

const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: repo, encoding: "utf8" });
// Outside code only: there GitHub hides an unknown `<tag>`, so it is never deliberate text.
const placeholdersIn = (rows) =>
  rows.flatMap(({ line, code }) => (code ? [] : (withoutCode(line).match(PLACEHOLDER) ?? [])));
// What a template line says once its placeholders are gone; spacing and table rules don't count.
const skeleton = ({ line }) => line.replace(PLACEHOLDER, "").replace(/[\s-]+/g, "");

function spawnErrors(rows) {
  const lines = rows.filter((row) => !row.code).map((row) => row.line.trim());
  if (lines.some((line) => NO_SPAWNS.test(line))) return [];
  const cellsOf = (line) =>
    line
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.replaceAll("*", "").trim());
  const header = lines.findIndex((line) =>
    SPAWN_HEADER.every((name, i) => cellsOf(line)[i]?.toLowerCase() === name),
  );
  const below = header < 0 ? [] : lines.slice(header + 1);
  const end = below.findIndex((line) => !line.includes("|"));
  const spawns = below
    .slice(0, end < 0 ? undefined : end)
    .map(cellsOf)
    .filter(([id]) => /\bp\d+\b/.test(id));
  if (spawns.length === 0) {
    return [
      "'## References' lists no spawn: fill the '| Spawn | Agent | Model | Role |' table with a 'p<digits>' row for each, or write 'Spawns: none — <reason>'",
    ];
  }
  return spawns
    .filter((cells) => !SPAWN_HEADER.every((_, i) => /[a-z0-9]/i.test(cells[i] ?? "")))
    .map(([id]) => `spawn ${id} needs its agent, model and role`);
}

function bodyErrors(body, base) {
  const template = sectionsOf(readFileSync(join(repo, TEMPLATE), "utf8"));
  const sections = sectionsOf(body);
  const { errors } = parseNotes(body);
  for (const { name, rows } of template) {
    if (name === "Changelog") continue; // parseNotes covers it
    const written = sections.filter((section) => section.name === name).flatMap((s) => s.rows);
    if (!sections.some((section) => section.name === name)) {
      errors.push(`no '## ${name}' section`);
      continue;
    }
    const scaffold = new Set(rows.map(skeleton)).add("");
    const left = new Set(placeholdersIn(rows));
    const unfilled = [...new Set(placeholdersIn(written))].filter((text) => left.has(text));
    if (unfilled.length) errors.push(`'## ${name}' still has ${unfilled.join(", ")}`);
    else if (written.every((row) => scaffold.has(skeleton(row)))) {
      errors.push(`'## ${name}' is empty: fill it in, or write 'None.' with the reason`);
    } else if (name === "References" && base === "main") errors.push(...spawnErrors(written));
  }
  return errors;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { base: { type: "string" } },
});
const [file] = positionals;
const pr = file
  ? { body: readFileSync(file === "-" ? 0 : file, "utf8"), baseRefName: "main" }
  : JSON.parse(run("gh", "pr", "view", "--json", "body,baseRefName"));
const base = (values.base ?? pr.baseRefName).replace(/^origin\//, "");

const errors = bodyErrors(pr.body, base);
// Three dots: only what this branch changed, not what the base gained since (a release commit).
if (run("git", "diff", "--name-only", `origin/${base}...HEAD`, "--", "CHANGELOG.md")) {
  errors.push(
    "CHANGELOG.md is edited; the release job owns it, and renders entries from '## Changelog'",
  );
}
for (const error of errors) console.log(`${process.env.CI ? "::error::" : "  - "}${error}`);
if (errors.length) {
  console.log(`The PR body does not follow ${TEMPLATE}.`);
  process.exitCode = 1;
} else console.log("PR body: ok");
