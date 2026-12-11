import type { GenerateResult, StreamEvent } from "../gateway/domain/types.js";

/** Who runs a turn: the shared loop, or an external harness that keeps its own session. */
export type RunnerKind = "loop" | "claude" | "codex" | (string & {});

/** An external harness's session, valid for resuming only while it ends at `throughTurnId`. */
export interface ExternalSessionRef {
  harness: RunnerKind;
  sessionId: string;
  throughTurnId: string;
}

/** What a run tells its host while it works, whichever runner runs it. */
export type RuntimeEvent =
  | { type: "phase"; phase: "generating" | "waiting" | "compacting" }
  | { type: "stream"; event: StreamEvent }
  | { type: "tool.start"; callId: string; name: string; input: unknown }
  | {
      type: "tool.end";
      callId: string;
      name: string;
      isError: boolean;
      summary?: string;
      meta?: Record<string, unknown>;
    }
  /** One model call's result, including the partial usage of a cancelled call. */
  | { type: "response.completed"; response: GenerateResult }
  | {
      type: "turn.completed";
      turnId: string;
      runnerKind: RunnerKind;
      externalSessionRef?: ExternalSessionRef;
    }
  | { type: "run.suspended"; reason: "asked"; askId: string }
  | { type: "run.suspended"; reason: "yielded" }
  | {
      type: "run.ended";
      status: "ok" | "cancelled" | "error" | "suspended";
      finishReason?: string | null;
      error?: { code: string; message: string };
    };

/** Receives a run's events. The run awaits each `emit`, and a throw ends the run. */
export interface RuntimeEventSink {
  emit(event: RuntimeEvent): Promise<void> | void;
}

export interface AgentRunner<TInput = unknown, TOutcome = unknown> {
  readonly kind: RunnerKind;
  run(input: TInput): Promise<TOutcome>;
}
