# `/tests-sync fix` (PR 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This plan gives behaviour, signatures and exact test cases, never literal code** (user rule): write the bodies yourself, and disagree with the plan
> where the code says otherwise — say so in the task report.

**Goal:** `/tests-sync fix [n | paths]` writes tests for a repo's weakest files and keeps only tests that pass a TestGen-LLM-style acceptance filter; the
same procedure has an unattended mode that PR 4's improve round calls.

**Architecture:** Three new script surfaces in `skills/tests-sync/tools/` — `worklist` (which files, in what order), `run-tests` (scoped runs of new test
files, no coverage) and `guard` (the diff touches only test-side files) — plus `gain` (did a file's coverage go up). Judgment (reading uncovered ranges,
writing cases, classifying a file) is `SKILL.md` prose with one guide per file kind under `skills/tests-sync/references/`.

**Tech Stack:** zero-dependency Node ESM (built-ins only), `node:test`; CLIs follow `skills/audit/cli.mjs` (`isMain`, strict `parseCli`).

**Spec:** `docs/superpowers/specs/2026-12-07-tests-specialist-design.md` §4, §7 (PR 3 testing) and §9; it builds on
`docs/superpowers/specs/2026-12-02-tests-sync-design.md` §8 (base procedure, worklist default order, dry run). Read both before starting.

## Global Constraints

- Nothing under `skills/` imports an app dependency; every CLI guards its main with `isMain(import.meta.url)` and parses flags with `parseCli`.
- Exit codes: 0 ran / ok, 1 a check failed (red suite, guard refused), 2 usage (bad flags, no plan, malformed plan or input file).
- Plan validation: `tests` is an optional non-empty string array; `scoped` is an optional string containing the literal `{files}` exactly once and no `{lcov}`.
- `{files}` is replaced by the space-separated, POSIX-shell-single-quoted test paths (`'a b.test.mjs'`; an embedded `'` becomes `'\''`).
- Worklist gap: `need(hit, found, T) = found === 0 ? 0 : max(0, ceil(T · found / 100) − hit)`, `gap = need(lines, T.lines) + need(branches, T.branches)`.
- Defaults: by-hand limit 5; flake re-runs 3; test-fix attempts per case 3; every scoped run and measure in the procedure runs with Bash `timeout` 600000.
- The guard allows only `isTestSide(path)` (`skills/audit/test-paths.mjs`) and, unless `--round`, `.tests-sync/snapshot.json`. `plan.json`, any `config`
  path and every other path is refused.
- Authored prose wraps at 160 columns.

## Review Focus

