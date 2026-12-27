/**
 * Tests OpenAI Responses request mapping and stream accumulation.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - Stateless `store: false`, per-call `max_output_tokens`, replay order + `phase`, multi-tool-result
 * - `response.reasoning_summary_text.delta` + summary fallback, `response.failed` without error, cut-stream `finishReason: null`
 */
import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import type { ModelInfo, ResolvedCall } from "../../domain/index.js";
import { assistant, text, user } from "../../helpers/messages.js";
import { toOpenAIResponsesParams } from "./request-map.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromResponseStreamEvent,
} from "./stream-collect.js";

const CALL: ResolvedCall = { cacheTtlSeconds: null, longCacheWrites: false, reasoning: "default" };
const MODEL: ModelInfo = {
  id: "gpt-5",
  provider: "openai",
  wire: "openai",
  displayName: "GPT-5",
  tokenizer: "o200k",
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  reasoning: { efforts: ["low", "medium", "high"] },
  promptCache: { kind: "automatic", shortTtlSeconds: 1800, longTtlSeconds: 43_200 },
  inputModalities: ["text", "image", "pdf"],
};

describe("OpenAI Responses request mapping", () => {
  it("always sets store: false and forwards maxOutputTokens only when provided", () => {
    const omitted = toOpenAIResponsesParams(
      { promptCacheRetention: "none", messages: [user("hi")] },
      MODEL,
      CALL,
    );
    expect(omitted.store).toBe(false);
    expect("max_output_tokens" in omitted).toBe(false);

    const limited = toOpenAIResponsesParams(
      { promptCacheRetention: "none", maxOutputTokens: 256, messages: [user("hi")] },
      MODEL,
      CALL,
    );
    expect(limited.store).toBe(false);
    expect(limited.max_output_tokens).toBe(256);
  });

  it("preserves interleaved assistant order and replays phase only on matching origin", () => {
    const ownOrigin = { provider: "openai", model: "gpt-5" };
    const foreignOrigin = { provider: "openai", model: "gpt-4.1" };
    const params = toOpenAIResponsesParams(
      {
        promptCacheRetention: "none",
        messages: [
          user("work"),
          assistant([
            {
              type: "reasoning",
              text: "plan",
              providerOptions: {
                openai: { itemId: "rs_1", encrypted: "enc_1" },
                meridian: ownOrigin,
              },
            },
            {
              type: "text",
              text: "checking",
              providerOptions: {
                openai: { phase: "commentary" },
                meridian: ownOrigin,
              },
            },
            { type: "tool_use", toolCallId: "call_1", toolName: "read", input: { path: "a" } },
            {
              type: "text",
              text: "foreign phase dropped",
              providerOptions: {
                openai: { phase: "final_answer" },
                meridian: foreignOrigin,
              },
            },
          ]),
        ],
      },
      MODEL,
      CALL,
    );

    expect(params.input).toEqual([
      { role: "user", content: "work", type: "message" },
      { type: "reasoning", id: "rs_1", encrypted_content: "enc_1", summary: [] },
      { role: "assistant", content: "checking", type: "message", phase: "commentary" },
      { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a"}' },
      { role: "assistant", content: "foreign phase dropped", type: "message" },
    ]);
  });

  it("emits every tool_result part from a single role:tool message", () => {
    const params = toOpenAIResponsesParams(
      {
        promptCacheRetention: "none",
        messages: [
          user("go"),
          {
            role: "tool",
            content: [
              { type: "tool_result", toolCallId: "c1", content: [text("one")] },
              { type: "tool_result", toolCallId: "c2", content: [text("two")] },
            ],
          },
        ],
      },
      MODEL,
      CALL,
    );

    expect(params.input).toEqual([
      { role: "user", content: "go", type: "message" },
      { type: "function_call_output", call_id: "c1", output: "one" },
      { type: "function_call_output", call_id: "c2", output: "two" },
    ]);
  });
});

describe("OpenAI Responses stream collection", () => {
  const fold = (...events: object[]) => {
    const acc = createStreamAccumulator("gpt-5", "openai", false);
    const out = events.flatMap((e) => [
      ...eventsFromResponseStreamEvent(e as OpenAI.Responses.ResponseStreamEvent, acc),
    ]);
    return { acc, out, result: buildGenerateResult(acc) };
  };

  it("maps reasoning_summary_text.delta with paragraph breaks across summary_index and falls back to item.summary", () => {
    const streamed = fold(
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 0,
        delta: "First thought.",
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 1,
        delta: "Second thought.",
      },
      {
        type: "response.completed",
        response: { status: "completed", output: [] },
      },
    );
    expect(streamed.out).toEqual([
      { type: "reasoning.delta", text: "First thought.", partIndex: 0 },
      { type: "reasoning.delta", text: "\n\nSecond thought.", partIndex: 0 },
    ]);
    expect(streamed.result.content).toMatchObject([
      { type: "reasoning", text: "First thought.\n\nSecond thought." },
    ]);

    const fallback = fold({
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            type: "reasoning",
            id: "rs_2",
            encrypted_content: "enc",
            summary: [{ text: "Part A" }, { text: "Part B" }],
          },
        ],
      },
    });
    expect(fallback.result.content).toMatchObject([
      {
        type: "reasoning",
        text: "Part A\n\nPart B",
        providerOptions: {
          openai: { itemId: "rs_2", encrypted: "enc" },
          meridian: { provider: "openai", model: "gpt-5" },
        },
      },
    ]);
  });

  it("records message phase on text parts and keeps finishReason null until terminal event", () => {
    const cut = fold(
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", phase: "commentary" },
      },
      { type: "response.output_text.delta", output_index: 0, delta: "Working..." },
    );
    expect(cut.result.finishReason).toBeNull();
    expect(cut.result.content).toEqual([
      {
        type: "text",
        text: "Working...",
        providerOptions: {
          openai: { phase: "commentary" },
          meridian: { provider: "openai", model: "gpt-5" },
        },
      },
    ]);
  });

  it("yields a non-retryable provider_error when response.failed arrives without response.error", () => {
    const { out } = fold(
      { type: "response.output_text.delta", output_index: 0, delta: "partial" },
      {
        type: "response.failed",
        response: {
          status: "failed",
          output: [],
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      },
    );
    expect(out.at(-1)).toMatchObject({
      type: "error",
      code: "provider_error",
      retryable: false,
      result: {
        finishReason: "error",
        content: [{ type: "text", text: "partial" }],
        usage: { inputTokens: 10, outputTokens: 2 },
      },
    });
  });
});
