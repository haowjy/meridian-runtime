// Reads Markdown line by line, for the PR body and link checks and the changelog.

const INLINE_CODE = "(?<!`)(`+)(?!`).*?(?<!`)\\1(?!`)";
const CODE_OR_COMMENT = new RegExp(`${INLINE_CODE}|<!--.*?(?:-->|$)`, "g");

// Lines of `body` with comments blanked and, per line, whether it sits inside a code fence. A
// `<!--` in code is text, as GitHub shows it.
export function scan(body) {
  let fence = null;
  let comment = false;
  return body.split(/\r?\n/).map((text) => {
    if (fence) {
      const closing = text.match(/^\s*(`{3,}|~{3,})\s*$/)?.[1];
      if (closing?.startsWith(fence)) fence = null;
      return { line: text, code: true };
    }
    let line = text;
    if (comment) {
      const end = line.indexOf("-->");
      if (end < 0) return { line: "", code: false };
      comment = false;
      line = line.slice(end + 3);
    }
    fence = line.match(/^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/)?.[1] ?? null;
    if (fence) return { line, code: true };
    line = line.replace(CODE_OR_COMMENT, (match) => {
      if (!match.startsWith("<!--")) return match;
      comment = !match.endsWith("-->");
      return "";
    });
    return { line, code: false };
  });
}

export const headingOf = ({ line, code }) => (code ? null : line.match(/^(#{1,6})\s+(.*?)\s*$/));

// The `##` sections of `body` in order, as { name, rows }. A `#` heading ends a section too.
export function sectionsOf(body) {
  const sections = [];
  let current = null;
  for (const row of scan(body)) {
    const heading = headingOf(row);
    if (heading?.[1].length <= 2) {
      current = heading[1] === "##" ? { name: heading[2], rows: [] } : null;
      if (current) sections.push(current);
    } else current?.rows.push(row);
  }
  return sections;
}

// `line` with its inline code blanked.
export const withoutCode = (line) => line.replace(new RegExp(INLINE_CODE, "g"), "");
