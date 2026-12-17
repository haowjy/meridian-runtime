# Sandbox (`@meridian-flow/runtime/sandbox`)

The provider port for a sandbox: a Linux machine a host creates, runs commands in, reads and
writes files in, lists and ends. Rationale and the rules each backend keeps:
[`.context/CONTEXT.md`](.context/CONTEXT.md).

- Entries: `./sandbox` (`index.ts`: the types and `SandboxEndedError`; no Node built-ins, listed
  in `nodeFreeEntries`), `./sandbox/docker` (`docker/`: `createDockerSandboxBackend`, disposable
  local Docker CLI backend), `./sandbox/fly` (`fly/`: `createFlySpritesSandboxBackend`, disposable
  Fly.io Sprites 2 backend over HTTP + `@fly/sprites` WebSocket exec), `./sandbox/local` (`local/`:
  `createUnisolatedLocalBackend`, `localSandboxPath`), `./sandbox/testing` (`testing/`: the
  conformance suite, an in-memory fake and its `fakeShell`; `vitest` is an optional peer).
- `command.ts` and `mounts.ts` are internal (no entry): the exec rules (exit codes, kill on
  timeout, abort, early stop and destroy) every backend here shares through `runCommand`, and
  innermost-mount lookup (`mountOf`). Both must stay free of Node built-ins, since the fake uses
  them. A backend supplies only how to start and kill a command.
- Imports nothing from `src/gateway`, `src/mcp` or `src/script` (Biome enforces it), never reads
  `process.env`, and holds nothing specific to Flow or Voluma (claims, keys per writer, which
  image): those stay in the host.
- A new backend passes `describeSandboxBackend` (`testing/conformance.ts`), declaring each case it
  cannot meet with the reason. A new promise of the port adds its case there, and `fakeShell`
  learns any command the case needs.
