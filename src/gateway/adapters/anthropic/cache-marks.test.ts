import { describe, expect, it } from "vitest";
import type { GenerateRequest, ResolvedCall } from "../../domain/index.js";
import { assistant, system, text, toolResult, user } from "../../helpers/messages.js";
import { resolvePromptCacheMarks } from "./cache-marks.js";
import { toAnthropicMessageParams } from "./request-map.js";

const CLAUDE: Parameters<typeof toAnthropicMessageParams>[1] = {
  id: "claude-sonnet-4-5",
  provider: "anthropic",
  wire: "anthropic",
  maxOutputTokens: 256,
  reasoning: { efforts: ["none", "low", "high"] },
  promptCache: { kind: "explicit", shortTtlSeconds: 5 * 60, longTtlSeconds: 60 * 60 },
};

const DEEPSEEK: typeof CLAUDE = {
  ...CLAUDE,
  id: "deepseek-v4",
  provider: "deepseek",
  promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
};

const OPENAI: typeof CLAUDE = {
  ...CLAUDE,
  id: "gpt-5",
  provider: "openai",
  wire: "openai",
  promptCache: { kind: "automatic", shortTtlSeconds: 30 * 60, longTtlSeconds: 12 * 60 * 60 },
};

const SHORT: ResolvedCall = {
  cacheTtlSeconds: 5 * 60,
  longCacheWrites: false,
  reasoning: "default",
};

/** The text of each wire message block the adapter marks. */
function wireMarkedTexts(request: GenerateRequest, call: ResolvedCall): string[] {
  const params = toAnthropicMessageParams(request, CLAUDE, call);
  return params.messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.flatMap((b) =>
          "cache_control" in b && b.cache_control && b.type === "text" ? [b.text] : [],
        )
      : [],
  );
}

describe("resolvePromptCacheMarks", () => {
  it("marks the two most recent wire user turns in a tool loop, counting tool results as user turns", () => {
    const request: GenerateRequest = {
      promptCacheRetention: "long",
      tools: [
        { type: "function", name: "read", description: "Read", inputSchema: {} },
        { type: "function", name: "grep", description: "Search", inputSchema: {} },
      ],
      messages: [
        { role: "system", content: [text("Static prompt"), text("Dynamic context")] },
        user("Find the bug"),
        assistant([{ type: "tool_use", toolCallId: "c1", toolName: "grep", input: {} }]),
        toolResult("c1", [text("match 1")]),
        assistant([{ type: "tool_use", toolCallId: "c2", toolName: "read", input: {} }]),
        toolResult("c2", [text("file body")]),
      ],
    };

    expect(
      resolvePromptCacheMarks(request, CLAUDE, { ...SHORT, cacheTtlSeconds: 60 * 60 }),
    ).toEqual({
      mode: "explicit",
      ttlSeconds: 60 * 60,
      marks: [
        { target: "tools", toolIndex: 1 },
        { target: "system", messageIndex: 0, blockIndex: 0 },
        { target: "message", messageIndex: 3, blockIndex: 0 },
        { target: "message", messageIndex: 5, blockIndex: 0 },
      ],
    });
  });

  it("merges adjacent tool and user messages into one wire user turn", () => {
    const request: GenerateRequest = {
      promptCacheRetention: "short",
      messages: [
        system("You are helpful."),
        user("First"),
        assistant([{ type: "tool_use", toolCallId: "c1", toolName: "read", input: {} }]),
        toolResult("c1", [text("ok")]),
        user("Follow up"),
      ],
    };

    expect(resolvePromptCacheMarks(request, CLAUDE, SHORT).marks).toEqual([
      { target: "system", messageIndex: 0, blockIndex: 0 },
      { target: "message", messageIndex: 1, blockIndex: 0 },
      { target: "message", messageIndex: 4, blockIndex: 0 },
    ]);
  });

  it("merges user turns around an assistant turn whose only reasoning the call drops", () => {
    const signed = (model: string) =>
      assistant([
        {
          type: "reasoning",
          text: "thinking",
          providerOptions: {
            meridian: { provider: "anthropic", model },
            anthropic: { signature: "s" },
          },
        },
      ]);
    const request: GenerateRequest = {
      promptCacheRetention: "short",
      messages: [
        user("one"),
        assistant([text("ok")]),
        user("two"),
        signed("claude-sonnet-4-5"),
        user("three"),
      ],
    };

    expect(resolvePromptCacheMarks(request, CLAUDE, SHORT).marks).toEqual([
      { target: "message", messageIndex: 2, blockIndex: 0 },
      { target: "message", messageIndex: 4, blockIndex: 0 },
    ]);
    const thinkingOff: ResolvedCall = { ...SHORT, reasoning: { effort: "none" } };
    expect(resolvePromptCacheMarks(request, CLAUDE, thinkingOff).marks).toEqual([
      { target: "message", messageIndex: 0, blockIndex: 0 },
      { target: "message", messageIndex: 4, blockIndex: 0 },
    ]);
    expect(wireMarkedTexts(request, thinkingOff)).toEqual(["one", "three"]);
  });

  it("points at the canonical part behind the last wire block", () => {
    const request: GenerateRequest = {
      promptCacheRetention: "short",
      messages: [
        { role: "system", content: [text(""), text("Static prompt")] },
        {
          role: "user",
          content: [
            text("look"),
            { type: "media", mediaType: "image/png", source: { data: "aGk=" } },
          ],
        },
        assistant([{ type: "tool_use", toolCallId: "c1", toolName: "read", input: {} }]),
        // An error result's media move after every result, so the last wire block is result 0's.
        {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "c1",
              isError: true,
              content: [{ type: "media", mediaType: "image/png", source: { data: "aGk=" } }],
            },
            { type: "tool_result", toolCallId: "c2", content: [text("ok")] },
          ],
        },
      ],
    };

    expect(resolvePromptCacheMarks(request, CLAUDE, SHORT).marks).toEqual([
      { target: "system", messageIndex: 0, blockIndex: 1 },
      { target: "message", messageIndex: 1, blockIndex: 1 },
      { target: "message", messageIndex: 3, blockIndex: 0 },
    ]);
  });

  it("returns automatic for automatic-cache models and none when the call has no lifetime", () => {
    const request: GenerateRequest = {
      promptCacheRetention: "long",
      messages: [system("Prompt"), user("Hi")],
    };

    expect(resolvePromptCacheMarks(request, DEEPSEEK, SHORT)).toEqual({
      mode: "automatic",
      marks: [],
    });
    expect(resolvePromptCacheMarks(request, OPENAI, SHORT)).toEqual({
      mode: "automatic",
      marks: [],
    });
    expect(resolvePromptCacheMarks(request, CLAUDE, { ...SHORT, cacheTtlSeconds: null })).toEqual({
      mode: "none",
      marks: [],
    });
  });
});
