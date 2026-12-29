/**
 * Gemini request mapper: converts canonical GenerateRequests into native `generateContent`
 * parameters (contents, systemInstruction, tools, thinking).
 *
 * Key decisions:
 * - Roles are `user` and `model`; a tool result is a `functionResponse` part in a user turn, so
 *   adjacent messages of one role merge into one turn (parallel results must share a turn).
 *   `functionResponse` names its function, which the canonical result lacks: the name comes from
 *   the earlier `tool_use` with the same call id. Gemini 3 also gets the id on both sides.
 * - Media: a link is `fileData` (`https` only, a mapper never downloads), bytes are
 *   `inlineData`. A tool result's media nest in `functionResponse.parts`, Gemini 3 and later
 *   only; for an older or unknown model that is an error here and `placeMedia` answers none.
 * - Thought signatures: the model's `thoughtSignature` on a text, thought or function-call part
 *   is kept in `providerOptions.gemini.signature` and sent back on the same part, only to the
 *   provider/model pair that issued it. Gemini 3 rejects a replayed function-call step whose
 *   first call carries no signature (history from another model, or one with its thinking removed), so that
 *   call gets Google's validator-bypass value only on endpoints that accept it.
 * - Prompt caching is automatic and its lifetime can't be chosen: the only thing a request can say
 *   is not to write to the cache, which a `none` call says where writes are paid.
 */
import {
  type Content,
  type FunctionResponse,
  type FunctionResponsePart,
  type GenerateContentConfig,
  type Part,
  RequestCacheControlMode,
  type ThinkingConfig,
} from "@google/genai";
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
import { ToolCallPairing } from "../../helpers/tool-call-pairing.js";

/** Google's documented value that skips signature validation on a replayed function call. */
const SKIP_SIGNATURE_VALIDATION = "skip_thought_signature_validator";

/** The one lifetime Gemini documents: 5 minutes, on models that bill cache writes (Gemini 4). */
const CACHE_TTL_SECONDS = 5 * 60;

/**
 * Reject, at gateway creation, a model whose two lifetimes aren't both Gemini's one, or both null
 * (none documented). With only one set, a call could count writes it had no way to turn off.
 */
export function assertCacheTtlsOnWire(model: Pick<ModelInfo, "id" | "promptCache">): void {
  const { shortTtlSeconds, longTtlSeconds } = model.promptCache;
  if (
    shortTtlSeconds !== longTtlSeconds ||
    (shortTtlSeconds !== null && shortTtlSeconds !== CACHE_TTL_SECONDS)
  ) {
    throw new Error(`Gemini prompt cache TTLs for ${model.id} must both be 5m or both be null`);
  }
}

type Target = Pick<
  ModelInfo,
  "id" | "providerModelId" | "provider" | "wire" | "functionCallIds" | "promptCache"
>;

function mediaPart(part: MediaPart, target: Target): Part {
  const media = wireMediaSource(target, part);
  return "url" in media
    ? { fileData: { fileUri: media.url, mimeType: part.mediaType } }
    : { inlineData: { data: media.data, mimeType: media.mediaType } };
}

function functionResponsePart(part: MediaPart, target: Target): FunctionResponsePart {
  const { fileData, inlineData } = mediaPart(part, target);
  return fileData
    ? { fileData: { fileUri: fileData.fileUri, mimeType: fileData.mimeType } }
    : { inlineData: { data: inlineData?.data, mimeType: inlineData?.mimeType } };
}

/**
 * Gemini 3 returns an id on each function call and pairs a result by it, so parallel calls to
 * one tool stay distinct; an older model has none and pairs by name and order.
 */
function callId(toolCallId: string, target: Target): { id?: string } {
  return target.functionCallIds ? { id: toolCallId } : {};
}

function textOf(parts: ReadonlyArray<TextPart | { type: string }>): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function signatureFor(
  part: Extract<ContentPart, { type: "text" | "reasoning" | "tool_use" }>,
  target: Target,
): string | undefined {
  const origin = part.providerOptions?.meridian;
  if (origin?.provider !== target.provider || origin?.model !== target.id) return undefined;
  const signature = part.providerOptions?.gemini?.signature;
  return typeof signature === "string" ? signature : undefined;
}

function userParts(message: Message, target: Target): Part[] {
  const parts: Part[] = [];
  for (const part of message.content) {
    if (part.type === "text" && part.text.length > 0) parts.push({ text: part.text });
    else if (part.type === "media") parts.push(mediaPart(part, target));
  }
  return parts;
}

function modelParts(message: Message, target: Target, skipValidator: boolean): Part[] {
  const parts: Part[] = [];
  let firstCall = true;
  for (const part of message.content) {
    if (part.type !== "reasoning" && part.type !== "text" && part.type !== "tool_use") continue;
    const thoughtSignature = signatureFor(part, target);
    if (part.type === "reasoning") {
      // A summary without its signature carries nothing the API needs back.
      if (thoughtSignature) parts.push({ text: part.text, thought: true, thoughtSignature });
    } else if (part.type === "text") {
      if (part.text.length > 0 || thoughtSignature) {
        parts.push({ text: part.text, ...(thoughtSignature ? { thoughtSignature } : {}) });
      }
    } else if (part.type === "tool_use") {
      const signature =
        thoughtSignature ??
        (firstCall && target.functionCallIds && skipValidator
          ? SKIP_SIGNATURE_VALIDATION
          : undefined);
      parts.push({
        functionCall: { ...callId(part.toolCallId, target), name: part.toolName, args: part.input },
        ...(signature ? { thoughtSignature: signature } : {}),
      });
      firstCall = false;
    }
  }
  return parts;
}

