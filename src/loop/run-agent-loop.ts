import type { AgentRunner, RuntimeEvent, RuntimeEventSink } from "./runner.js";

export interface LoopContext {
  /** Generate steps finished so far in this run (0 on the first). */
  iteration: number;
  /** Sends an event to the run's sink and waits for it; a sink failure ends the run. */
  emit(event: RuntimeEvent): Promise<void>;
  signal?: AbortSignal;
}

export type NextStep<TStep, TOutcome> =
  | { kind: "generate"; step: TStep }
  | { kind: "stop"; outcome: TOutcome };

export type SettledResponse<TToolCall, TOutcome> =
  | { kind: "tools"; calls: readonly TToolCall[] }
  /** Start over from `nextStep`, which rebuilds the step (for example after compacting on overflow). */
  | { kind: "retry" }
  | { kind: "stop"; outcome: TOutcome };

export type ToolsOutcome<TOutcome> =
  | { kind: "continue" }
  | { kind: "suspend"; outcome: TOutcome }
  | { kind: "stop"; outcome: TOutcome };

export interface AgentLoopConfig<TStep, TResponse, TToolCall, TOutcome> {
  /** Builds the next model call, or ends the run (cancelled, yielded, finished). */
  nextStep(ctx: LoopContext): Promise<NextStep<TStep, TOutcome>>;
  invokeModel(step: TStep, ctx: LoopContext): Promise<TResponse>;
  settleResponse(
    response: TResponse,
    step: TStep,
    ctx: LoopContext,
  ): Promise<SettledResponse<TToolCall, TOutcome>>;
  executeTools(
    calls: readonly TToolCall[],
    step: TStep,
    ctx: LoopContext,
  ): Promise<ToolsOutcome<TOutcome>>;
  events?: RuntimeEventSink;
  /** Passed to every seam; the loop does not act on it, since only the seams can build a cancelled outcome. */
  signal?: AbortSignal;
}

/** Runs generate → settle → tools until a seam ends the run, and returns that seam's outcome. */
export async function runAgentLoop<TStep, TResponse, TToolCall, TOutcome>(
  config: AgentLoopConfig<TStep, TResponse, TToolCall, TOutcome>,
): Promise<TOutcome> {
  const { events, signal } = config;
  const emit = async (event: RuntimeEvent) => {
    await events?.emit(event);
  };
  for (let iteration = 0; ; iteration++) {
    const ctx: LoopContext = { iteration, emit, ...(signal ? { signal } : {}) };
    const next = await config.nextStep(ctx);
    if (next.kind === "stop") return next.outcome;
    const response = await config.invokeModel(next.step, ctx);
    const settled = await config.settleResponse(response, next.step, ctx);
    if (settled.kind === "stop") return settled.outcome;
    if (settled.kind === "retry") continue;
    const tools = await config.executeTools(settled.calls, next.step, ctx);
    if (tools.kind !== "continue") return tools.outcome;
  }
}

/** An `AgentRunner` of kind `"loop"` whose input builds the loop's seams for one run. */
export function createLoopRunner<TInput, TStep, TResponse, TToolCall, TOutcome>(
  factory: (input: TInput) => AgentLoopConfig<TStep, TResponse, TToolCall, TOutcome>,
): AgentRunner<TInput, TOutcome> {
  return { kind: "loop", run: async (input) => runAgentLoop(factory(input)) };
}
