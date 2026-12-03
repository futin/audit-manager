# Repo State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every run.json carries a `state` block (each dimension's latest measurement plus one overall over all of them), and the board reads the
repo's state instead of its newest run, with a new State view as the repo's landing page.

**Architecture:** A pure `skills/audit/state.mjs` (zero-dependency ESM) owns `applyRun`, `stateOf`, `regradeRun` and `validateState`; `runjson.mjs`
writes the block, `render-report.mjs` prints it. The Nest server loads `state.mjs` through the existing skill bridge and derives row, State-view,
run-detail and Trends data from it; the React client adds the State view and updates Overview, Run, Trends, side rail and Settings.

**Tech Stack:** Node ESM + `node --test` (skill), NestJS + Jest (server), React/Vite + Jest/RTL (client), TypeScript `shared/` types.

**Spec:** `docs/superpowers/specs/2026-12-03-repo-state-design.md` — read it whole before Task 1; every **(call)** in it is settled, build it as written.

**How to read this plan (override of the writing-plans template):** tasks specify behaviour, signatures, exact values and exact test cases, never
literal implementation code. Write the bodies yourself; if a stated test value looks wrong against the spec, stop and say so rather than bend the
code to it. Line counts and task sizes here are soft.

## Global Constraints

- `skills/audit/*.mjs` stay zero-dependency Node ESM (built-ins only); nothing under `skills/` imports server, client or shared code.
- Every skill CLI keeps `isMain(import.meta.url)` and `parseCli` from `skills/audit/cli.mjs`.
- `run-schema.mjs` stays a leaf with no imports. `state.mjs` imports only `grade.mjs`, `dimensions.mjs`, `run-schema.mjs`.
- The board's skill import graph (`server/src/skill/skill.ts`) must not reach transcript, ledger, record or census code (`skills/audit/test/module-graph.test.mjs`).
- The board never writes into an audited repo and never runs git.
- run.json stays schema 1; a record without `state` works everywhere.
- Every git call on an audited checkout goes through `git.mjs` `gitSafe`.
- Overall rule: `grade.mjs` `overallOf` — mean rounded, capped at lowest + 15 (`CAP_ABOVE_WEAKEST`); bands A 90, B 75, C 60, D 45, E 30, F below.
- Prose wraps at 160 columns; commit bodies at 72. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Views match `docs/design/mockups/<View>.dc.html` (static render in `docs/design/mockups/html/`), except where `docs/design/mockups/00-mock-audit.md`
  lists an RS or earlier override — the spec wins there.
- Test commands: skill `node --test skills/audit/test/<file>.test.mjs`; app `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm jest <path>`;
  everything `pnpm test`; types `pnpm typecheck`.

## Review Focus

1. A repo whose only records are imports (no `score`, free-text skip reasons) plus one new partial run: imported dimensions keep their regraded
   scores, and no imported skip wipes anything — pinned in Task 2 and Task 3.
2. A record hand-edited or merged from another branch (basis ≠ run ids present): the board folds and still serves the right state, with every
   unmeasured dimension's `changedSince` null — pinned in Task 2 and Task 6.
3. A repo whose records are all unscored or all not-applicable: summary "no dimension scored yet", overall "–", no crash — pinned in Task 6 and Task 8.
4. A scoped registry entry (`name › apps/web`): `changedSince` paths re-based by `--relative`, and the copy-command chip carries the scope if the
   skill's grammar needs it — pinned in Task 3 and Task 8.
5. Two records with the same `runId`: the file name sorting last wins on both sides — pinned in Task 2.

---

### Task 1: state.mjs core — applyRun, regradeRun, NOT_REQUESTED, validateState

**Files:**
- Create: `skills/audit/state.mjs`
- Modify: `skills/audit/run-schema.mjs` (export `NOT_REQUESTED`)
- Test: `skills/audit/test/state.test.mjs` (create; copy fixture style from `grade.test.mjs`)

