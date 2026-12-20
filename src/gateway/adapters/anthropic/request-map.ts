import type {
  BetaContentBlockParam,
  BetaOutputConfig,
  BetaTextBlockParam,
  BetaThinkingBlockBinding,
  BetaThinkingConfigParam,
  BetaTool,
  BetaCacheControlEphemeral as CacheControl,
  MessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type {
  ContentPart,
  GenerateRequest,
  MediaPart,
  Message,
  ModelInfo,
  ResolvedCall,
  TextPart,
  Tool,
  ToolResultPart,
} from "../../domain/index.js";
import { wireMediaSource } from "../../domain/media.js";
import { selectAnthropicCacheBreakpoints } from "../../domain/prompt-cache-marks.js";
import { anthropicToolSchema } from "./tool-schema.js";

/** The `cache_control` each supported lifetime, in seconds, is sent as. */
const CACHE_CONTROL_BY_TTL = new Map<number, CacheControl>([
  [5 * 60, { type: "ephemeral", ttl: "5m" }],
  [60 * 60, { type: "ephemeral", ttl: "1h" }],
]);

export function assertModelOnWire(
  model: Pick<ModelInfo, "id" | "promptCache" | "reasoning" | "maxOutputTokens">,
): void {
  const budget = model.reasoning.anthropicThinkingBudgetTokens;
  if (
    budget !== undefined &&
    (!Number.isInteger(budget) || budget < 1024 || budget >= model.maxOutputTokens)
  ) {
    throw new Error(
      `Thinking budget for ${model.id} must be an integer from 1024 to below maxOutputTokens`,
    );
  }
  const { kind, shortTtlSeconds, longTtlSeconds } = model.promptCache;
  if (kind !== "explicit") return;
  for (const ttl of [shortTtlSeconds, longTtlSeconds]) {
    if (ttl === null || !CACHE_CONTROL_BY_TTL.has(ttl)) {
      throw new Error(`Explicit prompt cache TTL for ${model.id} must be 5 minutes or 1 hour`);
    }
  }
}

type AnthropicContentBlock = Extract<
  BetaContentBlockParam,
  {
    type:
      | "text"
      | "image"
      | "document"
      | "tool_use"
      | "tool_result"
      | "thinking"
      | "redacted_thinking";
  }
>;
type MediaBlock = Extract<AnthropicContentBlock, { type: "image" | "document" }>;
type WireMessage = { role: "user" | "assistant"; content: string | AnthropicContentBlock[] };

type MapTarget = Pick<ModelInfo, "id" | "providerModelId" | "provider" | "wire">;
type ThinkingConfig = Extract<
  BetaThinkingConfigParam,
  { type: "adaptive" | "enabled" | "disabled" }
>;

const INVALID_TOOL_ID_CHAR = /[^a-zA-Z0-9_-]/;

function anthropicToolCallId(id: string): string {
  if (id.length > 0 && id.length <= 64 && !INVALID_TOOL_ID_CHAR.test(id)) return id;
  // Hash the original, not the prefix: truncation and replacement can both erase distinctions.
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < id.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(id.charCodeAt(i))) * 0x100000001b3n);
  }
  const prefix = id.slice(0, 47).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${prefix}_${hash.toString(16).padStart(16, "0")}`;
}

function mapMediaToAnthropicBlock(part: MediaPart, target: MapTarget): MediaBlock {
  const media = wireMediaSource(target, part);
  const source =
    "url" in media
      ? { type: "url" as const, url: media.url }
      : { type: "base64" as const, data: media.data, media_type: media.mediaType };
  return media.kind === "image"
    ? {
        type: "image",
        source: source as Extract<AnthropicContentBlock, { type: "image" }>["source"],
      }
    : {
        type: "document",
        source: source as Extract<AnthropicContentBlock, { type: "document" }>["source"],
      };
}

function mapContentPartToAnthropicBlock(
  part: ContentPart,
  target: MapTarget,
  thinking: ThinkingConfig | undefined,
): AnthropicContentBlock | null {
  switch (part.type) {
    case "text":
      if (part.text.length === 0) return null;
      return {
        type: "text" as const,
        text: part.text,
      };
    case "media":
      return mapMediaToAnthropicBlock(part, target);
    case "tool_use":
      return {
        type: "tool_use" as const,
        id: anthropicToolCallId(part.toolCallId),
        name: part.toolName,
        input: part.input,
      };
    case "tool_result":
      return mapToolResult(part, target);
    case "reasoning": {
      const origin = part.providerOptions?.meridian;
      if (
        thinking?.type === "disabled" ||
        origin?.provider !== target.provider ||
        (!thinking?.block_binding && origin.model !== target.id)
      ) {
        return null;
      }
      const anthropic = part.providerOptions?.anthropic;
      if (anthropic?.redacted === true && typeof anthropic.data === "string") {
        return {
          type: "redacted_thinking" as const,
          data: anthropic.data,
        };
      }
      if (typeof anthropic?.signature === "string" && anthropic.signature.length > 0) {
        return {
          type: "thinking" as const,
          thinking: part.text,
          signature: anthropic.signature,
        };
      }
      return null;
    }
  }
}

/**
 * A tool result with text only keeps the string shorthand. Media goes inside the result, except
 * an `is_error` result: Anthropic rejects media there, so it carries text only and its media
 * are returned separately to follow the tool results in the same user message.
 */
function mapToolResult(part: ToolResultPart, target: MapTarget): AnthropicContentBlock {
  const text = part.content
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
  const media = part.content.filter((p): p is MediaPart => p.type === "media");
  const inside = media.length > 0 && !part.isError;
  const content = inside
    ? part.content
        .map((p) =>
          p.type === "text"
            ? p.text.length > 0
              ? { type: "text" as const, text: p.text }
              : null
            : mapMediaToAnthropicBlock(p, target),
        )
        .filter((block) => block !== null)
    : text;
  return {
    type: "tool_result" as const,
    tool_use_id: anthropicToolCallId(part.toolCallId),
    ...(content.length > 0 ? { content } : {}),
    is_error: part.isError ?? false,
  };
}

function textFromParts(parts: ContentPart[]): string {
  return parts
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function mapMessage(
  message: Message,
  target: MapTarget,
  thinking: ThinkingConfig | undefined,
): WireMessage | null {
  if (message.role === "system") return null;

  if (message.role === "tool") {
    const results = message.content.filter((p) => p.type === "tool_result");
    const blocks = [
      ...results.map((p) => mapToolResult(p, target)),
      // An error result's media follow the tool results as ordinary user content.
      ...results
        .filter((p) => p.isError)
        .flatMap((p) => p.content.filter((c) => c.type === "media"))
        .map((p) => mapMediaToAnthropicBlock(p, target)),
    ];
    return blocks.length > 0 ? { role: "user", content: blocks } : null;
  }

  const hasOnlyText = message.content.every((p) => p.type === "text");
  if (hasOnlyText && message.content.length > 0) {
    const text = textFromParts(message.content);
    if (text.length === 0) return null;
    return { role: message.role, content: text };
  }

  const blocks = message.content
    .map((part) => mapContentPartToAnthropicBlock(part, target, thinking))
    .filter((p): p is AnthropicContentBlock => p !== null);
  return blocks.length > 0 ? { role: message.role, content: blocks } : null;
}

function messageContentBlocks(content: WireMessage["content"]): AnthropicContentBlock[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : [...content];
}

// DeepSeek accepts this placeholder without the signature the Claude SDK type requires.
const EMPTY_THINKING = { type: "thinking", thinking: "" } as AnthropicContentBlock;

function blockIsThinking(
  block: AnthropicContentBlock,
): block is Extract<AnthropicContentBlock, { type: "thinking" | "redacted_thinking" }> {
  return block.type === "thinking" || block.type === "redacted_thinking";
}

/** DeepSeek thinking mode (and Anthropic thinking) require thinking before tool_use. */
function ensureThinkingBeforeToolUse(messages: WireMessage[]): WireMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant") return message;
    const blocks = messageContentBlocks(message.content);
    const hasToolUse = blocks.some((block) => block.type === "tool_use");
    if (!hasToolUse || blocks.some(blockIsThinking)) return message;
    return {
      ...message,
      content: [EMPTY_THINKING, ...blocks],
    };
  });
}

function mergeConsecutiveSameRole(messages: WireMessage[]): WireMessage[] {
  const merged: WireMessage[] = [];

  for (const message of messages) {
    const previous = merged.at(-1);
    if (!previous || previous.role !== message.role) {
      merged.push(message);
      continue;
    }

    const content = [
      ...messageContentBlocks(previous.content),
      ...messageContentBlocks(message.content),
    ];
    merged[merged.length - 1] = {
      ...previous,
      content,
    };
  }

  return merged;
}

function extractSystemBlocks(messages: Message[]): string[] {
  return messages
    .flatMap((m) => (m.role === "system" ? m.content : []))
    .filter((p): p is TextPart => p.type === "text" && p.text.length > 0)
    .map((p) => p.text);
}

/** Thinking blocks cannot carry a cache mark. */
function markLastBlock(
  content: WireMessage["content"],
  cacheControl: CacheControl,
): AnthropicContentBlock[] {
  const blocks = messageContentBlocks(content);
  const last = blocks.length - 1;
  const block = blocks[last];
  if (!blockIsThinking(block)) {
    blocks[last] = { ...block, cache_control: cacheControl };
  }
  return blocks;
}

/**
 * Mark up to 4 cache breakpoints within Anthropic's limit:
 * 1. Last tool definition (shared across chats with the same tool surface).
 * 2. First system block (static agent prompt); later system blocks carry per-chat context unmarked.
 * 3. Last block of the two most recent wire user messages.
 */
function markCachePrefix(
  tools: BetaTool[] | undefined,
  systemBlocks: readonly string[],
  messages: WireMessage[],
  cacheControl: CacheControl,
): {
  tools: BetaTool[] | undefined;
  system: BetaTextBlockParam[] | undefined;
  messages: WireMessage[];
} {
  const plan = selectAnthropicCacheBreakpoints(
    tools?.length ?? 0,
    systemBlocks.length,
    messages.map((message) => message.role),
  );

  let markedTools = tools;
  if (tools && plan.toolIndex !== null) {
    markedTools = [...tools];
    markedTools[plan.toolIndex] = { ...markedTools[plan.toolIndex], cache_control: cacheControl };
  }

  const system: BetaTextBlockParam[] | undefined =
    systemBlocks.length > 0
      ? systemBlocks.map((text, index) =>
          index === plan.systemBlockIndex
            ? { type: "text", text, cache_control: cacheControl }
            : { type: "text", text },
        )
      : undefined;

  const marked = [...messages];
  for (const index of plan.messageIndices) {
    const message = marked[index];
    marked[index] = { ...message, content: markLastBlock(message.content, cacheControl) };
  }
  return {
    tools: markedTools,
    system,
    messages: marked,
  };
}

function mapTools(tools: Tool[] | undefined, projectSchema: boolean): BetaTool[] | undefined {
  if (!tools?.length) return undefined;

  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: (projectSchema
      ? anthropicToolSchema(tool.inputSchema)
      : tool.inputSchema) as BetaTool.InputSchema,
  }));
}

function mapThinking(
  support: ModelInfo["reasoning"],
  effort: string | undefined,
): ThinkingConfig | undefined {
  if (effort === "none") return { type: "disabled" };
  const block_binding: BetaThinkingBlockBinding = { prefix_mismatch_behavior: "drop_block" };
  if (support.anthropicThinkingBudgetTokens !== undefined) {
    return { type: "enabled", budget_tokens: support.anthropicThinkingBudgetTokens, block_binding };
  }
  if (support.efforts.some((level) => level !== "none")) return { type: "adaptive", block_binding };
}

export function toAnthropicMessageParams(
  request: GenerateRequest,
  model: Pick<
    ModelInfo,
    | "id"
    | "providerModelId"
    | "provider"
    | "wire"
    | "maxOutputTokens"
    | "reasoning"
    | "promptCache"
    | "projectToolSchema"
  >,
  call: ResolvedCall,
): MessageCreateParamsStreaming {
  // Only an explicit-cache model gets cache_control: DeepSeek, on this adapter, caches on its own.
  const cacheControl =
    model.promptCache.kind === "explicit" && call.cacheTtlSeconds !== null
      ? CACHE_CONTROL_BY_TTL.get(call.cacheTtlSeconds)
      : undefined;
  const effort = call.reasoning === "default" ? undefined : call.reasoning.effort;
  const thinking = mapThinking(model.reasoning, effort);
  const tools = mapTools(request.tools, model.projectToolSchema === true);
  const messages = mergeConsecutiveSameRole(
    request.messages
      .map((message) => mapMessage(message, model, thinking))
      .filter((m): m is WireMessage => m !== null),
  );

  const repaired =
    model.reasoning.thinksByDefault && thinking?.type !== "disabled"
      ? ensureThinkingBeforeToolUse(messages)
      : messages;
  const systemBlocks = extractSystemBlocks(request.messages);
  const {
    tools: wireTools,
    system,
    messages: wireMessages,
  } = cacheControl
    ? markCachePrefix(tools, systemBlocks, repaired, cacheControl)
    : {
        tools,
        system: systemBlocks.length > 0 ? systemBlocks.join("\n\n") : undefined,
        messages: repaired,
      };

  return {
    model: model.providerModelId ?? model.id,
    max_tokens: model.maxOutputTokens,
    messages: wireMessages,
    stream: true,
    ...(system !== undefined ? { system } : {}),
    ...(wireTools ? { tools: wireTools } : {}),
    ...(effort !== undefined && effort !== "none"
      ? { output_config: { effort: effort as BetaOutputConfig["effort"] } }
      : {}),
    ...(thinking ? { thinking } : {}),
  };
}
