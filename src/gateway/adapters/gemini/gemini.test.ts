/**
 * Pins the Gemini mapping: where a tool result's media go, which thought signatures are
 * replayed, and how usage is counted.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - Media nest in `functionResponse.parts` for Gemini 3 and later and are refused before that
 * - A signature goes back only to the provider/model that issued it; a replayed first function
 *   call with none gets Google's validator-bypass value
 * - `Usage.inputTokens` is inclusive: it covers tool-use prompt tokens and links counted only in the total
 */
import type { GenerateContentResponse } from "@google/genai";
import { describe, expect, it } from "vitest";
import type { MediaPart, ModelInfo, ResolvedCall } from "../../domain/index.js";
import { assistant, text, toolResult, user } from "../../helpers/messages.js";
import { rewriteConstAsEnum, toGeminiParams } from "./request-map.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromGeminiChunk,
} from "./stream-collect.js";

const CALL: ResolvedCall = { cacheTtlSeconds: null, longCacheWrites: false, reasoning: "default" };
const target = (
  id: string,
  v3 = true,
): Pick<ModelInfo, "id" | "provider" | "wire" | "functionCallIds" | "promptCache"> => ({
  id,
  provider: "gemini",
  wire: "gemini",
  promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
  ...(v3 ? { functionCallIds: true as const } : {}),
});
const IMAGE: MediaPart = {
  type: "media",
  mediaType: "image/png",
  source: { url: "https://files.example/a.png?sig=1" },
};
const PDF_BYTES: MediaPart = {
  type: "media",
  mediaType: "application/pdf",
  source: { data: "JVBERg==" },
};
const CALL_PART = { type: "tool_use" as const, toolCallId: "c1", toolName: "read", input: {} };

describe("Gemini request mapping", () => {
  it("nests a tool result's media in functionResponse.parts, merging parallel results into one turn", () => {
    const { contents } = toGeminiParams(
      {
        promptCacheRetention: "none",
        messages: [
          user("go"),
          assistant([CALL_PART, { ...CALL_PART, toolCallId: "c2", toolName: "list" }]),
          toolResult("c1", [text("saw it"), IMAGE, PDF_BYTES]),
          toolResult("c2", [text("boom")], true),
        ],
      },
      target("gemini-3.1-flash-lite"),
      CALL,
    );
    expect(contents.at(-1)).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "c1",
            name: "read",
            response: { output: "saw it" },
            parts: [
              { fileData: { fileUri: "https://files.example/a.png?sig=1", mimeType: "image/png" } },
              { inlineData: { data: "JVBERg==", mimeType: "application/pdf" } },
            ],
          },
        },
        { functionResponse: { id: "c2", name: "list", response: { error: "boom" } } },
      ],
    });
  });

  it("refuses tool-result media for a model older than Gemini 3", () => {
    const request = {
      promptCacheRetention: "none" as const,
      messages: [assistant([CALL_PART]), toolResult("c1", [IMAGE])],
    };
    expect(() => toGeminiParams(request, target("gemini-2.5-flash", false), CALL)).toThrow(
      /Gemini 3/,
    );
  });

  it("replays a signature only to the model that issued it, and bypasses validation for a foreign first call", () => {
    const issued = {
      gemini: { signature: "sig" },
      meridian: { provider: "gemini", model: "gemini-3-x" },
    };
    const request = (providerOptions?: typeof issued) => ({
      promptCacheRetention: "none" as const,
      messages: [
        user("go"),
        assistant([
          { type: "reasoning" as const, text: "thinking", providerOptions },
          { ...CALL_PART, providerOptions },
          { ...CALL_PART, toolCallId: "c2" },
        ]),
      ],
    });
    const parts = (providerOptions: typeof issued, model = "gemini-3-x", skip?: boolean) =>
      toGeminiParams(request(providerOptions), target(model), CALL, skip).contents[1]?.parts;
    expect(parts(issued)).toEqual([
      { text: "thinking", thought: true, thoughtSignature: "sig" },
      { functionCall: { id: "c1", name: "read", args: {} }, thoughtSignature: "sig" },
      { functionCall: { id: "c2", name: "read", args: {} } },
    ]);
    expect(parts(issued, "gemini-3-y")).toEqual([
      {
        functionCall: { id: "c1", name: "read", args: {} },
        thoughtSignature: "skip_thought_signature_validator",
      },
      { functionCall: { id: "c2", name: "read", args: {} } },
    ]);
    expect(parts(issued, "gemini-3-y", true)).toEqual(parts(issued, "gemini-3-y"));
    expect(parts(issued, "gemini-3-y", false)).toEqual([
      { functionCall: { id: "c1", name: "read", args: {} } },
      { functionCall: { id: "c2", name: "read", args: {} } },
    ]);
    expect(parts(issued, "gemini-3-x", false)).toEqual(parts(issued));
    expect(parts({ ...issued, meridian: { ...issued.meridian, provider: "foreign" } })).toEqual(
      parts(issued, "gemini-3-y"),
    );
  });

  it("forwards maxOutputTokens only when provided", () => {
    const omitted = toGeminiParams(
      { promptCacheRetention: "none", messages: [user("hi")] },
      target("gemini-3-x"),
      CALL,
    );
    expect("maxOutputTokens" in omitted.config).toBe(false);

    const limited = toGeminiParams(
      { promptCacheRetention: "none", maxOutputTokens: 321, messages: [user("hi")] },
      target("gemini-3-x"),
      CALL,
    );
    expect(limited.config.maxOutputTokens).toBe(321);
  });

  it("rewrites string/number const to single-value enum without touching name-maps or literal values", () => {
    const inputSchema = {
      type: "object",
      properties: {
        kind: { type: "string", const: "scan" },
        version: { type: "number", const: 2 },
        const: { type: "string", description: "a user property literally named const" },
        alreadyEnum: { type: "string", const: "a", enum: ["a", "b"] },
        boolConst: { type: "boolean", const: true },
        nested: {
          anyOf: [{ type: "object", properties: { tag: { const: "v1" } } }],
        },
        withDefault: { type: "object", default: { const: "literal-default" } },
      },
      $defs: {
        const: { type: "object", properties: { mode: { const: "fast" } } },
      },
    };
    const { config } = toGeminiParams(
      {
        promptCacheRetention: "none",
        messages: [user("go")],
        tools: [{ type: "function", name: "run", description: "run", inputSchema }],
      },
      target("gemini-3-x"),
      CALL,
    );
    const decl = (
      config.tools?.[0] as { functionDeclarations?: Array<{ parametersJsonSchema?: unknown }> }
    )?.functionDeclarations?.[0];
    expect(decl?.parametersJsonSchema).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["scan"] },
        version: { type: "number", enum: [2] },
        const: { type: "string", description: "a user property literally named const" },
        alreadyEnum: { type: "string", const: "a", enum: ["a", "b"] },
        boolConst: { type: "boolean", const: true },
        nested: {
          anyOf: [{ type: "object", properties: { tag: { enum: ["v1"] } } }],
        },
        withDefault: { type: "object", default: { const: "literal-default" } },
      },
      $defs: {
        const: { type: "object", properties: { mode: { enum: ["fast"] } } },
      },
    });
    expect(rewriteConstAsEnum({ type: "string" })).toEqual({ type: "string" });
  });
});

