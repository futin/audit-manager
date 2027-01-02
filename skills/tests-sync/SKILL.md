---
name: tests-sync
description: >-
  Measure a repo's test coverage per source file from its own suites, stamp the result in a committed snapshot, and gate PRs on it: bootstraps a plan from the census's runners, reports each file covered, below, stale or unmeasured; and writes the missing tests for the worst files behind an acceptance filter (/tests-sync fix, /tests-sync plan). Use on /tests-sync, "measure coverage" or "write the missing tests".
trigger: /tests-sync
---

# /tests-sync — coverage that is measured, stamped and checked, not guessed

Test quality drifts silently: a file loses its tests, a config change breaks a runner, a stamped number outlives the code it described. This skill runs a
repo's own suites, reduces their lcov output to one row per source file, and records it in `.tests-sync/snapshot.json`, committed. A file counts as
verified only while its content, every test file and every config file still match what was measured: the stamp is by git blob, not by commit, so it
survives a squash merge and a shallow clone.

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads — substitute the real absolute path.

```bash
node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" check
```

`check` prints each source file's state from the committed stamp without running anything. A repo with no `.tests-sync/plan.json` gets exit 2 and a
one-line message: that is the cue for bootstrap.

### The states

| State | Meaning |
|---|---|
| `covered` | measured, current, at or above both thresholds (`lines` 80, `branches` 70 unless the plan says otherwise) |
| `below` | measured and current, under a threshold; a file no suite loaded is always `below` (0 %) |
| `stale` | the file changed since the stamp (`source`), or any test or config file did (`inputs`); last-known numbers are kept |
| `unmeasured` | no snapshot, an unreadable one, a failing suite recorded, the plan changed, or the file is new since the stamp |

## Bootstrap — a repo with no plan

1. Run the census and read `tests.runners`:
   ```bash
   node "$CLAUDE_SKILL_DIR/../audit/census.mjs" <repo>
   ```
