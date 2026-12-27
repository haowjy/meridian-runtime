/**
 * Tests request map behavior.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - Anthropic reasoning, cache, and tool-schema mapping
 */
import { describe, expect, it } from "vitest";
import type { GenerateRequest } from "../../domain/index.js";
import { resolveReasoning } from "../../domain/index.js";
import { assistant, system, text, toolResult, user } from "../../helpers/messages.js";
import { toAnthropicMessageParams } from "./request-map.js";

const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// DeepSeek's row has a thinking toggle; Claude's has none.
function toParams(
  request: GenerateRequest,
  model: {
    id: string;
    maxOutputTokens: number;
    efforts?: readonly string[];
    anthropicThinkingBudgetTokens?: number;
  },
  providerId: string,
  cacheTtlSeconds: number | null = null,
) {
  const support =
    providerId === "deepseek"
      ? {
          efforts: ["none", "low", "high", "max"],
          thinksByDefault: true as const,
        }
      : { efforts: ["low", "medium", "high", "max"] };
  const reasoning = {
    ...support,
    efforts: model.efforts ?? support.efforts,
    anthropicThinkingBudgetTokens: model.anthropicThinkingBudgetTokens,
  };
  return toAnthropicMessageParams(
    request,
    {
      ...model,
      provider: providerId,
      wire: "anthropic" as const,
      ...(providerId === "anthropic" ? { projectToolSchema: true as const } : {}),
      reasoning,
      promptCache: {
        kind: providerId === "deepseek" ? ("automatic" as const) : ("explicit" as const),
        shortTtlSeconds: cacheTtlSeconds,
        longTtlSeconds: cacheTtlSeconds,
      },
    },
    {
      cacheTtlSeconds,
      longCacheWrites: false,
      reasoning: resolveReasoning(request.reasoning, reasoning, LEVELS),
    },
  );
}

const EPHEMERAL_1H = { type: "ephemeral" as const, ttl: "1h" as const };

const skillTool = {
  type: "function" as const,
  name: "skill",
  description: "Load a skill",
  inputSchema: {
    type: "object",
    properties: { slug: { type: "string" } },
    required: ["slug"],
  },
};

function requestWithToolPair() {
  return {
    promptCacheRetention: "short" as const,
    messages: [
      user("/creative-writing-modes"),
      assistant([
        {
          type: "tool_use" as const,
          toolCallId: "call_skill_creative_writing_modes",
          toolName: "skill",
          input: { slug: "creative-writing-modes" },
        },
      ]),
      toolResult("call_skill_creative_writing_modes", [
        text(
          JSON.stringify({
            slug: "creative-writing-modes",
            body: "modes body.",
          }),
        ),
      ]),
    ],
    tools: [skillTool],
  };
}

function assistantBlocks(params: ReturnType<typeof toAnthropicMessageParams>) {
  const assistantMessage = params.messages.find((message) => message.role === "assistant");
  const content = assistantMessage?.content;
  return typeof content === "string" ? [{ type: "text" as const, text: content }] : (content ?? []);
}

function requestWithThinking(provider: string): GenerateRequest {
  const origin = { provider, model: "old-model" };
  return {
    promptCacheRetention: "none",
    messages: [
      user("hi"),
      assistant([
        {
          type: "reasoning",
          text: "load it",
          providerOptions: { meridian: origin, anthropic: { signature: "sig" } },
        },
        text("before the second thinking block"),
        {
          type: "reasoning",
          text: "",
          providerOptions: { meridian: origin, anthropic: { redacted: true, data: "opaque" } },
        },
        { type: "tool_use", toolCallId: "call_1", toolName: "skill", input: {} },
      ]),
      toolResult("call_1", [text("done")]),
    ],
  };
}

