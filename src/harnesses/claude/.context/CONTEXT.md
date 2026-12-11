# Claude harness

The host decides how a turn starts (`resolveRunnerStart`), projects history when it must
(`projectHistoryForRunner`), and hands the runner a sandbox and paths in it. The runner runs
`claude -p` once and reports what happened.

## Rules the runner keeps

- **Config and home are separate inputs.** `cliConfigDir` becomes `CLAUDE_CONFIG_DIR` (the CLI's
  login and settings), `mountHomeDir` becomes `HOME` (what the agent sees). The host checkpoints
  and mounts them differently, so the runner never derives one from the other.
- **The CLI's own tools are off by default** (`Edit`, `Write`, `Read`, `Bash`, `Agent`, `Task`):
  the host's MCP server, loaded with `--strict-mcp-config`, gives the agent its tools instead.
  Passing `tools` (e.g. `""` to remove every built-in tool) sends `--tools` and drops that default
  `--disallowedTools` list unless `disallowedTools` is also passed.
- **Nonessential traffic is off by default.** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is set in
  the command's environment (overridable via `input.env`) because `--bare` alone still opens
  outbound Anthropic and Datadog connections.
- **Pre-start sandbox failure is distinct.** `SandboxEndedError` thrown before any exec chunk
  arrives settles with `error.code: "sandbox_ended"` rather than `"sandbox_error"`, so a host knows
  nothing ran and can retry on a fresh sandbox.
- **A session ref only on a clean run.** `turn.completed` always names the runner, so the next
  start knows a Claude turn came last; it carries `externalSessionRef` only when the CLI ended with
  a successful `result` and exit 0. A cancelled or failed run leaves none, and the next run
  projects instead of resuming a session in an unknown state.
- **Every model call is metered**, cut-off ones included: each call is a run of raw Anthropic
  stream events, folded by the gateway's accumulator into one `response.completed`, so usage keeps
  the 5-minute/1-hour cache-write split (`cacheWriteLongTokens`). Each `response.completed` carries
  `timing.requestStartedAt` stamped as an ISO-8601 UTC string when its `message_start` is parsed
  (duration fields are `null`, since the harness observes stream frames rather than request
  dispatch). A call still open when the command ends is settled with the usage it reported so far
  and a null finish reason. A subagent's calls are metered but their text and tools are not shown.
- **The prompt goes in on `ExecRequest.stdin`**, never in command arguments or environment
  variables, so long projected histories are not capped by OS `ARG_MAX` or per-variable limits and
  child processes never inherit prompt variables.

## Not yet

- `run.suspended` for `ask_user`: the CLI has no way to stop for an answer yet; the design is the
  host's MCP server's to make.
- The CLI's `result` usage is not read: per-call stream usage is what the runner meters. Whether the
  CLI makes calls outside the stream (its own compaction or title calls) is to be checked on a live
  run before billing, together with the cache-write split.

Tests: `claude.test.ts` (the parser, and the runner against the local backend with a fake
`claude` script).