2. Propose `.tests-sync/plan.json` (JSON; schema 1). One suite per runner, each a shell command run from the git root containing the literal placeholder
   `{lcov}` exactly once — the skill replaces it with a fresh temp path outside the repo and reads the lcov written there. A suite must write coverage
   only there and nothing into the repo's tree.
   - node:test: `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination={lcov} --test-reporter=dot
     --test-reporter-destination=stderr <the test globs>` (the `dot` reporter puts the name and error of a failing test in the log; `lcov` alone prints nothing)
   - Jest: `<the repo's jest command> --coverage --coverageReporters=lcov --coverageDirectory="$(dirname {lcov})"` (Jest names the file `lcov.info`; the
     directory is what the flag takes, so check the suite's lcov really lands at `{lcov}`'s directory under that name before trusting it)
   - `sources`: globs of the source files that count, from the source dirs the census shows. Test files and fixture paths are always excluded.
   - `config`: repo-relative files or globs (`*`, `**`, `?`, `{a,b}`) whose change can change a suite's result — the runners' configs, `package.json`,
     the lockfile.
   - every glob field (`sources`, `exclude`, `config`, each suite's `tests`): a brace group may not hold another, and the four hold at most 20000 characters
     together. Matching is bounded too, by a budget that grows with the listing: some fifteen `**/…` globs pass on a repo of any size, thousands of
     wildcards do not. Past it the plan is refused as `the globs take too many steps to match`: use fewer or simpler globs in `sources` and `exclude`, which
     share one budget, or in `config`, which has its own.
   - optional per suite, for the fix pass: `tests` (a non-empty array of globs of the test files the suite runs, from the runner config) and `scoped` (a
     command with the literal `{files}` exactly once and no `{lcov}`, replaced by the space-separated shell-quoted test paths: Jest
     `<the repo's jest command> --runTestsByPath {files}`, node:test `node --test {files}`, with the suite's env). Without them `run-tests` runs the
     suite's full command, slower with the same result.
   - Mirror rule: the plan's suite commands must mirror the repo's own test scripts (`package.json` `test:*`): the same globs and env, plus the coverage
     flags; `tests` and `scoped` use the same globs and env as that script. JSON takes no comment, so when a script changes, change the matching suite in
     the same commit, or the stamp measures something CI does not run.
   - optional `setup` (a command that makes a fresh checkout runnable, e.g. `pnpm install --frozen-lockfile`; `measure` runs it only with `--setup`),
     `timeoutMinutes` (a positive integer, default 30: the bound on `setup`, on each suite and on the stamp's commit, past which its whole
     process tree is killed and the suite fails, or the stamp is refused, with `timed out after <N> min`, so neither a runner left in watch mode nor a commit
     hook can hang `measure`), `exclude` (globs carved out of `sources`), `threshold` (`{ "lines": 80, "branches": 70 }`).
3. Show the proposed plan and write it only after the user confirms.
4. Run `measure --json <tmp file>` once (a path outside the repo; the table does not print `loaded`; the JSON's `files[]` rows do). For every
   `files[]` entry with `"loaded": false` that a test nonetheless names — typically a CLI a test only spawns, which is never loaded in-process and would stay
   `below` whatever tests are written —
   propose an `exclude` entry (or drop it from `sources`). The user confirms each.
5. Commit the plan on its own. A stamp is refused while `plan.json` is uncommitted, so the plan must land first.

## Measure and stamp

```bash
node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" measure
```

Runs every suite, prints a per-file table worst first, writes nothing. Exit 0 when it ran, 1 when a suite failed, 2 on usage or a missing or malformed
plan. Flags: `--setup` runs the plan's `setup` first; `--json <file>` also writes `{ schema, commit, suites, files }` (HEAD, each suite's `ok` and
`error`, the fresh per-file rows) to a path outside the repo.

```bash
node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" measure --stamp
```

Also writes `.tests-sync/snapshot.json` and commits it alone (`test(tests-sync): stamp coverage at <sha7>`). It refuses, with the reason on stderr and
exit 1, unless the tree is clean (only the snapshot itself may differ) and every suite is green; the report still prints. The commit runs the repo's hooks,
without a terminal and under the plan's `timeoutMinutes`: a hook that stops the commit, by failing or by running past it, refuses the stamp too, and one ended
after the commit is only named on stderr. Never edit the snapshot by hand.

- **Re-stamp on the branch before merging any PR that touches sources, tests or config.** The stamp is by content, so one made on the branch stays valid
  after the squash merge.
- **A conflict on `snapshot.json` is never merged by hand.** Two PRs in flight each re-stamp, so the second to merge conflicts or carries a stamp that
  predates the first. Take the base's version, then re-stamp.

## The PR gate

```bash
node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" check --base origin/main
```

Compares the PR's changed sources (merge-base diff against the ref) with the committed stamp, runs nothing, and needs no install. In CI the repo's own
`tests-sync` job runs it. It exits 1, printing one line per problem, when:

- a changed source is not `covered` — the line reads `path  state  lines% / branches%  first uncovered ranges`;
- the PR changed a test, fixture, config file or the plan but the stamp was not re-stamped to match;
- the PR changed `snapshot.json` and the stamp does not describe the checked-out tree — usually because another PR landed first: take the base, re-stamp;
- the snapshot cannot be read (invalid JSON, conflict markers, an unknown schema).

Otherwise it exits 0 with a one-line summary; uncovered files outside the PR appear as `info:` lines and never fail. Exit 2 is usage: no plan, or a ref git
cannot resolve (CI needs `fetch-depth: 0` so the merge base exists).

`check --base <ref> --measure` runs the suites first and gates the changed sources on the fresh numbers instead of the stamp; neither stamp rule applies
and a missing snapshot is fine. It is for repos that prefer not to commit a stamp on every PR. When the diff touches no in-scope source, test-side file,
`config` file or the plan, it runs no suite and passes with `no source, test, config or plan file changed — suites not run`.

## Fix pass — /tests-sync fix [n | paths]

Writes the missing tests for the worst files, behind an acceptance filter that keeps only what is built, passing, stable, new and asserting. Three
subcommands of `tests-sync.mjs` back it (`worklist`, `run-tests`, `gain`) and a fourth, `guard`, polices the diff. Exit codes everywhere: 0 ran or ok, 1 a
check failed (red suite, refused path), 2 usage. **Wait for every scoped run and every `measure` below to exit before reading anything it wrote** (a suite may
run up to 30 minutes, so the harness may
background the command: then wait for its completion notice), and check its exit code before reading a `--json` file. You write the tests; the scripts only
measure and refuse. The two modes below differ in where they run and what they end in; the steps here are shared.

1. **Baseline.** Run `measure --json <tmp>` (a path outside the repo; add `--setup` in a fresh worktree). Refuse to start when a suite is red: a red suite
   is a bug to file, not a coverage task. A suite that cannot run and no `setup`: stop and say the plan needs one. The tmp file is the baseline for the
   whole pass; it must be taken at the current HEAD.
2. **Worklist.** Prints JSON, never writes: one entry per file `{ path, state, why?, lines?, branches?, uncovered?, findings }`.
   ```bash
   node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" worklist --numbers <baseline file> [--limit <n> | <path>...]
   ```
   Always pass `--numbers`: the committed stamp may be stale or `plan-changed`. Without paths it lists every `below`/`stale`/`unmeasured` file plus the
   paths an open `tests` finding of the newest audit record cites (`--audit <record>` picks another; none is fine; of a `tests-stamp` finding, on files whose
   coverage is not current, it takes the cited files and not the plan it is filed on), findings first, then churn, then
   lowest branch %; `--limit` defaults to 5. Findings come first by design, so a covered file an open finding cites can take a `--limit` slot. Paths given
   restrict it to those paths in the order given, all of them (`--limit` does not cut explicit paths). `/tests-sync fix 5` is `--limit 5`;
   `/tests-sync fix a.mjs b.mjs` is the paths. A `finding-only` entry (no numbers: usually a test file an audit cites) is skipped and reported.
3. **Per file** (one worklist entry at a time; it is the unit of the filter), in this order:
   1. Read the source and its `uncovered` ranges. Read the neighbouring tests (the test file of a sibling module, same runner and helpers): their style
      wins over any guide. Classify the file and read only its guide:

      | The file is | Guide |
      |---|---|
      | a pure module: no I/O, no framework, no timers | `references/unit.md` |
      | a Nest provider, guard, pipe or controller called directly | `references/server.md` |
      | request-level behaviour: routes, validation, filters | `references/server-http.md` |
      | a React component or hook | `references/react.md` |

   2. Write the cases. Each names its target: the uncovered ranges or branches it is aimed at (record them; the report lists them). Mirror cases and
      error branches before more happy paths. A test goes where a plan suite's `tests` globs (or its full command) will pick it up.
   3. **Acceptance filter**, in order:
      1. **Builds and passes.** `node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" run-tests <new or changed test file>...` (each path its own literal argument: a
         zsh `$VAR` holding several paths is one word) runs the covering suites without
         coverage (a suite's `scoped` command, or its full command when it has none; a suite with `tests` that matches nothing is skipped; a file no
         suite runs is dropped with `no suite runs <path>`, and that file's cases are dropped with that reason). Red because the **test** is wrong: fix
         it, at most 3 attempts per case, then drop the case. Red because the **product** is wrong: see *A product bug*.
      2. **Not flaky.** Run the same `run-tests` command 3 more times. Any red run: drop the failing case (the whole new test file when the flaky case
         cannot be isolated).
      3. **Covers something new.** `measure --json <fresh tmp>` once (a suite's lcov covers all its sources, so this is the full measure), then
         ```bash
         node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" gain --baseline <baseline file> --fresh <fresh file> <source path>...
         ```
         prints, per path, `{ lines, branches, gained }` (`up`, `same`, `down`; `{ "absent": true }` when the fresh run has no numbers for it). `gained`
         false: revert this item's new tests, meaning remove its non-skipped new cases; restore or delete a test file only if this item created it (a shared
         test file keeps the cases of earlier items), and keep any product-bug skips. Then by reading, drop any case whose stated target was already covered at
         the baseline (padding; a per-case
         measure would cost a full suite run per case). A measure that exits 1 reverts the file's new tests with reason `measure red: <suites>` (the
         failing suites' names), one that exits 2 with `measure failed: <stderr line>`, one killed at the timeout with `measure timed out`.
         A file whose fresh row is still `loaded: false` after its tests ran is reached only through a child process: stop on that item and report it
         as needing an `exclude` entry in the plan (the guard forbids editing the plan yourself).
      4. **Asserts.** By reading: every kept case has at least one assertion on an outcome (a return value, a thrown error, rendered text or role, a
         response status or body, a call made on a boundary mock). A snapshot is never the only assertion; a case that only executes code is dropped.
   4. Dropped and reverted cases are reported (file, case name, reason) and never committed.
4. **A product bug.** A test that fails because the product is wrong never changes the product. Keep the case as a skipped case that still has its body and
   asserts the correct behaviour, named after the problem: Jest `it.skip` / `test.skip`, node:test the `skip: "<problem>"` option. Never `it.todo`: it
   takes no body and throws when given one. Such a case is exempt from filter steps 1 and 3 (it does not run, it covers nothing yet) but still needs step
   4, and is kept. Its report line is exactly `product bug: <file>: <case> — <what is wrong>`. A test that fails because the test is wrong is fixed.
5. **Guard.** Before every commit run `node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" guard` (`--base <ref>` to diff against a ref other than HEAD; `--base` is
   the commit the pass started from). It already sees unstaged and untracked changes, so no
   `git add` is needed first. It
   prints each refused path and exits 1: only test-side files (and `.tests-sync/snapshot.json` by hand) may change; `plan.json`, any `config` path, a new
   dependency and every source file are refused. A refusal aborts the pass: revert that path, never commit it. A guard exit 2 (usage error) also aborts the
   pass. When `plan.json` is corrupt or deleted the
   guard still diffs (taking `config` from the base's plan) and exits 1, listing `plan.json` and every non-test-side path.

### By hand

- Make your own worktree and branch `test/tests-sync-fix-<date>` first; run the plan's `setup` in it. Limit defaults to 5. Run shared steps 1–5.
- Commit per file (guard first). Product bugs: show the user the `product bug:` lines and file each through `/backlog-capture` (a bug, with the skipped
  case as the repro) only after the user confirms.
- Close with a before → after table per file (lines and branches `[hit, found]` from the baseline and a final `measure --json`), the dropped and
  reverted cases with reasons and the bugs filed. Stamp (`measure --stamp`) only when the user ran `fix --stamp`; a repo that does not stamp on PRs
  keeps its rule. Open the PR (or stop at the branch, on the user's word) with its body built from `.github/pull_request_template.md`.

### Unattended (an /improve round)

Asks nothing. Runs in the round's worktree (dependencies already installed): no branch, no PR, no stamp, no `/backlog-capture`, no `setup`.

- The baseline is handed in (the round's `coverage-r<n>.json`, a `measure --json` file taken at HEAD): skip shared step 1.
- Worklist: `worklist --numbers <baseline> --findings <file>`, where the file is a JSON array of the round's open `tests-sync:<path>` keys; it lists
  only those files, smallest gap to `covered` first (add `--limit <n>`). Take them in order.
- Guard: `guard --round`, which also refuses `.tests-sync/snapshot.json`.
- Return, per file: path, before → after (lines and branches `[hit, found]`), the kept and dropped cases with reasons (each kept case with its target ranges),
  and each product-bug case as
  `product bug: <file>: <case> — <what is wrong>`. A file stopped as needing an `exclude` entry is returned as such. The round turns these into outcomes;
  this skill does not.

## Dry run — /tests-sync plan [n | paths]

The same baseline and worklist as shared steps 1–2, then, per item and without writing anything to the repo: the file, its state and numbers, its
`uncovered` ranges, the open audit findings on it, and the **proposed test cases** — for each, the behaviour it pins, the input or setup, and the exact
expected result, mirror and error cases marked. Classify the file and read its guide as in step 3. Print one markdown report and save it to the session's
scratch space, never the repo. `/tests-sync fix --from <report>` takes that report as its worklist and its cases, so the user can strike cases before
any test is written; the pass still runs the acceptance filter on whatever it writes.
