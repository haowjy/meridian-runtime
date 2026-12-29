// Reads Markdown line by line, for the PR body and link checks and the changelog.

// Lines of `body` with comments blanked and, per line, whether it sits inside a code fence.
export function scan(body) {
  const text = body.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\n]/g, ""));
  let fence = null;
  return text.split(/\r?\n/).map((line) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
      return { line, code: true };
    }
    if (marker) {
      fence = marker;
      return { line, code: true };
    }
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
export const withoutCode = (line) => line.replace(/(`+).*?\1/g, "");