**Interfaces:**
- Produces:
  - `NOT_REQUESTED = "not requested"` and `isNotRequested(reason: string): boolean` (trim + case-insensitive) from `run-schema.mjs`.
  - `regradeRun(run) -> { run, regraded?: { printed: string | null } }` — the logic of today's `server/src/records/regrade.ts` `regrade()` moved
    verbatim in behaviour (record with `overall.score` and a `score` key on every ran dimension returned as is; otherwise every ran dimension with
    whole-number C/I/M scored by `gradeDimension` with the same denominator rule; `note` dropped; overall from `overallOf`). Pure.
  - `applyRun(previous: State | null, run) -> State` — pure; rules 1–6 of spec §How a run updates the state.
  - `validateState(run) -> string[]` — [] when `run.state` is absent or valid.
  - `State = { basis: string[], overall: { grade: string|null, score: number|null, heldBy: string|null }, dims: { [dim]: Entry } }`;
    `Entry = { status:"measured", depth:"audit", score, grade, C, I, M, runId, commit, tier, inScope, readShare, changedSince }`
    `| { status:"not-applicable", reason, runId }`. `applyRun` sets `changedSince` to 0 for dimensions this run measured and leaves the previous
    entry's value for the rest (Task 3 overwrites them).

- [ ] **Step 1: Write the failing tests** in `state.test.mjs`:
  - `regradeRun` returns a scored record unchanged (same object identity not required, deep-equal, no `regraded`).
  - `regradeRun` on a record with `dimensions.docs = { grade:"B", C:0, I:0, M:2 }` and `census.loc = { total: 1000, source: 800, docs: 200 }` gives docs
    the same score `gradeDimension({C:0,I:0,M:2,loc:200})` gives, and `regraded.printed` = the record's `overall.grade`.
  - `regradeRun` on an imported record (`imported: { from:"x", at:"…" }`) with `loc = { total: 500 }` uses 500 as the denominator.
  - `applyRun(null, run)` where run measured architecture 80 (B), fe-be 71 (C), runtime 97, tests 84, docs 92, bugs 83, security 100 and skipped
    `{ dim:"db", reason:"no datastore in scope" }` → `overall` `{ grade:"B", score:86, heldBy:"fe-be" }`, `dims.db` `{ status:"not-applicable",
    reason:"no datastore in scope", runId }`, `basis` `[runId]`, every measured `changedSince` 0.
  - A second run measuring only docs 95: docs replaced (runId = second), architecture entry deep-equal to the first run's, `basis` both ids in order.
  - A run where tests is in `dims.run` with `grade: null`, no `score` key → previous tests entry untouched.
  - A run skipping tests with reason `"Not requested "` → tests untouched; with reason `"no test files"` → tests becomes not-applicable even though
    it was measured before.
  - An imported run (has `imported` block) skipping security with `"no auth surface"` → security untouched.
  - A run whose `dims.run` includes `"perf"` (not in `DIMENSIONS`) → no `perf` key in `dims`.
  - `measured` entry copies `inScope`/`readShare` from `buckets`; a run with `buckets: null` gives both null.
  - A run measuring nothing scorable: `overall` `{ grade:null, score:null, heldBy:null }`.
  - One measured dimension (score 70): `overall` `{ grade:"C", score:70, heldBy:null }`.
  - `validateState`: absent block → []; valid block → []; unknown dim key, `basis` not ending in `run.runId`, measured entry missing `score`,
    unknown `status` → each a non-empty error list.

- [ ] **Step 2: Run** `node --test skills/audit/test/state.test.mjs` — FAIL (module missing).
- [ ] **Step 3: Implement** `state.mjs` and the `run-schema.mjs` export. Import graph: `grade.mjs`, `dimensions.mjs`, `run-schema.mjs` only.
- [ ] **Step 4: Run** the test file and `node --test skills/audit/test/run-schema.test.mjs skills/audit/test/module-graph.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(audit): state.mjs applyRun, regradeRun, validateState`.

### Task 2: stateOf — newest block or fold, duplicates, state after k

**Files:**
- Modify: `skills/audit/state.mjs`
- Test: `skills/audit/test/state.test.mjs`

**Interfaces:**
- Consumes: Task 1's `applyRun`, `regradeRun`.
- Produces: `stateOf(records: Array<{ file: string, run }>) -> State | null` (null for an empty list); `stateAfter(records, runId) -> State | null`
  = `stateOf` of the records up to and including `runId` in run-id order. Records are given with their file name so duplicates can be resolved.

- [ ] **Step 1: Write the failing tests**:
  - Empty list → null.
  - Three records whose newest `state.basis` equals all three run ids → returns that block (prove it by giving the block a marker value a fold would
    not produce, e.g. `changedSince: 7` on one dimension).
  - Same three, middle record deleted (basis has an id not present) → fold result; every dimension the newest did not measure has `changedSince` null.
  - Unordered input → same as ordered (sort by `runId`).
  - Two records with the same `runId`, files `2026-12-01-audit.json` and `2026-12-01-audit-2.json` → the `-2` one's scores are used.
  - Invariant: for a generated chain of 4 runs (each block written as `applyRun(stateOf(prev), regradeRun(run).run)`), `stateOf(all)` deep-equals
    the fold of all with `changedSince` stripped from both.
  - Imports + one new run: two unscored imported records measuring architecture and tests (C/I/M only) and one new record measuring docs → state has
    architecture, tests and docs, all measured.
  - `stateAfter(records, secondId)` on three records equals `stateOf(first two)`.

- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(audit): stateOf folds or reuses the newest block`.

### Task 3: runjson.mjs writes the block

**Files:**
- Modify: `skills/audit/runjson.mjs` (`buildRun` and `main`)
- Test: `skills/audit/test/runjson.test.mjs`

**Interfaces:**
- Consumes: `stateOf`, `applyRun`, `regradeRun`, `validateState` (Task 1–2); `isNotRequested`, `NOT_REQUESTED`; `gitSafe` from `git.mjs`;
  `parseReportName` from `report-name.mjs`; `validateRun`.
- Produces: records with `state`; exported `siblingRecords(outPath) -> Array<{ file, run }>` and
  `changedSinceOf(repoRoot, entryCommit, runCommit, files: string[] | null) -> number | null`.

Behaviour:
- `buildRun` normalises `dims.skipped`: a reason passing `isNotRequested` is written as `NOT_REQUESTED`; every `DIMENSIONS` member in neither
  `scope.dims` nor `extras.skippedDims` is added with `NOT_REQUESTED`; order stays dimension order.
- `siblingRecords(out)`: files in `dirname(out)` that `parseReportName` accepts with `ext === "json"`, are regular files (`lstat`), parse as JSON,
  have `schema === 1`, and pass `validateRun` and `validateState`; the `out` path itself is excluded.
- `main` sets `run.state = applyRun(stateOf(siblings), regradeRun(run).run)` with `basis` ending in this run's id, then for each measured entry whose
  `runId` is not this run's sets `changedSince = changedSinceOf(repoRoot, entry.commit, run.commit, census.scope?.[dim]?.files ?? null)`, then
  validates with `validateRun` + `validateState` before writing (existing "not written" path on failure).
- `changedSinceOf`: null when no git, either commit null, `files` null, or `gitSafe(["diff","--name-only","--relative",a,b])` fails; else the count
  of listed paths that are in `files`. `runjson.mjs` has no repo root today: use the audited folder, `path.dirname(path.dirname(out))` (the
  folder holding `audits/`), as `gitSafe`'s directory; `--relative` then re-bases paths to it, matching census paths for a scoped entry.

- [ ] **Step 1: Write the failing tests** (fixture repos via `helpers.mjs`):
  - First run in an empty `audits/`: `state.basis` `[runId]`, measured dims have `changedSince` 0.
  - Second run measuring docs only, one sibling record measuring architecture at commit A; the fixture commits a change to one architecture-scope
    file and one out-of-scope file before commit B → architecture `changedSince` 1.
  - Same with the entry commit unknown to git → `changedSince` null.
  - `census.scope` missing for architecture → null.
  - A sibling named `notes.json`, a symlinked record, a `schema: 2` record and a record with a broken `state` → all ignored (basis excludes them).
  - `skippedDims: { db: "Not requested" }` and no mention of security → `dims.skipped` has db and security, both `"not requested"`.
  - A run with a ran dimension lacking `score` but with C/I/M → its state entry is scored (same score `regradeRun` gives).
  - The written record passes `validateState`; a retry writing the same `--out` path does not include its earlier self in `basis`.

- [ ] **Step 2: Run** `node --test skills/audit/test/runjson.test.mjs` — FAIL. **Step 3: Implement.** **Step 4: Run** it plus
  `git-hardening.test.mjs` and `module-graph.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(audit): runjson writes the state block`.

### Task 4: render-report "State after this run" + SKILL.md sentence

**Files:**
- Modify: `skills/audit/render-report.mjs`, `skills/audit/SKILL.md` (one sentence near its description of the overall, pointing at the state)
- Test: `skills/audit/test/render-report.test.mjs`, `skills/audit/test/skill-doc.test.mjs` if it pins the changed paragraph

Exact copy is in spec §The skill (the fenced block and the two lines under it): copy it from there. Date = `runId` digits `YYYY-MM-DD`; null tier
`—`; not-applicable row `| db | — | — | not applicable: <reason> | — |`; dimensions in skill order; absent dimensions no row; "built from N runs"
uses `basis.length` ("1 run" singular). No block → no section. All applicable measured by this run → the one line instead of the table.

- [ ] **Step 1: Write the failing tests**: capped (spec worked example: line `**Overall: B 86**, capped by fe-be (71 + 15) · average 87 · built from 4 runs.`),
  not capped (`… · average of 7 dimensions · built from 4 runs.`), one dimension (`average of 1 dimension`), none scored (`**Overall: —**` … `no dimension scored yet`),
  one not-applicable row, the one-line all-measured form, and a record with no block (output byte-equal to today's).
- [ ] **Step 2–4:** run `node --test skills/audit/test/render-report.test.mjs` FAIL → implement → PASS.
- [ ] **Step 5: Commit** `feat(audit): report prints the state after the run`.

### Task 5: Server bridge — skill.ts, regrade, reader

**Files:**
- Modify: `server/src/skill/skill.ts` (load `state.mjs`; `Skill` gains `state: { applyRun; stateOf; stateAfter; regradeRun; validateState }`),
  `server/src/records/regrade.ts` (becomes a call to `skill.state.regradeRun`), `server/src/records/reader.ts` (also rejects a record failing
  `validateState`, same unreadable path as `validateRun`), `shared/types.ts` (`Run.state?: RepoState`, `RepoState`, `StateEntry`), and
  `skills/audit/test/module-graph.test.mjs` if it lists the bridge's modules.
- Test: `test/server/regrade.test.ts`, `test/server/reader.test.ts`, `test/server/skill-bridge.test.ts`

**Interfaces:**
- Produces (shared/types.ts): `StateEntry` and `RepoState` mirroring Task 1's `Entry`/`State` (`depth: 'audit' | 'check'`).

- [ ] **Step 1: Tests**: existing `regrade.test.ts` cases pass unchanged against the new wrapper; reader marks a record with `state.basis` not ending
  in its `runId` unreadable with a cause naming `state`; skill-bridge exposes `state.stateOf`; module-graph still finds no transcript/ledger/record/census reach.
- [ ] **Step 2–4:** run the three Jest files and `node --test skills/audit/test/module-graph.test.mjs` FAIL → implement → PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `refactor(board): regrade and state through the skill bridge`.

### Task 6: Server rows — RowSummary state, GET rows/:id/state, RunDetail.stateAfter

**Files:**
- Modify: `shared/types.ts`, `server/src/rows/rows.service.ts`, `server/src/rows/rows.controller.ts`, `client/src/lib/rows.ts` (`vsPrior`,
  `sortRows` read the new fields — keep the client compiling)
- Test: `test/server/rows.e2e.test.ts`, `test/server/derive.test.ts` if helpers land in `shared/derive.ts`

**Interfaces:**
- Produces (shared/types.ts):
  - `DimCell = { status: 'measured'; grade: string; score: number; runDay: string; depth: 'audit' | 'check'; changedSince: number | null }
    | { status: 'not-applicable'; reason: string }`.
  - `StateSummary = { overall: { grade: string | null; score: number | null; heldBy: string | null }; dims: Record<string, DimCell | null>;
    lastMeasured: { runDay: string; modeLabel: string; dims: string[] | null }; delta: number | null }` — `dims` has every `DIMENSIONS` key (null =
    never requested); `lastMeasured.dims` null when the newest record measured every applicable dimension; `delta` null with one record.
  - `RowSummary` gains `repoState: StateSummary | null` and loses `priorGrade` / `priorScore`. `latest` stays (it names the newest run for links).
  - `StateView = { rowState: RowState; state: null | { overall: { grade; score; heldBy; mean: number | null }; basis: { size: number; first: string;
    last: string }; newest: StateSummary['lastMeasured']; open: Counts; dims: Record<string, (DimCell & { runId: string; tier: string | null;
    inScope: number | null; readShare: number | null; open: Counts }) | (DimCell & { status: 'not-applicable' }) | null>;
    measurements: { runDay: string; runId: string; modeLabel: string; dims: string[]; inputTokens: number | null;
    overall: { grade: string | null; score: number | null }; delta: number | null }[] } }`.
  - `RunDetail.stateAfter: { grade: string | null; score: number | null } | null`.
- Behaviour: `runDay` of an entry = the record with that `runId`'s `runDay`, else `runId` digits as `YYYY-MM-DD`. `modeLabel` = `tierMode(modeOf(run, DIMENSIONS))`.
  `mean` = rounded mean of measured scores. Per-card `open` counts the newest record's open findings whose `dimensions` include the card's dimension
  (a two-dimension finding counts on both); `open` on the view = `openCounts` of the newest record. `inputTokens` = `cost.auditors.inputTotal +
  cost.skeptics.inputTotal`, null when `cost` is null. `delta` per measurement = its state-after overall minus the previous record's (null for the oldest
  shown when it is the repo's first). Measurements = newest five records, newest first. `stateAfter` null when that run measured every applicable
  dimension of its state-after. Controller route `GET /api/rows/:id/state`; unknown id → existing NotFound behaviour; `no-run-record` /
  `folder-not-found` rows → `{ rowState, state: null }`.

- [ ] **Step 1: Write the failing e2e tests** (fixtures in `test/fixtures.ts`): the spec worked example served as overall `{ B, 86, fe-be }`, mean 87;
  a repo with a newest docs-only record → `lastMeasured.dims` `["docs"]`, `delta` = state overall minus previous state overall; one-record repo →
  `delta` null; a two-dimension finding counted on both cards while `open` counts it once; imported record cost → `inputTokens` null; six records →
  five measurements, newest first; `no-run-record` row → `{ rowState: 'no-run-record', state: null }`; run detail of a partial run → `stateAfter`
  `{ grade, score }`, of a run measuring every applicable dimension → null; a hand-broken basis record fixture → served from the fold, unmeasured
  `changedSince` null; an all-unscored repo → overall grades null, `mean` null.
- [ ] **Step 2–4:** run `pnpm jest test/server/rows.e2e.test.ts` FAIL → implement → PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(board): rows and the State endpoint read the repo state`.

