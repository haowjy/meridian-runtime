import type {
  AssistantContentPart,
  Message,
  TextPart,
  ToolResultPart,
} from "../gateway/domain/types.js";
import { formatToolReceipt } from "./receipt.js";
import type {
  CanonicalPart,
  CanonicalTurn,
  HistoryProjection,
  HistoryTarget,
  ProjectHistoryOptions,
  SystemUpdateSection,
} from "./types.js";

type ToolUse = Extract<CanonicalPart, { type: "tool_use" }>;
type ToolResult = Extract<CanonicalPart, { type: "tool_result" }>;

/** An external harness brings its own tools and skills, so their updates mean nothing to it. */
const EXTERNAL_OMITS: ReadonlySet<SystemUpdateSection> = new Set(["tool_updates", "skill_body"]);

/**
 * Renders stored turns for the runner about to take the next turn: gateway messages for the loop,
 * a `<prior_conversation>` transcript for an external harness. Forgotten turns are skipped, and
 * the latest compaction turn is where the history starts. Pure: `turns` is never changed, and the
 * same input gives the same bytes, so a runner's cached prefix stays valid across runs.
 */
export function projectHistoryForRunner<T extends HistoryTarget>(
  turns: readonly CanonicalTurn[],
  target: T,
  options: ProjectHistoryOptions = {},
): HistoryProjection<T> {
  const live = turns.filter((turn) => !turn.forgottenByTurnId);
  let base = live.length - 1;
  while (base > 0 && !isCompaction(live[base])) base--;
  const history = new History(live.slice(Math.max(base, 0)), options);
  return (target.kind === "loop" ? history.toLoop() : history.toExternal()) as HistoryProjection<T>;
}

class History {
  private readonly results = new Map<string, ToolResult>();
  private readonly calls = new Set<string>();
  private readonly receipt: NonNullable<ProjectHistoryOptions["formatToolReceipt"]>;
  private readonly turns: readonly CanonicalTurn[];

  constructor(turns: readonly CanonicalTurn[], options: ProjectHistoryOptions) {
    this.turns = turns;
    this.receipt = options.formatToolReceipt ?? formatToolReceipt;
    for (const part of turns.flatMap((turn) => turn.parts)) {
      if (part.type === "tool_use") this.calls.add(part.id);
      if (part.type === "tool_result" && !this.results.has(part.toolCallId))
        this.results.set(part.toolCallId, part);
    }
  }

  toExternal(): HistoryProjection<{ kind: "external"; harness: string }> {
    const blocks: string[] = [];
    for (const turn of this.turns) {
      const section = sectionOf(turn);
      if (section !== undefined) {
        const body = plainText(turn);
        if (body && !EXTERNAL_OMITS.has(section)) blocks.push(systemUpdate(body));
        continue;
      }
      const body = this.receiptLines(turn).join("\n");
      if (body) blocks.push(`<${turn.role}>\n${body}\n</${turn.role}>`);
    }
    const text = blocks.length
      ? `<prior_conversation>\n${blocks.join("\n\n")}\n</prior_conversation>`
      : "";
    return { kind: "external", text, turnCount: blocks.length };
  }

  toLoop(): HistoryProjection<{ kind: "loop" }> {
    const messages = new MessageList();
    for (const turn of this.turns) {
      if (sectionOf(turn) !== undefined) {
        const body = plainText(turn);
        if (body) messages.user(text(systemUpdate(body)));
      } else if ((turn.runnerKind ?? "loop") !== "loop") {
        const body = this.receiptLines(turn).join("\n");
        if (body && turn.role === "user") messages.user(text(body));
        else if (body) messages.assistant(text(body));
      } else {
        for (const part of turn.parts) this.replayLoopPart(turn, part, messages);
      }
    }
    return { kind: "loop", messages: messages.list };
  }