describe("Gemini stream folding", () => {
  const fold = (...chunks: object[]) => {
    const acc = createStreamAccumulator({ id: "gemini-3-x" }, "gemini", CALL);
    const events = chunks.flatMap((chunk) => [
      ...eventsFromGeminiChunk(chunk as GenerateContentResponse, acc),
    ]);
    return { acc, events };
  };

  it("counts thoughts and tool-use prompt as inclusive, and reads a link's tokens from the total", () => {
    const { acc } = fold({
      usageMetadata: {
        promptTokenCount: 100,
        toolUsePromptTokenCount: 10,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 30,
        cachedContentTokenCount: 60,
        totalTokenCount: 160,
      },
    });
    expect(acc.usage).toEqual({
      inputTokens: 110,
      outputTokens: 50,
      reasoningTokens: 30,
      cacheReadTokens: 60,
    });
    const link = fold({ usageMetadata: { candidatesTokenCount: 6, totalTokenCount: 591 } });
    expect(link.acc.usage).toEqual({ inputTokens: 585, outputTokens: 6 });
  });

  it("keeps a signature on the part it arrived on, even an empty trailing one", () => {
    const { acc } = fold(
      { candidates: [{ content: { parts: [{ text: "hi" }] } }] },
      {
        candidates: [
          { content: { parts: [{ text: "", thoughtSignature: "sig" }] }, finishReason: "STOP" },
        ],
      },
    );
    expect(acc.content).toEqual([
      {
        type: "text",
        text: "hi",
        providerOptions: {
          gemini: { signature: "sig" },
          meridian: { provider: "gemini", model: "gemini-3-x" },
        },
      },
    ]);
  });

  it("keeps finishReason null until a candidate names a concrete stop", () => {
    const cut = fold(
      { candidates: [{ content: { parts: [{ text: "half" }] } }] },
      { candidates: [{ finishReason: "FINISH_REASON_UNSPECIFIED" }] },
    );
    expect(buildGenerateResult(cut.acc).finishReason).toBeNull();

    const done = fold({
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    });
    expect(buildGenerateResult(done.acc).finishReason).toBe("end_turn");
  });

  it.each(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "MALFORMED_RESPONSE"])(
    "yields a retryable provider_error with usage for %s",
    (finishReason) => {
      const { events } = fold({
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
        candidates: [{ finishReason, finishMessage: "bad syntax" }],
      });
      expect(events.at(-1)).toMatchObject({
        type: "error",
        code: "provider_error",
        message: `Gemini finished with ${finishReason}: bad syntax`,
        retryable: true,
        result: {
          finishReason: "error",
          usage: { inputTokens: 12, outputTokens: 4 },
        },
      });
    },
  );

  it("surfaces promptFeedback.blockReason as a non-retryable content_filtered error", () => {
    const { events } = fold({
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 0, totalTokenCount: 20 },
      promptFeedback: {
        blockReason: "SAFETY",
        blockReasonMessage: "Prompt violated safety policy",
        safetyRatings: [
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH", blocked: true },
          { category: "HARM_CATEGORY_HARASSMENT", probability: "NEGLIGIBLE", blocked: false },
        ],
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "error",
      code: "content_filtered",
      retryable: false,
      result: {
        finishReason: "error",
        usage: { inputTokens: 20, outputTokens: 0 },
      },
    });
    const errorEvent = events.at(-1);
    if (errorEvent?.type !== "error") throw new Error("expected error event");
    expect(errorEvent.message).toContain("SAFETY");
    expect(errorEvent.message).toContain("Prompt violated safety policy");
    expect(errorEvent.message).toContain("HARM_CATEGORY_DANGEROUS_CONTENT (HIGH)");
    expect(errorEvent.message).not.toContain("HARM_CATEGORY_HARASSMENT");

    const unspecified = fold({
      promptFeedback: { blockReason: "BLOCKED_REASON_UNSPECIFIED" },
      candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    });
    expect(unspecified.events.some((event) => event.type === "error")).toBe(false);
    expect(buildGenerateResult(unspecified.acc).finishReason).toBe("end_turn");
  });
});
