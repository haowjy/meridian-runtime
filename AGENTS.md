# meridian-runtime — Agent Instructions

`@meridian-flow/runtime`: what an AI product needs to run models, as one npm package. Meridian Flow
(`haowjy/meridian-flow`) built it and is its first user; Voluma is the second. The repo root is the
package; each part is a subpath entry with its source in `src/<part>/`:

- `src/gateway` (`./gateway`, `./gateway/shapes`, `./gateway/mock`, `./gateway/mock-script`): one
  streaming port over Anthropic, OpenAI, Gemini and OpenAI-compatible providers. Read its
  [AGENTS.md](src/gateway/AGENTS.md) and
  [.context](src/gateway/.context/CONTEXT.md) before changing it.
- `src/loop` (`./loop`): the contract for running an agent, shared by the built-in loop and
  external harnesses (Claude, Codex): its events, the resume-or-rebuild decision for a new run, and
  a minimal model/tools loop over host-supplied seams. Read its [AGENTS.md](src/loop/AGENTS.md) and
  [.context](src/loop/.context/CONTEXT.md) before changing it.
- `src/history` (`./history`): `projectHistoryForRunner`, the pure, byte-deterministic rendering
  of stored turns for the runner about to run (loop messages or an external harness's transcript).
  Read its [AGENTS.md](src/history/AGENTS.md) and [.context](src/history/.context/CONTEXT.md)
  before changing it.
- `src/harnesses/claude` (`./harnesses/claude`): an `AgentRunner` over unmodified `claude -p`
  inside any `Sandbox`. Read its [AGENTS.md](src/harnesses/claude/AGENTS.md) and
  [.context](src/harnesses/claude/.context/CONTEXT.md) before changing it.
- `src/mcp` (`./mcp`): a client for MCP servers over stdio and Streamable HTTP, with the pure
  functions that pin a server's tools and turn replies into message parts. Imports
  nothing from the gateway. Read its [AGENTS.md](src/mcp/AGENTS.md) and
  [.context](src/mcp/.context/CONTEXT.md) before changing it.
- `src/script` (`./script`, `./script/quickjs`, `./script/testing`): the script port (JavaScript a
  model wrote, run once with host functions) and a QuickJS-in-WebAssembly runner in a worker
  thread. Read its [AGENTS.md](src/script/AGENTS.md) and
  [.context](src/script/.context/CONTEXT.md) before changing it.
- `src/sandbox` (`./sandbox`, `./sandbox/docker`, `./sandbox/fly`, `./sandbox/local`,
  `./sandbox/testing`): the sandbox port (a Linux machine a host creates, runs commands in and
  ends), Docker, Fly Sprites and unisolated local backends, and the conformance suite with an
  in-memory fake. Read its [AGENTS.md](src/sandbox/AGENTS.md) and
  [.context](src/sandbox/.context/CONTEXT.md) before changing it.
- `src/web` (`./web`, `./web/public-fetch`, `./web/search`, `./web/read`,
  `./web/testing`): provider-swappable search, public HTTP page reading and hosted fallbacks.
  Read its [AGENTS.md](src/web/AGENTS.md) and [.context](src/web/.context/CONTEXT.md) before changing it.

`README.md` is the npm page; keep its example true to the API and to real model facts
(`pnpm check:package` typechecks it).

## Rules the package keeps

- **No host knowledge.** The package never reads `process.env` (Biome `noProcessEnv`): keys, URLs
  and policy come in through config or the call. What a product offers, charges or reads from its
  environment stays in that product.
- **The tarball is the product.** `pnpm check:package` packs the package, installs it with plain npm
  into an empty project, imports every entry and typechecks the declarations. The entries browsers
  import, listed in `meridianRuntime.nodeFreeEntries`, must also typecheck without `@types/node` and
  load without a Node built-in. `exports` point at `dist/`
  only; a new entry goes in `exports`, and in `nodeFreeEntries` if browsers import it. Dependencies
  carry concrete ranges in `package.json` (no workspace, no `catalog:`).
- **Choose the simpler system, not the smaller change.** When a case doesn't fit, change the design
  instead of adding a branch or flag. Fix the cause of a problem, not where it showed up. Do one
  thing one way, and delete what a change leaves dead.

## Build and test

`pnpm install`, then `pnpm check` (Biome, relative links in Markdown, typecheck, tests, the tarball
check). CI runs the same.

## Releasing

One version for the whole package: tag `v<version>`, one `CHANGELOG.md` at the root. Never bump
`version` by hand.

**What triggers a release.** Each merge to `main` releases if a PR since the last `v*` tag changed
what ships: `src/` except tests, `.context/` and `AGENTS.md`, plus `tsconfig.json`,
`tsconfig.build.json`, `package.json`, `README.md` and `LICENSE` (`SHIPPED` in `tools/release.mjs`).
A CI-only or docs-only PR releases nothing. The strongest `release:*` label among those PRs picks
the bump (`rc` < `patch` < `minor` < `major`):

| Label                                 | Releases                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `release:patch` (or `release:stable`) | next patch, `latest`                                                      |
| `release:minor` / `release:major`     | next minor / major, `latest`                                              |
| `release:rc`                          | next release candidate, `0.1.1-rc.1`, `-rc.2`, ... on the `next` dist-tag |
| `release:skip`                        | nothing now; its notes go in the next release                             |
| none, unknown, or conflicting labels  | a release candidate                                                       |

At least one PR since the last tag must not be `skip`. A stable release after candidates
(`release:patch` on top of `0.1.1-rc.2`) is `0.1.1`, and its entry covers everything since the last
stable release. Two PRs merged close together share one release.

**Which label.** The bump tracks breakage, not size: a change that breaks nothing is
`release:patch`, however much it adds. `release:minor` (or `release:major`) is for a change that
breaks a caller: a removed or renamed export, field or option, or behavior a caller relies on.
While the version is below 1.0, a break is a minor.

**Minor and major releases collect on a release branch.** A merged `release:minor` PR forces that
bump on whatever releases next, so a breaking change never reaches `main` on its own:

1. Its parts land on `release/v<X>.<Y>.0` (for a major, `release/v<X>.0.0`), created from `main`,
   even when there is only one part. Every other breaking change made before it ships joins the
   same branch, so consumers get one release with one set of upgrade notes.
2. Part PRs target the release branch. Merging them releases nothing, so they need no label; the
   lead merges each once it passes its own review and CI. Copy each part's `## Changelog` into
   the release PR: only PRs merged to `main` reach the changelog.
3. The release PR (release branch to `main`) carries the `release:minor` label, the combined
   changelog with `### Upgrade notes`, and the review of the whole change. Open it as a draft once
   the first part has merged, and keep it a draft until Jimmy says the release is complete; never
   decide on your own that your part was the last. Once he says so, run the full check, take the
   PR out of draft and merge it.

Compatible changes keep merging to `main` and releasing as patches meanwhile. Never hold a break
back with `release:skip` instead: a skipped PR adds nothing to the bump, so the next patch would
ship the break as a patch.

**What the workflow does.** `.github/workflows/release.yml` runs `tools/release.mjs` on the current
`main`, not on the pushed commit:

1. `tag` bumps `version`, renders the `## Changelog` sections of the merged PRs into
   `CHANGELOG.md`, commits `release: v<version>`, tags it and pushes both to `main` with
   `GITHUB_TOKEN` (`main` must allow that). If the push is rejected because `main` moved, it starts
   over from the new `main`.
2. `verify` checks the repo, then packs and checks the tarball (`tools/check-package.mjs`).
3. `publish` publishes that tarball with provenance (trusted publishing, no token). It checks out
   nothing and installs only the pinned npm.
4. `github-releases` creates a GitHub Release for every tag that has none and is on npm, or that `publish` just published in this run (the registry can lag a publish by minutes).

Every step is decided from state, so a cancelled, late, failed or overlapping run loses nothing:
the next run releases what is still unreleased, publishes the latest tag if it is not on npm, and
creates any missing Release. A version already on npm is not published again. A release that fails
(more than 200 commits since the last tag, several PRs for one commit) is reported and the run goes
red. A squash-merged PR titled `release: ...` is an ordinary change; only the bot's
`release: v<version>` commits are skipped. A tag push starts no workflow.

`pr-body.yml` fails a non-draft PR whose body doesn't follow the template ([Git](#git)) or that edits
`CHANGELOG.md`.

**Publishing a tag by hand** (a run failed past recovery, or a backfill): rerun the failed jobs, or
start `Release` from the Actions tab on `main` with the tag name. The tag must be reachable from
`main` and match its `package.json` version. The `npm` environment allows deployments from `main`
only, so nothing publishes from a tag push or another branch.

**If the tags are lost.** With no `v<version>` tag nothing is released (the run warns). Tag the
commit that set the current `version` (`git tag v<version> <sha> && git push origin v<version>`),
and run `Release` with that tag if its GitHub Release is needed at once.

**A new npm package name.** npm sets a trusted publisher only on a package that exists, so publish
its first version by hand (`npm login`, `pnpm pack`, `npm publish <tarball> --access public`). Then,
on npmjs.com in the package's settings, add the trusted publisher: GitHub Actions, this repository,
workflow `release.yml`, environment `npm`.

## Git

Work on a branch and open a PR; `main` takes PRs only. Any model may merge a reviewed PR with green
CI.

Write the body from the [PR template](.github/PULL_REQUEST_TEMPLATE.md) (`gh pr create --body-file`
does not fill it in) and check it with `pnpm check:pr-body <file>`; without a file it checks this
branch's PR. The check wants every `##` section written, none of the template's
`<placeholder>`s left, and a valid `## Changelog`. A PR into `main` also lists under `## References`
each Meridian spawn whose work it carries (ID such as `p123`, agent, model, role), or says `Spawns: none — <reason>`; for another base, pass
`--base <branch>`.

## Trying a change in Flow before it is published

To run your checkout in Flow's dev stack (with the pnpm Flow pins in its `packageManager`; use the Flow checkout that is yours):

1. Here, `pnpm install`, then `pnpm dev` (`tsc --watch` into `dist/`, which is all Flow reads).
   Leave it running.
2. In Flow's `pnpm-workspace.yaml`, under `overrides:`, add
   `"@meridian-flow/runtime": link:<absolute path to this checkout>`, then `pnpm install`.
   Flow's `node_modules/@meridian-flow/runtime` is now a symlink to this checkout.
3. Flow's server does not reload a linked package: after a change here has compiled, run
   `pnpm dev --restart` in Flow. (`LIVE_TEST_MODEL=` and `MODEL_PROVIDER=mock` as that run needs.)
4. When done, stop the watcher and in Flow run
   `git checkout pnpm-workspace.yaml pnpm-lock.yaml && pnpm install`.
   A `link:` left in a commit fails CI's frozen install, because the path does not exist there.

Releases bump `version`; then move Flow's catalog entry (`'@meridian-flow/runtime'` in
`pnpm-workspace.yaml`) to the new version.
