import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "./index.js";
import { type AgentLoopConfig, createLoopRunner, runAgentLoop } from "./index.js";

type Step = { n: number };
type Response = { text: string; calls: string[]; overflow?: boolean };
type Outcome = { status: string; log: string[] };

/** Plays scripted model responses; tools named `ask` suspend, the rest continue. */
function scripted(
  responses: Response[],
  log: string[] = [],
): AgentLoopConfig<Step, Response, string, Outcome> {
  let i = 0;
  return {
    nextStep: async (ctx) => {
      log.push(`next@${ctx.iteration}`);
      return i < responses.length
        ? { kind: "generate", step: { n: i } }
        : { kind: "stop", outcome: { status: "exhausted", log } };
    },
    invokeModel: async (step, ctx) => {
      const response = responses[i++];
      await ctx.emit({ type: "phase", phase: "generating" });
      log.push(`model:${step.n}:${response.text}`);
      return response;
    },
    settleResponse: async (response) => {
      if (response.overflow) return { kind: "retry" };
      if (response.calls.length === 0) return { kind: "stop", outcome: { status: "done", log } };
      return { kind: "tools", calls: response.calls };
    },
    executeTools: async (calls) => {
      log.push(`tools:${calls.join(",")}`);
      return calls.includes("ask")
        ? { kind: "suspend", outcome: { status: "suspended", log } }
        : { kind: "continue" };
    },
  };
}

describe("runAgentLoop", () => {
  it("stops after one model call with no tools", async () => {
    const outcome = await runAgentLoop(scripted([{ text: "hi", calls: [] }]));
    expect(outcome).toEqual({ status: "done", log: ["next@0", "model:0:hi"] });
  });

  it("runs tools and generates again until the model stops calling them", async () => {
    const outcome = await runAgentLoop(
      scripted([
        { text: "a", calls: ["read"] },
        { text: "b", calls: ["edit", "read"] },
        { text: "c", calls: [] },
      ]),
    );
    expect(outcome.log).toEqual([
      "next@0",
      "model:0:a",
      "tools:read",
      "next@1",
      "model:1:b",
      "tools:edit,read",
      "next@2",
      "model:2:c",
    ]);
  });

  it("goes back to nextStep on retry without running tools", async () => {
    const outcome = await runAgentLoop(
      scripted([
        { text: "too big", calls: ["read"], overflow: true },
        { text: "ok", calls: [] },
      ]),
    );
    expect(outcome).toEqual({
      status: "done",
      log: ["next@0", "model:0:too big", "next@1", "model:1:ok"],
    });
  });

  it("returns the suspend outcome from executeTools", async () => {
    const outcome = await runAgentLoop(
      scripted([
        { text: "q", calls: ["ask"] },
        { text: "never", calls: [] },
      ]),
    );
    expect(outcome).toEqual({ status: "suspended", log: ["next@0", "model:0:q", "tools:ask"] });
  });

  it("ends when nextStep stops", async () => {
    expect(await runAgentLoop(scripted([]))).toEqual({ status: "exhausted", log: ["next@0"] });
  });

  it("waits for each emit before going on, and a sink failure ends the run", async () => {
    const log: string[] = [];
    const received: RuntimeEvent[] = [];
    const config = scripted(
      [
        { text: "a", calls: ["read"] },
        { text: "b", calls: [] },
      ],
      log,
    );
    await runAgentLoop({
      ...config,
      events: {
        emit: async (event) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          received.push(event);
          log.push("emitted");
        },
      },
    });
    expect(received).toHaveLength(2);
    expect(log).toEqual([
      "next@0",
      "emitted",
      "model:0:a",
      "tools:read",
      "next@1",
      "emitted",
      "model:1:b",
    ]);

    const failing = runAgentLoop({
      ...scripted([{ text: "a", calls: [] }]),
      events: {
        emit: () => {
          throw new Error("sink down");
        },
      },
    });
    await expect(failing).rejects.toThrow("sink down");
  });

  it("passes the signal to the seams", async () => {
    const controller = new AbortController();
    const runner = createLoopRunner((signal: AbortSignal) => ({
      ...scripted([]),
      nextStep: async (ctx) => ({
        kind: "stop",
        outcome: { status: String(ctx.signal === signal), log: [] },
      }),
      signal,
    }));
    expect(runner.kind).toBe("loop");
    expect(await runner.run(controller.signal)).toEqual({ status: "true", log: [] });
  });
});