1. **A `--findings` key whose file is excluded by the plan** (e.g. `bin/tailnet.js` after this PR's exclude) — dropped with one stderr line, not listed `unmeasured`. Task 2.
2. **A test path with a space or a quote** reaching `{files}` — the command still runs exactly those files. Task 3.
3. **A suite without `tests`** (membership unknown) — `run-tests` runs its full `command` with `{lcov}` pointed at a throwaway temp path, never inside the repo. Task 3.
4. **The guard on an uncommitted rename or a deleted product file** — a deletion of a non-test file is refused like an edit. Task 3.
5. **`--numbers` in the old bare-array shape** (a pre-#158 file) — exit 2 with a message naming the expected shape, not a crash. Task 2.

---

### Task 1: plan fields `tests` and `scoped`; this repo's plan

**Files:**
- Modify: `skills/tests-sync/tools/plan.mjs` (`readPlan`, suite mapping)
- Modify: `.tests-sync/plan.json`
- Test: `skills/tests-sync/test/plan.test.mjs`

**Interfaces:**
- Produces: `readPlan(root).suites[i]` = `{ name, command, tests?: string[], scoped?: string }` (keys absent when not given).

- [ ] **Step 1: Write failing tests** in `plan.test.mjs`:
  - `suite tests and scoped are optional and kept when valid` — a suite with `tests: ["test/**/*.test.mjs"]`, `scoped: "node --test {files}"` reads back
    with both fields; a suite without them has neither key (`assert.equal("tests" in suite, false)`).
  - `scoped needs {files} exactly once` — `"node --test"` and `"node --test {files} {files}"` each throw `PlanError` whose message contains
    `scoped must contain {files} exactly once`.
  - `scoped may not carry {lcov}` — `"node --test {files} {lcov}"` throws, message contains `scoped must not contain {lcov}`.
  - `tests must be a non-empty string array` — `"x"` and `[1]` throw `tests must be an array of non-empty strings`; `[]` throws `tests must not be
    empty` (`stringList`'s messages, `plan.mjs:24-25`).
- [ ] **Step 2:** `node --test skills/tests-sync/test/plan.test.mjs` — the four new tests FAIL.
- [ ] **Step 3:** Validate and copy the two fields in `readPlan`'s suite mapping; reuse `stringList` for `tests` (required non-empty when present).
- [ ] **Step 4:** Same command — PASS.
- [ ] **Step 5: This repo's plan.** In `.tests-sync/plan.json`: add `"bin/plugin-sync.js"` and `"bin/tailnet.js"` to `exclude` (spec §9); suite `skill`
  gains `tests` = the five globs of `package.json` `test:skill` and `scoped` = `node --test {files}`; suite `app` gains `tests` =
  `["test/**/*.test.ts", "test/**/*.test.tsx"]` (`jest.config.ts:9` `testMatch` with `<rootDir>/` stripped: the matcher takes repo-relative paths) and `scoped` =
  `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --runTestsByPath {files}`. Mirror rule: the env matches `test:app`.
  Verify: `node skills/tests-sync/tools/tests-sync.mjs check` exits 0 (it only reads; states will read `unmeasured`, plan changed — expected).
- [ ] **Step 6: Commit** `feat(tests-sync): plan suites take optional tests and scoped fields` (plan.mjs, test, plan.json).

### Task 2: `worklist`

**Files:**
- Create: `skills/tests-sync/tools/worklist.mjs`
- Modify: `skills/tests-sync/tools/tests-sync.mjs` (`main` dispatch, usage line)
- Test: `skills/tests-sync/test/worklist.test.mjs`

**Interfaces:**
- Consumes: `loadPlan`, `snapshot`, `pct` from `tests-sync.mjs`; `inScopeSources` from `plan.mjs`; `listRunRecords` from `skills/improve/records.mjs`
  only if it imports nothing outside `skills/` (else read `audits/` directly: newest `<date>-audit[-N].json` by date, then N).
- Produces:
  - `need(hit: number, found: number, t: number): number` and `gapOf(row, threshold): number` (pure, exported).
  - `buildWorklist(root, { numbers?: string, audit?: string, findings?: string, paths?: string[], limit?: number }, { git? }): { entries, dropped }` where
    an entry is `{ path, state, why?, lines?, branches?, uncovered?, loaded?, gap?, findings: string[] }` and `dropped` is `string[]` of stderr lines;
    throws `WorklistUsage` (message = the one-line usage error) for exit-2 cases.
  - CLI: `tests-sync.mjs worklist [--numbers <file>] [--audit <record>] [--findings <file>] [--limit <n>] [<path>...]` prints `JSON.stringify(entries, null, 2)`,
    each `dropped` line to stderr, exit 0; exit 2 on `WorklistUsage` or plan errors.

Audit record reading: a finding is a `tests` one when `dimensions` includes `"tests"`; open when `status` is in `GRADED_STATUSES`
(`skills/audit/run-schema.mjs:31`; the set `decide.mjs` `openOf` uses); it cites `file` and every `cited[].path`. Fixture records need only
`{ schema, findings: [{ id, severity, dimensions, file, line, status, cited }] }` plus whatever `listRunRecords` requires to list it (read it).

Behaviour: without `--findings`, the tests-sync spec §8 step 2 (states `below`/`stale`/`unmeasured`, plus `finding-only` paths an open `tests` finding cites;
order: has-a-finding first, then churn = count of the file in `git log --name-only -n 500`, then lowest branch %, `finding-only` last within its group, ties
by path; positional paths restrict and order; `--limit` default 5). With `--findings`: spec §4.2 (restriction to those keys, smallest gap first, `loaded: false`
after loaded files, no-row plan sources `unmeasured` last, all ties by path, `--limit` still applies). `--numbers` must be `{ schema: 1, commit, suites, files }`.

- [ ] **Step 1: Write failing tests** (fixture repos via `skills/tests-sync/test/helpers.mjs` `makeRepo`; write numbers/findings files to a tmpdir):
  - `need and gap match the spec example` — thresholds 80/70, lines `[70,100]`, branches `[10,20]`: `need` 10 and 4, `gapOf` 14; `found 0` → 0.
  - `--findings orders by smallest gap, loaded:false after, no-row last` — plan sources `a.mjs b.mjs c.mjs d.mjs e.mjs`; numbers rows: a gap 14 (the example),
    b lines `[79,100]` branches `[14,20]` (gap 1), c `loaded:false` `[0,0]`, d absent from numbers, e lines `[50,100]` branches `[0,0]` (gap 30); findings
    `tests-sync:` for all five → order `b, a, e, c, d`; d has `state: "unmeasured"`.
  - `--findings edges` — without `--numbers` → `WorklistUsage`; with a positional path → usage; with `--audit` → usage; findings file `{"a":1}` → usage;
    `[]` → `entries` `[]`; key `docs-sync:x.md` and `tests-sync:README.md` (not a source) and `tests-sync:bin/x.js` excluded by plan → each dropped with
    one line naming the key.
  - `--numbers bare array is a usage error naming the shape` — `[]` → `WorklistUsage` whose message contains `{ schema: 1, commit, suites, files }`.
  - `default order: finding first, then churn, then branch %, then path` — fixture with an audit record under `audits/2026-12-01-audit.json` citing `z.mjs`
    in an open `tests` finding, and `test/y.test.mjs` cited too; commits giving `x.mjs` 3 touches and `w.mjs` 1; expected order
    `z.mjs, test/y.test.mjs (finding-only), x.mjs, w.mjs`; `--limit 2` keeps the first two; positional `w.mjs x.mjs` returns exactly `w.mjs, x.mjs`.
  - `default order without an audit record, by branch % then path` — no `audits/`; `--numbers` with `p.mjs` branches `[2,10]`, `q.mjs` `[5,10]`,
    `r.mjs` `[5,10]`, all lines `[0,10]`, equal churn → `p, q, r` (lowest branch %, then path); a `covered` file is absent.
  - `stale files are listed` — no `--numbers`, a stamp then an edit to `s.mjs` → `s.mjs` listed `state: "stale"`.
  - `the newest record wins` — `audits/2026-12-01-audit.json` cites `a.mjs`, `audits/2026-12-02-audit-2.json` cites `b.mjs` → `b.mjs` first.
- [ ] **Step 1b: CLI tests** (call `main([...])`, capture stdout/stderr): `worklist --numbers <bare array>` → exit 2, stderr names the shape;
  `worklist --numbers <f> --findings <f>` with a dropped key → exit 0, stdout parses as JSON, stderr has the drop line.
- [ ] **Step 2:** `node --test skills/tests-sync/test/worklist.test.mjs` — FAIL (module missing).
- [ ] **Step 3:** Implement `worklist.mjs` and the `worklist` branch in `main` (update the unknown-command usage to list all subcommands).
- [ ] **Step 4:** Same command plus `node --test skills/tests-sync/test/*.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(tests-sync): worklist orders the files a fix pass works`.

### Task 3: `run-tests`, `gain` and `guard`

**Files:**
- Create: `skills/tests-sync/tools/fix.mjs`
- Modify: `skills/tests-sync/tools/tests-sync.mjs` (`main` dispatch)
- Test: `skills/tests-sync/test/fix.test.mjs` (use `skills/tests-sync/test/fake-suite.mjs` patterns for suites)

**Interfaces:**
- Produces (all exported from `fix.mjs`):
  - `shellQuote(path: string): string`.
  - `scopedRuns(plan, testFiles: string[]): { runs: { suite: string, command: string, full: boolean }[], dropped: string[] }` — §4.6: each suite whose
    `tests` matches a file runs `scoped` with its matching files (or its full `command` when it has no `scoped`, `full: true`); a suite without `tests` runs
    its full `command`, `full: true`; a file no suite runs is `dropped` as `no suite runs <path>`. Full commands get `{lcov}` replaced by a fresh tmpdir path.
  - `runTests(root, plan, testFiles, { timeoutMs? }): Promise<{ exitCode: 0|1, runs: { suite, ok, reason? }[], dropped: string[] }>`.
  - `coverageGain(baseline, fresh, path): { lines: "up"|"same"|"down", branches: "up"|"same"|"down", gained: boolean } | { absent: true }` — on `[hit, found]`;
    `gained` is true when either hit rose; `absent` when the path has no row in `fresh`.
  - `guard(root, { base?: string, round?: boolean }, { git? }): { ok: boolean, refused: string[] }` — over `git diff --name-only --no-renames <base>`
    (both sides of a rename are listed) plus untracked files (`git ls-files --others --exclude-standard`), base default `HEAD`. A `config` path and
    `.tests-sync/plan.json` are refused **even when `isTestSide` is true** (spec §4.7 makes config its own rule).
  - CLI: `tests-sync.mjs run-tests <file>...` (exit 0 all green, 1 red or a dropped file, 2 usage); `gain --baseline <f> --fresh <f> <path>...` (prints JSON
    `{ [path]: coverageGain }`, exit 0; 2 on unusable files); `guard [--base <ref>] [--round]` (prints each refused path, exit 1 when any, else 0).

- [ ] **Step 1: Write failing tests:**
  - `shellQuote` — `a.mjs` → `'a.mjs'`; `a b.mjs` → `'a b.mjs'`; `it's.mjs` → `'it'\''s.mjs'`.
  - `scopedRuns` — suites `unit {tests:["test/**/*.test.mjs"], scoped:"node --test {files}"}`, `app {tests:["web/**/*.test.tsx"]}` (no scoped),
    `misc` (no tests): files `test/a b.test.mjs`, `web/x.test.tsx`, `other/z.test.js` → unit runs `node --test 'test/a b.test.mjs'` (`full:false`), app full,
    misc full; `dropped` empty (misc may run anything). Same with `misc` removed → `dropped` `["no suite runs other/z.test.js"]`. A full command's `{lcov}`
    path is absolute and not inside `root`.
  - `scopedRuns` joins and fans out — `unit` given `test/a.test.mjs` and `test/b c.test.mjs` → exactly `node --test 'test/a.test.mjs' 'test/b c.test.mjs'`;
    a second suite `unit2 {tests:["test/a*.test.mjs"], scoped:"node --test --x {files}"}` also matches `test/a.test.mjs` → both suites run.
  - `runTests` — fixture repo: one passing node:test file → exitCode 0, every run `ok:true`; add a failing file → exitCode 1, its suite `ok:false`; a file
    no suite runs → exitCode 1, `dropped` names it.
  - CLI (`main([...])`): `run-tests` with no files → exit 2; `guard` with a refused path → exit 1 and the path on stdout; `gain` with an unusable file → exit 2.
  - `coverageGain` — lines `[5,10]`→`[6,10]` gained; branches only up → gained; both same → `gained:false`; path missing from fresh → `{absent:true}`.
  - `guard` — fixture repo: edit `test/a.test.mjs` → ok; edit `src/a.mjs` → refused `["src/a.mjs"]`; edit `.tests-sync/plan.json` → refused; edit a
    `config` path (`package.json`) → refused; a `config` path that is also test-side (plan `config: ["test/setup.mjs"]`, edit it) → refused; new
    untracked `test/fixtures/x.json` → ok; delete `src/b.mjs` → refused; `git mv src/a.mjs test/a.mjs` → refused `["src/a.mjs"]`;
    `.tests-sync/snapshot.json` ok without `--round`, refused with it.
- [ ] **Step 2:** `node --test skills/tests-sync/test/fix.test.mjs` — FAIL.
- [ ] **Step 3:** Implement `fix.mjs` and the three subcommands; `runTests` reuses the existing `runShell` (export it from `tests-sync.mjs` if needed) and
  the plan's timeout.
- [ ] **Step 4:** `node --test skills/tests-sync/test/*.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(tests-sync): scoped test runs, coverage gain and the test-only guard`.

### Task 4: the per-kind guides

**Files:**
- Create: `skills/tests-sync/references/unit.md`, `server.md`, `server-http.md`, `react.md`

Each guide: a header naming what it applies to, then the core rules of spec §4.4's table, expanded to concrete do/don't lines with one short example of a
good case and one of padding; every guide repeats the bar from spec §4.3 step 4 (an outcome assertion; a snapshot is never the only assertion) and "read the
repo's neighbouring tests first; their style wins". `react.md` starts with a *Research* header block (date, sources read: current Testing Library guidance on
queries and `user-event`, jsdom limits, how this repo's `test/client/*.test.tsx` and lookout's client tests are set up — lookout at
`/Users/andrejajevtic/Documents/custom-projects/lookout`, read-only). `server-http.md` says it applies only when the repo has supertest.

- [ ] **Step 1:** Write the four guides (prose only; ≤ ~120 lines each, a soft budget).
- [ ] **Step 2:** Self-check: every rule in spec §4.4's table appears; no guide tells the reader to add a dependency (spec §3 non-goal).
- [ ] **Step 3: Commit** `docs(tests-sync): one test-writing guide per file kind`.

### Task 5: `SKILL.md` — the fix pass, its unattended mode and the dry run

**Files:**
- Modify: `skills/tests-sync/SKILL.md` (description, trigger text; replace the last "coming in a later PR" line)
- Create: `skills/tests-sync/test/skill-doc.test.mjs`

Sections to add (spec §4.1 — shared steps written once):
- `## Fix pass — /tests-sync fix [n | paths]`: **Shared steps** — baseline (`measure --json <tmp>`; refuse when a suite is red), worklist (Task 2's CLI),
  classify each file with a table (pure module / Nest provider-guard-pipe-controller / request-level / React component-hook → guide), per file: read source,
  `uncovered`, neighbouring tests and the guide; write cases each naming its target ranges; the acceptance filter exactly as spec §4.3 steps 1–4 with
  `run-tests`, 3 flake re-runs, `measure --json` + `gain`, padding guard by reading; product bug as §4.5 (`it.skip`/`test.skip`, node:test `skip:`; never
  `it.todo`); the guard (`guard`) before every commit; timeouts 600000. Also: a step-3 measure that exits 1, exits 2 or times out reverts that file's
  new tests with reason `measure red: <suites>`, `measure failed: <stderr line>` or `measure timed out` (spec §4.3); a file still `loaded: false` after its
  tests run stops that item and is reported as needing an `exclude` entry (tests-sync spec §8 step 3).
- `### By hand`: own worktree + branch (`test/tests-sync-fix-<date>`), plan `setup`, limit default 5, product bugs to `/backlog-capture` after the user
  confirms, close with a before → after table per file; stamp only with `--stamp`; PR body from `.github/pull_request_template.md`.
- `### Unattended (an /improve round)`: the round's worktree, no branch/PR/stamp/backlog; baseline handed in (the round's `coverage-r<n>.json`);
  `worklist --numbers <baseline> --findings`; `guard --round`; returns per-file results (path, before → after, kept/dropped cases with reasons, and
  product-bug cases as `product bug: <file>: <case> — <what is wrong>`, spec §4.5) for the round to turn into outcomes. Asks nothing.
- By hand, the worklist call is `worklist --numbers <baseline file> [--limit n | paths]` (the stamp may be stale or plan-changed).
- `## Dry run — /tests-sync plan [n | paths]` and `fix --from <report>` as the tests-sync spec §8.
- *Bootstrap* step 2 gains the two optional suite fields (spec §4.6): it proposes `tests` from the runner config and `scoped` (Jest
  `--runTestsByPath {files}`, node:test `node --test {files}`, the suite's env), and the mirror rule names them.

- [ ] **Step 1: Write failing doc test** `skill-doc.test.mjs`: SKILL.md has headings `Fix pass`, `By hand`, `Unattended`, `Dry run`; names each of
  `worklist`, `run-tests`, `gain`, `guard`; names all four guide files and each exists on disk; contains `it.skip` and does not recommend `it.todo` (the
  only `it.todo` mention says never); no longer contains `nothing in this skill writes tests yet`.
- [ ] **Step 2:** `node --test skills/tests-sync/test/skill-doc.test.mjs` — FAIL.
- [ ] **Step 3:** Write the sections.
- [ ] **Step 4:** PASS; also `node --test skills/tests-sync/test/*.test.mjs`.
- [ ] **Step 5: Commit** `feat(tests-sync): the fix pass writes tests behind an acceptance filter`.

### Task 6: proof — `/tests-sync fix 3` on audit-manager

Run the by-hand pass's procedure on this repo, but commit on **this branch** instead of a new one (author's call: the proof must ride in PR 3, spec §7):
baseline `measure --json` (outside the repo), `worklist --numbers <baseline file> --limit 3`, the full filter per file, `guard`, no stamp.

- [ ] **Step 1:** Run it; save the before → after table and the dropped-case list to the scratchpad.
- [ ] **Step 2:** `node skills/tests-sync/tools/tests-sync.mjs guard --base origin/main` lists only the proof's test files and this PR's own non-test
  files (expected, they are the feature) — check by eye that every product-path entry is a file Tasks 1–5 touched.
- [ ] **Step 3: Commit** `test: tests-sync fix proof — <n> files raised` with the table in the body.

### Task 7: branch close

- [ ] Run only the touched suites: `node --test 'skills/tests-sync/test/*.test.mjs'` and `node --test 'skills/audit/test/*.test.mjs'` (the census reads
  tests-sync). Do not run full `pnpm test` (repo rule: CI is the gate).
- [ ] Open the PR: title `feat(tests-sync): /tests-sync fix writes tests behind an acceptance filter`; body from `.github/pull_request_template.md` with
  `## What's new` (the fix pass, dry run, plan fields, bin/ excluded) and `## Verification` (suites run, Task 6's table).
- [ ] Before merge, read `tests-sync / check` (not required, measure mode): it fails a changed source below 80/70 (`docs/workflows/ci.md` §Enforced);
  new tools under `skills/tests-sync/tools/` must reach `covered` through this task list's tests.