### Task 7: Trends from the state

**Files:**
- Modify: `server/src/rows/trends.ts`, `shared/types.ts` (`TrendColumn.grades` value gains `notApplicable?: { reason: string }`; `overall` /
  `overallScore` become the state's after that run)
- Test: `test/server/trends.test.ts`

- [ ] **Step 1: Tests**: a range showing only the newest two of four runs → a dimension last measured in run 1 shows its score in both columns,
  `carried: true` (reverses today's in-range-only carry); a not-applicable dimension → `{ grade: null, score: null, carried: false, notApplicable:
  { reason } }`; each column's `overall`/`overallScore` equal `stateAfter` of that run; existing aging and `+new / −resolved` tests unchanged.
- [ ] **Step 2–4:** FAIL → implement → PASS. Update `docs/subsystems/board.md`'s carry sentence in Task 10, not here.
- [ ] **Step 5: Commit** `feat(board): trends read the state after each run`.

### Task 8: Client — route and State view

Mock: `docs/design/mockups/State.dc.html` (render `docs/design/mockups/html/State.html`); RS rows in `00-mock-audit.md`.

**Files:**
- Modify: `client/src/lib/route.ts` (`Route` gains `{ view: 'state'; rowId }`; `#/r/<row>` parses to it; `#/r/<row>/run` with no run id opens the
  newest run), `client/src/lib/api.ts` (`getState(id): Promise<StateView>`), `client/src/App.tsx`, `client/src/views/Run/RepoHeader.tsx` (State /
  Run / Trends tabs)
