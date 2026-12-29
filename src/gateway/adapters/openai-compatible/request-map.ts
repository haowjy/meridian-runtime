/**
 * OpenAI-compatible request mapper: converts canonical GenerateRequests into
 * Chat Completions request bodies (messages, tools, response_format). Owns the
 * canonical→chat-completions translation.
 *
 * Key decisions:
 * - Tool-result messages (role="tool") use the Chat Completions `tool` role
 *   with `tool_call_id` referencing the original call.
 * - Assistant messages with tool_use parts emit both a text `content` field
 *   (possibly null) and a `tool_calls` array, matching the Chat Completions
 *   assistant-message shape.
 * - Media parts trigger array-format content (text + image_url/file blocks);
 *   text-only messages use the simpler string content format.
 * - A tool result's media go in one user message right after the run of tool
 *   messages (the `tool` role takes text only), each preceded by a line naming its
 *   tool call, not stringified into the result.
 * - `stream_options: { include_usage: true }` is always set so the final
 *   chunk carries cumulative token usage (per OpenAI streaming docs).
 * - Reasoning: a resolved effort goes out as `reasoning_effort`, `none` included
 *   (this wire spells it); `default` sends nothing (the model's default applies).
 * - No prompt-cache marks are sent: the models on this adapter cache automatically. The
 *   conversation key goes out only under the field the host names (`promptCacheKeyField`).
 * - Thinking goes back only to a host with `reasoningDetails`, only to the provider and model that
 *   wrote it, and not when the call switches thinking off.
 */
import type OpenAI from "openai";

import type {
  ContentPart,
  GenerateRequest,
  MediaPart,
  Message,
  ModelInfo,
  ResolvedCall,
  TextPart,
  Tool,
} from "../../domain/index.js";
import { wireMediaSource } from "../../domain/media.js";

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatContentPart = OpenAI.Chat.Completions.ChatCompletionContentPart;
type MediaTarget = Pick<ModelInfo, "wire" | "imageLinks">;
type MapTarget = MediaTarget &
  Pick<ModelInfo, "id" | "provider" | "providerModelId"> & { replaysThinking: boolean };

function textFromParts(parts: readonly ContentPart[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}

/** Images go by link (where the host fetches them) or as a data URL; a PDF is bytes only (`file` with a filename), as Chat Completions has no file URL. */
function mapMedia(part: MediaPart, target: MediaTarget): ChatContentPart {
  const media = wireMediaSource(target, part);
  if (media.kind === "image") {
    const url = "url" in media ? media.url : `data:${media.mediaType};base64,${media.data}`;
    return { type: "image_url", image_url: { url } };
  }
  if ("url" in media) throw new Error("Chat Completions has no file URL for a PDF");
  return {
    type: "file",
    file: { filename: media.filename, file_data: `data:${media.mediaType};base64,${media.data}` },
  };
}

/**
 * Map canonical ContentPart[] to Chat Completions content.
 * Text-only messages use the string shorthand; messages with media use the
 * array format. Non-text/non-media parts are silently dropped because Chat
 * Completions has no native reasoning_part or tool_use_part in user/assistant
 * message content.
 */
function mapContentParts(parts: ContentPart[], target: MediaTarget): string | ChatContentPart[] {
  if (!parts.some((p) => p.type === "media")) return textFromParts(parts);

  const mapped: ChatContentPart[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text.length > 0)
      mapped.push({ type: "text", text: part.text });
    else if (part.type === "media") mapped.push(mapMedia(part, target));
  }
  return mapped;
}

function mapSystemMessage(
  message: Message,
): OpenAI.Chat.Completions.ChatCompletionMessageParam | null {
  const parts = message.content
    .filter((p): p is TextPart => p.type === "text" && p.text.length > 0)
    .map((p) => p.text);
  return parts.length > 0 ? { role: "system", content: parts.join("\n\n") } : null;
}

function hasContent(
  content: string | OpenAI.Chat.Completions.ChatCompletionContentPart[] | null,
): boolean {
  if (content === null) return false;
  if (typeof content === "string") return content.length > 0;
  return content.length > 0;
}

function mapToolMessages(message: Extract<Message, { role: "tool" }>): ChatMessage[] {
  const mapped: ChatMessage[] = [];
  for (const result of message.content) {
    if (result.type !== "tool_result") continue;
    const text = textFromParts(result.content);
    const hasMedia = result.content.some((p) => p.type === "media");
    mapped.push({
      role: "tool",
      tool_call_id: result.toolCallId,
      content: text.length > 0 || !hasMedia ? text : "(attachments follow)",
    });
  }
  return mapped;
}

/** The user message that carries a run of tool messages' media, or null when they had none. */
function toolMediaMessage(
  run: Array<Extract<Message, { role: "tool" }>>,
  target: MediaTarget,
): ChatMessage | null {
  const content: ChatContentPart[] = [];
  for (const message of run) {
    for (const result of message.content) {
      if (result.type !== "tool_result") continue;
      const media = result.content.filter((p) => p.type === "media");
      if (media.length === 0) continue;
      content.push({
        type: "text",
        text: `Attachments from the result of tool call ${result.toolCallId}:`,
      });
      for (const part of media) content.push(mapMedia(part, target));
    }
  }
  return content.length > 0 ? { role: "user", content } : null;
}

