import {
  type GenerateRequest,
  type Message,
  type ModelInfo,
  resolvePromptCacheTtlSeconds,
} from "./types.js";

/** Where the gateway places one explicit prompt-cache breakpoint in a canonical request. */
export type PromptCacheMark =
  | { target: "tools"; toolIndex: number }
  | { target: "system"; messageIndex: number; blockIndex: number }
  | { target: "message"; messageIndex: number; blockIndex: number };

/** Explicit cache marks the gateway would place for a request and model, or why none are placed. */
export type PromptCacheMarksResult =
  | { mode: "explicit"; ttlSeconds: number; marks: PromptCacheMark[] }
  | { mode: "automatic"; marks: [] }
  | { mode: "none"; marks: [] };

export interface AnthropicCacheBreakpoints {
  toolIndex: number | null;
  systemBlockIndex: number | null;
  /** Wire message indices, ascending. */
  messageIndices: number[];
}

export const ANTHROPIC_EXPLICIT_CACHE_TTLS: ReadonlySet<number> = new Set([5 * 60, 60 * 60]);

const MAX_USER_TURN_MARKS = 2;

/**
 * Picks up to 4 cache breakpoints within Anthropic's limit:
 * 1. Last tool definition (shared across chats with the same tool surface).
 * 2. First system block (static agent prompt); later system blocks carry per-chat context unmarked.
 * 3. Last block of the two most recent wire user messages (tool results are wire user turns).
 */
export function selectAnthropicCacheBreakpoints(
  toolCount: number,
  systemBlockCount: number,
  wireRoles: readonly ("user" | "assistant")[],
): AnthropicCacheBreakpoints {
  const toolIndex = toolCount > 0 ? toolCount - 1 : null;
  const systemBlockIndex = systemBlockCount > 0 ? 0 : null;
  const messageIndices: number[] = [];
  for (
    let index = wireRoles.length - 1;
    index >= 0 && messageIndices.length < MAX_USER_TURN_MARKS;
    index--
  ) {
    if (wireRoles[index] === "user") {
      messageIndices.push(index);
    }
  }
  messageIndices.reverse();
  return { toolIndex, systemBlockIndex, messageIndices };
}

function hasAnthropicThinkingPayload(
  part: Extract<Message["content"][number], { type: "reasoning" }>,
): boolean {
  const anthropic = part.providerOptions?.anthropic;
  if (!anthropic) return false;
  return (
    (anthropic.redacted === true && typeof anthropic.data === "string") ||
    (typeof anthropic.signature === "string" && anthropic.signature.length > 0)
  );
}

function mapCanonicalTurn(
  message: Exclude<Message, { role: "system" }>,
): { role: "user" | "assistant"; lastBlockIndex: number } | null {
  if (message.role === "tool") {
    let lastToolResult = -1;
    let lastErrorMediaResult = -1;
    for (let i = 0; i < message.content.length; i++) {
      const part = message.content[i];
      if (part.type !== "tool_result") continue;
      lastToolResult = i;
      if (part.isError && part.content.some((c) => c.type === "media")) {
        lastErrorMediaResult = i;
      }
    }
    if (lastToolResult < 0) return null;
    return {
      role: "user",
      lastBlockIndex: lastErrorMediaResult >= 0 ? lastErrorMediaResult : lastToolResult,
    };
  }

  if (message.role === "user") {
    let lastBlockIndex = -1;
    for (let i = 0; i < message.content.length; i++) {
      const part = message.content[i];
      if (part.type === "media" || (part.type === "text" && part.text.length > 0)) {
        lastBlockIndex = i;
      }
    }
    return lastBlockIndex >= 0 ? { role: "user", lastBlockIndex } : null;
  }

  let lastBlockIndex = -1;
  for (let i = 0; i < message.content.length; i++) {
    const part = message.content[i];
    if (
      part.type === "tool_use" ||
      (part.type === "text" && part.text.length > 0) ||
      (part.type === "reasoning" && hasAnthropicThinkingPayload(part))
    ) {
      lastBlockIndex = i;
    }
  }
  return lastBlockIndex >= 0 ? { role: "assistant", lastBlockIndex } : null;
}

/**
 * Returns the explicit prompt-cache marks the gateway would place for a canonical request and
 * model. Uses the same breakpoint rule as the Anthropic adapter's `markCachePrefix`.
 */
export function resolvePromptCacheMarks(
  request: Pick<GenerateRequest, "messages" | "tools" | "promptCacheRetention">,
  model: Pick<ModelInfo, "wire" | "promptCache">,
): PromptCacheMarksResult {
  if (model.promptCache.kind === "automatic") {
    return { mode: "automatic", marks: [] };
  }
  if (model.wire !== "anthropic") {
    return { mode: "none", marks: [] };
  }
  const ttlSeconds = resolvePromptCacheTtlSeconds(model.promptCache, request.promptCacheRetention);
  if (ttlSeconds === null || !ANTHROPIC_EXPLICIT_CACHE_TTLS.has(ttlSeconds)) {
    return { mode: "none", marks: [] };
  }

  let firstSystemBlock: { messageIndex: number; blockIndex: number } | null = null;
  const wireTurns: Array<{
    role: "user" | "assistant";
    lastMessageIndex: number;
    lastBlockIndex: number;
  }> = [];

  for (let messageIndex = 0; messageIndex < request.messages.length; messageIndex++) {
    const message = request.messages[messageIndex];
    if (message.role === "system") {
      if (firstSystemBlock === null) {
        const blockIndex = message.content.findIndex(
          (part) => part.type === "text" && part.text.length > 0,
        );
        if (blockIndex >= 0) {
          firstSystemBlock = { messageIndex, blockIndex };
        }
      }
      continue;
    }

    const mapped = mapCanonicalTurn(message);
    if (!mapped) continue;

    const previous = wireTurns.at(-1);
    if (previous && previous.role === mapped.role) {
      previous.lastMessageIndex = messageIndex;
      previous.lastBlockIndex = mapped.lastBlockIndex;
    } else {
      wireTurns.push({
        role: mapped.role,
        lastMessageIndex: messageIndex,
        lastBlockIndex: mapped.lastBlockIndex,
      });
    }
  }

  const plan = selectAnthropicCacheBreakpoints(
    request.tools?.length ?? 0,
    firstSystemBlock ? 1 : 0,
    wireTurns.map((turn) => turn.role),
  );

  const marks: PromptCacheMark[] = [];
  if (plan.toolIndex !== null) {
    marks.push({ target: "tools", toolIndex: plan.toolIndex });
  }
  if (plan.systemBlockIndex !== null && firstSystemBlock !== null) {
    marks.push({
      target: "system",
      messageIndex: firstSystemBlock.messageIndex,
      blockIndex: firstSystemBlock.blockIndex,
    });
  }
  for (const wireIndex of plan.messageIndices) {
    const turn = wireTurns[wireIndex];
    marks.push({
      target: "message",
      messageIndex: turn.lastMessageIndex,
      blockIndex: turn.lastBlockIndex,
    });
  }

  return { mode: "explicit", ttlSeconds, marks };
}
