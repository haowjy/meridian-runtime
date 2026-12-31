/**
 * Gemini stream accumulator: folds `streamGenerateContent` chunks into canonical StreamEvents
 * and a final GenerateResult.
 *
 * - Parts arrive in order: thought summaries (`thought: true`), text, and complete function
 *   calls (Gemini never streams call arguments in pieces). Content keeps that order; text and
 *   thought runs merge into one part until the kind changes.
 * - A `thoughtSignature` arrives on a text, thought or function-call part, sometimes on an empty
 *   trailing text part. It is kept in `providerOptions.gemini.signature` beside the issuing
 *   provider/model, and the request mapper sends it back to that pair only.
 * - Usage is cumulative on every chunk. Gemini counts thought tokens beside the answer's, and
 *   tool-use prompt tokens beside the prompt's; `Usage` is inclusive, so both are folded in. A file
 *   fetched by link appears only in `totalTokenCount`, so the input is read from that total.
 * - Gemini bills cache writes but doesn't report them, so they are inferred: see `usageOf`.
 * - A function call may carry no id (before Gemini 3); the position-based `call_<n>` stands in,
 *   and the mapper sends an id back only to Gemini 3 and later, which returns real ones.
 */
import type { GenerateContentResponse, Part } from "@google/genai";
import type {
  ContentPart,
  FinishReason,
  GenerateResult,
  ModelInfo,
  ProviderOptions,
  ResolvedCall,
  StreamEvent,
  ToolCall,
} from "../../domain/index.js";
import { assertValidUsage, type Usage } from "../../shapes/index.js";

export interface StreamAccumulator {
  content: ContentPart[];
  usage: Usage;
  finishReason: FinishReason | null;
  model: string;
  provider: string;
  /** The id the provider gave this response, once it said it. */
  providerResponseId?: string;
  /** Whether this call pays for what it writes to the cache. */
  paysCacheWrites: boolean;
}

export function createStreamAccumulator(
  model: Pick<ModelInfo, "id">,
  provider: string,
  call: Pick<ResolvedCall, "cacheTtlSeconds">,
): StreamAccumulator {
  return {
    content: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    // Null until a candidate names its finish: a stream that ends before one was cut, not finished.
    finishReason: null,
    model: model.id,
    provider,
    paysCacheWrites: call.cacheTtlSeconds !== null,
  };
}

/** Sampling accidents that retrying can clear, not content refusals. */
const RETRYABLE_FINISH_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "MALFORMED_RESPONSE",
]);

/** Gemini's finish reason in the canonical one: a normal stop, a cut or a refusal; undefined while the stream goes on. */
function mapFinishReason(reason: string | undefined): FinishReason | undefined {
  // Unspecified names no stop, so it leaves the finish open, as no reason does.
  if (reason === undefined || reason === "FINISH_REASON_UNSPECIFIED") return undefined;
  if (reason === "STOP") return "end_turn";
  return reason === "MAX_TOKENS" || reason === "CONTINUATION" ? "max_tokens" : "error";
}

/** Gemini caches no prompt shorter than this. */
const MIN_CACHED_INPUT_TOKENS = 4_096;
/** The end of every request, which Gemini 4 computes again even when the cache holds it. */
const UNCACHED_TAIL_TOKENS = 2_050;

/**
 * `usageMetadata` has no count of the tokens written to the cache. Google bills "cacheable input
 * tokens" as writes, so all input before that tail that the call didn't read from the cache counts.
 */
function usageOf(
  metadata: NonNullable<GenerateContentResponse["usageMetadata"]>,
  paysCacheWrites: boolean,
): Usage {
  const thoughts = metadata.thoughtsTokenCount ?? 0;
  const cached = metadata.cachedContentTokenCount ?? 0;
  const outputTokens = (metadata.candidatesTokenCount ?? 0) + thoughts;
  // A file fetched by link is counted in `totalTokenCount` only: `promptTokenCount` is absent.
  const inputTokens = Math.max(
    (metadata.promptTokenCount ?? 0) + (metadata.toolUsePromptTokenCount ?? 0),
    (metadata.totalTokenCount ?? 0) - outputTokens,
  );
  const written =
    paysCacheWrites && inputTokens >= MIN_CACHED_INPUT_TOKENS
      ? Math.max(0, inputTokens - cached - UNCACHED_TAIL_TOKENS)
      : 0;
  const usage: Usage = {
    inputTokens,
    outputTokens,
    ...(thoughts ? { reasoningTokens: thoughts } : {}),
    ...(cached ? { cacheReadTokens: cached } : {}),
    ...(written ? { cacheWriteTokens: written } : {}),
  };
  assertValidUsage(usage);
  return usage;
}

