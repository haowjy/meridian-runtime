import { expect, it, vi } from "vitest";
import { createGateway } from "../../create-gateway.js";
import { user } from "../../helpers/messages.js";

it.each([
  { oauth: false, configured: "existing-beta", expected: ["existing-beta"] },
  { oauth: true, configured: "existing-beta", expected: ["existing-beta", "oauth-2025-04-20"] },
  { oauth: true, configured: "oauth-2025-04-20", expected: ["oauth-2025-04-20"] },
  { oauth: false, configured: "", expected: [] },
])(
  "merges the thinking beta (OAuth: $oauth; configured: '$configured')",
  async ({ oauth, configured, expected }) => {
    let request: Request | undefined;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      request = new Request(input, init);
      return new Response(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":3,"output_tokens":2}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    try {
      const gateway = createGateway({
        reasoningLevels: ["high"],
        providers: [
          {
            id: "claude",
            adapter: "anthropic",
            baseUrl: "https://claude.example",
            headers: { "Anthropic-Beta": configured },
            auth: oauth
              ? { accessToken: async () => ({ token: "token", expiresAt: null }) }
              : { apiKey: "key" },
            models: [
              {
                id: "test",
                provider: "claude",
                displayName: "Test",
                tokenizer: "anthropic",
                contextWindow: 8192,
                maxOutputTokens: 4096,
                reasoning: { efforts: ["high"] },
                promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
                inputModalities: ["text"],
              },
            ],
          },
        ],
      });
      const events = [];
      for await (const event of gateway.stream({
        model: "test",
        promptCacheRetention: "none",
        messages: [user("hi")],
      }))
        events.push(event);
      if (!request) throw new Error("Gateway did not send a request");
      expect(new URL(request.url).pathname).toBe("/v1/messages");
      expect(
        request.headers
          .get("anthropic-beta")
          ?.split(",")
          .map((beta) => beta.trim()),
      ).toEqual([...expected, "thinking-binding-controls-2026-08-01"]);
      expect(await request.json()).toMatchObject({
        thinking: {
          type: "adaptive",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        },
      });
      expect(events.at(-1)).toMatchObject({
        type: "end",
        result: { usage: { inputTokens: 3, outputTokens: 2 } },
      });
    } finally {
      fetcher.mockRestore();
    }
  },
);

it("re-arms the stall timer on SSE ping frames even when split across chunks", async () => {
  const encoder = new TextEncoder();
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (chunk: string) => controller.enqueue(encoder.encode(chunk));
        const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        send(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
        );
        // Send pings every 30ms across >120ms total with a 75ms stall window, splitting `event: ping` across chunks.
        for (let i = 0; i < 4; i++) {
          await wait(30);
          send("event: pi");
          send('ng\r\ndata: {"type":"ping"}\r\n\r\n');
        }
        send(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"awake"}}\n\n',
        );
        send(
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
        );
        send('event: message_stop\ndata: {"type":"message_stop"}\n\n');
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
      reasoningLevels: ["high"],
      attemptStallMs: 75,
      attemptCeilingMs: 5_000,
      providers: [
        {
          id: "claude",
          adapter: "anthropic",
          baseUrl: "https://claude.example",
          auth: { apiKey: "key" },
          models: [
            {
              id: "test",
              provider: "claude",
              displayName: "Test",
              tokenizer: "anthropic",
              contextWindow: 8192,
              maxOutputTokens: 4096,
              reasoning: { efforts: ["high"] },
              promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
              inputModalities: ["text"],
            },
          ],
        },
      ],
    });
    const events = [];
    for await (const event of gateway.stream({
      model: "test",
      promptCacheRetention: "none",
      messages: [user("think")],
    })) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({
      type: "end",
      result: {
        content: [{ type: "text", text: "awake" }],
        finishReason: "end_turn",
        usage: { inputTokens: 5, outputTokens: 3 },
      },
    });
  } finally {
    fetcher.mockRestore();
  }
});
