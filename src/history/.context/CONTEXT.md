# History

When `resolveRunnerStart` says `project`, the runner about to run cannot resume, so the host
rebuilds its context from stored turns. `projectHistoryForRunner` is that rebuild, shared by the
loop and every external harness so they all read the same history the same way.

## What a target reads

- **Where it starts.** Forgotten turns (`forgottenByTurnId`) are dropped first, then the history
  starts at the latest compaction turn (`role: "compaction"` or a `compaction_summary` system
  update), whose summary stands for everything before it. Compaction is a host step that stores
  that turn before projecting; the projection never calls a model.
- **System updates** render as `<system_update>…</system_update>`, the wrapper Flow's loop uses, so
  a loop replay matches what the loop sent the first time. An external harness has its own tools
  and skills, so it does not get `tool_updates` or `skill_body`; every other section, including
  ones a host adds, reaches it.
- **Tool calls a runner did not make** become one-line receipts (`[Bash: ls -la → ok]`): no output
  and no reasoning, since the runner cannot call those tools and reasoning replays only to the
  model that wrote it. A runner that needs a file reads it again. The loop gets receipts for
  turns another runner wrote, and replays its own turns intact, with reasoning and tool results.
- **Prune markers.** A tool result with `pruned` set replays its marker instead of its text, and
  its receipt says the output was pruned, so cost-based pruning can store markers later without a
  change here.

## Why byte-deterministic

The rebuilt context is the prefix every later call of the run re-sends; if two projections of the
same history differed by a byte, the provider's prompt cache would miss. So nothing reads a clock
or random source, receipts quote only fixed input fields, and a host's own `formatToolReceipt`
must keep the same promise.

Tests: `project.test.ts`.
