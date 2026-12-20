import type { GenerateRequest, ModelInfo, ResolvedCall } from "../../domain/index.js";
import {
  type ConversationTarget,
  cacheBreakpoints,
  cacheControlFor,
  mapAnthropicConversation,
} from "./request-map.js";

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

/**
 * The explicit prompt-cache marks the gateway places for a canonical request, as indices into
 * `request.messages` and each message's `content`. It runs the Anthropic adapter's own mapping,
 * so the call (`resolveCall`) matters: reasoning a call drops can merge two user turns into one.
 */
export function resolvePromptCacheMarks(
  request: Pick<GenerateRequest, "messages" | "tools">,
  model: ConversationTarget & Pick<ModelInfo, "promptCache">,
  call: Pick<ResolvedCall, "cacheTtlSeconds" | "reasoning">,
): PromptCacheMarksResult {
  if (model.promptCache.kind === "automatic") return { mode: "automatic", marks: [] };
  const ttlSeconds = call.cacheTtlSeconds;
  if (model.wire !== "anthropic" || ttlSeconds === null || !cacheControlFor(model, call)) {
    return { mode: "none", marks: [] };
  }

  const { messages, lastParts, system } = mapAnthropicConversation(request.messages, model, call);
  const plan = cacheBreakpoints(request.tools?.length ?? 0, system.length, messages);
  const marks: PromptCacheMark[] = [];
  if (plan.toolIndex !== null) marks.push({ target: "tools", toolIndex: plan.toolIndex });
  if (plan.systemBlockIndex !== null) {
    const { messageIndex, partIndex } = system[plan.systemBlockIndex].part;
    marks.push({ target: "system", messageIndex, blockIndex: partIndex });
  }
  for (const index of plan.messageIndices) {
    const { messageIndex, partIndex } = lastParts[index];
    marks.push({ target: "message", messageIndex, blockIndex: partIndex });
  }
  return { mode: "explicit", ttlSeconds, marks };
}