function toolResultParts(message: Message, calls: ToolCallPairing<string>, target: Target): Part[] {
  const parts: Part[] = [];
  for (const result of message.content) {
    if (result.type !== "tool_result") continue;
    const name = calls.answer(result.toolCallId);
    if (name === undefined) {
      throw new Error(`Tool result ${result.toolCallId} has no matching tool call to name`);
    }
    const media = result.content.filter((p) => p.type === "media");
    if (media.length > 0 && !target.functionCallIds) {
      throw new Error(
        `${target.id} takes no media inside a function response (Gemini 3 and later)`,
      );
    }
    const text = textOf(result.content);
    const functionResponse: FunctionResponse = {
      ...callId(result.toolCallId, target),
      name,
      response: result.isError ? { error: text } : { output: text },
      ...(media.length > 0 ? { parts: media.map((p) => functionResponsePart(p, target)) } : {}),
    };
    parts.push({ functionResponse });
  }
  return parts;
}

function mapContents(messages: Message[], target: Target, skipValidator: boolean): Content[] {
  const calls = new ToolCallPairing<string>();
  const contents: Content[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    for (const part of message.content) {
      if (part.type === "tool_use") calls.call(part.toolCallId, part.toolName);
    }
    const role = message.role === "assistant" ? "model" : "user";
    const parts =
      message.role === "tool"
        ? toolResultParts(message, calls, target)
        : message.role === "assistant"
          ? modelParts(message, target, skipValidator)
          : userParts(message, target);
    if (parts.length === 0) continue;
    const last = contents.at(-1);
    if (last?.role === role) last.parts?.push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

/** JSON Schema keywords whose values are maps of user-chosen names to subschemas, not schemas themselves. */
const SCHEMA_NAME_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

/** JSON Schema keywords whose values are literal data rather than nested schemas. */
const LITERAL_VALUE_KEYS = new Set(["enum", "const", "default", "examples"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rewriteSchemaNameMap(map: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) {
    // In draft-07 `dependencies`, a value can be a string[] (property dependency) or a schema object.
    const next = isPlainRecord(value) ? rewriteConstAsEnum(value) : value;
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : map;
}

/**
 * Gemini ignores JSON Schema `const` in `parametersJsonSchema` but honors single-value `enum`.
 * Rewrites string/number `const` to `enum: [const]` when `enum` is absent, while respecting
 * name-maps (`properties`, `$defs`, etc.) so a property literally named `"const"` is untouched.
 */
export function rewriteConstAsEnum(schema: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  const rewriteConst =
    "const" in schema &&
    schema.enum === undefined &&
    (typeof schema.const === "string" || typeof schema.const === "number");

  for (const [key, value] of Object.entries(schema)) {
    if (key === "const" && rewriteConst) {
      out.enum = [value];
      changed = true;
      continue;
    }
    if (key === "enum" && rewriteConst) continue;
    if (LITERAL_VALUE_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    if (SCHEMA_NAME_MAPS.has(key) && isPlainRecord(value)) {
      const next = rewriteSchemaNameMap(value);
      if (next !== value) changed = true;
      out[key] = next;
      continue;
    }
    if (Array.isArray(value)) {
      let arrChanged = false;
      const nextArr = value.map((item) => {
        if (isPlainRecord(item)) {
          const nextItem = rewriteConstAsEnum(item);
          if (nextItem !== item) arrChanged = true;
          return nextItem;
        }
        return item;
      });
      if (arrChanged) changed = true;
      out[key] = arrChanged ? nextArr : value;
      continue;
    }
    if (isPlainRecord(value)) {
      const next = rewriteConstAsEnum(value);
      if (next !== value) changed = true;
      out[key] = next;
      continue;
    }
    out[key] = value;
  }
  return changed ? out : schema;
}

function mapTools(tools: Tool[] | undefined): GenerateContentConfig["tools"] {
  if (!tools?.length) return undefined;
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: rewriteConstAsEnum(tool.inputSchema),
      })),
    },
  ];
}

/**
 * `default` and an effort ask for thought summaries so reasoning streams; `none` sends a zero
 * budget. Any other level goes out upper-cased as the model's row spelled it.
 */
function mapThinking(reasoning: ResolvedCall["reasoning"]): ThinkingConfig {
  if (reasoning === "default") return { includeThoughts: true };
  if (reasoning.effort === "none") return { thinkingBudget: 0 };
  return {
    includeThoughts: true,
    thinkingLevel: reasoning.effort.toUpperCase() as ThinkingConfig["thinkingLevel"],
  };
}

export interface GeminiParams {
  model: string;
  contents: Content[];
  config: GenerateContentConfig;
}

export function toGeminiParams(
  request: GenerateRequest,
  model: Target,
  call: ResolvedCall,
  skipValidator = true,
): GeminiParams {
  const system = request.messages
    .flatMap((m) => (m.role === "system" ? m.content : []))
    .filter((p): p is TextPart => p.type === "text" && p.text.length > 0)
    .map((p) => p.text)
    .join("\n\n");
  return {
    model: model.providerModelId ?? model.id,
    contents: mapContents(request.messages, model, skipValidator),
    config: {
      ...(system ? { systemInstruction: system } : {}),
      tools: mapTools(request.tools),
      ...(request.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: request.maxOutputTokens }),
      thinkingConfig: mapThinking(call.reasoning),
      // Only for a model with a lifetime: Vertex, whose models declare none, doesn't take the field.
      ...(request.promptCacheRetention === "none" && model.promptCache.shortTtlSeconds !== null
        ? { cacheControl: { mode: RequestCacheControlMode.OFF } }
        : {}),
      // The gateway owns the loop and the request count: no SDK tool loop, no re-sent requests.
      automaticFunctionCalling: { disable: true },
      automaticContinuation: false,
      abortSignal: request.signal,
    },
  };
}
