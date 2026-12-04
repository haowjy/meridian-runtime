import type { ExternalSessionRef, RunnerKind } from "./runner.js";

/** The fields of a stored turn that decide how the next run starts. */
export interface RunnerStartTurn {
  id: string;
  role: string;
  status: string;
  /** Absent on turns written before runners were recorded: those ran on the loop. */
  runnerKind?: RunnerKind | null;
  externalSessionRef?: ExternalSessionRef | null;
  forgottenByTurnId?: string | null;
}

export type RunnerStartDecision =
  | { mode: "fresh" }
  /** `sessionId` and `throughTurnId` are set when an external harness resumes its session. */
  | { mode: "resume"; sessionId?: string; throughTurnId?: string }
  /** The runner cannot pick up where the last turn left off: rebuild its context from history. */
  | {
      mode: "project";
      reason: "runner_changed" | "missing_session_ref" | "stale_session_ref" | "session_superseded";
    };

export interface ResolveRunnerStartOptions {
  /** True when the session went on past this branch (an edit or fork), so resuming it would replay turns not on it. */
  isSessionSuperseded?: (ref: ExternalSessionRef) => boolean;
}

const SETTLED_STATUSES = new Set(["complete", "awaiting_answer"]);

/**
 * Decides whether `targetRunner` resumes from the active branch's last settled assistant turn or
 * must have the history projected into it. `turns` is the active branch, oldest first.
 */
export function resolveRunnerStart(
  turns: readonly RunnerStartTurn[],
  targetRunner: RunnerKind,
  options: ResolveRunnerStartOptions = {},
): RunnerStartDecision {
  let prev: RunnerStartTurn | undefined;
  for (let i = turns.length - 1; i >= 0 && !prev; i--) {
    const turn = turns[i];
    if (!turn.forgottenByTurnId && turn.role === "assistant" && SETTLED_STATUSES.has(turn.status))
      prev = turn;
  }
  if (!prev) return { mode: "fresh" };
  if ((prev.runnerKind ?? "loop") !== targetRunner)
    return { mode: "project", reason: "runner_changed" };
  if (targetRunner === "loop") return { mode: "resume" };

  const ref = prev.externalSessionRef;
  if (!ref) return { mode: "project", reason: "missing_session_ref" };
  if (ref.harness !== targetRunner || ref.throughTurnId !== prev.id)
    return { mode: "project", reason: "stale_session_ref" };
  if (options.isSessionSuperseded?.(ref)) return { mode: "project", reason: "session_superseded" };
  return { mode: "resume", sessionId: ref.sessionId, throughTurnId: ref.throughTurnId };
}
