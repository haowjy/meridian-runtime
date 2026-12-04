# Loop (`@meridian-flow/runtime/loop`)

The contract for running an agent, shared by a host's own loop and external harnesses (Claude
Code, Codex), and a minimal loop over host-supplied seams. Rationale: [`.context/CONTEXT.md`](.context/CONTEXT.md).

- One entry, `./loop` (`index.ts`), listed in `nodeFreeEntries`: no `node:*`, no `Buffer`, no
  `process.env`, no ES2023 library calls (the build's `lib` is ES2022). It imports only types from
  `src/gateway/domain`.
- No host concepts. Turns, threads, compaction, delivery and billing stay in the host; a field
  joins `RunnerStartTurn` or `RuntimeEvent` only when every runner needs it.
- `runAgentLoop` owns ordering only. A new behaviour goes in a seam's result type (a new `kind`),
  not in a hook or flag on the config.