describe("toAnthropicMessageParams thinking-before-tool_use repair", () => {
  it("prepends empty thinking on DeepSeek when tool_use has none", () => {
    const params = toParams(
      requestWithToolPair(),
      { id: "deepseek-flash", maxOutputTokens: 256 },
      "deepseek",
    );
    expect(assistantBlocks(params)[0]).toEqual({ type: "thinking", thinking: "" });
    expect(assistantBlocks(params).some((block) => block.type === "tool_use")).toBe(true);
  });

  it("strips signed and redacted thinking and does not inject an empty block when disabled", () => {
    const params = toParams(
      { ...requestWithThinking("deepseek"), reasoning: "none" },
      { id: "old-model", maxOutputTokens: 4096 },
      "deepseek",
    );
    expect(params.thinking).toEqual({ type: "disabled" });
    expect(assistantBlocks(params).map((b) => b.type)).toEqual(["text", "tool_use"]);
  });

  it.each([undefined, "high"])("binds adaptive thinking on resolved effort %s", (reasoning) => {
    const params = toParams(
      { ...requestWithThinking("anthropic"), reasoning },
      { id: "new-claude", maxOutputTokens: 4096 },
      "anthropic",
    );
    expect(params.thinking).toEqual({
      type: "adaptive",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(params.output_config).toEqual(reasoning ? { effort: reasoning } : undefined);
    expect(assistantBlocks(params)).toMatchObject([
      { type: "thinking", thinking: "load it", signature: "sig" },
      { type: "text", text: "before the second thinking block" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "tool_use", id: "call_1" },
    ]);
  });

  it("binds budget-based thinking without replaying blocks from a different provider", () => {
    const params = toParams(
      requestWithThinking("foreign"),
      { id: "claude-budget", maxOutputTokens: 4096, anthropicThinkingBudgetTokens: 2048 },
      "anthropic",
    );
    expect(params.thinking).toEqual({
      type: "enabled",
      budget_tokens: 2048,
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(assistantBlocks(params).map((b) => b.type)).toEqual(["text", "tool_use"]);
  });

  it("replays only the target model's thinking when no thinking config is sent", () => {
    const request = requestWithThinking("anthropic");
    const model = { maxOutputTokens: 4096, efforts: [] };
    const own = toParams(request, { ...model, id: "old-model" }, "anthropic");
    const foreign = toParams(request, { ...model, id: "new-model" }, "anthropic");

    expect(own.thinking).toBeUndefined();
    expect(foreign.thinking).toBeUndefined();
    expect(assistantBlocks(own)).toMatchObject([
      { type: "thinking", thinking: "load it", signature: "sig" },
      { type: "text", text: "before the second thinking block" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "tool_use", id: "call_1" },
    ]);
    expect(assistantBlocks(foreign).map((block) => block.type)).toEqual(["text", "tool_use"]);
  });

  it("fills empty thinking after unsigned reasoning is dropped", () => {
    const params = toParams(
      {
        promptCacheRetention: "short" as const,
        messages: [
          user("hi"),
          assistant([
            { type: "reasoning", text: "from another model" },
            {
              type: "tool_use",
              toolCallId: "call_1",
              toolName: "skill",
              input: { slug: "writing-principles" },
            },
          ]),
          toolResult("call_1", [
            text(JSON.stringify({ slug: "writing-principles", body: "body" })),
          ]),
        ],
        tools: [skillTool],
      },
      { id: "deepseek-flash", maxOutputTokens: 256 },
      "deepseek",
    );
    expect(assistantBlocks(params)[0]).toEqual({ type: "thinking", thinking: "" });
  });
});

it("keeps valid tool IDs and deterministically pairs sanitized IDs without simple prefix collisions", () => {
  const ids = ["call_1-OK", "a".repeat(64), "a".repeat(65), "a".repeat(66), "a:b", "a/b", ""];
  const request: GenerateRequest = {
    promptCacheRetention: "none",
    messages: [
      assistant(
        ids.map((toolCallId) => ({ type: "tool_use", toolCallId, toolName: "skill", input: {} })),
      ),
      ...ids.map((id) => toolResult(id, [text("ok")])),
    ],
  };
  const map = () => toParams(request, { id: "claude", maxOutputTokens: 4096 }, "anthropic");
  const params = map();
  const mapped = assistantBlocks(params).flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
  expect(mapped.slice(0, 2)).toEqual(ids.slice(0, 2));
  expect(new Set(mapped).size).toBe(ids.length);
  expect(mapped.every((id) => /^[a-zA-Z0-9_-]{1,64}$/.test(id))).toBe(true);
  expect(params.messages[1].content).toMatchObject(
    mapped.map((tool_use_id) => ({ type: "tool_result", tool_use_id })),
  );
  expect(map().messages).toEqual(params.messages);
});

describe("Anthropic message alternation", () => {
  it("merges adjacent delivery user messages after a tool result", () => {
    const params = toParams(
      {
        promptCacheRetention: "short" as const,
        messages: [
          assistant([
            { type: "tool_use", toolCallId: "call_delivery", toolName: "spawn", input: {} },
          ]),
          toolResult("call_delivery", [text(JSON.stringify({ ok: true }))]),
          user("<system_update>child finished</system_update>"),
          user("writer message one"),
          user("writer message two"),
        ],
      },
      { id: "claude-sonnet-4-5", maxOutputTokens: 256 },
      "anthropic",
      60 * 60,
    );
    expect(params.messages.map((message) => message.role)).toEqual(["assistant", "user"]);
    expect(params.messages[1]).toMatchObject({
      content: [
        { type: "tool_result", tool_use_id: "call_delivery" },
        { type: "text", text: "<system_update>child finished</system_update>" },
        { type: "text", text: "writer message one" },
        { type: "text", text: "writer message two" },
      ],
    });
  });
});

describe("Anthropic prompt-cache marks", () => {
  const sonnet = { id: "claude-sonnet-4-5", maxOutputTokens: 256 };
  const blocksOf = (content: unknown) => (Array.isArray(content) ? content : []);

  it("marks the last tool, the first system block, and the last block of the two latest user messages within 4 breakpoints", () => {
    const params = toParams(
      {
        promptCacheRetention: "short" as const,
        messages: [
          {
            role: "system",
            content: [text("You are Writer."), text("<work_context>\nchat: c1\n</work_context>")],
          },
          user("first"),
          assistant([{ type: "tool_use", toolCallId: "c1", toolName: "grep", input: {} }]),
          toolResult("c1", [text("result")], false),
          assistant([{ type: "text", text: "done" }]),
          user("older"),
          assistant([{ type: "tool_use", toolCallId: "c2", toolName: "grep", input: {} }]),
          toolResult("c2", [text("result")], false),
        ],
        tools: [
          { type: "function", name: "read", description: "Read.", inputSchema: {} },
          { type: "function", name: "grep", description: "Search.", inputSchema: {} },
        ],
      },
      sonnet,
      "anthropic",
      60 * 60,
    );
    expect(params.tools?.[0]).not.toHaveProperty("cache_control");
    expect(params.tools?.[1]).toMatchObject({ name: "grep", cache_control: EPHEMERAL_1H });
    expect(params.system).toEqual([
      { type: "text", text: "You are Writer.", cache_control: EPHEMERAL_1H },
      { type: "text", text: "<work_context>\nchat: c1\n</work_context>" },
    ]);
    const marked = params.messages.flatMap((m, i) =>
      blocksOf(m.content).some((b: { cache_control?: unknown }) => b.cache_control) ? [i] : [],
    );
    // Tool results fold into user turns: the final tool_result and the "older" user turn.
    expect(marked).toEqual([params.messages.length - 3, params.messages.length - 1]);
    expect(blocksOf(params.messages.at(-1)?.content).at(-1)).toMatchObject({
      type: "tool_result",
      cache_control: EPHEMERAL_1H,
    });
    expect(blocksOf(params.messages.at(-3)?.content).at(-1)).toMatchObject({
      type: "text",
      text: "older",
      cache_control: EPHEMERAL_1H,
    });
    const totalBreakpoints =
      (params.tools?.filter((t) => "cache_control" in t && t.cache_control).length ?? 0) +
      (Array.isArray(params.system)
        ? params.system.filter((b) => "cache_control" in b && b.cache_control).length
        : 0) +
      params.messages.flatMap((m) =>
        blocksOf(m.content).filter((b: { cache_control?: unknown }) => b.cache_control),
      ).length;
    expect(totalBreakpoints).toBe(4);
  });

  it("keeps the tail mark when the last user block is an image", () => {
    const params = toParams(
      {
        promptCacheRetention: "short" as const,
        messages: [
          system("You are Writer."),
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "media", mediaType: "image/png", source: { data: "aGk=" } },
            ],
          },
        ],
      },
      sonnet,
      "anthropic",
      60 * 60,
    );
    expect(blocksOf(params.messages[0].content).map((b: { type: string }) => b.type)).toEqual([
      "text",
      "image",
    ]);
    expect(blocksOf(params.messages[0].content)[1]).toMatchObject({
      type: "image",
      cache_control: EPHEMERAL_1H,
    });
  });

  it("sends a joined system string and no cache_control when the model caches automatically", () => {
    const params = toParams(
      {
        promptCacheRetention: "short" as const,
        messages: [{ role: "system", content: [text("Static"), text("Dynamic")] }, user("hi")],
      },
      { id: "deepseek-flash", maxOutputTokens: 256 },
      "deepseek",
    );
    expect(params.system).toBe("Static\n\nDynamic");
    expect(JSON.stringify(params)).not.toContain("cache_control");
  });

  it("overrides max_tokens with request.maxOutputTokens when set and falls back to model.maxOutputTokens", () => {
    const model = { id: "claude-sonnet-4-6", maxOutputTokens: 8192 };
    const defaultParams = toParams(
      { promptCacheRetention: "none", messages: [user("hi")] },
      model,
      "anthropic",
    );
    expect(defaultParams.max_tokens).toBe(8192);

    const limitedParams = toParams(
      { promptCacheRetention: "none", maxOutputTokens: 512, messages: [user("hi")] },
      model,
      "anthropic",
    );
    expect(limitedParams.max_tokens).toBe(512);
  });

  it("enables eager_input_streaming on mapped tools so large arguments stream incrementally", () => {
    const params = toParams(
      {
        promptCacheRetention: "none",
        messages: [user("write a chapter")],
        tools: [skillTool],
      },
      { id: "claude-sonnet-4-6", maxOutputTokens: 8192 },
      "anthropic",
    );
    expect(params.tools?.[0]).toMatchObject({
      name: "skill",
      eager_input_streaming: true,
    });
  });
});
