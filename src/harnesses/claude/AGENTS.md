# Claude harness (`@meridian-flow/runtime/harnesses/claude`)

An `AgentRunner` (`kind: "claude"`) that runs unmodified `claude -p --output-format stream-json`
inside any `Sandbox` and reports through `RuntimeEvent`s. Rationale:
[`.context/CONTEXT.md`](.context/CONTEXT.md).

- One entry, `./harnesses/claude` (`index.ts`), listed in `nodeFreeEntries`. The CLI runs through
  the `Sandbox` port, so the harness needs no Node built-in (Biome enforces it outside tests) and
  never reads `process.env`: keys and URLs arrive in `input.env`.
- `parse-stream.ts` folds stdout frames into events and reuses the gateway's Anthropic stream
  accumulator for each model call. Usage, cache-write splits and partial results change there, not
  here.
- What a writer's sandbox holds, how its config and home are checkpointed and which MCP server it
  calls stay in the host (Flow's `SandboxHost`).
