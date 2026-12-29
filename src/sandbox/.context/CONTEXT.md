# Sandbox

A **sandbox** is a Linux machine from a provider: a host creates one from a `SandboxSpec`, runs
commands in it (`exec`), reads and writes its files, lists the live ones in the backend's
deployment scope and ends them. The port is Voluma's, generalised (`list`, `readFile`,
`listDirectory`, options on `destroy`); the design is
[sandbox/design/DESIGN.md](https://github.com/haowjy/meridian-flow-docs/blob/main/work/harness-runtime-byo/sandbox/design/DESIGN.md#running-a-sandbox).
Flow's `SandboxHost` (which sandbox a writer gets, when it starts and is reclaimed) is built on
top of this port in Flow, not here. The package refuses nothing itself: no quota, no image
allowlist, no rule about commands; `create` rejects with the provider's own error.

## What every backend keeps

- **A command is a stream that ends in one exit chunk.** It runs under `bash -c` in its own
  process group. Optional `stdin` (`string | Uint8Array`) is written to the command's standard input
  and then closed (EOF); a command that exits without reading it does not hang or fail the host.
  A timeout exits 124, the caller's signal 143 and the sandbox ending 137, and each
  kills the whole group, as does a reader that stops early: `return()` resolves only once the
  command has stopped. `runCommand` in `command.ts` holds these rules for every backend here.
- **`SandboxEndedError` means nothing ran.** `exec`, `writeFile`, `readFile` and `listDirectory`
  throw it once `destroy` was called or when the provider reports the sandbox no longer exists, so
  the host may use another sandbox. `exec`'s surfaces when the stream is first read, because a
  remote backend only learns it then.
- **`exitCode()` never throws.** Null while the sandbox runs or when status cannot be read (a
  transient backend error never reports ended); a number only once the provider reports it ended or
  no longer exists. `destroy` always destroys the sandbox and waits for it; `wait: false` returns
  once asked, and a signal stops the wait, never the ending.
- **Disposable and scoped at construction.** Every backend creates a fresh sandbox with a random
  suffix and destroys it on `destroy`. Deployment scope is configured on the backend (scope labels
  on Docker, `namePrefix` on Fly) rather than per-sandbox `SandboxSpec.labels`, and `list()` lists
  that scope. There are no in-process lifetime timers or persistence flags; the host owns idle and
  reaping.

## The local backend

`createUnisolatedLocalBackend` gives no isolation: commands are child processes of the host, as
its user, with its environment and network. It is for development, tests and a runner on the
user's own machine. Each sandbox is a temporary directory and sandbox paths map inside it, but a
command sees the host's filesystem.

Two things a cold reader would get wrong:

- The extra variables go in through the `env` program (`env K=V bash -c ...`), so the package
  never reads `process.env` to merge them; the child inherits the rest.
- Killing sends SIGTERM to the group, then SIGKILL after two seconds only if the command still
  holds its output open. Once its output has closed the group may be gone and its id reused by an
  unrelated process, so nothing is sent after that.

## The Docker backend

`createDockerSandboxBackend` runs detached Linux containers (`sleep infinity`, `--init`) through the
local `docker` CLI. Key constraints:

- Each command leads its own process group, so timeouts, aborts, early stops and `destroy` signal
  `-PGID` inside the container and reap background children. runc already starts a `docker exec`
  that way; OrbStack leaves it in group 0, and there the wrapper starts the command with `setsid`
  (the image needs it). The wrapper prints the group's id as the first line of stderr. It avoids
  `setsid -w`, which prints to stderr when killed, and a pid file in the container.
- Labels are namespaced under `labelNamespace` (default `meridian.sandbox.`) with a `managed=1`
  marker plus `scope.<k>=<v>` from `options.scope` so `list()` returns only containers belonging to
  this backend's deployment scope.
- Only `network: none` isolates. `internet`, `hosts` and `ipv4` get the default bridge network with
  full egress, because Docker has no TLS-name or single-address egress filter.

## The Fly Sprites backend

`createFlySpritesSandboxBackend` targets Fly.io Sprites 2. `fly/client.ts` holds the wire
protocol behind the `FlySpritesClientLike` seam, so tests run with no network or credentials.

- **Control plane vs exec:** create, fork, get, list, delete, checkpoints, network policy and
  `fs/write` are REST with `Sprites-Api-Version: 2026-12-01`. Commands run over `@fly/sprites`
  WebSocket exec, which has no 30 s cap and takes stdin; HTTP `POST /exec` has both limits. Exec's URL
  is refused over about 8 KiB (measured 2026-12-22: 8,045 characters opened, 8,445 failed, reported
  only as `WebSocket error: TypeError`), so a caller's command is sent on stdin. Sprites
  2 has no file read, list or stat, so `readFile` (base64), `listDirectory` and directory setup run
  through exec.
- **A prefix-narrowed token can only fork.** It cannot choose an image, labels, CPUs or memory, so
  a server holding one forks goldens that `prepareImage` made with an unrestricted token. A golden
  is keyed by image, `cpu` and `memoryMiB` together: changing resources makes a new golden and
  leaves the one a running server forks from. It is ready once it has the checkpoint `golden`,
  which `prepareImage` writes only after the smoke command passed, so a prepare that died part-way
  leaves a golden without it, which the next prepare deletes and redoes. `create` forks that
  checkpoint by name, so it needs no lookup and no cache.
- **Name segments:** under `namePrefix` (empty or ending in `-`), sandboxes are
  `<namePrefix>s-<name>-<8-hex>`, goldens `<namePrefix>g-<12-hex>`, and `<namePrefix>v-` is
  reserved for kept volume Sprites. `list()` asks for `<namePrefix>s-` only, so the reaper never
  sees a golden. It skips `deleting` and returns `error` Sprites so the reaper destroys them.
- **Pruning and concurrency limits:** `prepareImage` never prunes; `pruneGoldens` runs
  separately (after a deploy succeeds) and deletes every golden in `namePrefix` not listed in
  `keep` (by name or `{ image, cpu, memoryMiB }`), so a failed deploy cannot cost a running server
  its golden. Two `prepareImage` calls for the same golden at once conflict (409), so callers
  serialize them; forks from one Sprite are limited to 30 a minute.
- **Network:** `internet` sets no policy. With no rules a Sprite reaches the internet and can
  suspend; adding the first rule cold-restarts it, and an idle one with rules may warm-stop
  instead. `none` and `hosts` map to domain rules. `ipv4` is refused: Sprites 2 address rules
  need a protocol and a port, so "any protocol to one address" has no mapping.
- **Ended vs failed:** a 404, `deleting`, or `error` means ended: `exitCode()` returns `137`, and
  an exec whose WebSocket failed before opening, or a file call, throws `SandboxEndedError` (so a
  caller holding an `error` Sprite invalidates and retries, while `list()` still yields `error`
  Sprites for a boot reaper to destroy). Exec's
  WebSocket connection has a 15 s time limit (throwing `SandboxEndedError` only if the Sprite is
  gone, otherwise a plain error) so `readFile`, `listDirectory` and `create`'s directory setup
  cannot hang indefinitely. A
  `fs/write` to a Sprite being deleted answers 500, so a failed write checks the Sprite's status.
  An exec whose connection closes without an exit (the SDK reports `-1`) throws a plain error,
  since the command may have run. `@fly/sprites` emits `'error'` several times on a failed
  handshake, so exec keeps its `'error'` listener attached.

## The fake

`createFakeSandboxBackend` keeps files in memory and runs commands through a `FakeExec`, by
default `fakeShell`: `;`, `&`, `( ... )`, `echo` and `cat` (reading `request.stdin`) with `>&2` or
`> file`, `sleep` and `exit`, no quoting or variables. The conformance suite writes its commands in
exactly that part of bash so the fake can pass it; a case that needs more teaches `fakeShell` the
command. A product test that needs other output passes its own `exec`.
