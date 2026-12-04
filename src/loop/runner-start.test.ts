import { describe, expect, it } from "vitest";
import { type RunnerStartTurn, resolveRunnerStart } from "./index.js";

const user = (id: string): RunnerStartTurn => ({ id, role: "user", status: "complete" });
const assistant = (id: string, extra: Partial<RunnerStartTurn> = {}): RunnerStartTurn => ({
  id,
  role: "assistant",
  status: "complete",
  ...extra,
});
const claude = (id: string, extra: Partial<RunnerStartTurn> = {}) =>
  assistant(id, {
    runnerKind: "claude",
    externalSessionRef: { harness: "claude", sessionId: "s1", throughTurnId: id },
    ...extra,
  });

describe("resolveRunnerStart", () => {
  it("starts fresh with no settled assistant turn", () => {
    expect(resolveRunnerStart([], "loop")).toEqual({ mode: "fresh" });
    expect(
      resolveRunnerStart([user("u1"), assistant("a1", { status: "streaming" })], "claude"),
    ).toEqual({
      mode: "fresh",
    });
  });

  it("resumes the loop after a loop turn, treating a missing runnerKind as loop", () => {
    expect(resolveRunnerStart([user("u1"), assistant("a1")], "loop")).toEqual({ mode: "resume" });
    expect(resolveRunnerStart([assistant("a1", { runnerKind: null })], "loop")).toEqual({
      mode: "resume",
    });
  });

  it("projects when the runner changes", () => {
    expect(resolveRunnerStart([assistant("a1")], "claude")).toEqual({
      mode: "project",
      reason: "runner_changed",
    });
    expect(resolveRunnerStart([claude("a1")], "loop")).toEqual({
      mode: "project",
      reason: "runner_changed",
    });
  });

  it("resumes a harness session after a complete or awaiting_answer turn", () => {
    const resume = { mode: "resume", sessionId: "s1", throughTurnId: "a1" };
    expect(resolveRunnerStart([user("u1"), claude("a1")], "claude")).toEqual(resume);
    expect(resolveRunnerStart([claude("a1", { status: "awaiting_answer" })], "claude")).toEqual(
      resume,
    );
  });

  it("skips forgotten turns", () => {
    const turns = [claude("a1"), user("u2"), assistant("a2", { forgottenByTurnId: "c1" })];
    expect(resolveRunnerStart(turns, "claude")).toEqual({
      mode: "resume",
      sessionId: "s1",
      throughTurnId: "a1",
    });
    expect(resolveRunnerStart([assistant("a1", { forgottenByTurnId: "c1" })], "loop")).toEqual({
      mode: "fresh",
    });
  });

  it("projects when the session ref is missing, stale or for another harness", () => {
    expect(resolveRunnerStart([claude("a1", { externalSessionRef: null })], "claude")).toEqual({
      mode: "project",
      reason: "missing_session_ref",
    });
    const stale = claude("a2", {
      externalSessionRef: { harness: "claude", sessionId: "s1", throughTurnId: "a1" },
    });
    expect(resolveRunnerStart([stale], "claude")).toEqual({
      mode: "project",
      reason: "stale_session_ref",
    });
    const otherHarness = claude("a1", {
      externalSessionRef: { harness: "codex", sessionId: "s1", throughTurnId: "a1" },
    });
    expect(resolveRunnerStart([otherHarness], "claude")).toEqual({
      mode: "project",
      reason: "stale_session_ref",
    });
  });

  it("projects after a non-forgotten cancelled or error turn instead of resuming an earlier session", () => {
    expect(
      resolveRunnerStart(
        [
          user("u1"),
          claude("a1"),
          user("u2"),
          claude("a2", { status: "cancelled", externalSessionRef: null }),
          user("u3"),
        ],
        "claude",
      ),
    ).toEqual({ mode: "project", reason: "missing_session_ref" });
    expect(
      resolveRunnerStart(
        [user("u1"), claude("a1"), user("u2"), assistant("a2", { status: "error" }), user("u3")],
        "claude",
      ),
    ).toEqual({ mode: "project", reason: "runner_changed" });
    expect(
      resolveRunnerStart(
        [user("u1"), claude("a1", { status: "cancelled", externalSessionRef: null }), user("u2")],
        "claude",
      ),
    ).toEqual({ mode: "project", reason: "missing_session_ref" });
  });

  it("projects when the session went on past this branch", () => {
    const turns = [claude("a1")];
    expect(
      resolveRunnerStart(turns, "claude", { isSessionSuperseded: (ref) => ref.sessionId === "s1" }),
    ).toEqual({
      mode: "project",
      reason: "session_superseded",
    });
    expect(resolveRunnerStart(turns, "claude", { isSessionSuperseded: () => false })).toEqual({
      mode: "resume",
      sessionId: "s1",
      throughTurnId: "a1",
    });
  });
});
