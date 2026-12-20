import { describe, expect, it } from "vitest";
import { toAnthropicMessageParams } from "../adapters/anthropic/request-map.js";
import { assistant, system, text, toolResult, user } from "../helpers/messages.js";
import { resolvePromptCacheMarks } from "./prompt-cache-marks.js";
import type { GenerateRequest, ModelInfo } from "./types.js";

const EXPLICIT_ANTHROPIC: Pick<ModelInfo, "wire" | "promptCache"> = {
  wire: "anthropic",
  promptCache: { kind: "explicit", shortTtlSeconds: 5 * 60, longTtlSeconds: 60 * 60 },
};

const AUTOMATIC_DEEPSEEK: Pick<ModelInfo, "wire" | "promptCache"> = {
  wire: "anthropic",
  promptCache: { kind: "automatic", shortTtlSeconds: null, longTtlSeconds: null },
};

const AUTOMATIC_OPENAI: Pick<ModelInfo, "wire" | "promptCache"> = {
  wire: "openai",
  promptCache: { kind: "automatic", shortTtlSeconds: 30 * 60, longTtlSeconds: 12 * 60 * 60 },
};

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

    const result = resolvePromptCacheMarks(request, EXPLICIT_ANTHROPIC);
    expect(result).toEqual({
      mode: "explicit",
      ttlSeconds: 60 * 60,
      marks: [
        { target: "tools", toolIndex: 1 },
        { target: "system", messageIndex: 0, blockIndex: 0 },
        { target: "message", messageIndex: 3, blockIndex: 0 },
        { target: "message", messageIndex: 5, blockIndex: 0 },
      ],
    });

    // Wire params from toAnthropicMessageParams place the exact same 4 breakpoints.
    const params = toAnthropicMessageParams(
      request,
      {
        id: "claude-sonnet-4-5",
        provider: "anthropic",
        maxOutputTokens: 256,
        reasoning: { efforts: ["low", "high"] },
        ...EXPLICIT_ANTHROPIC,
      },
      { cacheTtlSeconds: 60 * 60, longCacheWrites: true, reasoning: "default" },
    );
    expect(params.tools?.[1]).toHaveProperty("cache_control");
    expect(Array.isArray(params.system) && params.system[0]).toHaveProperty("cache_control");
    const wireMarked = params.messages.flatMap((m, i) =>
      Array.isArray(m.content) && m.content.some((b) => "cache_control" in b && b.cache_control)
        ? [i]
        : [],
    );
    // Wire messages drop system (index 0), so canonical 3 and 5 are wire 2 and 4.
    expect(wireMarked).toEqual([2, 4]);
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

    expect(resolvePromptCacheMarks(request, EXPLICIT_ANTHROPIC)).toEqual({
      mode: "explicit",
      ttlSeconds: 5 * 60,
      marks: [
        { target: "system", messageIndex: 0, blockIndex: 0 },
        { target: "message", messageIndex: 1, blockIndex: 0 },
        { target: "message", messageIndex: 4, blockIndex: 0 },
      ],
    });
  });

  it("tracks the exact non-empty block index for multi-block system and user messages", () => {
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
      ],
    };

    expect(resolvePromptCacheMarks(request, EXPLICIT_ANTHROPIC)).toEqual({
      mode: "explicit",
      ttlSeconds: 5 * 60,
      marks: [
        { target: "system", messageIndex: 0, blockIndex: 1 },
        { target: "message", messageIndex: 1, blockIndex: 1 },
      ],
    });
  });

  it("returns automatic for automatic-cache models and none when retention is none", () => {
    const request: GenerateRequest = {
      promptCacheRetention: "long",
      messages: [system("Prompt"), user("Hi")],
    };

    expect(resolvePromptCacheMarks(request, AUTOMATIC_DEEPSEEK)).toEqual({
      mode: "automatic",
      marks: [],
    });
    expect(resolvePromptCacheMarks(request, AUTOMATIC_OPENAI)).toEqual({
      mode: "automatic",
      marks: [],
    });
    expect(
      resolvePromptCacheMarks({ ...request, promptCacheRetention: "none" }, EXPLICIT_ANTHROPIC),
    ).toEqual({
      mode: "none",
      marks: [],
    });
  });
});