  /** A loop turn, replayed as the loop wrote it. */
  private replayLoopPart(turn: CanonicalTurn, part: CanonicalPart, messages: MessageList): void {
    switch (part.type) {
      case "text":
        if (turn.role === "user") messages.user(text(part.text));
        else messages.assistant(text(part.text));
        return;
      case "media":
        if (turn.role === "user") messages.user(text(mediaNote(part)));
        else messages.assistant(text(mediaNote(part)));
        return;
      case "reasoning":
        messages.assistant({
          type: "reasoning",
          text: part.text,
          ...(part.provider && part.model
            ? {
                providerOptions: {
                  meridian: { provider: part.provider, model: part.model },
                  ...(part.signature ? { anthropic: { signature: part.signature } } : {}),
                },
              }
            : {}),
        });
        return;
      case "tool_use":
        messages.assistant({
          type: "tool_use",
          toolCallId: part.id,
          toolName: part.name,
          // Loop tool inputs are JSON objects; the copy keeps the result free of the input's objects.
          input: JSON.parse(JSON.stringify(part.input ?? {})),
        });
        return;
      case "tool_result":
        messages.tool({
          type: "tool_result",
          toolCallId: part.toolCallId,
          content: [text(part.pruned ?? part.text)],
          ...(part.isError ? { isError: true } : {}),
        });
        return;
    }
  }

  /** A turn as a runner without its tools reads it: no reasoning, one line per tool call. */
  private receiptLines(turn: CanonicalTurn): string[] {
    const lines: string[] = [];
    for (const part of turn.parts) {
      if (part.type === "text" && part.text) lines.push(part.text);
      else if (part.type === "media") lines.push(mediaNote(part));
      else if (part.type === "tool_use") lines.push(this.toolReceipt(part));
      else if (part.type === "tool_result" && !this.calls.has(part.toolCallId))
        lines.push(
          this.receipt({ name: part.name ?? "tool", input: undefined, result: status(part) }),
        );
    }
    return lines;
  }

  private toolReceipt(call: ToolUse): string {
    const result = this.results.get(call.id);
    return this.receipt({
      name: call.name,
      input: call.input,
      ...(result ? { result: status(result) } : {}),
    });
  }
}

/** Appends to the last message when the role matches, so adjacent turns of one role merge. */
class MessageList {
  readonly list: Message[] = [];

  user(part: TextPart): void {
    const last = this.list.at(-1);
    if (last?.role === "user") last.content.push(part);
    else this.list.push({ role: "user", content: [part] });
  }

  assistant(part: AssistantContentPart): void {
    const last = this.list.at(-1);
    if (last?.role === "assistant") last.content.push(part);
    else this.list.push({ role: "assistant", content: [part] });
  }

  tool(part: ToolResultPart): void {
    const last = this.list.at(-1);
    if (last?.role === "tool") last.content.push(part);
    else this.list.push({ role: "tool", content: [part] });
  }
}

function isCompaction(turn: CanonicalTurn): boolean {
  return turn.role === "compaction" || turn.systemUpdateSection === "compaction_summary";
}

/** The section of a `system_update` turn; undefined for a conversation turn. */
function sectionOf(turn: CanonicalTurn): SystemUpdateSection | undefined {
  if (turn.role === "compaction") return "compaction_summary";
  if (turn.systemUpdateSection !== undefined) return turn.systemUpdateSection;
  return turn.role === "system" ? "" : undefined;
}

function plainText(turn: CanonicalTurn): string {
  return turn.parts
    .flatMap((part) =>
      part.type === "text" ? [part.text] : part.type === "media" ? [mediaNote(part)] : [],
    )
    .filter(Boolean)
    .join("\n");
}

function status(result: ToolResult): { isError: boolean; pruned: boolean } {
  return { isError: result.isError === true, pruned: result.pruned !== undefined };
}

function mediaNote(part: Extract<CanonicalPart, { type: "media" }>): string {
  const name = part.filename ? ` ${part.filename}` : "";
  return `[media ${part.mediaType}${name}${part.note ? `: ${part.note}` : ""}]`;
}

function systemUpdate(body: string): string {
  return `<system_update>\n${body}\n</system_update>`;
}

function text(value: string): TextPart {
  return { type: "text", text: value };
}