function sameUsage(a: Usage, b: Usage): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningTokens === b.reasoningTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens
  );
}

function withSignature(signature: string, acc: StreamAccumulator): ProviderOptions {
  return {
    gemini: { signature },
    meridian: { provider: acc.provider, model: acc.model },
  };
}

function* eventsFromPart(part: Part, acc: StreamAccumulator): Generator<StreamEvent> {
  const signature = part.thoughtSignature;
  if (part.functionCall) {
    const { name = "", args = {}, id } = part.functionCall;
    const callId = id ?? `call_${acc.content.filter((p) => p.type === "tool_use").length}`;
    acc.content.push({
      type: "tool_use",
      toolCallId: callId,
      toolName: name,
      input: args,
      ...(signature ? { providerOptions: withSignature(signature, acc) } : {}),
    });
    yield { type: "tool_call.delta", id: callId, name, argumentsDelta: JSON.stringify(args) };
    return;
  }
  if (part.text === undefined) return;
  const kind = part.thought ? "reasoning" : "text";
  if (part.text.length === 0 && !signature) return;
  const last = acc.content.at(-1);
  let target: Extract<ContentPart, { type: "text" | "reasoning" }>;
  if (last?.type === kind) target = last;
  else {
    target = { type: kind, text: "" };
    acc.content.push(target);
  }
  target.text += part.text;
  if (signature) target.providerOptions = withSignature(signature, acc);
  if (part.text.length > 0) {
    yield kind === "reasoning"
      ? { type: "reasoning.delta", text: part.text }
      : { type: "text.delta", text: part.text };
  }
}

export function* eventsFromGeminiChunk(
  chunk: GenerateContentResponse,
  acc: StreamAccumulator,
): Generator<StreamEvent> {
  acc.providerResponseId ??= chunk.responseId;
  if (chunk.usageMetadata) {
    const usage = usageOf(chunk.usageMetadata, acc.paysCacheWrites);
    if (!sameUsage(usage, acc.usage)) {
      acc.usage = usage;
      yield { type: "usage", usage };
    }
  }
  // A blocked prompt comes with no candidate at all; ignore the proto unspecified sentinel.
  const blockReason = chunk.promptFeedback?.blockReason;
  if (blockReason && blockReason !== "BLOCKED_REASON_UNSPECIFIED") {
    acc.finishReason = "error";
    const { blockReasonMessage, safetyRatings } = chunk.promptFeedback ?? {};
    const blockedRatings = (safetyRatings ?? [])
      .filter((rating) => rating.blocked && rating.category)
      .map((rating) =>
        rating.probability ? `${rating.category} (${rating.probability})` : rating.category,
      );
    const details = [
      `Gemini blocked the prompt (${blockReason})`,
      blockReasonMessage,
      blockedRatings.length > 0 ? `safety ratings: ${blockedRatings.join(", ")}` : undefined,
    ].filter((part): part is string => Boolean(part));
    yield {
      type: "error",
      code: "content_filtered",
      message: details.join(": "),
      retryable: false,
      result: buildGenerateResult(acc),
    };
    return;
  }
  const candidate = chunk.candidates?.[0];
  if (!candidate) return;
  for (const part of candidate.content?.parts ?? []) yield* eventsFromPart(part, acc);
  const reason = mapFinishReason(candidate.finishReason);
  if (reason) acc.finishReason = reason;
  if (candidate.finishReason && RETRYABLE_FINISH_REASONS.has(candidate.finishReason)) {
    const detail = candidate.finishMessage ? `: ${candidate.finishMessage}` : "";
    yield {
      type: "error",
      code: "provider_error",
      message: `Gemini finished with ${candidate.finishReason}${detail}`,
      retryable: true,
      result: buildGenerateResult(acc),
    };
  }
}

export function buildGenerateResult(acc: StreamAccumulator): GenerateResult {
  const toolCalls: ToolCall[] = acc.content.flatMap((part) =>
    part.type === "tool_use"
      ? [{ id: part.toolCallId, name: part.toolName, arguments: part.input }]
      : [],
  );
  // A refusal or a cut-off call is not executable, even when a call was assembled.
  const finishReason =
    acc.finishReason === "end_turn" && toolCalls.length > 0 ? "tool_use" : acc.finishReason;
  return {
    content: [...acc.content],
    toolCalls,
    finishReason,
    usage: acc.usage,
    model: acc.model,
    provider: acc.provider,
    ...(acc.providerResponseId ? { providerResponseId: acc.providerResponseId } : {}),
  };
}
