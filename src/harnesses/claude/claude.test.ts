import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../loop/index.js";
import { createUnisolatedLocalBackend } from "../../sandbox/local/index.js";
import { createClaudeHarnessRunner } from "./index.js";
import { createClaudeStreamParser } from "./parse-stream.js";

/** `claude -p --output-format stream-json --verbose --include-partial-messages` frames for one run. */
const frames = {
  init: { type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-5-5" },
  messageStart: (usage: Record<string, unknown>, parent: string | null = null) => ({
    type: "stream_event",
    parent_tool_use_id: parent,
    session_id: "sess-1",
    event: {
      type: "message_start",
      message: { id: "m1", model: "claude-sonnet-5-5", usage },
    },
  }),
  event: (event: Record<string, unknown>, parent: string | null = null) => ({
    type: "stream_event",
    parent_tool_use_id: parent,
    session_id: "sess-1",
    event,
  }),
  assistantToolUse: (id: string, name: string, input: unknown) => ({
    type: "assistant",
    parent_tool_use_id: null,
    session_id: "sess-1",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  }),
  toolResult: (
    id: string,
    options: { isError?: boolean; content?: unknown; meta?: Record<string, unknown> } = {},
  ) => ({
    type: "user",
    parent_tool_use_id: null,
    session_id: "sess-1",
    ...(options.meta ? { tool_use_result: { _meta: options.meta } } : {}),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: options.content ?? "out",
          is_error: options.isError ?? false,
        },
      ],
    },
  }),
  result: (isError = false) => ({
    type: "result",
    subtype: isError ? "error_during_execution" : "success",
    is_error: isError,
    result: isError ? "it broke" : "Done.",
    stop_reason: "end_turn",
    session_id: "sess-1",
  }),
};

/** One model call: thinking, text, a tool call, with a 5m/1h cache-write split. */
function oneCall(): object[] {
  return [
    frames.messageStart({
      input_tokens: 10,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
      output_tokens: 1,
    }),
    frames.event({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }),
    frames.event({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "hmm" },
    }),
    frames.event({
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: "sig" },
    }),
    frames.event({ type: "content_block_stop", index: 0 }),
    frames.event({
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    }),
    frames.event({
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "Hi" },
    }),
    frames.event({ type: "content_block_stop", index: 1 }),
    frames.event({
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "tu1", name: "mcp__flow__read", input: {} },
    }),
    frames.event({
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"path":"a.md"}' },
    }),
    frames.event({ type: "content_block_stop", index: 2 }),
    frames.assistantToolUse("tu1", "mcp__flow__read", { path: "a.md" }),
    frames.event({
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 42 },
    }),
    frames.event({ type: "message_stop" }),
    frames.toolResult("tu1", {
      content: [
        { type: "text", text: "line 1" },
        { type: "text", text: "line 2" },
      ],
      meta: { "meridian.flow/toolResult": { blockId: "b1" } },
    }),
  ];
}

