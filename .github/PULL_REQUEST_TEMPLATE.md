<!-- Describe the PR's final state, not how it got there. A reader should learn,
     in this order: what changes for consumers (hosts: the apps that
     install this package, such as Flow and Voluma), why, what it looks like in use, what it costs and risks, and how we know it
     works.

     Write for a reader who knows nothing about this area. Explain each term in
     a few words the first time it appears, and link what you refer to
     (issues, PRs, docs, code) instead of assuming the reader remembers it. Say
     each thing once, in the section that owns it.

     Every ## section is required. When one doesn't apply, keep the heading and
     write "None." with the reason. Add ### subheadings freely. Replace or
     delete every placeholder in <angle brackets>. `pnpm check:pr-body <file>` checks
     all of this, and CI runs it on every PR that is not a draft. -->

## Changelog

<!-- The release job renders this section into CHANGELOG.md and the GitHub
     Release. Do not edit CHANGELOG.md in this PR. Write `### Added`, `### Changed`,
     `### Fixed` (also `### Upgrade notes`, `### Deprecated`, `### Removed`, `### Security`) blocks
     of `- ` bullets that say what changes for someone using the package, or replace the section
     with one line: `None. <why nothing a consumer notices changed>`. -->

### Fixed

- <what a consumer now sees that was broken before>

## Why

<!-- The problem or opportunity and who it hurts or helps (Flow, Voluma, or
     another host), with before-state evidence when it exists: failing output,
     timings, a reproduction. Then what must be true after merge, and the
     long-term direction when this PR is one step of it. Link the issues it
     fixes ("Fixes #N"). -->

## Examples

<!-- Walk through each behavior change as a consumer or caller meets it, one
     ### block per change, in Changelog order. Show the call, config, or
     payload and what `main` does vs. what this branch does. When a change has
     no direct usage example, give the test command plus the edit that makes it
     fail. -->

### <behavior change>

- Before (`main`): <what happens>
- After (this branch): <what happens>

## Benchmarks

<!-- Every hot path whose speed or memory this PR could change (streaming,
     extraction, worker execution, sandbox startup, history projection).
     State the machine, workload, before and after commits and method once
     above the table, and give a range when runs vary. Write "None." with why performance is
     unaffected when nothing on such a path changed. -->

<machine · workload · method>

| Path   | Before |  After | Change |
| ------ | -----: | -----: | -----: |
| <path> | <N> ms | <N> ms |  <±N%> |

## Design decisions

<!-- The decisions that shaped the change, each aimed at an underlying problem
     rather than its symptom. For each: what was wrong, what this PR decides,
     and what it rules out. Give the reason, not who said it.
     Write "None." when the change involves no design choice. -->

1. **<decision>.** <the problem>. <what this PR decides>. Ruled out: <alternative and why>.

## Changes

<!-- Every part of the PR: each change a reviewer could ask "why is this here?"
     about, including fixes found along the way and anything added during
     review. Line counts come from `git diff --numstat origin/main...HEAD`,
     excluding lockfiles; parts sharing a file are approximate, the total is
     exact. A change missing from this table should not be in the diff. Below the table, explain how a part works only where the diff alone
     would not make it clear. -->

| #   | Part                  | Why it's here | Key paths | Source          | Tests           | Docs            |
| --- | --------------------- | ------------- | --------- | --------------- | --------------- | --------------- |
| 1   | <part>                | <reason>      | <paths>   | +<N> / -<N>     | +<N> / -<N>     | +<N> / -<N>     |
|     | **Total (<N> files)** |               |           | **+<N> / -<N>** | **+<N> / -<N>** | **+<N> / -<N>** |

## Compatibility and risk

<!-- What changes for existing consumers (Flow, Voluma) and where a reviewer's
     time pays off most. Write "None." with the reason for an item that doesn't
     apply.
     - Breaking or changed for consumers: removed/renamed exports, fields,
       options, or behavior changes. They decide the PR's `release:*` label
       (AGENTS.md, Releasing).
     - Exports, tarball, and node-free entries: new/changed subpath exports,
       `meridianRuntime.nodeFreeEntries`, or dependency range changes.
     - Runtimes: what changes for Node (`engines.node`), browsers or the oldest
       supported TypeScript.
     - Rollback: what reverting this PR or pinning the previous version leaves
       behind.
     - Where to look: the two or three riskiest files or behaviors. -->

- Breaking or changed for consumers: <what>
- Exports, tarball, and node-free entries: <what>
- Runtimes: <what>
- Rollback: <what it leaves behind>
- Where to look: <files or behaviors>

## Verification

<!-- What you ran and what you saw, expected against observed.
     - Host tryout: when tested linked into Flow or Voluma (`pnpm dev` +
       `link:`), what you ran and saw; otherwise "None" with the reason.
     - Live models: which provider and model each live run used and why; "None"
       with the reason when mocks or conformance suites cover it.
     - Tests: each test added, changed or deleted, with the risk it protects or
       why deleting it is safe.
     - Not exercised: what you didn't run, and why.
     - Gates: `pnpm check` on the final commit, tarball check included, and any
       suite it skipped on your machine. -->

- Host tryout: <what you ran and saw>
- Live models: <provider, model and what they showed>
- Tests: <added, changed or deleted, and why>
- Not exercised: <what and why>
- Gates: <commands and results>

## Deferred

<!-- Scope this PR leaves out, each with its tracking home (an issue or the
     nearest `.context/` note). Temporary code this PR ships names the trigger
     that removes it. Write "None." if nothing is. -->

- [ ] <deferred work>: <tracking home>

## References

<!-- The work item, design or plan this PR delivers (or "Direct maintenance."),
     related PRs and issues (including Flow/Voluma PRs) and how they relate,
     the AGENTS.md, .context/ or README pages it updated (or why none needed
     it), what someone does right after merge, and every spawn whose work it
     carries.
     The spawn table shows which agents wrote, reviewed and verified the
     change: the Meridian spawn ID (`p` and digits), the agent profile, the
     model it actually ran on, and what it did. A PR into `main` needs a row for
     each, or, when no spawn carried any work, a line in place of the table
     such as `Spawns: none — direct edit by the owner.` -->

- Work item: <name, or "Direct maintenance.">
- Related: <PRs and issues>
- Docs updated: <pages, or why none>
- After merge: <next step, or "Nothing.">

| Spawn | Agent   | Model   | Role                                            |
| ----- | ------- | ------- | ----------------------------------------------- |
| <id>  | <agent> | <model> | <what it did, and what it reviewed or verified> |
