/** The gateway owns retries: the SDK client must not re-send a failed request on its own.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - Gateway-owned provider retry policy (kb/wiki/architecture/model-gateway.md#calls-time-out-on-stalls-not-on-a-deadline)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGateway } from "../../create-gateway.js";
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
  const MODEL = { id: "m", provider: "p", wire: "openai-compatible" as const };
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

  it("maps promptCacheKey only when promptCacheKeyField is configured", () => {
    const unset = toOpenAIChatCompletionParams(
      { promptCacheRetention: "long", promptCacheKey: "conv-1", messages: [user("hi")] },
      MODEL,
      CALL,
    ) as unknown as Record<string, unknown>;
    expect("prompt_cache_key" in unset).toBe(false);
    expect("session_id" in unset).toBe(false);

    const mapped = toOpenAIChatCompletionParams(
      { promptCacheRetention: "long", promptCacheKey: "conv-1", messages: [user("hi")] },
      MODEL,
      CALL,
      { promptCacheKeyField: "session_id" },
    ) as unknown as Record<string, unknown>;
    expect(mapped.session_id).toBe("conv-1");

    const emptyKey = toOpenAIChatCompletionParams(
      { promptCacheRetention: "long", messages: [user("hi")] },
      MODEL,
      CALL,
      { promptCacheKeyField: "session_id" },
    ) as unknown as Record<string, unknown>;
    expect("session_id" in emptyKey).toBe(false);
  });

  it("merges model.extraBody without letting it overwrite canonical fields", () => {
    const params = toOpenAIChatCompletionParams(
      {
        promptCacheRetention: "long",
        promptCacheKey: "conv-2",
        maxOutputTokens: 256,
        messages: [user("hello")],
      },
      {
        ...MODEL,
        extraBody: {
          provider: { quantizations: ["fp8"], data_collection: "deny" },
          model: "evil-override",
          messages: [{ role: "system", content: "override" }],
          stream: false,
          stream_options: { include_usage: false },
          max_tokens: 9999,
          session_id: "stale-session",
        },
      },
      CALL,
      { promptCacheKeyField: "session_id" },
    ) as unknown as Record<string, unknown>;

    expect(params.provider).toEqual({ quantizations: ["fp8"], data_collection: "deny" });
    expect(params.model).toBe("m");
    expect(params.messages).toEqual([{ role: "user", content: "hello" }]);
    expect(params.stream).toBe(true);
    expect(params.stream_options).toEqual({ include_usage: true });
    expect(params.max_tokens).toBe(256);
    expect(params.session_id).toBe("conv-2");
  });

  it("does not let promptCacheKeyField replace a field the gateway sets", () => {
    const params = toOpenAIChatCompletionParams(
      { promptCacheRetention: "long", promptCacheKey: "conv-3", messages: [user("hello")] },
      MODEL,
      CALL,
      { promptCacheKeyField: "model" },
    );
    expect(params.model).toBe("m");
  });

  it("sends promptCacheKeyField and model.extraBody through the adapter HTTP request", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    });

    try {
      const gateway = createGateway({
        reasoningLevels: [],
        providers: [
          {
            id: "compat",
            adapter: "openai-compatible",
            baseUrl: "https://compat.example/v1",
            auth: { apiKey: "key" },
            promptCacheKeyField: "session_id",
            models: [
              {
                id: "m1",
                provider: "compat",
                displayName: "M1",
                tokenizer: "o200k",
                contextWindow: 8192,
                maxOutputTokens: 4096,
                reasoning: { efforts: [] },
                promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
                inputModalities: ["text"],
                extraBody: {
                  provider: { quantizations: ["fp8", "bf16"], data_collection: "deny" },
                  model: "override-ignored",
                },
              },
            ],
          },
        ],
      });

      const events = [];
      for await (const event of gateway.stream({
        model: "m1",
        promptCacheRetention: "long",
        promptCacheKey: "thread-abc",
        messages: [user("hi")],
      })) {
        events.push(event);
      }

      expect(events.at(-1)).toMatchObject({ type: "end" });
      expect(capturedBody).toMatchObject({
        model: "m1",
        stream: true,
        session_id: "thread-abc",
        provider: { quantizations: ["fp8", "bf16"], data_collection: "deny" },
      });
    } finally {
      fetcher.mockRestore();
    }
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

  it("re-arms the stall timer on SSE comment keepalives and still aborts on genuine silence", async () => {
    const encoder = new TextEncoder();
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const provider = {
      id: "openrouter",
      adapter: "openai-compatible" as const,
      baseUrl: "https://openrouter.example/v1",
      auth: { apiKey: "key" },
      models: [
        {
          id: "test",
          provider: "openrouter",
          displayName: "Test",
          tokenizer: "o200k" as const,
          contextWindow: 8192,
          maxOutputTokens: 4096,
          reasoning: { efforts: [] },
          promptCache: { kind: "automatic" as const, shortTtlSeconds: null, longTtlSeconds: null },
          inputModalities: ["text" as const],
        },
      ],
    };

    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (chunk: string) => controller.enqueue(encoder.encode(chunk));
          for (let i = 0; i < 4; i++) {
            await wait(30);
            send(": OPENROUTER ");
            send("PROCESSING\n\n");
          }
          send(
            'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"alive"},"finish_reason":null}]}\n\n',
          );
          send(
            'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
          );
          send("data: [DONE]\n\n");
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    });

    try {
      const gateway = createGateway({
        reasoningLevels: [],
        attemptStallMs: 75,
        attemptCeilingMs: 5_000,
        providers: [provider],
      });
      const events = [];
      for await (const event of gateway.stream({
        model: "test",
        promptCacheRetention: "none",
        messages: [user("hi")],
      })) {
        events.push(event);
      }
      expect(events.at(-1)).toMatchObject({
        type: "end",
        result: {
          content: [{ type: "text", text: "alive" }],
          finishReason: "end_turn",
          usage: { inputTokens: 4, outputTokens: 2 },
        },
      });

      // A genuinely silent stream still trips the stall timer.
      fetcher.mockImplementation(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
                  ),
                );
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      );
      const stalledEvents = [];
      for await (const event of gateway.stream({
        model: "test",
        promptCacheRetention: "none",
        messages: [user("hi")],
      })) {
        stalledEvents.push(event);
      }
      expect(stalledEvents.at(-1)).toMatchObject({
        type: "error",
        code: "provider_error",
        message: "Model stream stalled for 75ms",
        retryable: true,
        result: { content: [{ type: "text", text: "partial" }], finishReason: "error" },
      });

      // ProviderConfig.attemptStallMs applies when GatewayConfig.attemptStallMs is unset,
      // and GatewayConfig.attemptStallMs wins when explicitly set.
      const providerScoped = createGateway({
        reasoningLevels: [],
        attemptCeilingMs: 5_000,
        providers: [{ ...provider, attemptStallMs: 60 }],
      });
      const providerStalled = [];
      for await (const event of providerScoped.stream({
        model: "test",
        promptCacheRetention: "none",
        messages: [user("hi")],
      })) {
        providerStalled.push(event);
      }
      expect(providerStalled.at(-1)).toMatchObject({
        type: "error",
        code: "provider_error",
        message: "Model stream stalled for 60ms",
      });

      const gatewayOverride = createGateway({
        reasoningLevels: [],
        attemptStallMs: 45,
        attemptCeilingMs: 5_000,
        providers: [{ ...provider, attemptStallMs: 5_000 }],
      });
      const overrideStalled = [];
      for await (const event of gatewayOverride.stream({
        model: "test",
        promptCacheRetention: "none",
        messages: [user("hi")],
      })) {
        overrideStalled.push(event);
      }
      expect(overrideStalled.at(-1)).toMatchObject({
        type: "error",
        code: "provider_error",
        message: "Model stream stalled for 45ms",
      });
    } finally {
      fetcher.mockRestore();
    }
  });
});
