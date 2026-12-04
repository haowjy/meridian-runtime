# Loop

A host runs a writer's turn on a **runner**: its own loop (`"loop"`) or an external harness that
keeps its own session (`"claude"`, `"codex"`). Every runner reports through the same
`RuntimeEvent`s to an awaited `RuntimeEventSink`, so the host stores and streams one shape. The sink
is awaited and its failure ends the run: an event the host failed to record must not be followed by
work that depends on it.

## Resume or project

`resolveRunnerStart` decides how the next run starts from the active branch's last settled
assistant turn (`complete`, or `awaiting_answer` so an `ask_user` turn resumes rather than
rebuilding). Forgotten turns (`forgottenByTurnId`) do not count.

- No such turn: `fresh`.
- Another runner wrote it: `project`, since that runner's state is not ours to resume. The host
  rebuilds the context from stored history with `projectHistoryForRunner` (`./history`).
- The loop resumes from stored history itself, so `loop` → `loop` is always `resume`.
- A harness resumes its own session only if the turn's `externalSessionRef` names that harness
  and ends at that very turn (`throughTurnId === turn.id`). A ref ending elsewhere means turns
  happened that the session never saw. `isSessionSuperseded` lets the host say the session went on
  in another branch or fork, which would replay turns not on this branch.

## The loop

`runAgentLoop` is the ordering of one run and nothing else: `nextStep` → `invokeModel` →
`settleResponse` → `executeTools`, repeated. `retry` goes back to `nextStep`, not to the model,
because the step must be rebuilt (a context overflow compacts first). The loop does not act on
`signal`: only the seams can build a cancelled outcome with its partial usage, so they check it.
`ctx.iteration` counts finished passes, `retry` included.
