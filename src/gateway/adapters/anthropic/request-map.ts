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
import { anthropicToolSchema } from "./tool-schema.js";

/** The `cache_control` each supported lifetime, in seconds, is sent as. */
const CACHE_CONTROL_BY_TTL = new Map<number, CacheControl>([
  [5 * 60, { type: "ephemeral", ttl: "5m" }],
  [60 * 60, { type: "ephemeral", ttl: "1h" }],
]);

/** The `cache_control` this call's breakpoints carry, or none when the call places no marks. */
export function cacheControlFor(
  model: Pick<ModelInfo, "promptCache">,
  call: Pick<ResolvedCall, "cacheTtlSeconds">,
): CacheControl | undefined {
  // Only an explicit-cache model gets cache_control: DeepSeek, on this adapter, caches on its own.
  return model.promptCache.kind === "explicit" && call.cacheTtlSeconds !== null
    ? CACHE_CONTROL_BY_TTL.get(call.cacheTtlSeconds)
    : undefined;
}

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
/** A canonical part, by its message's index in `request.messages` and its index in that message. */
interface PartRef {
  messageIndex: number;
  partIndex: number;
}
/** A wire message and the canonical part its last block came from. */
type SourcedMessage = { message: WireMessage; lastPart: PartRef };

type MapTarget = Pick<ModelInfo, "id" | "providerModelId" | "provider" | "wire">;
export type ConversationTarget = MapTarget & Pick<ModelInfo, "reasoning">;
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
  messageIndex: number,
  target: MapTarget,
  thinking: ThinkingConfig | undefined,
): SourcedMessage | null {
  if (message.role === "system") return null;
  const sourced = (content: WireMessage["content"], partIndex: number): SourcedMessage => ({
    message: { role: message.role === "assistant" ? "assistant" : "user", content },
    lastPart: { messageIndex, partIndex },
  });

  if (message.role === "tool") {
    const results = message.content.flatMap((part, partIndex) =>
      part.type === "tool_result" ? [{ part, partIndex }] : [],
    );
    // An error result's media follow the tool results as ordinary user content.
    const errorMedia = results
      .filter(({ part }) => part.isError)
      .flatMap(({ part, partIndex }) =>
        part.content.flatMap((c) => (c.type === "media" ? [{ media: c, partIndex }] : [])),
      );
    const blocks = [
      ...results.map(({ part }) => mapToolResult(part, target)),
      ...errorMedia.map(({ media }) => mapMediaToAnthropicBlock(media, target)),
    ];
    const last = errorMedia.at(-1) ?? results.at(-1);
    return last ? sourced(blocks, last.partIndex) : null;
  }

  const hasOnlyText = message.content.every((p) => p.type === "text");
  if (hasOnlyText && message.content.length > 0) {
    const text = textFromParts(message.content);
    if (text.length === 0) return null;
    const lastText = message.content.reduce(
      (last, p, index) => (p.type === "text" && p.text.length > 0 ? index : last),
      -1,
    );
    return sourced(text, lastText);
  }

  const blocks = message.content.flatMap((part, partIndex) => {
    const block = mapContentPartToAnthropicBlock(part, target, thinking);
    return block ? [{ block, partIndex }] : [];
  });
  const last = blocks.at(-1);
  return last
    ? sourced(
        blocks.map(({ block }) => block),
        last.partIndex,
      )
    : null;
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

function mergeConsecutiveSameRole(messages: SourcedMessage[]): SourcedMessage[] {
  const merged: SourcedMessage[] = [];

  for (const sourced of messages) {
    const previous = merged.at(-1);
    if (!previous || previous.message.role !== sourced.message.role) {
      merged.push(sourced);
      continue;
    }

    const content = [
      ...messageContentBlocks(previous.message.content),
      ...messageContentBlocks(sourced.message.content),
    ];
    merged[merged.length - 1] = {
      message: { ...previous.message, content },
      lastPart: sourced.lastPart,
    };
  }

  return merged;
}

function extractSystemBlocks(messages: readonly Message[]): Array<{ text: string; part: PartRef }> {
  return messages.flatMap((m, messageIndex) =>
    m.role === "system"
      ? m.content.flatMap((p, partIndex) =>
          p.type === "text" && p.text.length > 0
            ? [{ text: p.text, part: { messageIndex, partIndex } }]
            : [],
        )
      : [],
  );
}

/**
 * The conversation as Anthropic receives it: wire messages after merging and thinking repair,
 * the canonical part behind each one's last block, and the system text blocks.
 */
export function mapAnthropicConversation(
  messages: readonly Message[],
  model: ConversationTarget,
  call: Pick<ResolvedCall, "reasoning">,
) {
  const effort = call.reasoning === "default" ? undefined : call.reasoning.effort;
  const thinking = mapThinking(model.reasoning, effort);
  const merged = mergeConsecutiveSameRole(
    messages.flatMap((message, index) => mapMessage(message, index, model, thinking) ?? []),
  );
  const wire = merged.map((m) => m.message);
  return {
    effort,
    thinking,
    messages:
      model.reasoning.thinksByDefault && thinking?.type !== "disabled"
        ? ensureThinkingBeforeToolUse(wire)
        : wire,
    lastParts: merged.map((m) => m.lastPart),
    system: extractSystemBlocks(messages),
  };
}

/**
 * Up to 4 cache breakpoints within Anthropic's limit:
 * 1. Last tool definition (shared across chats with the same tool surface).
 * 2. First system block (static agent prompt); later system blocks carry per-chat context unmarked.
 * 3. Last block of the two most recent wire user messages.
 */
export function cacheBreakpoints(
  toolCount: number,
  systemBlockCount: number,
  messages: readonly Pick<WireMessage, "role">[],
): { toolIndex: number | null; systemBlockIndex: number | null; messageIndices: number[] } {
  const messageIndices: number[] = [];
  for (let index = messages.length - 1; index >= 0 && messageIndices.length < 2; index--) {
    if (messages[index].role === "user") messageIndices.unshift(index);
  }
  return {
    toolIndex: toolCount > 0 ? toolCount - 1 : null,
    systemBlockIndex: systemBlockCount > 0 ? 0 : null,
    messageIndices,
  };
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
  const plan = cacheBreakpoints(tools?.length ?? 0, systemBlocks.length, messages);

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
    // Stream tool JSON fragments as they are generated instead of buffering each parameter
    // server-side until complete, which causes multi-minute silences on large writes/commands.
    eager_input_streaming: true,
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
  const cacheControl = cacheControlFor(model, call);
  const tools = mapTools(request.tools, model.projectToolSchema === true);
  const {
    effort,
    thinking,
    messages: repaired,
    system: systemParts,
  } = mapAnthropicConversation(request.messages, model, call);
  const systemBlocks = systemParts.map((block) => block.text);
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
    max_tokens: request.maxOutputTokens ?? model.maxOutputTokens,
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
