# Sandbox

A **sandbox** is a Linux machine from a provider: a host creates one from a `SandboxSpec`, runs
commands in it (`exec`), reads and writes its files, lists the live ones by label and ends them.
The port is Voluma's, generalised (labels instead of a run id, `list`, `readFile`,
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
  throw it once `destroy` was called, so the host may use another sandbox. `exec`'s surfaces when
  the stream is first read, because a remote backend only learns it then.
- **`exitCode()` never throws.** Null while the sandbox runs; a number once it ended, including
  for a sandbox the backend has forgotten. `destroy` asks for the end and waits for it;
  `wait: false` returns once asked, and a signal stops the wait, never the ending.

## The local backend

`createUnisolatedLocalBackend` gives no isolation: commands are child processes of the host, as
its user, with its environment and network. It is for development, tests and a runner on the
user's own machine. Each sandbox is a temporary directory and sandbox paths map inside it, but a
command sees the host's filesystem, so it reaches its mounts by paths relative to `workdir`. A
mount is an empty directory (the bucket `prefix` is not read); a `read-only` one refuses
`writeFile` and is `chmod 555`, which root ignores.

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
  marker so `list({})` never returns unrelated containers on the host daemon, and `reuseByName`
  never adopts (and later removes) a container it did not create.
- Only `network: none` isolates. Docker has no TLS-name or single-address egress filter, so
  `hosts` and `ipv4` get the default bridge network with full egress.

## The Fly Sprites backend

`createFlySpritesSandboxBackend` wraps `@fly/sprites` (`SpritesClient`) with an injectable
`FlySpritesClientLike` seam so tests run with no network or credentials.

- `SandboxSpec.image` is not used: Sprites have no image choice, every Sprite runs Fly's own.
- `SandboxSpec.labels` are encoded as `key=value` entries in Sprite `labels: string[]` (URI-encoded
  for losslessness). `SandboxSpec.network` maps to Fly's host-enforced network policy
  (`kind: "none"` denies `*`; `kind: "hosts"` allows each host then denies `*`).
- On Fly Sprites, `DELETE` permanently destroys the Sprite and its persistent disk, whereas idle
  Sprites auto-sleep after ~30 s and stop compute billing. `deleteOnDestroy` defaults to `true` for
  the standard ephemeral `SandboxBackend` contract; hosts using persistent Sprites set
  `deleteOnDestroy: false` (and optionally `reuseExisting: true`) and call `deletePersistent(name)`
  only for permanent teardown.

## The fake

`createFakeSandboxBackend` keeps files in memory and runs commands through a `FakeExec`, by
default `fakeShell`: `;`, `&`, `( ... )`, `echo` and `cat` (reading `request.stdin`) with `>&2` or
`> file`, `sleep` and `exit`, no quoting or variables. The conformance suite writes its commands in
exactly that part of bash so the fake can pass it; a case that needs more teaches `fakeShell` the
command. A product test that needs other output passes its own `exec`.
