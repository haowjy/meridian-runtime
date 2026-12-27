/**
 * Tests Anthropic usage normalization across the start and terminal-delta events.
 *
 * Pins implementation decisions (rewrite or delete these cases when one changes):
 * - The terminal message_delta keeps the input categories from message_start
 */
import type {
  BetaMessageDeltaUsage,
  BetaRawMessageStreamEvent,
  BetaUsage,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { expect, it } from "vitest";
import {
  buildGenerateResult,
  createStreamAccumulator,
  eventsFromAnthropicStreamEvent,
  mapUsage,
} from "./stream-collect.js";

it("retains Anthropic input categories when the terminal delta only updates output", () => {
  const initial = mapUsage(
    {
      input_tokens: 111,
      output_tokens: 1,
      cache_read_input_tokens: 1_792,
      cache_creation_input_tokens: 0,
      output_tokens_details: null,
    } as BetaUsage,
    false,
  );
  const terminal = mapUsage(
    {
      input_tokens: null,
      output_tokens: 74,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      output_tokens_details: null,
    } as BetaMessageDeltaUsage,
    false,
    initial,
  );

  expect(terminal).toEqual({ inputTokens: 1_903, outputTokens: 74, cacheReadTokens: 1_792 });
});

it("keeps finishReason null until message_delta names the stop", () => {
  const acc = createStreamAccumulator("claude-sonnet-4-6", "anthropic", false);
  for (const event of [
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "half" },
    },
  ] as BetaRawMessageStreamEvent[]) {
    [...eventsFromAnthropicStreamEvent(event, acc)];
  }
  expect(buildGenerateResult(acc).finishReason).toBeNull();

  [
    ...eventsFromAnthropicStreamEvent(
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      } as BetaRawMessageStreamEvent,
      acc,
    ),
  ];
  expect(buildGenerateResult(acc).finishReason).toBe("end_turn");
});
