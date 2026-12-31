/**
 * OpenAI-compatible stream accumulator: folds Chat Completions streaming chunks
 * into canonical StreamEvents and a final GenerateResult. This adapter targets
 * providers that expose OpenAI's Chat Completions shape rather than the newer
 * Responses item stream, so ordering information is less expressive: text is a
 * choice-level delta stream, while tool calls are keyed by `delta.tool_calls[n].index`.
 *
 * Key decision: preserve the Chat Completions semantics directly. Text is kept
 * in a single assistant text buffer because the protocol does not expose stable
 * content-block positions for separate text parts; tool calls are accumulated by
 * their `tool_calls[].index` (the required fragment-grouping key per the
 * ChatCompletionChunk.Choice.Delta.ToolCall SDK shape) so interleaved argument
 * fragments rebuild the correct ToolCall entries.
 *
 * Provider-protocol facts this file relies on (checked against the `openai` SDK types and docs):
 * - Chat Completions `finish_reason` on streaming chunks is `'stop' | 'length'
 *   | 'tool_calls' | 'content_filter' | 'function_call' | null` (SDK-confirmed).
 *   `null` means the stream is still in progress; only the final content chunk
 *   carries a non-null finish_reason.
 * - `usage` on streamed chat chunks is only present when
 *   `stream_options: { include_usage: true }` is set. It is null on earlier
 *   chunks; the final chunk may be empty apart from usage. Interrupted or
 *   cancelled streams may never deliver the final usage chunk (docs warning).
 * - `tool_calls[].index` is a required field on Delta.ToolCall (SDK-confirmed)
 *   and is the stable identity for one tool call within the streamed assistant
 *   message. ID, name, and arguments for the same index can be split across
 *   multiple chunks.
 * - There is NO separate reasoning channel in the OpenAI Chat Completions
 *   protocol. `reasoning_content` (e.g., DeepSeek) and OpenRouter's `reasoning`
 *   and `reasoning_details` are provider-specific and outside the OpenAI SDK
 *   surface — they are read via untyped property access on the delta object.
 */

import type {
  ContentPart,
  FinishReason,
  GenerateResult,
  StreamEvent,
  ToolCall,
} from "../../domain/index.js";
import { parseToolCallArguments } from "../../helpers/parse-tool-arguments.js";
import { assertValidUsage, type Usage } from "../../shapes/index.js";

interface StreamAccumulator {
  // Final content in the order this Chat Completions adapter can reconstruct.
  // Unlike Responses/Anthropic, the chat stream does not provide a source index
  // for separate text blocks, so text is flushed as one canonical TextPart.
  contentParts: ContentPart[];
  textBuffer: string;
  reasoningBuffer: string;
  /** Where the host streams visible thinking. */
  reasoningField: "reasoning" | "reasoning_content";
  /** Present when thinking goes back to the model that wrote it. */
  reasoningDetails: ReasoningDetail[] | undefined;
  // Chat Completions streams tool calls as an array of deltas keyed by
  // `tool_calls[].index` — a required field on Delta.ToolCall (SDK-confirmed).
  // The same index receives the id/name and successive argument JSON fragments,
  // sometimes across different chunks.
  toolCalls: Map<number, { id?: string; name: string; arguments: string; pendingDeltas: string[] }>;
  usage: Usage;
  reportsCostUsd: boolean;
  costUsd: number | undefined;
  finishReason: FinishReason | null;
  model: string;
  provider: string;
  /** The id the provider gave this response, once it said it. */
  providerResponseId?: string;
}

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0 };
}

/**
 * OpenRouter's names for Claude. Its thinking is shown but not kept: Claude can refuse it once the
 * system prompt, tools or an earlier message changed, and Chat Completions has no way to ask for such
 * blocks to be dropped, as the Anthropic adapter does.
 */
const CLAUDE = /^~?anthropic\//;

export function createStreamAccumulator(
  model: string,
  provider: string,
  /** Set for a host with `reasoningDetails`: the name it knows the model by. */
  openRouterName?: string,
  reportsCostUsd = false,
): StreamAccumulator {
  return {
    contentParts: [],
    textBuffer: "",
    reasoningBuffer: "",
    reasoningField: openRouterName ? "reasoning" : "reasoning_content",
    reasoningDetails: openRouterName && !CLAUDE.test(openRouterName) ? [] : undefined,
    toolCalls: new Map(),
    usage: emptyUsage(),
    reportsCostUsd,
    costUsd: undefined,
    // Null until a choice names its finish: a body that ends before it was cut, not finished.
    finishReason: null,
    model,
    provider,
  };
}

export function flushTextBuffer(acc: StreamAccumulator): void {
  // The provider may split one assistant message over many content deltas. Delay
  // creating the canonical TextPart until the end so callers do not persist one
  // block per token/chunk.
  if (acc.textBuffer) {
    acc.contentParts.push({ type: "text", text: acc.textBuffer });
    acc.textBuffer = "";
  }
}

