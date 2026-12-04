# History (`@meridian-flow/runtime/history`)

Renders a host's stored turns for the runner about to take the next turn: gateway messages for the
loop, a `<prior_conversation>` transcript for an external harness. Rationale:
[`.context/CONTEXT.md`](.context/CONTEXT.md).

- One entry, `./history` (`index.ts`), listed in `nodeFreeEntries`: no `node:*`, no `process.env`,
  no ES2023 library calls (the build's `lib` is ES2022). It imports only `./loop` and the gateway's
  types (Biome enforces it).
- `projectHistoryForRunner` is pure and byte-deterministic: no clock, no randomness, no model call,
  and it never changes its input. A cached prefix depends on it; any new rendering keeps that.
- The canonical turn is the projection's input, not a host's storage format. A field joins
  `CanonicalTurn` or `CanonicalPart` only when the projection reads it.
