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
command sees the host's filesystem, so it reaches its mounts by paths relative to `workdir`. A
mount is an empty directory; a `read-only` one refuses `writeFile` and is `chmod 555`, which root
ignores.

Two things a cold reader would get wrong:

- The extra variables go in through the `env` program (`env K=V bash -c ...`), so the package
  never reads `process.env` to merge them; the child inherits the rest.
- Killing sends SIGTERM to the group, then SIGKILL after two seconds only if the command still
  holds its output open. Once its output has closed the group may be gone and its id reused by an
  unrelated process, so nothing is sent after that.

## The Docker backend

`createDockerSandboxBackend` runs detached Linux containers (`sleep infinity`, `--init`) through the
local `docker` CLI. Two constraints shape it:

- `read-only` mounts are passed as `--mount type=tmpfs,destination=<path>,readonly` rather than
  `chmod 555`, because container images typically run as root and root ignores permission bits.
- `docker exec` starts its entrypoint in its own session/process group (`PID == PGID`). The
  wrapper prints `$$` as the first line of stderr before `exec bash -c`, which keeps that PGID
  without `setsid -w` (which prints to stderr when killed) or a pid file in the container, so
  timeouts, aborts, early stops and `destroy` signal `-PGID` inside the container and reap
  background children.
- Labels are namespaced under `labelNamespace` (default `meridian.sandbox.`) with a `managed=1`
  marker plus `scope.<k>=<v>` from `options.scope` so `list()` returns only containers belonging to
  this backend's deployment scope.
- Only `network: none` isolates. `internet`, `hosts` and `ipv4` get the default bridge network with
  full egress, because Docker has no TLS-name or single-address egress filter.

## The Fly Sprites backend

`createFlySpritesSandboxBackend` targets Fly.io Sprites 2 with an injectable `FlySpritesClientLike`
seam so tests run with no network or credentials.

- **Control plane vs exec:** create, fork, get, paged list, delete, checkpoint, network policy and
  `fs/write` go over HTTP with `Sprites-Api-Version: 2026-12-01`. Command execution runs over
  `@fly/sprites` WebSocket exec (no 30 s cap, chunked stdin). Because Sprites 2 does not expose
  `fs/read`, `fs/list`, `mkdir`, `chmod`, or `stat`, those operations run through exec (`readFile`
  base64-encodes binary content and checks `maxBytes`).
- **Name segments:** under `namePrefix`, disposable sandboxes are `<namePrefix>s-<name>-<8-hex>`,
  golden images are `<namePrefix>g-<12-hex>`, and `<namePrefix>v-<volume>` is reserved for future
  persistent volume Sprites. All names are at most 64 bytes with no `--`. `list()` queries
  `<namePrefix>s-` only, skipping `deleting` Sprites and returning `error`-status Sprites so the
  reaper destroys them.
- **Golden image + fork:** `prepareImage` (a Fly-module export, not a backend method) ensures
  `<namePrefix>g-<12-hex>` exists from `config.image_url` with baked `cpu`/`memoryMiB`, passes
  `smokeCommand`, and has a checkpoint; half-made, errored, or resource-mismatched goldens are
  deleted and recreated, and older goldens beyond `keepGoldens` (default 2) are pruned. `create`
  forks the golden's cached checkpoint into `<namePrefix>s-<name>-<8-hex>` and rejects specs whose
  `cpu`/`memoryMiB` differ from the golden (a prefix-narrowed token cannot change `max_cpus` or
  `max_ram_gb` on a fork). `backend.checkImage(image, { cpu, memoryMiB })` provides a cheap boot
  check and warms the checkpoint cache.
- **Network:** `{ kind: "internet" }` makes no network policy call (Sprites 2 grants open internet
  with no rules and keeps suspend available; any policy forces a warm stop). `none`, `hosts`, and
  `ipv4` set host-enforced policy rules.
- **Not-found and status:** `404` / `not_found` and `deleting` status count as ended (`exitCode()`
  returns `137`, and `exec` / file operations throw `SandboxEndedError`). Any other status query
  error returns `null` from `exitCode()`. `@fly/sprites` emits `'error'` multiple times on a failed
  WebSocket handshake, so `exec` attaches a persistent `'error'` listener (`on`, not `once`).

## The fake

`createFakeSandboxBackend` keeps files in memory and runs commands through a `FakeExec`, by
default `fakeShell`: `;`, `&`, `( ... )`, `echo` and `cat` (reading `request.stdin`) with `>&2` or
`> file`, `sleep` and `exit`, no quoting or variables. The conformance suite writes its commands in
exactly that part of bash so the fake can pass it; a case that needs more teaches `fakeShell` the
command. A product test that needs other output passes its own `exec`.
