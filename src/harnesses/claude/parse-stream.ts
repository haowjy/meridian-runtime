import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromAnthropicStreamEvent,
} from "../../gateway/adapters/anthropic/stream-collect.js";
import type { GenerateResult } from "../../gateway/domain/index.js";
import type { RuntimeEvent } from "../../loop/index.js";

/** The CLI's closing `result` frame. */
interface ClaudeResult {
  isError: boolean;
  /** `success`, `error_max_turns`, `error_during_execution`, ... */
  subtype: string;
  /** The final text, or the error's. */
  text: string;
  stopReason: string | null;
}

export interface ClaudeStreamParser {
  /** Takes stdout as it arrives and returns the events of the lines it completes. */
  push(chunk: string): RuntimeEvent[];
  /**
   * Ends the stream: parses an unterminated last line, and settles each model call still open
   * with the usage it reported so far (a stopped or failed run is still metered).
   */
  end(): RuntimeEvent[];
  readonly sessionId: string | undefined;
  readonly result: ClaudeResult | undefined;
}

type Accumulator = ReturnType<typeof createStreamAccumulator>;
type OpenCall = { acc: Accumulator; requestStartedAt: string };
type Frame = { type: string } & Record<string, unknown>;

/**
 * Reads `claude -p --output-format stream-json --verbose --include-partial-messages`. Each model
 * call arrives as raw Anthropic stream events (`stream_event`), folded by the gateway's own
 * Anthropic accumulator into stream deltas and one `response.completed`, so usage keeps the 5m/1h
 * cache-write split the gateway keeps. Tool calls start on the `assistant` frame that carries
 * their whole input and end on the `user` frame with their result. Frames of a subagent
 * (`parent_tool_use_id` set) are metered but not shown.
 */
export function createClaudeStreamParser(): ClaudeStreamParser {
  let buffered = "";
  let sessionId: string | undefined;
  let result: ClaudeResult | undefined;
  /** Open model calls, by the subagent tool call they run under ("" at the top). */
  const calls = new Map<string, OpenCall>();
  const started = new Map<string, string>();

  const frame = (line: string): RuntimeEvent[] => {
    const parsed = parseFrame(line);
    if (!parsed) return [];
    if (typeof parsed.session_id === "string") sessionId = parsed.session_id;
    const parent = typeof parsed.parent_tool_use_id === "string" ? parsed.parent_tool_use_id : "";
    const shown = parent === "";
    switch (parsed.type) {
      case "stream_event":
        return isStreamEvent(parsed.event) ? streamEvent(parsed.event, parent, shown) : [];
      case "assistant":
        return shown ? toolStarts(parsed.message) : [];
      case "user":
        return shown ? toolEnds(parsed) : [];
      case "result":
        result = {
          isError: parsed.is_error === true,
          subtype: typeof parsed.subtype === "string" ? parsed.subtype : "",
          text: resultText(parsed),
          stopReason: typeof parsed.stop_reason === "string" ? parsed.stop_reason : null,
        };
        return [];
      default:
        return [];
    }
  };

  const streamEvent = (
    event: BetaRawMessageStreamEvent,
    parent: string,
    shown: boolean,
  ): RuntimeEvent[] => {
    const events: RuntimeEvent[] = [];
    if (event.type === "message_start") {
      const model = (event as { message?: { model?: unknown } }).message?.model;
      if (typeof model !== "string") return [];
      const prior = calls.get(parent);
      if (prior) {
        events.push({
          type: "response.completed",
          response: buildResponse(prior, true),
        });
      }
      calls.set(parent, {
        acc: createStreamAccumulator(model, "anthropic", false),
        requestStartedAt: new Date().toISOString(),
      });
    }
    const call = calls.get(parent);
    if (!call) return events;
    const deltas = [...eventsFromAnthropicStreamEvent(event, call.acc)];
    if (shown) {
      for (const delta of deltas) events.push({ type: "stream", event: delta });
    }
    if (event.type === "message_stop") {
      calls.delete(parent);
      events.push({ type: "response.completed", response: buildResponse(call) });
    }
    return events;
  };

  const toolStarts = (message: unknown): RuntimeEvent[] =>
    blocks(message).flatMap((block): RuntimeEvent[] => {
      if (block.type !== "tool_use" || typeof block.id !== "string" || started.has(block.id))
        return [];
      const name = typeof block.name === "string" ? block.name : "";
      started.set(block.id, name);
      return [{ type: "tool.start", callId: block.id, name, input: block.input }];
    });

  const toolEnds = (userFrame: Frame): RuntimeEvent[] => {
    const toolResults = blocks(userFrame.message).filter(
      (block): block is Frame & { tool_use_id: string } =>
        block.type === "tool_result" && typeof block.tool_use_id === "string",
    );
    // `tool_use_result` is a single frame-level field, so it can only be attributed unambiguously
    // when the frame holds one `tool_result` block.
    const toolUseResult =
      toolResults.length === 1 && isRecord(userFrame.tool_use_result)
        ? userFrame.tool_use_result
        : undefined;
    const meta = toolUseResult && isRecord(toolUseResult._meta) ? toolUseResult._meta : undefined;
    return toolResults.map((block): RuntimeEvent => {
      const name = started.get(block.tool_use_id) ?? "";
      const summary = toolResultText(block.content);
      return {
        type: "tool.end",
        callId: block.tool_use_id,
        name,
        isError: block.is_error === true,
        ...(summary !== undefined ? { summary } : {}),
        ...(meta ? { meta } : {}),
      };
    });
  };

  return {
    push(chunk) {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      return lines.flatMap(frame);
    },
    end() {
      const events = frame(buffered);
      buffered = "";
      for (const call of calls.values()) {
        // A call cut off before message_stop has no true finish reason.
        events.push({
          type: "response.completed",
          response: buildResponse(call, true),
        });
      }
      calls.clear();
      return events;
    },
    get sessionId() {
      return sessionId;
    },
    get result() {
      return result;
    },
  };
}

function buildResponse(call: OpenCall, partial = false): GenerateResult {
  const base = buildGenerateResult(call.acc);
  return {
    ...base,
    ...(partial ? { finishReason: null } : {}),
    timing: {
      requestStartedAt: call.requestStartedAt,
      latencyMs: null,
      timeToFirstTokenMs: null,
      generationMs: null,
    },
  };
}

/** A line of stdout as a frame; anything else the CLI prints there is skipped. */
function parseFrame(line: string): Frame | undefined {
  if (!line.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && typeof (value as Frame).type === "string"
    ? (value as Frame)
    : undefined;
}

function isStreamEvent(value: unknown): value is BetaRawMessageStreamEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function blocks(message: unknown): Frame[] {
  const content = (message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content)
    ? content.filter((block): block is Frame => typeof block?.type === "string")
    : [];
}

function resultText(parsed: Frame): string {
  if (typeof parsed.result === "string" && parsed.result.length > 0) return parsed.result;
  if (Array.isArray(parsed.errors)) {
    const errors = parsed.errors.filter((entry): entry is string => typeof entry === "string");
    if (errors.length > 0) return errors.join("; ");
  }
  return typeof parsed.result === "string" ? parsed.result : "";
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .filter(
      (part): part is { type: "text"; text: string } =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text);
  return texts.length > 0 ? texts.join("\n") : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
