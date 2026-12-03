import { describe, expect, it } from "vitest";
import { toAnthropicMessageParams } from "./adapters/anthropic/request-map.js";
import { toGeminiParams } from "./adapters/gemini/request-map.js";
import { toOpenAIResponsesParams } from "./adapters/openai/request-map.js";
import { createOpenAICompatibleAdapter } from "./adapters/openai-compatible/adapter.js";
import { toOpenAIChatCompletionParams } from "./adapters/openai-compatible/request-map.js";
import type { ModelInfo, ResolvedCall } from "./domain/index.js";
import { assistant, user } from "./helpers/messages.js";
import {
  createMockOpenAICompatibleServer,
  createMockScriptQueue,
  mockProviderConfig,
} from "./mock.js";

const CALL: ResolvedCall = { cacheTtlSeconds: null, longCacheWrites: false, reasoning: "default" };
const REQUEST = { promptCacheRetention: "none" as const, messages: [user("hi")] };

function model(wire: ModelInfo["wire"]): ModelInfo {
  return {
    id: "flash",
    providerModelId: "vendor/Flash-1017",
    wire,
    provider: "p",
    displayName: "Flash",
    tokenizer: "anthropic",
    contextWindow: 100_000,
    maxOutputTokens: 4096,
    reasoning: { efforts: [] },
    promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
    inputModalities: ["text"],
  };
}

describe("providerModelId", () => {
  it("is the model on every wire's request", () => {
    expect(toAnthropicMessageParams(REQUEST, model("anthropic"), CALL).model).toBe(
      "vendor/Flash-1017",
    );
    expect(toOpenAIResponsesParams(REQUEST, model("openai"), CALL).model).toBe("vendor/Flash-1017");
    expect(toOpenAIChatCompletionParams(REQUEST, model("openai-compatible"), CALL).model).toBe(
      "vendor/Flash-1017",
    );
    expect(toGeminiParams(REQUEST, model("gemini"), CALL).model).toBe("vendor/Flash-1017");
  });

  it("falls back to id", () => {
    const { providerModelId: _, ...plain } = model("openai-compatible");
    expect(toOpenAIChatCompletionParams(REQUEST, plain, CALL).model).toBe("flash");
  });

  it("leaves the registered id in a compatible stream while the provider answers with its own", async () => {
    const queue = createMockScriptQueue();
    const server = await createMockOpenAICompatibleServer({ script: queue });
    try {
      queue.enqueue({ steps: [{ text: "ok" }] });
      const adapter = createOpenAICompatibleAdapter(mockProviderConfig(server.baseUrl));
      const events = [];
      for await (const e of adapter.stream(REQUEST, model("openai-compatible"), CALL))
        events.push(e);
      expect(events[0]).toMatchObject({ type: "start", model: "flash" });
      expect(JSON.stringify(events)).not.toContain("vendor/Flash-1017");
    } finally {
      await server.close();
    }
  });
});

it("replays OpenAI Responses encrypted reasoning only to its exact provider and model", () => {
  const target = model("openai");
  const request = {
    ...REQUEST,
    messages: [
      ...REQUEST.messages,
      assistant([
        {
          type: "reasoning",
          text: "summary",
          providerOptions: {
            meridian: { provider: target.provider, model: target.id },
            openai: { itemId: "rs_1", encrypted: "opaque" },
          },
        },
      ]),
    ],
  };
  expect(toOpenAIResponsesParams(request, target, CALL).input).toContainEqual({
    type: "reasoning",
    id: "rs_1",
    encrypted_content: "opaque",
    summary: [],
  });
  for (const other of [
    { ...target, provider: "foreign" },
    { ...target, id: "other" },
  ]) {
    expect(toOpenAIResponsesParams(request, other, CALL).input).not.toContainEqual(
      expect.objectContaining({ type: "reasoning" }),
    );
  }
});
