---
name: tests-sync
description: >-
  Measure a repo's test coverage per source file from its own suites, stamp the result in a committed snapshot, and gate PRs on it: bootstraps a plan from the census's runners, reports each file covered, below, stale or unmeasured. Use on /tests-sync or "measure coverage".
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
   - node:test: `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination={lcov} <the test globs>`
   - Jest: `<the repo's jest command> --coverage --coverageReporters=lcov --coverageDirectory="$(dirname {lcov})"` (Jest names the file `lcov.info`; the
     directory is what the flag takes, so check the suite's lcov really lands at `{lcov}`'s directory under that name before trusting it)
   - `sources`: globs of the source files that count, from the source dirs the census shows. Test files and fixture paths are always excluded.
   - `config`: repo-relative files whose change can change a suite's result — the runners' configs, `package.json`, the lockfile.
   - Mirror rule: the plan's suite commands must mirror the repo's own test scripts (`package.json` `test:*`): the same globs and env, plus the coverage
     flags. JSON takes no comment, so when a script changes, change the matching suite in the same commit, or the stamp measures something CI does not run.
   - optional `setup` (a command that makes a fresh checkout runnable, e.g. `pnpm install --frozen-lockfile`; `measure` runs it only with `--setup`),
     `timeoutMinutes` (a positive integer, default 30: the bound on `setup` and on each suite, past which its whole process tree is killed and the suite
     fails with `timed out after <N> min`, so a runner left in watch mode cannot hang `measure`), `exclude` (globs carved out of `sources`), `threshold`
     (`{ "lines": 80, "branches": 70 }`).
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
exit 1, unless the tree is clean (only the snapshot itself may differ) and every suite is green; the report still prints. Never edit the snapshot by hand.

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

A fix pass that writes the missing tests is coming in a later PR; nothing in this skill writes tests yet.
