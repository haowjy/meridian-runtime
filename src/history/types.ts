import type { Message } from "../gateway/domain/types.js";
import type { RunnerKind } from "../loop/runner.js";

/** The kind of a `system_update` turn; a host may add its own. */
export type SystemUpdateSection =
  | "work_context"
  | "notices"
  | "skill_body"
  | "compaction_notes"
  | "compaction_summary"
  | "saved_subagent_report"
  | "media_inclusion"
  | "tool_updates"
  | (string & {});

export type CanonicalPart =
  | { type: "text"; text: string }
  /**
   * `provider` and `model` name who wrote it, and `signature` is Anthropic's thinking signature:
   * reasoning replays only to the model that wrote it.
   */
  | { type: "reasoning"; text: string; signature?: string; provider?: string; model?: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  /** `pruned`, when set, is the marker a model reads in place of `text`. */
  | {
      type: "tool_result";
      toolCallId: string;
      name?: string;
      text: string;
      isError?: boolean;
      pruned?: string;
    }
  /** A file the history names but does not carry; it renders as a one-line note. */
  | { type: "media"; mediaType: string; filename?: string; note?: string };

/**
 * A stored turn as the projection reads it. Its id, role, status, runner and forgotten fields are
 * `RunnerStartTurn`'s, so the host passes the same array to `resolveRunnerStart`.
 */
export interface CanonicalTurn {
  id: string;
  /** A `compaction` turn holds the summary of everything before it. */
  role: "user" | "assistant" | "system" | "compaction";
  status: string;
  /** Absent on turns written before runners were recorded: those ran on the loop. */
  runnerKind?: RunnerKind | null;
  forgottenByTurnId?: string | null;
  /** Set on a `system_update` turn, whatever its role. */
  systemUpdateSection?: SystemUpdateSection;
  parts: readonly CanonicalPart[];
}

/** One tool call as a receipt renders it; `result` is absent when no result was stored. */
export interface ToolReceiptCall {
  name: string;
  input: unknown;
  result?: { isError: boolean; pruned: boolean };
}

export type HistoryTarget = { kind: "loop" } | { kind: "external"; harness: RunnerKind };

export type HistoryProjection<T extends HistoryTarget = HistoryTarget> = T extends {
  kind: "loop";
}
  ? { kind: "loop"; messages: Message[] }
  : { kind: "external"; text: string; turnCount: number };

export interface ProjectHistoryOptions {
  /** Replaces the built-in one-line receipt. It must be deterministic, like the projection. */
  formatToolReceipt?: (call: ToolReceiptCall) => string;
}
