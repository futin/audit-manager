# Tests coverage feeds the grade (PR 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan gives behaviour, signatures and exact test cases — never literal code.** It overrides the writing-plans template where that shows code
> bodies: write the bodies yourself, and if a test value here looks wrong, check the spec and say so instead of transcribing it. Size budgets are soft.

**Goal:** `/audit` grades the tests dimension by per-file coverage — from the committed tests-sync stamp, or from a fresh `measure --json` file a caller
hands it — as script-filed keyed Minor findings, the way docs-sync already files docs findings.

**Architecture:** tests-sync's library gains `freshSnapshot()` beside `snapshot()`; `measure --json` writes `{ schema, commit, suites, files }`. The
census loads tests-sync as it loads docs-sync and adds `tests.plan` / `tests.coverage` / `tests.planError`. `census-findings.mjs` becomes one script
with two keyed sources (docs-sync, tests-sync), and reconcile derives a keyed prior's dimension from its key prefix. Prose follows: audit `SKILL.md`,
`references/dimensions.md` `## tests`, `docs/subsystems/audit-skill.md`.

**Tech Stack:** zero-dependency Node ESM (built-ins only), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-tests-specialist-design.md` §6 (PR 2), which builds on `docs/superpowers/specs/2026-12-02-tests-sync-design.md`
§6–7 and §9's PR 2 list. Read both. PR 3 (`/tests-sync fix`) and PR 4 (the round) are out of this plan.

## Global Constraints

- Everything under `skills/` is zero-dependency Node ESM; no skill imports an app dependency. `census.mjs` may import tests-sync; tests-sync must never
  import `census.mjs` (it imports only `../../audit/cli.mjs` and `../../audit/test-paths.mjs` today — keep it so; a test pins "both load in one process").
- Every CLI keeps `isMain(import.meta.url)`; new flags go through `parseCli` from `skills/audit/cli.mjs`.
- Percentages: `floor(100 · hit / found)`, printed `n/a` when `found` is 0 — use tests-sync's exported `pct` / `fmtPct`, never a second copy.
- Key prefix for tests findings: `tests-sync:<path>`; severity always `Minor`; `<sha7>` = first 7 chars of the full sha.
- Docs-sync output of `census-findings.mjs` stays byte-identical: every existing test in `skills/audit/test/census-findings.test.mjs` passes unchanged.
- No plan file → the census `tests` section is byte-identical to today's (no new key). The stamp path's `tests.plan` has no `source` key.
- `references/dimensions.md` changes only with a spec — this PR's spec is the tests-sync spec §7; update the hash pin in `skill-doc.test.mjs`.
- Prose wraps at 160 columns; commit bodies at 72; commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Run the skill suite with `pnpm run test:skill` (or `node --test <file>` for one file).

## Review Focus

1. **Docs runs, tests does not, both plans present** — file mode files no tests finding, and merge carries a `tests-sync:` prior `carried-not-run`
   while settling a `docs-sync:` prior normally in the same call (Task 4, "two sources, one ran").
2. **A pre-PR coverage file (bare array, the old `measure --json` shape)** reaching `/audit` — unusable `shape`, a *Not covered* bullet, no throw and no
   keyed finding (Task 2 and Task 3).
3. **An audit scoped to a package directory** — `tests.coverage` paths are re-based to it and files outside it are dropped, so keys match the docs
   convention (Task 3, "scoped to a subdirectory").
4. **A snapshot with conflict markers** — every file `unmeasured/snapshot-unreadable`, the census does not throw, and the evidence carries the
   checker's error line (Task 3 and Task 4).
5. **A plan whose globs match no tracked file** — `counts` all zero, coverage `[]`, bullet `…: 0/0 covered`, no finding (Task 3 and Task 4).

---

### Task 1: `measure --json` writes `{ schema, commit, suites, files }`

**Files:**
- Modify: `skills/tests-sync/tools/tests-sync.mjs:325-361` (`measure`, its doc comment and the `--json` write)
- Modify: `skills/tests-sync/SKILL.md:54` and `:66` (the JSON is now an object; `loaded` sits under `files[]`)
- Test: `skills/tests-sync/test/measure.test.mjs` (the `--json writes the fresh files array…` test at `:230`)

**Interfaces:**
- Produces: the coverage file shape every later task reads — `{ schema: 1, commit: <HEAD sha | null>, suites: [{ name, ok, error? }], files: [<row>] }`,
  a row being today's `{ path, state, loaded, lines, branches, uncovered }`. `error` is the suite result's `reason` (`exit 1`, `no lcov written`,
  `timed out after …`), present only when `ok` is false. `commit` is `git rev-parse HEAD` at the measure, `null` in a repo with no commit.

- [ ] **Step 1: Rewrite the `:230` test** as "--json writes { schema, commit, suites, files }; a path inside the repo exits 2 before any suite runs":
  parse the file; assert `schema === 1`, `commit === git(repo, "rev-parse", "HEAD")`, `suites` deep-equals `[{ name: "s", ok: true }]` (no `error` key),
  `files.map(f => f.path)` is `["src/a.js", "src/b.js"]`, `files[0].lines` is `[10, 10]`; keep the inside-the-repo half as is.
- [ ] **Step 2: Add "a red suite is ok:false with its error in the --json file"**: two suites, `good` (fake-suite exit 0) and `bad` (fake-suite exit
  1); `measure` exits 1 and still writes the file; `suites` deep-equals `[{ name: "good", ok: true }, { name: "bad", ok: false, error: "exit 1" }]`.
- [ ] **Step 3: Run** `node --test skills/tests-sync/test/measure.test.mjs` — both fail (the file is a bare array).
- [ ] **Step 4: Implement** in `measure`: build the object once and write it; the returned `result` (`files`, `suites`, `report`) is unchanged, so the
  CLI table and `--stamp` behave as before. Update the doc comment and SKILL.md's two lines (step 4 of bootstrap reads `files[].loaded`).
- [ ] **Step 5: Run** the tests-sync suite (`node --test 'skills/tests-sync/test/*.test.mjs'`) — all pass.
- [ ] **Step 6: Commit** `feat(tests-sync): measure --json writes schema, commit, suites and files`.

### Task 2: `freshSnapshot()` — states from a coverage file

**Files:**
- Modify: `skills/tests-sync/tools/tests-sync.mjs` (new export next to `snapshot`, `:119`)
- Create: `skills/tests-sync/test/fresh.test.mjs`

**Interfaces:**
- Consumes: Task 1's file shape; existing `readPlan`, `inScopeSources`, `indexBlobs`, `stateOf`.
- Produces: `freshSnapshot(repo: string, coverageFile: string, { git } = {}) → { plan, stamp, files } | { plan, unusable: string }`.
  - Outside a work tree or with no plan: `{ plan: null, stamp: null, files: [] }` (as `snapshot`). A malformed plan throws `PlanError` (as `snapshot`).
  - Usable: `stamp = { measured: <file.commit>, source: "fresh", planChanged: false, inputsChanged: [], inputsChangedCount: 0, suites: [{ name, ok }] }`;
    `files` = one row per in-scope source of the **current index** (sorted, as `snapshot`): a suite `ok: false` → every row
    `{ path, state: "unmeasured", why: "suites-failed" }`; a source with no row in the file → `{ path, state: "unmeasured", why: "new" }`; otherwise
    `{ path, state: stateOf(row, plan.threshold), loaded, lines, branches, uncovered }` (state recomputed, never copied). Rows for paths no longer in
    scope are ignored. Never yields `stale`, `plan-changed` or `snapshot-unreadable`.
  - Unusable, `unusable` exactly one of: `no such file: <coverageFile>`; `not valid JSON`; `not the measure --json shape ({ schema: 1, commit, suites,
    files })`; `measured at <sha7 of file.commit>, the audited HEAD is <sha7 of HEAD>`. The shape check: an object, `schema === 1`, `commit` a string,
    `suites` an array of `{ name: string, ok: boolean }`, `files` an array of `{ path: string, loaded: boolean, lines: [n, n], branches: [n, n],
    uncovered: string }`.
- `snapshot`'s `stamp` already carries `inputsChangedCount` (`:142`); unchanged.

- [ ] **Step 1: Write `fresh.test.mjs`** with fixture repos from `skills/tests-sync/test/helpers.mjs` (`makeRepo`, `git`) and a coverage file written
  by hand into a tmp dir outside the repo (plan `{ schema: 1, sources: ["src/**"], suites: [{ name: "unit", command: "true {lcov}" }] }`, threshold default 80/70,
  sources `src/a.js`, `src/b.js`, `src/c.js`):
  - "a usable file states every in-scope source from its rows": rows `src/a.js` lines `[9,10]` branches `[3,4]`, `src/b.js` lines `[5,10]` branches
    `[0,0]`, `src/c.js` absent, plus a row `src/gone.js` → files deep-equal `[a covered (lines [9,10], branches [3,4], loaded true, uncovered as given),
    b below, c unmeasured/new]`, no `gone`; `stamp.source === "fresh"`, `stamp.measured` = the file's commit, `planChanged` false, `inputsChanged` `[]`.
  - "the row's state is recomputed": a row with `state: "covered"` but lines `[1,10]` comes back `below`.
  - "a failed suite makes every file unmeasured/suites-failed": suites `[{ name: "unit", ok: false, error: "exit 1" }]` → three rows, `why`
    `suites-failed`; `stamp.suites` deep-equals `[{ name: "unit", ok: false }]`.
  - "unusable files": missing path → `no such file: <path>`; `{` → `not valid JSON`; a bare array of rows (Task 1's old shape), `{ schema: 2, … }`, a row
    without `lines`, a row with `branches: [1]`, a suite without `ok` and `commit: null` — each
    → the shape reason; `commit` = another sha (`"f00dbab".padEnd(40, "0")`) → `measured at f00dbab, the audited HEAD is <HEAD sha7>`.
  - "no plan → empty, as snapshot": a repo without `.tests-sync/plan.json` → `{ plan: null, stamp: null, files: [] }`.
  - "a malformed plan throws": `plan.json` `{` → `assert.throws(…, PlanError)`, as `snapshot.test.mjs:54` does.
  - "a plan matching no tracked file": `sources: ["nope/**"]` → `files` `[]`, no throw.
  - "round-trip with measure": run Task 1's `measure({ json })` on a fake-suite repo, then `freshSnapshot` on that file → states equal `measure`'s.
- [ ] **Step 2: Run** `node --test skills/tests-sync/test/fresh.test.mjs` — fails (`freshSnapshot` not exported).
- [ ] **Step 3: Implement** `freshSnapshot`. Reuse `snapshot`'s preamble (root, plan, blobs, paths); read HEAD with the same runner.
- [ ] **Step 4: Run** the tests-sync suite — all pass.
- [ ] **Step 5: Commit** `feat(tests-sync): freshSnapshot reads a measure --json file`.

### Task 3: Census `tests` section — plan, coverage, planError, `--tests-coverage`

**Files:**
- Modify: `skills/audit/census.mjs` — the module-load block (`:33-41`, add tests-sync beside docs-sync), `buildTests` (`:638-718`), `runCensus`
  options and `ctx` (`:1650-1673`), `main` (`:1702-1716`), the CLI comment (`:16`)
- Modify: `skills/audit/SKILL.md` — the census field table's `tests` row (`:155`) and the paragraph after the table: this table is the census's output
  contract, so it changes in the same commit
- Create: `skills/audit/test/census-tests-sync.test.mjs`
- Modify: `skills/audit/test/helpers.mjs` (a fixture builder, below)

**Interfaces:**
- Consumes: `snapshot` and `freshSnapshot` (Task 2) from `../tests-sync/tools/tests-sync.mjs`, loaded once at module load in `try`/`catch` exactly as
  docs-sync's `snapshot` is; a failed load leaves null.
- Produces:
  - `runCensus(repoPath, { trusted, docsSync, testsSync, testsCoverage })` — `testsSync` is the seam: omitted → the loaded module's
    `{ snapshot, freshSnapshot }`; `null` → as if the load failed; an object → its two functions are called instead. `testsCoverage`: a coverage
    file path, or omitted.
  - CLI: `census.mjs [<repo>] [--trusted] [--tests-coverage <file>]`; usage line updated; a relative file resolves against the process cwd.
  - `census.tests`, beside today's five keys, only when `.tests-sync/plan.json` exists at the git root (and git is on):
    - usable → `plan` and `coverage`:
      - stamp path: `plan = { path: ".tests-sync/plan.json", measured: <stamp.measured | null>, planChanged, inputsChanged (≤ 5), inputsChangedCount,
        suitesFailed: [<names of ok:false suites>], threshold, counts: { covered, below, stale, unmeasured }, snapshotError? }` — `planChanged` false,
        `inputsChanged` `[]`, count 0 and `suitesFailed` `[]` when there is no snapshot; `snapshotError` only when the snapshot is unreadable (the
        checker's `stamp.unreadable` text). No `source` key.
      - fresh path (a `testsCoverage` file was given): `plan = { path, measured: <file commit>, source: "fresh", planChanged: false, inputsChanged: [],
        inputsChangedCount: 0, suitesFailed, threshold, counts }`. The stamp is not read.
      - `coverage = [{ path, state, why?, loaded?, lines?, branches?, uncovered? }]` — the checker's rows inside the audited directory (git-root path
        starts with `git rev-parse --show-prefix`), re-based to it, kept only when the census's file list has them, sorted. `counts` are over these rows.
    - unusable → `planError` (one line) and neither `plan` nor `coverage`: the checker not loaded → `tests-sync checker could not be loaded`; the checker returning `plan: null` while the file exists →
      `tests-sync checker found no plan`; a throw
      (malformed plan included) → its message's first line; `freshSnapshot` returned `unusable` → `coverage file unusable: <unusable>`.
  - `census.scope.tests`, `loc`, and every other tests key are untouched by a plan.

- [ ] **Step 1: Add `makeTestsSyncRepo({ files, plan, stamp })` to `skills/audit/test/helpers.mjs`**: a git repo with `.tests-sync/plan.json`
  (`{ schema: 1, sources: ["src/**"], suites: [{ name: "unit", command: "node <fake-suite> <lcov> {lcov}" }] }` using `skills/tests-sync/test/fake-suite.mjs`),
  sources and a test file, committed (the lcov file lives in a tmp dir outside the repo — an untracked file inside it would make the stamp refuse); with `stamp: true` it runs tests-sync's `measure({ stamp: true })` so the snapshot is real. Returns
  `{ repo, lcovFile }`. Pick lcov so `src/a.js` is covered (lines 10/10, branches 4/4) and `src/b.js` is below (lines 5/10, branches 1/4, uncovered
  `6-10`).
- [ ] **Step 2: Write `census-tests-sync.test.mjs`**:
  - "no plan → the tests section has exactly today's keys": on the existing `fixture`, `Object.keys(census.tests).sort()` deep-equals
    `["runners", "sourceFileCount", "testDirs", "testFileCount", "zeroTestDirs"]`; with `testsSync: null` too.
  - "plan + stamp → plan and coverage": on a stamped repo, `tests.plan` deep-equals `{ path: ".tests-sync/plan.json", measured: <`git rev-parse HEAD` taken before
    stamping>, planChanged: false, inputsChanged: [], inputsChangedCount: 0, suitesFailed: [], threshold: { lines: 80, branches: 70 },
    counts: { covered: 1, below: 1, stale: 0, unmeasured: 0 } }` and has no `source`; `tests.coverage.map(r => [r.path, r.state])` is
    `[["src/a.js", "covered"], ["src/b.js", "below"]]`.
  - "plan, no snapshot": `measured: null`, every row `unmeasured`/`no-snapshot`, counts `{ 0, 0, 0, 2 }`.
  - "editing a source after the stamp → stale/source" (commit an edit to `src/b.js`): that row `stale`, `why: "source"`, `counts.stale === 1`.
  - "a snapshot with conflict markers": overwrite `snapshot.json` with `<<<<<<< x` and commit → no throw, every row `unmeasured`/`snapshot-unreadable`,
    `plan.snapshotError` starts `snapshot.json is not valid JSON`.
  - "scoped to a subdirectory": a repo with `pkg/src/a.js` and `other/src/z.js` under plan `sources: ["**/src/**"]`, census run on `<repo>/pkg` →
    coverage paths `["src/a.js"]` only.
  - "the plan changes nothing else": the stamped repo's `census.scope.tests`, `census.loc` and the five existing tests keys deep-equal a run with
    `testsSync: null` minus `planError`.
  - "unusable plan": seam `{ snapshot() { throw new Error("boom\nsecond") }, freshSnapshot() {} }` → `planError === "boom"`, no `plan`/`coverage`;
    `testsSync: null` with a plan file → `planError === "tests-sync checker could not be loaded"`; a real malformed `plan.json` (`{`) → `planError` is a non-empty
    string without `\n` (the `PlanError` message's first line).
  - "a coverage file overrides the stamp": stamp the repo, commit an edit to `src/a.js` (stamp now `stale`), run `measure({ json })` at the new HEAD,
    census with `testsCoverage` → `plan.source === "fresh"`, `measured` = new HEAD, `counts.stale === 0`, `src/a.js` `covered`.
  - "fresh: a missing row is unmeasured/new; a failed suite is suites-failed": hand-written file at HEAD without `src/b.js` → that row
    `unmeasured`/`new`; a file whose suite is `ok: false` → `suitesFailed` `["unit"]`, every row `unmeasured`/`suites-failed`.
  - "fresh: an unusable file is planError, never the stamp": on a stamped repo, each of — missing file, `{`, a bare array, another commit — gives
    `planError` starting `coverage file unusable: ` with Task 2's reason, and no `plan`/`coverage`.
  - "a plan matching no file": `sources: ["nope/**"]` → `coverage` `[]`, counts all 0.
  - "CLI passes --tests-coverage through": spawn `census.mjs <repo> --tests-coverage <file>` → stdout JSON `tests.plan.source === "fresh"`;
    `--tests-coverage` with no value exits 2.
  - "tests-sync and the census load in one process": importing both modules in this test file is the proof (keep one top-level import of each).
- [ ] **Step 3: Run** `node --test skills/audit/test/census-tests-sync.test.mjs` — fails.
- [ ] **Step 4: Implement**. Put the plan/coverage build in a helper beside `docsSyncState` (`testsSyncState(ctx)`), called from `buildTests`, mirroring
  its git-root/prefix logic and its `planError` cases; the stamp runner is `docsSyncGit` (same runner contract). Update SKILL.md's `tests` row with the
  new fields and one sentence: with a tests-sync plan the census adds them; a coverage file passed by `--tests-coverage` replaces the stamp.
- [ ] **Step 5: Run** `pnpm run test:skill` — all pass (census.test.mjs unchanged).
- [ ] **Step 6: Commit** `feat(audit): census reads tests-sync coverage, stamped or fresh`.

### Task 4: `census-findings.mjs` — two keyed sources

**Files:**
- Modify: `skills/audit/census-findings.mjs` (header comment, `fileFindings`, `fromEntry`, `mergeFindings`, `main`)
- Test: `skills/audit/test/census-findings.test.mjs` (add cases; change none)

**Interfaces:**
- Consumes: Task 3's `census.tests.{plan, coverage, planError}`; `pct`/`fmtPct` from `../tests-sync/tools/tests-sync.mjs`, imported statically (both
  skills ship together, as `census.mjs:28` already imports docs-sync's `md-links.mjs`); only the census guards its load.
- Produces:
  - `export function dimOfKey(key: string) → "docs" | "tests"` — `tests-sync:` → `tests`; anything else → `docs` (today's assumption for every key).
  - `fileFindings({ census, scopePath = ".", dims })` — `dims` is `scope.json`'s `dims` object; omitted → every source runs (keeps existing callers).
    Returns `{ findings, notCovered }`: docs findings then tests findings, each source sorted by file; docs bullets then tests bullets.
  - `mergeFindings(...)` — same signature; `docsRan` / `unavailable` / planned-path lookup / `fromEntry`'s dimension become per source by `dimOfKey`.
- Tests rows, one finding per `tests.coverage` row that is not `covered` (key `tests-sync:<path>`, `severity: "Minor"`, `file: <path>`). `<sha7>` is
  `plan.measured`'s; `<l>`/`<b>` are `fmtPct` of `lines`/`branches` (so `79%`, `n/a`); ranges are `uncovered.split(",")`, the first 5 joined by `,`
  with ` (+k more)` when more:

  | Row | line | claim | evidence |
  |---|---|---|---|
  | `unmeasured`/`no-snapshot` | 1 | `coverage never measured` | `tests-sync: no snapshot` |
  | `unmeasured`/`suites-failed`, stamp | 1 | `coverage not measured: the snapshot records a failed suite` | `tests-sync: suites failed in <sha7>: <names, ", ">` |
  | `unmeasured`/`suites-failed`, fresh | 1 | `coverage not measured: a suite failed at <sha7>` | `tests-sync: fresh measure at <sha7>, suites failed: <names>` |
  | `unmeasured`/`plan-changed` | 1 | `coverage not measured since the plan changed` | `tests-sync: plan changed since <sha7>` |
  | `unmeasured`/`new`, stamp | 1 | `added since coverage was last measured` | `tests-sync: not in snapshot <sha7>` |
  | `unmeasured`/`new`, fresh | 1 | `not in the fresh coverage measure` | `tests-sync: fresh measure at <sha7> has no row` |
  | `unmeasured`/`snapshot-unreadable` | 1 | `coverage not measured: the snapshot cannot be read` | `tests-sync: snapshot unreadable — <plan.snapshotError>` |
  | `stale`/`source` | 1 | `changed since coverage was measured at <sha7>` | `tests-sync: stale; last lines <l>, branches <b>` |
  | `stale`/`inputs` | 1 | `tests or runner config changed since coverage was measured at <sha7>` | `tests-sync: stale; inputs changed: <plan.inputsChanged, ", ">[ (+k more)]; last lines <l>, branches <b>` (k = `inputsChangedCount` − shown) |
  | `below`, loaded | first number of the first range | `coverage below threshold: lines <l>, branches <b>` | stamp `tests-sync: <sha7>; uncovered <ranges>`; fresh `tests-sync: fresh <sha7>; uncovered <ranges>` |
  | `below`, `loaded: false` | 1 | `never loaded by any suite` | stamp `tests-sync: <sha7>; never loaded`; fresh `tests-sync: fresh <sha7>; never loaded` |
  | any other state | 1 | `tests-sync reports it <state>` | `tests-sync: <state>` |

  (`<l>` already carries `%`: the spec's `lines <l>%` with `fmtPct` output.) Tests bullets: `planError` → `tests-sync plan unusable — tests audited
  without it: <planError>` only; else, when `measured` is a sha: stamp `tests coverage from .tests-sync/snapshot.json measured at <sha7>:
  <covered>/<total> covered`, fresh `tests coverage measured fresh at <sha7>: <covered>/<total> covered`; stamp with no snapshot (`measured` null, no
  `snapshotError`) → `tests-sync: no snapshot yet`; plus, when `suitesFailed` is non-empty, stamp `tests-sync: snapshot <sha7> records failed suites:
  <names> — coverage treated as unmeasured`, fresh `tests-sync: fresh measure at <sha7> records failed suites: <names> — coverage treated as
  unmeasured`. `<covered>` is `plan.counts.covered`, `<total>` is `tests.coverage.length`. No `tests` section or no plan and no `planError` → nothing.
- Merge outcomes for a `tests-sync:` prior (docs rows unchanged): tests not run → `carried-not-run`, `not re-checked`, reason `dimension not run`;
  unavailable (`!census.tests`, `census.errors.tests`, no `census.scope`, or `tests.planError`) → `carried-unchanged`,
  `not re-checked — tests-sync unavailable`; duplicate key → `resolved`, `tests-sync: duplicate of <id>`; key in this run's entries → `still-open`
  with `priorId`; plan present and the path is a `covered` row → `resolved`, `tests-sync: verified covered`; plan present and no row for the path →
  `resolved`, `tests-sync: no longer in scope`; no plan → `resolved`, `tests-sync plan removed`. Filed entries come out `dimensions: ["tests"]`.

- [ ] **Step 1: Add tests** (pure, hand-built census objects; `PLAN_T = { path: ".tests-sync/plan.json", measured: "abc1234".padEnd(40, "0"),
  planChanged: false, inputsChanged: [], inputsChangedCount: 0, suitesFailed: [], threshold: { lines: 80, branches: 70 }, counts: … }`):
  - "tests rows: one finding per state": a coverage list with one row per table line; assert each finding's `[file, line, claim, evidence]` exactly,
    using: below `src/a.js` lines `[70,100]` branches `[6,10]` uncovered `"12-15,20,31-33,40,41,50-52,60"` → line 12, `coverage below threshold:
    lines 70%, branches 60%`, `tests-sync: abc1234; uncovered 12-15,20,31-33,40,41 (+2 more)`; below `src/n.js` lines `[796,1000]` branches `[0,0]`
    uncovered `"5"` → `lines 79%, branches n/a`; below `src/b.js` loaded false → `src/b.js:1`, `never loaded by any suite`, `tests-sync: abc1234; never
    loaded`; stale/source `src/s.js` lines `[50,100]` branches `[1,4]` → `tests-sync: stale; last lines 50%, branches 25%`; stale/inputs with
    `inputsChanged` `["t/1.test.js", …, "t/5.test.js"]`, count 7, lines `[9,10]` branches `[4,5]` → `tests-sync: stale; inputs changed: t/1.test.js,
    t/2.test.js, t/3.test.js, t/4.test.js, t/5.test.js (+2 more); last lines 90%, branches 80%`; suites-failed with `suitesFailed ["unit", "e2e"]` →
    `tests-sync: suites failed in abc1234: unit, e2e`; snapshot-unreadable with `snapshotError "snapshot.json is not valid JSON: x"`; `weird` state →
    `tests-sync reports it weird` / `tests-sync: weird`; a `covered` row → no finding. Findings are sorted by file and every key is `tests-sync:<file>`.
  - "fresh wording": the same census with `source: "fresh"`, `measured` `"def5678".padEnd(40, "0")` → suites-failed, new, below and never-loaded rows
    give the fresh claim/evidence above.
  - "tests bullets": stamp → `tests coverage from .tests-sync/snapshot.json measured at abc1234: 1/3 covered`; fresh → `tests coverage measured fresh at
    def5678: 1/3 covered`; no snapshot → only `tests-sync: no snapshot yet`; failed suites (stamp and fresh) → the coverage bullet plus the failed-suites
    bullet; `planError "coverage file unusable: not valid JSON"` → only `tests-sync plan unusable — tests audited without it: coverage file unusable:
    not valid JSON`, no finding; empty coverage → `…: 0/0 covered`, no finding.
  - "file mode runs only the sources whose dimension runs": a census with both a docs plan (one stale doc) and a tests plan (one below file):
    `dims: { docs: {} }` → only the `docs-sync:` finding and docs bullets; `dims: { tests: {} }` → only the tests one; `dims` omitted → both, docs first.
  - "merge settles tests priors by prefix": one call per outcome row above, each asserting `status`, `verification`, `reason` and `dimensions`.
  - "two sources, one ran": the census carries both a docs plan and a tests plan; priors `docs-sync:docs/a.md` (doc now current → `docs-sync: verified current`) and `tests-sync:src/a.js`, scope
    `dims: { docs: … }` only → docs prior `resolved`, tests prior `carried-not-run`.
  - "no census-findings.json and tests ran": `filed: null` → the tests entries are computed from the census, as docs are.
  - `dimOfKey`: `tests-sync:x` → `tests`, `docs-sync:x` → `docs`, `other:x` → `docs`.
- [ ] **Step 2: Run** `node --test skills/audit/test/census-findings.test.mjs` — new cases fail, old ones pass.
- [ ] **Step 3: Implement**: one small table of sources (prefix, dimension, `file(census, scopePath)`, `unavailable(census)`, `settle(prior, census)`);
  docs' existing functions become the docs source's entries unchanged; `main` passes `scope.dims` to `fileFindings`.
- [ ] **Step 4: Run** `pnpm run test:skill` — all pass, existing docs tests unchanged.
- [ ] **Step 5: Commit** `feat(audit): census-findings files tests-sync coverage findings`.

### Task 5: Reconcile by prefix; render the tests resolved note

**Files:**
- Modify: `skills/audit/reconcile.mjs:2-5` (header comment), `:58-59` (`dim` from the key)
- Modify: `skills/audit/render-report.mjs:147` (comment) and `:153` (`RESOLVED_NOTES`)
- Test: `skills/audit/test/reconcile.test.mjs`, `skills/audit/test/render-report.test.mjs`

**Interfaces:**
- Consumes: `dimOfKey` (Task 4) — reconcile imports it from `./census-findings.mjs` (no cycle: census-findings imports neither reconcile nor census).

- [ ] **Step 1: Tests**: reconcile — an open prior with `key: "tests-sync:src/a.js"` and `dimensions: ["docs"]` (prefix and dimensions disagree, so
  only the prefix can give the answer) routes `{ route: "census", dim: "tests" }`, also when tests did not run and under `full: true`. Render — a
  resolved prior with verification `tests-sync plan removed` gets ` — tests-sync plan removed` appended to its claim in *Resolved since last audit*.
  Guards that already pass and must keep passing: a `docs-sync:` prior routes `dim: "docs"`; a `new` keyed tests finding prints
  `| Minor (census-verified) | tests |`.
- [ ] **Step 2: Run** both files — the `tests-sync:` routing case and the `tests-sync plan removed` suffix fail; the two guards pass.
- [ ] **Step 3: Implement**; reword the docs-only comments to name both keyed checkers.
- [ ] **Step 4: Run** `pnpm run test:skill` — all pass.
- [ ] **Step 5: Commit** `feat(audit): route tests-sync priors to the census script`.

### Task 6: Audit prose — `SKILL.md` and `references/dimensions.md` `## tests`

**Files:**
- Modify: `skills/audit/SKILL.md` — Invocation (`:34-36`: a third internal word), step 1's census command (`:137`), step 2's per-package census re-run
  (`:267`), step 3's "Docs-sync findings first" (`:293-301`), step 3b's `census` route row, step 4's "Merge the docs-sync findings" (`:687-699`), step 6's
  *Resolved since last audit* and *Not covered* items (`:866-880`)
- Modify: `skills/audit/references/dimensions.md` `## tests` (`:387-481`)
- Modify: `skills/audit/test/skill-doc.test.mjs` (`:57` strings, `:74` hash)

- [ ] **Step 1: Tests** in `skill-doc.test.mjs`: the documented-strings list gains `not re-checked — tests-sync unavailable`, `tests-sync plan removed`,
  `tests-sync: verified covered`, `tests-sync: no longer in scope` and `--tests-coverage`; a new test "dimensions.md's tests section names the coverage
  fields only with a tests-sync plan": the `## tests` section mentions `tests.plan` and `tests.coverage` and the item **covered but unchecked**. The hash test
  fails once step 3 edits `dimensions.md`, until the pin is updated.
- [ ] **Step 2: Run** `node --test skills/audit/test/skill-doc.test.mjs` — the new assertions fail.
- [ ] **Step 3: Edit the prose**:
  - SKILL.md: `--tests-coverage <file>` is an internal word from `/improve` (never typed by a person): pass it unchanged to every `census.mjs` call
    (step 1 and step 2's per-package re-run); a hand-run `/audit` has none and reads the stamp. Step 3 runs *file* mode when `docs` **or** `tests` runs,
    and describes both sources' findings (`tests-sync:<path>` for every in-scope file not `covered`). Step 4's merge text and outcome list name both
    prefixes with the Task 4 wording. Step 6: the *Not covered* list gains "tests-sync: the coverage bullet `census-findings.mjs file` wrote, or why the
    plan or coverage file was unusable"; the *Resolved* suffix list gains `tests-sync plan removed`.
  - dimensions.md `## tests`, per the tests-sync spec §7, every change conditioned on `tests.plan` being present (without it the section reads as
    today): census fields gain `tests.plan`, `tests.coverage`; with a plan *What to look for* drops zero-test directories and untested exports, leads
    with assertion-free tests, mirror-case gaps, happy-path-only coverage, runner/config mismatch, and adds **covered but unchecked**; deep sampling
    reads the tests of every `covered` file in scope first; quick sampling takes the highest-churn `covered` files (cap 15) instead of intersecting
    `zeroTestDirs`, `tests.testDirs` fallback kept; never restate a keyed finding (a judgment finding on a `below`/`stale`/`unmeasured` file at a line other than the keyed one's is allowed); a prior of a dropped kind is not confirmed (no line returned).
  - Recompute the dimensions.md sha256 and update the pin.
- [ ] **Step 4: Run** `pnpm run test:skill` — all pass.
- [ ] **Step 5: Commit** `docs(audit): tests auditor reads coverage; SKILL.md names tests-sync findings`.

### Task 7: Reference docs and the full check

**Files:**
- Modify: `docs/subsystems/audit-skill.md` (`:30`, `:34` step table rows; `:119` reconcile; `:140-142` script-filed findings; the census tests fields if
  listed)
- Modify: `docs/overview.md:65-67` (`/audit` now reads the stamp, or a fresh coverage file `/improve` hands it)

- [ ] **Step 1: Edit** both docs to say what is now true (two keyed sources; `tests-sync:` priors route `census` with `dim: tests`; the coverage file
  channel). Cite `skills/` and `docs/` paths only, never `docs/superpowers/`.
- [ ] **Step 2: Run** `/docs-sync` on the branch so the edited docs' provenance stamps are re-baselined; commit what it changes.
- [ ] **Step 3: Run** `pnpm test` — both suites green.
- [ ] **Step 4: Proof on this repo**: `node skills/tests-sync/tools/tests-sync.mjs measure --json /tmp/<scratch>/cov.json`, then
  `node skills/audit/census.mjs . --tests-coverage <that file>` → `tests.plan.source` is `fresh` and `counts` sum to `tests.coverage.length`; and without
  the flag `tests.plan` has no `source`. Paste both `counts` in the PR's `## Verification`.
- [ ] **Step 5: Commit** `docs: audit reads tests-sync coverage`.