export function buildGenerateResult(acc: StreamAccumulator): GenerateResult {
  // Chat Completions has no final response object with reconstructed content, so
  // the GenerateResult is built entirely from accumulated deltas.
  if (acc.reasoningBuffer || acc.reasoningDetails?.length) {
    acc.contentParts.push({
      type: "reasoning",
      text: acc.reasoningBuffer,
      ...(acc.reasoningDetails?.length
        ? {
            providerOptions: {
              meridian: { provider: acc.provider, model: acc.model },
              openrouter: { reasoning_details: acc.reasoningDetails },
            },
          }
        : {}),
    });
    acc.reasoningBuffer = "";
  }
  flushTextBuffer(acc);

  const toolCalls: ToolCall[] = [];
  for (const [index, entry] of acc.toolCalls.entries()) {
    // Some compatible providers omit tool_call.id in early or all chunks. The
    // fallback is deterministic within the response so the canonical contract
    // still has an ID for tool_result references.
    const id = entry.id ?? `call_${index}`;
    const parsed = parseToolCallArguments(entry.arguments);
    const input = parsed.ok ? parsed.arguments : {};
    const parseError = parsed.ok ? undefined : { raw: parsed.raw, message: parsed.message };
    acc.contentParts.push({
      type: "tool_use",
      toolCallId: id,
      toolName: entry.name,
      input,
      ...(parseError ? { inputParseError: parseError } : {}),
    });
    toolCalls.push({
      id,
      name: entry.name,
      arguments: input,
      ...(parseError ? { argumentsParseError: parseError } : {}),
    });
  }

  return {
    content: [...acc.contentParts],
    toolCalls,
    finishReason: acc.finishReason,
    usage: acc.usage,
    ...(acc.costUsd === undefined ? {} : { costUsd: acc.costUsd }),
    model: acc.model,
    provider: acc.provider,
    ...(acc.providerResponseId ? { providerResponseId: acc.providerResponseId } : {}),
  };
}

function sameUsage(a: Usage, b: Usage): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningTokens === b.reasoningTokens &&
    a.cacheReadTokens === b.cacheReadTokens
  );
}

export function applyUsage(acc: StreamAccumulator, usage: Usage): void {
  // Usage is delivered out-of-band on chunks when stream_options includes
  // `include_usage` (and per-chunk when `continuous_usage_stats` is enabled).
  // Replace the accumulator with the provider's latest totals.
  acc.usage = usage;
}

export function mapFinishReason(
  reason: string | null | undefined,
  hasToolCalls: boolean,
): FinishReason {
  // Partial or filtered tool calls are not executable, even when assembled.
  if (reason === "length") return "max_tokens";
  if (reason === "content_filter") return "error";
  // Compatible providers may omit tool_calls on otherwise successful output.
  if (hasToolCalls || reason === "tool_calls") return "tool_use";
  return "end_turn";
}

/** One of OpenRouter's `reasoning_details`, kept with every field it came with. */
type ReasoningDetail = Record<string, unknown>;

/**
 * Joins a streamed fragment to the block it continues. Encrypted data and signed blocks are whole.
 * `index` is no guide: OpenRouter can leave it out, or give two blocks the same one.
 */
function addDetail(details: ReasoningDetail[], next: ReasoningDetail): void {
  const last = details.at(-1);
  const field = { "reasoning.text": "text", "reasoning.summary": "summary" }[String(next.type)];
  const another = last?.id != null && next.id != null && last.id !== next.id;
  if (!field || !last || last.type !== next.type || last.signature || another) {
    details.push({ ...next });
    return;
  }
  const joined = `${last[field] ?? ""}${next[field] ?? ""}`;
  for (const [key, value] of Object.entries(next)) if (value != null) last[key] = value;
  last[field] = joined;
}

const isCost = (value: unknown): value is number => typeof value === "number" && value >= 0;