- Create: `client/src/views/State/StateView.tsx`, `StateSummary.tsx`, `DimensionCard.tsx`, `Measurements.tsx`, `State.css`
- Test: `test/client/route.test.ts`, `test/client/state-view.test.tsx` (create), `test/client/app-shell.test.tsx`

Behaviour and exact copy (spec §Client): summary "capped by fe-be (71 + 15) · average 87"; "average of N dimensions" / "average of 1 dimension";
"no dimension scored yet" with overall "–"; cards in skill order; age tile "21 days" / "today" over "since measured"; files tile "34 of 212" over
"files changed" ("–" when null; no "of N" when `inScope` null); Ledger "88% read" or "no coverage ledger"; Open chips `0 C`, `0 I`, `3 M` linking to
`#/r/<row>/run/<newest runId>`; flag "stale · N d" (amber ring + amber age tile) when age > Stale after, else "caps overall at N" on `heldBy`, never
both; not-applicable = dashed crossed slot, "not measured" + reason, no command; never requested = dashed slot, no cross, "not measured yet", command
chip; command chip copies `/audit <dim>` (scoped entry: read SKILL.md's invocation grammar; add the scope only if it needs one); Measurements newest
five, rows link to their Run page, "All runs ›" to Trends; row states without a state show the Run view's existing empty state.

- [ ] **Step 1: Tests**: route `#/r/x` → `{ view:'state', rowId:'x' }` and `routeHref` round-trips; State view with the worked-example fixture shows
  each string above; a stale fixture (age 21, Stale after 14) shows "stale · 21 d" and not "caps overall"; a null `changedSince` shows "–"; a
  never-requested dim shows "not measured yet" and a copy chip; copy chip calls `navigator.clipboard.writeText('/audit tests')`; `no-run-record` shows
  the empty state.
- [ ] **Step 2–4:** FAIL → implement → PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(board): State view`.

### Task 9: Client — Overview, Run line, Trends legend, side rail, Settings hint

Mocks: `docs/design/mockups/Main.dc.html`, `Run.dc.html`, `Trends.dc.html`, `Settings.dc.html` (renders under `html/`); RS rows in `00-mock-audit.md`.

**Files:**
- Modify: `client/src/views/Overview/GradeGrid.tsx`, `Kpis.tsx`, `OverviewView.tsx`, `client/src/lib/rows.ts`, `client/src/lib/dates.ts` (stale per
  dimension), `client/src/views/Run/Facts.tsx`, `client/src/views/Trends/GradeMatrix.tsx`, `TrendsView.tsx`, `client/src/components/SideRail.tsx`,
  `client/src/views/Settings/BoardPane.tsx`
- Test: `test/client/overview.test.tsx`, `sort-rows.test.ts`, `dates.test.ts`, `run-view.test.tsx`, `trends-view.test.tsx`, `settings-view.test.tsx`, `app-shell.test.tsx`

Behaviour: Overview cells from `repoState.dims` with amber ring when older than Stale after, hover "date, depth, files changed since"; row pill
"N stale" / "all stale" (replaces the single "stale"); "Last measured" column `3 Dec / audit · docs` form (dims only when `lastMeasured.dims`
non-null); "vs prior state" from `delta` (nothing when null); KPI "Stale dimensions" across all repos; `worst` sort by state overall; rows link to
`#/r/<row>`. Run: line "state after this run: B 86" under the overall fact when `stateAfter` non-null, linking to State. Trends: overall row is the
state's, legend says so; not-applicable cell = empty cell with the reason as `title`. Side rail chip = `repoState.overall.grade`. Settings hint
"a dimension measured longer ago gets the stale tag" keeping the `stale` pill.

- [ ] **Step 1: Tests** for each string and rule above (one stale of eight → "1 stale"; all eight → "all stale"; one-record row → no vs-prior arrow;
  `worst` puts state overall 60 above 86 regardless of newest run's overall).
- [ ] **Step 2–4:** FAIL → implement → PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(board): overview, run, trends and settings read the state`.

### Task 10: Docs

**Files:** `docs/subsystems/run-json.md` (state block, `NOT_REQUESTED`, normalised skips), `docs/subsystems/audit-skill.md` (pipeline table +
`state.mjs`), `docs/subsystems/board.md` (state on rows, `GET rows/:id/state`, State view, Trends carry reversal, `stateAfter`), `docs/overview.md` if
its doc map or flow names the run as the picture.

- [ ] **Step 1:** Edit the docs (160-column prose). Code and docs cite `docs/subsystems/`, never `docs/superpowers/`.
- [ ] **Step 2:** Run `/docs-sync` (or `node skills/docs-sync/tools/provenance.mjs` per `docs/.docs-sync.yml`) to re-baseline; `node --test
  skills/audit/test/contract-docs.test.mjs` PASS.
- [ ] **Step 3: Commit** `docs: describe the repo state`.

### Task 11: /ui-verify

- [ ] **Step 1:** Run `/ui-verify` against `docs/design/mockups/State.dc.html`, `Main.dc.html`, `Run.dc.html`, `Trends.dc.html`, `Settings.dc.html`
  with fixture data covering: the worked example, a stale dimension, a not-applicable and a never-requested dimension, an imported-only repo, and
  overflow numbers (score 100, "212 of 212", "999.9M input").
- [ ] **Step 2:** Fix its defects on the branch; re-run until clean; commit `fix(board): ui-verify defects` if any.

### Task 12: Full suite and tests-sync stamp

- [ ] **Step 1:** `pnpm test` and `pnpm typecheck` — PASS.
- [ ] **Step 2:** Take `main` (`git fetch origin && git merge origin/main`), re-run `pnpm test`.
- [ ] **Step 3:** `node skills/tests-sync/tools/tests-sync.mjs measure --stamp`; commit `.tests-sync/snapshot.json` as its own last commit
  `chore: stamp tests-sync`.