/** Map a message list; a run of tool messages is followed by one user message with their media. */
function mapMessages(messages: Message[], target: MapTarget): ChatMessage[] {
  const mapped: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "tool") {
      const next = mapMessage(messages[i], target);
      if (next) mapped.push(next);
      continue;
    }
    const run: Array<Extract<Message, { role: "tool" }>> = [];
    while (i < messages.length && messages[i].role === "tool") {
      run.push(messages[i++] as Extract<Message, { role: "tool" }>);
    }
    i--;
    for (const message of run) {
      mapped.push(...mapToolMessages(message));
    }
    const media = toolMediaMessage(run, target);
    if (media) mapped.push(media);
  }
  return mapped;
}

/** OpenRouter's names for models that refuse thinking without its signature, as a stopped reply leaves it. */
const REFUSES_UNSIGNED = /^~?(anthropic\/|google\/gemini)/;

/** An assistant message's own thinking, as OpenRouter streamed it. */
function mapThinking(
  parts: readonly ContentPart[],
  { replaysThinking, provider, id, providerModelId }: MapTarget,
): { reasoning_details?: unknown[] } {
  if (!replaysThinking) return {};
  const refusesUnsigned = REFUSES_UNSIGNED.test(providerModelId ?? id);
  const details = parts.flatMap((part) => {
    if (part.type !== "reasoning") return [];
    const { meridian, openrouter } = part.providerOptions ?? {};
    if (meridian?.provider !== provider || meridian?.model !== id) return [];
    const kept = openrouter?.reasoning_details;
    return Array.isArray(kept)
      ? kept.filter(
          ({ type, signature }) => !(refusesUnsigned && type === "reasoning.text" && !signature),
        )
      : [];
  });
  return details.length > 0 ? { reasoning_details: details } : {};
}

/**
 * Map a canonical Message to a Chat Completions message param.
 *
 * Role mapping: assistant with tool_use parts → assistant with tool_calls array;
 * other roles pass through directly. Messages with empty content are
 * filtered out (null return).
 */
function mapMessage(message: Message, target: MapTarget): ChatMessage | null {
  if (message.role === "system") return mapSystemMessage(message);

  const thinking = message.role === "assistant" ? mapThinking(message.content, target) : {};
  if (message.role === "assistant") {
    const toolUses = message.content.filter((p) => p.type === "tool_use");
    if (toolUses.length > 0) {
      return {
        ...thinking,
        role: "assistant",
        content: textFromParts(message.content) || null,
        tool_calls: toolUses.map((tu) => ({
          id: tu.toolCallId,
          type: "function" as const,
          function: {
            name: tu.toolName,
            arguments: JSON.stringify(tu.input),
          },
        })),
      };
    }
  }

  const content = mapContentParts(message.content, target);
  if (!hasContent(content)) return null;

  return {
    ...thinking,
    role: message.role,
    content,
  } as OpenAI.Chat.Completions.ChatCompletionMessageParam;
}

/**
 * Map canonical Tool[] to Chat Completions tools.
 * Each function tool becomes a `function` tool with name,
 * description, and parameters (inputSchema).
 */
function mapTools(
  tools: Tool[] | undefined,
): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

/** The SDK type predates `max`; models whose row allows it accept it. */
function mapReasoningEffort(
  reasoning: ResolvedCall["reasoning"],
): OpenAI.Chat.Completions.ChatCompletionCreateParams["reasoning_effort"] {
  return typeof reasoning === "object" ? (reasoning.effort as "high") : undefined;
}

/**
 * Assemble the full ChatCompletionCreateParams from a canonical
 * GenerateRequest. Always sets stream:true and stream_options with
 * include_usage:true (per OpenAI streaming docs) so the final chunk
 * carries cumulative token counts.
 */
export function toOpenAIChatCompletionParams(
  request: GenerateRequest,
  model: Pick<
    ModelInfo,
    "id" | "provider" | "providerModelId" | "wire" | "imageLinks" | "extraBody"
  >,
  call: ResolvedCall,
  options?: { continuousUsageStats?: true; promptCacheKeyField?: string; reasoningDetails?: true },
): OpenAI.Chat.Completions.ChatCompletionCreateParams {
  return {
    // Host-configured fields come first, so neither can replace a field the gateway sets below.
    ...model.extraBody,
    ...(options?.promptCacheKeyField && request.promptCacheKey
      ? { [options.promptCacheKeyField]: request.promptCacheKey }
      : {}),
    model: model.providerModelId ?? model.id,
    messages: mapMessages(request.messages, {
      ...model,
      replaysThinking:
        Boolean(options?.reasoningDetails) && mapReasoningEffort(call.reasoning) !== "none",
    }),
    tools: mapTools(request.tools),
    reasoning_effort: mapReasoningEffort(call.reasoning),
    stream: true,
    ...(request.maxOutputTokens === undefined ? {} : { max_tokens: request.maxOutputTokens }),
    stream_options: (options?.continuousUsageStats
      ? { include_usage: true, continuous_usage_stats: true }
      : {
          include_usage: true,
        }) as OpenAI.Chat.Completions.ChatCompletionStreamOptions,
  };
}