const ndjson = (lines: object[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

describe("createClaudeStreamParser", () => {
  it("turns a run into stream deltas, tool events and one response per model call", () => {
    const parser = createClaudeStreamParser();
    const text = ndjson([frames.init, ...oneCall(), frames.result()]);
    // Split mid-line to exercise line buffering.
    const events = [...parser.push(text.slice(0, 37)), ...parser.push(text.slice(37))];
    expect(parser.end()).toEqual([]);

    expect(parser.sessionId).toBe("sess-1");
    expect(parser.result).toEqual({
      isError: false,
      subtype: "success",
      text: "Done.",
      stopReason: "end_turn",
    });
    expect(events.map((e) => (e.type === "stream" ? `stream:${e.event.type}` : e.type))).toEqual([
      "stream:usage",
      "stream:reasoning.delta",
      "stream:text.delta",
      "stream:tool_call.delta",
      "tool.start",
      "stream:usage",
      "response.completed",
      "tool.end",
    ]);
    expect(events).toContainEqual({
      type: "tool.start",
      callId: "tu1",
      name: "mcp__flow__read",
      input: { path: "a.md" },
    });
    expect(events).toContainEqual({
      type: "tool.end",
      callId: "tu1",
      name: "mcp__flow__read",
      isError: false,
      summary: "line 1\nline 2",
      meta: { "meridian.flow/toolResult": { blockId: "b1" } },
    });
    // String content (e.g. MCP transport error) also surfaces in summary without meta.
    expect(
      parser.push(
        ndjson([frames.toolResult("tu1", { isError: true, content: "connection closed" })]),
      ),
    ).toEqual([
      {
        type: "tool.end",
        callId: "tu1",
        name: "mcp__flow__read",
        isError: true,
        summary: "connection closed",
      },
    ]);
    // Frame-level tool_use_result._meta is omitted when a user frame holds multiple tool_results.
    expect(
      parser.push(
        ndjson([
          {
            type: "user",
            parent_tool_use_id: null,
            session_id: "sess-1",
            tool_use_result: { _meta: { "meridian.flow/toolResult": { blockId: "b1" } } },
            message: {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu1", content: "first", is_error: false },
                { type: "tool_result", tool_use_id: "tu2", content: "second", is_error: false },
              ],
            },
          },
        ]),
      ),
    ).toEqual([
      {
        type: "tool.end",
        callId: "tu1",
        name: "mcp__flow__read",
        isError: false,
        summary: "first",
      },
      {
        type: "tool.end",
        callId: "tu2",
        name: "",
        isError: false,
        summary: "second",
      },
    ]);
    const completed = events.find((e) => e.type === "response.completed");
    expect(completed?.type === "response.completed" && completed.response).toMatchObject({
      finishReason: "tool_use",
      model: "claude-sonnet-5-5",
      timing: {
        requestStartedAt: expect.any(String),
        latencyMs: null,
        timeToFirstTokenMs: null,
        generationMs: null,
      },
      // Anthropic's input_tokens excludes cache counters; the canonical total includes them.
      usage: {
        inputTokens: 160,
        outputTokens: 42,
        cacheReadTokens: 100,
        cacheWriteTokens: 50,
        cacheWriteLongTokens: 30,
      },
      content: [
        {
          type: "reasoning",
          text: "hmm",
          providerOptions: { anthropic: { signature: "sig" } },
        },
        { type: "text", text: "Hi" },
        { type: "tool_use", toolCallId: "tu1", input: { path: "a.md" } },
      ],
    });
  });

  it("settles a call cut off mid-stream with its usage so far", () => {
    const parser = createClaudeStreamParser();
    parser.push(ndjson([frames.init, ...oneCall().slice(0, 7)]));
    const ended = parser.end();
    expect(ended).toHaveLength(1);
    expect(ended[0].type === "response.completed" && ended[0].response).toMatchObject({
      finishReason: null,
      timing: {
        requestStartedAt: expect.any(String),
        latencyMs: null,
        timeToFirstTokenMs: null,
        generationMs: null,
      },
      usage: { inputTokens: 160, outputTokens: 1, cacheWriteLongTokens: 30 },
      content: [
        { type: "reasoning", text: "hmm" },
        { type: "text", text: "Hi" },
      ],
    });
    expect(parser.result).toBeUndefined();
  });

  it("meters a subagent's calls without showing them, and skips non-JSON lines", () => {
    const parser = createClaudeStreamParser();
    const events = parser.push(
      `warning: not json\n${ndjson([
        frames.messageStart({ input_tokens: 5, output_tokens: 1 }, "task1"),
        frames.event(
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
          "task1",
        ),
        frames.event({ type: "message_stop" }, "task1"),
      ])}`,
    );
    expect(events.map((e) => e.type)).toEqual(["response.completed"]);
  });

  it("parses an unterminated last line on end", () => {
    const parser = createClaudeStreamParser();
    parser.push(JSON.stringify(frames.result(true)));
    expect(parser.result).toBeUndefined();
    parser.end();
    expect(parser.result).toMatchObject({ isError: true, text: "it broke" });

    const errorsOnly = createClaudeStreamParser();
    errorsOnly.push(
      ndjson([
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["No conversation found", "bad session"],
          session_id: "sess-1",
        },
      ]),
    );
    expect(errorsOnly.result).toMatchObject({
      isError: true,
      text: "No conversation found; bad session",
    });
  });
});

describe("createClaudeHarnessRunner", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-harness-"));
  const backend = createUnisolatedLocalBackend({ rootDir: root });
  // Stands in for `claude`: records what it was given, prints the frames, then behaves per mode.
  const binary = join(root, "claude");
  writeFileSync(
    binary,
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_OUT/args"
{ echo "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR"; echo "HOME=$HOME"; echo "PWD=$PWD"
  echo "NONESSENTIAL=$CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"
  echo "PROMPT_VARS=$(env | grep -c '^MERIDIAN_CLAUDE_PROMPT')"; } > "$FAKE_OUT/env"
cat > "$FAKE_OUT/stdin"
cat "$FAKE_OUT/frames"
case "$FAKE_MODE" in
  hang) sleep 30 ;;
  fail) echo boom >&2; exit 3 ;;