export function* eventsFromOpenAIChunk(
  chunk: {
    id?: string;
    choices?: Array<{
      index?: number;
      delta?: {
        content?: string | null;
        tool_calls?: Array<{
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      finish_reason?: string | null;
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
      prompt_tokens_details?: { cached_tokens?: number };
      cost?: unknown;
      is_byok?: boolean;
      cost_details?: { upstream_inference_cost?: unknown } | null;
    } | null;
  },
  acc: StreamAccumulator,
): Generator<StreamEvent> {
  acc.providerResponseId ??= chunk.id || undefined;
  if (chunk.usage) {
    // OpenAI-compatible providers deliver cumulative usage on the final chunk
    // (or a trailing usage-only chunk) when stream_options.include_usage is
    // set. Map prompt/completion tokens and optional reasoning tokens into
    // canonical Usage. The SDK docs warn: interrupted streams may never deliver
    // this chunk.
    const inputTokens = chunk.usage.prompt_tokens ?? acc.usage.inputTokens;
    const outputTokens = chunk.usage.completion_tokens ?? acc.usage.outputTokens;
    const reasoningTokens =
      chunk.usage.completion_tokens_details?.reasoning_tokens ?? acc.usage.reasoningTokens;
    const cacheReadTokens =
      chunk.usage.prompt_tokens_details?.cached_tokens ??
      (acc.usage.cacheReadTokens !== undefined && acc.usage.cacheReadTokens <= inputTokens
        ? acc.usage.cacheReadTokens
        : undefined);
    const usage: Usage = {
      inputTokens,
      outputTokens,
      ...(reasoningTokens ? { reasoningTokens } : {}),
      ...(cacheReadTokens ? { cacheReadTokens } : {}),
    };
    assertValidUsage(usage);
    // With `is_byok`, OpenRouter called the host on the account's own key there: `cost` is only its
    // fee, and the host charges that account the rest.
    const { cost, is_byok, cost_details } = chunk.usage;
    const upstream = is_byok ? cost_details?.upstream_inference_cost : 0;
    if (acc.reportsCostUsd && isCost(cost) && isCost(upstream)) acc.costUsd = cost + upstream;
    if ((usage.inputTokens > 0 || usage.outputTokens > 0) && !sameUsage(usage, acc.usage)) {
      applyUsage(acc, usage);
      yield { type: "usage", usage };
    }
  }

  // This adapter consumes only the first streamed choice. The gateway API models
  // one assistant continuation per request, and request mapping never asks for
  // multiple choices. Usage-only terminal chunks intentionally continue through
  // the provider-neutral usage path above before this choice-specific exit.
  const choice = chunk.choices?.[0];
  if (!choice) return;

  // Compatible providers carry visible thinking in an extension of the delta.
  const extension = choice.delta as Record<string, unknown> | undefined;
  if (acc.reasoningDetails && Array.isArray(extension?.reasoning_details)) {
    for (const detail of extension.reasoning_details)
      if (detail) addDetail(acc.reasoningDetails, detail);
  }
  const reasoningContent = extension?.[acc.reasoningField];
  // OpenRouter spells thinking that came only encrypted as this text.
  if (
    typeof reasoningContent === "string" &&
    reasoningContent &&
    reasoningContent !== "[REDACTED]"
  ) {
    acc.reasoningBuffer += reasoningContent;
    yield { type: "reasoning.delta", text: reasoningContent };
  }

  if (choice.delta?.content) {
    // Choice-level text deltas have no per-part index. Accumulate into the
    // response text buffer and emit canonical text.delta without partIndex.
    acc.textBuffer += choice.delta.content;
    yield { type: "text.delta", text: choice.delta.content };
  }

  if (choice.delta?.tool_calls) {
    for (const tc of choice.delta.tool_calls) {
      // `index` is the required stable identity for one tool call within the
      // streamed assistant message (Delta.ToolCall.index, SDK-confirmed).
      // ID/name/arguments can be split across chunks for the same index; the
      // provider may omit `id` in early chunks and supply it later.
      const index = tc.index ?? 0;
      let entry = acc.toolCalls.get(index);
      if (!entry) {
        entry = {
          id: tc.id,
          name: tc.function?.name ?? "",
          arguments: "",
          pendingDeltas: [],
        };
        acc.toolCalls.set(index, entry);
      }
      if (tc.function?.name) entry.name = tc.function.name;
      if (tc.id) {
        // Once the provider supplies the durable tool-call ID, buffered argument
        // fragments can be emitted as canonical tool_call.delta events tied to
        // that ID. Some compatible providers omit ID in early or all chunks;
        // buildGenerateResult falls back to a deterministic `call_<index>` ID.
        entry.id = tc.id;
        for (const argumentsDelta of entry.pendingDeltas.splice(0)) {
          yield {
            type: "tool_call.delta",
            id: entry.id,
            name: entry.name,
            argumentsDelta,
          };
        }
      }
      if (tc.function?.arguments) {
        // Arguments are streamed as raw JSON fragments. As with Responses, do
        // not emit a canonical delta before an ID is known because downstream
        // tool results need a stable tool_call_id reference.
        entry.arguments += tc.function.arguments;
        if (entry.id) {
          yield {
            type: "tool_call.delta",
            id: entry.id,
            name: entry.name,
            argumentsDelta: tc.function.arguments,
          };
        } else {
          // Keep early fragments in arrival order until the ID arrives.
          entry.pendingDeltas.push(tc.function.arguments);
        }
      }
    }
  }

  if (choice.finish_reason) {
    // Finish reason can arrive on the last choice delta, after all content/tool
    // chunks. Combine it with observed tool calls for canonical finishReason.
    acc.finishReason = mapFinishReason(choice.finish_reason, acc.toolCalls.size > 0);
  }
}
