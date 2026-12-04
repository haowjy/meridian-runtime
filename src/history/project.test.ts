import { describe, expect, it } from "vitest";
import { type CanonicalTurn, formatToolReceipt, projectHistoryForRunner } from "./index.js";

const user = (id: string, text: string): CanonicalTurn => ({
  id,
  role: "user",
  status: "complete",
  parts: [{ type: "text", text }],
});
const update = (id: string, section: string, text: string): CanonicalTurn => ({
  id,
  role: "system",
  status: "complete",
  systemUpdateSection: section,
  parts: [{ type: "text", text }],
});
const loopTurn: CanonicalTurn = {
  id: "a1",
  role: "assistant",
  status: "complete",
  runnerKind: "loop",
  parts: [
    { type: "reasoning", text: "think", signature: "sig", provider: "anthropic", model: "m" },
    { type: "text", text: "Reading." },
    { type: "tool_use", id: "t1", name: "read", input: { path: "a.md" } },
    { type: "tool_result", toolCallId: "t1", text: "long body", pruned: "[pruned: 3k tokens]" },
    { type: "text", text: "Done." },
  ],
};
const claudeTurn: CanonicalTurn = {
  id: "a2",
  role: "assistant",
  status: "complete",
  runnerKind: "claude",
  parts: [
    { type: "reasoning", text: "secret" },
    { type: "text", text: "Ran it." },
    { type: "tool_use", id: "c1", name: "Bash", input: { command: "ls -la\n  src" } },
    { type: "tool_result", toolCallId: "c1", text: "a b c" },
    { type: "tool_use", id: "c2", name: "Edit", input: { file_path: "/w/a.md" } },
    { type: "tool_result", toolCallId: "c2", text: "bad", isError: true },
    { type: "tool_use", id: "c3", name: "mcp__flow__grep", input: { q: "x" } },
  ],
};

describe("projectHistoryForRunner", () => {
  const turns = [
    user("u1", "hello"),
    update("s1", "work_context", "Work: draft"),
    update("s2", "tool_updates", "new tools"),
    update("s3", "skill_body", "skill text"),
    loopTurn,
    user("u2", "now claude"),
    claudeTurn,
  ];

  it("renders an external transcript without reasoning, tool updates or skills", () => {
    const out = projectHistoryForRunner(turns, { kind: "external", harness: "claude" });
    expect(out).toEqual({
      kind: "external",
      turnCount: 5,
      text: [
        "<prior_conversation>",
        "<user>\nhello\n</user>",
        "",
        "<system_update>\nWork: draft\n</system_update>",
        "",
        "<assistant>\nReading.\n[read → ok, output pruned]\nDone.\n</assistant>",
        "",
        "<user>\nnow claude\n</user>",
        "",
        "<assistant>\nRan it.\n[Bash: ls -la src → ok]\n[Edit: /w/a.md → error]\n[mcp__flow__grep → no result]\n</assistant>",
        "</prior_conversation>",
      ].join("\n"),
    });
  });

  it("replays loop turns intact and foreign turns as receipts for the loop", () => {
    const out = projectHistoryForRunner(turns, { kind: "loop" });
    expect(out.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "text", text: "<system_update>\nWork: draft\n</system_update>" },
          { type: "text", text: "<system_update>\nnew tools\n</system_update>" },
          { type: "text", text: "<system_update>\nskill text\n</system_update>" },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "think",
            providerOptions: {
              meridian: { provider: "anthropic", model: "m" },
              anthropic: { signature: "sig" },
            },
          },
          { type: "text", text: "Reading." },
          { type: "tool_use", toolCallId: "t1", toolName: "read", input: { path: "a.md" } },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool_result",
            toolCallId: "t1",
            content: [{ type: "text", text: "[pruned: 3k tokens]" }],
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      { role: "user", content: [{ type: "text", text: "now claude" }] },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Ran it.\n[Bash: ls -la src → ok]\n[Edit: /w/a.md → error]\n[mcp__flow__grep → no result]",
          },
        ],
      },
    ]);
  });

  it("is byte-deterministic and leaves its input alone", () => {
    const frozen = JSON.stringify(turns);
    const a = projectHistoryForRunner(turns, { kind: "loop" });
    const b = projectHistoryForRunner(turns, { kind: "loop" });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const use = a.messages[1].content[2];
    if (use.type === "tool_use") use.input.path = "changed";
    expect(JSON.stringify(turns)).toBe(frozen);
    expect(projectHistoryForRunner(turns, { kind: "external", harness: "claude" }).text).toBe(
      projectHistoryForRunner(turns, { kind: "external", harness: "claude" }).text,
    );
  });

  it("starts at the latest compaction and skips forgotten turns", () => {
    const history: CanonicalTurn[] = [
      user("u0", "before"),
      { id: "c0", role: "compaction", status: "complete", parts: [{ type: "text", text: "old" }] },
      user("u1", "middle"),
      update("c1", "compaction_summary", "summary"),
      user("u2", "after"),
      { ...user("u3", "forgotten"), forgottenByTurnId: "u4" },
      {
        ...update("c2", "compaction_summary", "forgotten summary"),
        forgottenByTurnId: "u4",
      },
    ];
    expect(projectHistoryForRunner(history, { kind: "external", harness: "codex" })).toEqual({
      kind: "external",
      turnCount: 2,
      text: "<prior_conversation>\n<system_update>\nsummary\n</system_update>\n\n<user>\nafter\n</user>\n</prior_conversation>",
    });
  });

  it("returns empty output for no history", () => {
    expect(projectHistoryForRunner([], { kind: "external", harness: "claude" })).toEqual({
      kind: "external",
      text: "",
      turnCount: 0,
    });
    expect(projectHistoryForRunner([], { kind: "loop" })).toEqual({ kind: "loop", messages: [] });
  });

  it("takes a custom receipt", () => {
    const out = projectHistoryForRunner(
      [claudeTurn],
      { kind: "external", harness: "codex" },
      {
        formatToolReceipt: (call) => `<${call.name}>`,
      },
    );
    expect(out.text).toContain("<Bash>\n<Edit>\n<mcp__flow__grep>");
  });
});

describe("formatToolReceipt", () => {
  it("names what each common tool touched", () => {
    const ok = { isError: false, pruned: false };
    expect(formatToolReceipt({ name: "Read", input: { file_path: "a.ts" }, result: ok })).toBe(
      "[Read: a.ts → ok]",
    );
    expect(formatToolReceipt({ name: "Glob", input: { pattern: "**/*.md" }, result: ok })).toBe(
      "[Glob: **/*.md → ok]",
    );
    expect(
      formatToolReceipt({
        name: "apply_patch",
        input: "*** Begin Patch\n*** Update File: a.ts\n@@\n*** Add File: b.ts\n*** End Patch",
        result: ok,
      }),
    ).toBe("[apply_patch: a.ts, b.ts → ok]");
    expect(formatToolReceipt({ name: "Bash", input: { command: "x".repeat(200) } })).toBe(
      `[Bash: ${"x".repeat(119)}… → no result]`,
    );
  });
});