esac
`,
  );
  chmodSync(binary, 0o755);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function run(
    lines: object[],
    options: {
      mode?: string;
      abortOn?: RuntimeEvent["type"];
      prior?: string;
      destroyBeforeRun?: boolean;
      input?: Partial<Parameters<ReturnType<typeof createClaudeHarnessRunner>["run"]>[0]>;
    } = {},
  ) {
    const out = mkdtempSync(join(root, "run-"));
    writeFileSync(join(out, "frames"), ndjson(lines));
    const sandbox = await backend.create({
      name: "claude",
      labels: {},
      image: "local",
      cpu: 1,
      memoryMiB: 512,
      network: { kind: "none" },
      mounts: [],
      lifetimeSeconds: 60,
    });
    if (options.destroyBeforeRun) await sandbox.destroy();
    const controller = new AbortController();
    const events: RuntimeEvent[] = [];
    try {
      const outcome = await createClaudeHarnessRunner().run({
        sandbox,
        turnId: "turn-2",
        prompt: "next request",
        cwd: out,
        cliConfigDir: join(out, "config"),
        mountHomeDir: join(out, "home"),
        mcpConfigPath: "/etc/flow mcp.json",
        appendSystemPrompt: "Be brief. It's fine.",
        model: "claude-sonnet-5-5",
        effort: "high",
        resumeSessionId: "sess-0",
        priorConversation: options.prior,
        ...options.input,
        env: { FAKE_OUT: out, FAKE_MODE: options.mode ?? "", ...options.input?.env },
        binary,
        signal: controller.signal,
        events: {
          emit(event) {
            events.push(event);
            if (event.type === options.abortOn) controller.abort();
          },
        },
      });
      const read = (name: string) => readFileSync(join(out, name), "utf8");
      return { outcome, events, read, out };
    } finally {
      await sandbox.destroy();
    }
  }

  it("runs claude with the input's flags and paths, and hands back a resumable session", async () => {
    const prior = `<prior_conversation>\n${"é😀".repeat(70_000)}\n</prior_conversation>`;
    const { outcome, events, read, out } = await run([frames.init, ...oneCall(), frames.result()], {
      prior,
    });

    expect(read("args").split("\n").slice(0, -1)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--resume",
      "sess-0",
      "--disallowedTools",
      "Edit,Write,Read,Bash,Agent,Task",
      "--mcp-config",
      "/etc/flow mcp.json",
      "--strict-mcp-config",
      "--append-system-prompt",
      "Be brief. It's fine.",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
    ]);
    expect(read("env")).toBe(
      `CLAUDE_CONFIG_DIR=${out}/config\nHOME=${out}/home\nPWD=${out}\nNONESSENTIAL=1\nPROMPT_VARS=0\n`,
    );
    expect(read("stdin")).toBe(`${prior}\n\nnext request`);

    const hosted = await run([frames.init, frames.result()], {
      input: {
        tools: "",
        allowedTools: ["mcp__flow__*"],
        permissionMode: "dontAsk",
        bare: true,
        forkSession: true,
        env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0" },
      },
    });
    expect(hosted.read("args").split("\n").slice(0, -1)).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--bare",
      "--resume",
      "sess-0",
      "--fork-session",
      "--tools",
      "",
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      "mcp__flow__*",
      "--mcp-config",
      "/etc/flow mcp.json",
      "--strict-mcp-config",
      "--append-system-prompt",
      "Be brief. It's fine.",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
    ]);
    expect(hosted.read("env")).toContain("NONESSENTIAL=0\n");

    const ref = { harness: "claude", sessionId: "sess-1", throughTurnId: "turn-2" };
    expect(outcome).toEqual({
      status: "ok",
      finishReason: "end_turn",
      sessionId: "sess-1",
      externalSessionRef: ref,
    });
    expect(events.map((e) => e.type)).toEqual([
      "phase",
      "stream",
      "stream",
      "stream",
      "stream",
      "tool.start",
      "stream",
      "response.completed",
      "tool.end",
      "turn.completed",
      "run.ended",
    ]);
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId: "turn-2", runnerKind: "claude", externalSessionRef: ref },
      { type: "run.ended", status: "ok", finishReason: "end_turn" },
    ]);
  });

  it("meters a cancelled run's partial call and writes no session ref", async () => {
    const { outcome, events } = await run([frames.init, ...oneCall().slice(0, 7)], {
      mode: "hang",
      abortOn: "stream",
    });
    expect(outcome).toEqual({ status: "cancelled", sessionId: "sess-1" });
    const completed = events.find((e) => e.type === "response.completed");
    expect(completed?.type === "response.completed" && completed.response.usage).toMatchObject({
      inputTokens: 160,
      cacheWriteLongTokens: 30,
    });
    expect(events.slice(-2)).toEqual([
      { type: "turn.completed", turnId: "turn-2", runnerKind: "claude" },
      { type: "run.ended", status: "cancelled" },
    ]);
  });

  it("reports an error result or a failed exit without a session ref", async () => {
    const errored = await run([frames.init, frames.result(true)]);
    expect(errored.outcome).toEqual({
      status: "error",
      sessionId: "sess-1",
      error: { code: "error_during_execution", message: "it broke" },
    });
    expect(errored.events.at(-2)).toEqual({
      type: "turn.completed",
      turnId: "turn-2",
      runnerKind: "claude",
    });

    const crashed = await run([frames.init], { mode: "fail" });
    expect(crashed.outcome.error).toEqual({ code: "exit", message: "claude exited with 3: boom" });
    expect(crashed.outcome.externalSessionRef).toBeUndefined();

    const ended = await run([frames.init], { destroyBeforeRun: true });
    expect(ended.outcome).toEqual({
      status: "error",
      error: { code: "sandbox_ended", message: "the sandbox has ended" },
    });
  });
});
