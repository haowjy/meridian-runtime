/** The gateway owns retries: the SDK client must not re-send a failed request on its own.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - Gateway-owned provider retry policy (kb/wiki/architecture/model-gateway.md#calls-time-out-on-stalls-not-on-a-deadline)
 */
import { afterEach, describe, expect, it } from "vitest";
import { text, user } from "../../helpers/messages.js";
import {
  createMockOpenAICompatibleServer,
  createMockScriptQueue,
  type MockOpenAIServer,
  mockProviderConfig,
} from "../../mock.js";
import { createOpenAICompatibleAdapter } from "./adapter.js";
import { toOpenAIChatCompletionParams } from "./request-map.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromOpenAIChunk,
} from "./stream-collect.js";

describe("openai-compatible adapter retries", () => {
  let server: MockOpenAIServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it("surfaces a 5xx as one retryable error after a single HTTP request", async () => {
    const queue = createMockScriptQueue();
    server = await createMockOpenAICompatibleServer({ script: queue });
    queue.enqueue({ steps: [{ error: { status: 500, message: "down" } }] });
    const config = mockProviderConfig(server.baseUrl);
    const adapter = createOpenAICompatibleAdapter(config);
    const providerModel = config.models[0];
    if (!providerModel) throw new Error("mock config has no model");
    const model = { ...providerModel, wire: config.adapter };

    const events = [];
    for await (const event of adapter.stream(
      {
        promptCacheRetention: "short",
        messages: [user("go")],
      },
      model,
      { cacheTtlSeconds: null, longCacheWrites: false, reasoning: "default" },
    )) {
      events.push(event);
    }

    expect(events.at(-1)).toMatchObject({ type: "error", retryable: true });
    expect(server.requestCount()).toBe(1);
  });
});

describe("openai-compatible request mapping and stream collection", () => {
  const MODEL = { id: "m", wire: "openai-compatible" as const };
  const CALL = { cacheTtlSeconds: null, longCacheWrites: false, reasoning: "default" as const };

  it("forwards maxOutputTokens as max_tokens only when provided", () => {
    const omitted = toOpenAIChatCompletionParams(
      { promptCacheRetention: "none", messages: [user("hi")] },
      MODEL,
      CALL,
    );
    expect("max_tokens" in omitted).toBe(false);

    const limited = toOpenAIChatCompletionParams(
      { promptCacheRetention: "none", maxOutputTokens: 128, messages: [user("hi")] },
      MODEL,
      CALL,
    );
    expect(limited.max_tokens).toBe(128);
  });

  it("emits every tool_result and its media from a single role:tool message", () => {
    const params = toOpenAIChatCompletionParams(
      {
        promptCacheRetention: "none",
        messages: [
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "c1",
                content: [
                  text("first"),
                  { type: "media", mediaType: "image/png", source: { data: "AA==" } },
                ],
              },
              {
                type: "tool_result",
                toolCallId: "c2",
                content: [
                  text("second"),
                  { type: "media", mediaType: "image/png", source: { data: "BB==" } },
                ],
              },
            ],
          },
        ],
      },
      MODEL,
      CALL,
    );

    expect(params.messages).toEqual([
      { role: "tool", tool_call_id: "c1", content: "first" },
      { role: "tool", tool_call_id: "c2", content: "second" },
      {
        role: "user",
        content: [
          { type: "text", text: "Attachments from the result of tool call c1:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          { type: "text", text: "Attachments from the result of tool call c2:" },
          { type: "image_url", image_url: { url: "data:image/png;base64,BB==" } },
        ],
      },
    ]);
  });

  it("keeps finishReason null until a choice names its finish_reason", () => {
    const acc = createStreamAccumulator("m", "p");
    [
      ...eventsFromOpenAIChunk(
        { choices: [{ delta: { content: "half" }, finish_reason: null }] },
        acc,
      ),
    ];
    expect(buildGenerateResult(acc).finishReason).toBeNull();

    [...eventsFromOpenAIChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }, acc)];
    expect(buildGenerateResult(acc).finishReason).toBe("end_turn");
  });
});
