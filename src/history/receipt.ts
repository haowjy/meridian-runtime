import type { ToolReceiptCall } from "./types.js";

const MAX_SUBJECT = 120;

/**
 * One line naming what a tool did, for a runner that has none of that tool: `[Bash: ls -la → ok]`.
 * The output is never shown; the runner reads files again if it needs them.
 */
export function formatToolReceipt(call: ToolReceiptCall): string {
  const subject = receiptSubject(call.name, call.input);
  const status = !call.result
    ? "no result"
    : `${call.result.isError ? "error" : "ok"}${call.result.pruned ? ", output pruned" : ""}`;
  return `[${call.name}${subject ? `: ${subject}` : ""} → ${status}]`;
}

function receiptSubject(name: string, input: unknown): string {
  switch (name) {
    case "Bash":
      return clip(field(input, "command"));
    case "Edit":
    case "Write":
    case "Read":
      return clip(field(input, "file_path"));
    case "Glob":
    case "Grep":
      return clip(field(input, "pattern"));
    case "apply_patch":
      return clip(patchedFiles(typeof input === "string" ? input : field(input, "input")));
    default:
      return "";
  }
}

function field(input: unknown, key: string): string {
  if (typeof input !== "object" || input === null) return "";
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/** The files a Codex patch names, from its `*** Add|Update|Delete File: <path>` headers. */
function patchedFiles(patch: string): string {
  const files: string[] = [];
  for (const line of patch.split("\n")) {
    const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
    if (match) files.push(match[1].trim());
  }
  return files.join(", ");
}

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= MAX_SUBJECT) return line;
  let end = MAX_SUBJECT - 1;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${line.slice(0, end)}…`;
}
