# Health score Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the five-letter grade ladder with a 0–100 health score per dimension and overall (letter A–F read off it), recorded by the skill, regraded
by the board for older records, and shown on Overview, Run and Trends with a per-run +new / −resolved flow.

**Architecture:** The rule lives once in `skills/audit/grade.mjs`. The skill writes scores into `grades.json`, `run.json` and the markdown report. The
board loads `grade.mjs` through the existing skill bridge and regrades, at read time, any record that has no scores; the API serves score, letter,
held-by and a regraded mark, and the client only displays them.

**Tech Stack:** zero-dependency Node ESM (`node --test`) for the skill; NestJS + React/Vite + Jest for the board; TypeScript shared types.

**Spec:** [`docs/superpowers/specs/2026-11-30-health-score-design.md`](../specs/2026-11-30-health-score-design.md). Mocks:
[`docs/design/mockups/`](../../design/mockups/) — read [`00-mock-audit.md`](../../design/mockups/00-mock-audit.md) (rows tagged HS) before any view task;
where it says the spec overrides the mock, the spec wins.

**How to read this plan (user override of the writing-plans template):** it specifies behaviour, signatures, exact expected values and test *cases* —
never literal code. Write the bodies and the test code yourself; if a step looks wrong against the spec or the code, say so and follow the spec. Any
length or size figure here is soft.

## Global Constraints

- `skills/audit/` stays zero-dependency Node ESM (built-ins only); nothing under `skills/` imports app dependencies.
- Run records stay schema 1; the change is additive — every record that validates today still validates.
- The board never writes into an audited repo; regrading happens in memory at read time.
- One rule: the board never re-implements the formula; it calls `grade.mjs` through `server/src/skill/skill.ts`.
- Constants are named exports of `grade.mjs`: Critical weight `10`, Important weight `3`, divisor `10`, cap `15`, band edges A 90 · B 75 · C 60 · D 45 ·
  E 30 · F 0. `DENSITY_THRESHOLDS`, `severityGrade`, `densityGrade` and the bump go.
- Score = `round(1000 / (10 + penalty))`, half rounds up; penalty = `10·C + 3·I + M·10000/loc` (Minor term 0 without a denominator).
- Overall = `min(round(mean of ran scores), lowest + 15)`; `heldBy` only when `lowest + 15 < rounded mean` (strict); tie → first in `DIMENSIONS` order
  (`skills/audit/census.mjs`).
- No up/down colour on a score or grade cell. The only comparison colours: Overview change text (green ↑, red ↓, muted =) and Trends `+N` (Critical
  red) / `−N` (the good-grade green).
- Prose wraps at 160 columns; commit bodies at 72; commit by path (`git add <files>`), never `git add -A`.
- Run `pnpm test` and `pnpm typecheck` green at the end of every task.

## Review Focus

1. **A record with scores and a later rule change** — shown exactly as recorded, never regraded. Test in Task 4 (recorded record keeps a score that
   the current rule would compute differently).
2. **Imported record with `census.loc.source` null** — regrade uses `loc.total`, never crashes when `census.loc` is null (what
   `skills/audit/legacy-chain.mjs:177` writes when the report gave no LOC) or `census` is absent. Tests in Task 4.
3. **Trends range starting mid-history with carried cells** — a carried cell carries the score too, and never reaches outside the range. Test in Task 5.
4. **Overview with a mix of scored and unscored rows** (no run, nothing ran) — worst-first puts null scores last, change text shows `–`. Test in Task 9.
5. **Real records under the new code** — no ixray, lookout or claude-agents-dashboard record fails to load. Task 10.

---

### Task 1: The score rule in `grade.mjs`

**Files:**
- Modify: `skills/audit/grade.mjs` (whole file: header comment, ladder functions, `gradeRun`)
- Test: `skills/audit/test/grade.test.mjs`

**Interfaces:**
- Produces (named exports of `grade.mjs`):
  - `WEIGHT_CRITICAL = 10`, `WEIGHT_IMPORTANT = 3`, `SCORE_DIVISOR = 10`, `CAP_ABOVE_WEAKEST = 15`, `BANDS` — frozen, ordered best first:
    `[["A", 90], ["B", 75], ["C", 60], ["D", 45], ["E", 30], ["F", 0]]`.
  - `dimensionPenalty({ C, I, M, loc }) -> number` — Minor term 0 when `loc` is not a finite number above 0.
  - `scoreOf(penalty) -> integer 0–100`.
  - `letterOf(score) -> "A" | "B" | "C" | "D" | "E" | "F"`.
  - `gradeDimension({ C, I, M, loc }) -> { score, grade, note? }` — `note: "severity only: no denominator"` exactly when there is no denominator.
  - `overallOf(entries: [dim, score][]) -> { overallScore: number | null, overall: letter | null, heldBy?: dim }` — entries already in `DIMENSIONS`
    order; empty → both null, no `heldBy`.
  - `countSeverities(findings, dim)` — unchanged.
  - `gradeRun({ findings, dims, loc }) -> { [dim]: { score, grade, note? }, overall, overallScore, heldBy? }` — orders `dims` by `DIMENSIONS` from
    `census.mjs` before calling `overallOf`; never writes `bump`.

- [ ] **Step 1: Write the failing tests** in `grade.test.mjs` (replace the ladder tests; the three CLI tests at ~83–112 are rewritten on scores —
  with their own `stateWith` defaults (`loc { source: 10000, docs: 2000 }`, dims bugs/docs/tests), one Important in bugs → bugs `{ score: 77, grade: "B" }`,
  docs and tests `{ score: 100, grade: "A" }`, `overall: "A"`, `overallScore: 92`, no `heldBy`, no `bump`; the docs/source test asserts scores
  computed from the two denominators and that they differ; `loc: null` keeps the note):
  - every row of the spec's anchor table, through `gradeDimension` (loc 100,000 unless stated): nothing → 100 A; 10 M → 91 A; 12 M → 89 B; 1 I → 77 B;
    2 I → 63 C; 3 I → 53 D; 1 C → 50 D; 4 I → 45 D; 1 C + 1 I → 43 E; 5 I → 40 E; 2 C → 33 E; 3 C → 25 F; 10 C → 9 F; 89 M at loc 80,000 → 47 D;
    2 C at loc 80,000 → 33 E; 5 M with loc `undefined` → 100 A with the note; 5 M with loc 0 → same.
  - half rounds up: penalty 6 → 1000/16 = 62.5 → 63.
  - `letterOf` band edges: 29 F / 30 E, 44 E / 45 D, 59 D / 60 C, 74 C / 75 B, 89 B / 90 A, 0 F, 100 A.
  - every row of the overall table through `overallOf`: eight dims `100×7, 50` → 65 C held by the 50's dim; ixray 27 Nov
    `[architecture 49, fe-be 91, db 52, runtime 52, tests 52, docs 79, bugs 37, security 99]` → 52 D, `heldBy: "bugs"`; `77, 63` → 70 C no `heldBy`;
    `100, 70` → 85 B no `heldBy` (equal is not capped); single `40` → 40 E; empty → `{ overallScore: null, overall: null }`.
  - tie: two dims at the lowest score, cap applies → `heldBy` is the first in the order given.
  - `gradeRun`: `docs` uses `loc.docs` (e.g. 10 Minors with `loc: { source: 100_000, docs: 10_000 }` → docs 50, a code dim with the same 10 Minors →
    91); a finding with two dimensions counts in each; a `carried-not-run` Critical is not counted; dims passed in a non-`DIMENSIONS` order still tie-break
    by `DIMENSIONS`; result has no `bump` key.
  - the exports `DENSITY_THRESHOLDS`, `severityGrade`, `densityGrade`, `overallGrade` are gone (`import * as g` → `g.severityGrade === undefined`).
- [ ] **Step 2: Run** `node --test skills/audit/test/grade.test.mjs` — expect FAIL (missing exports).
- [ ] **Step 3: Implement** the exports above in `grade.mjs`; rewrite the header comment to describe the score rule and `grades.json` =
  `{ [dim]: { score, grade, note? }, overall, overallScore, heldBy? }`. The CLI `main` is otherwise unchanged.
- [ ] **Step 4: Run** `pnpm run test:skill` — expect PASS. Any other skill test that imported a removed export (`grep -rn "severityGrade\|densityGrade\|DENSITY_THRESHOLDS\|overallGrade" skills`)
  is updated to the new names here.
- [ ] **Step 5: Commit** `feat(skill): grade dimensions with a 0–100 health score`.

### Task 2: Scores in `run.json` and `validateRun`

**Files:**
- Modify: `skills/audit/runjson.mjs` (`validateRun` ~27–47, `buildRun` dimensions ~107–110 and overall ~125)
- Modify: `docs/subsystems/run-json.md` (rows `overall`, `grade`; add `score`, `overall.score`, `overall.heldBy`)
- Test: `skills/audit/test/runjson.test.mjs`

**Interfaces:**
- Consumes: Task 1's `grades.json` shape.
- Produces: `run.dimensions[dim].score` (integer 0–100, present for every ran dimension built from a scored `grades.json`), `run.overall` =
  `{ grade, bump: false, score: integer | null, heldBy?: dim }`.

- [ ] **Step 1: Write the failing tests**:
  - `buildRun` with a scored `grades.json` → `dimensions.bugs.score === 37`, `overall` deep-equals `{ grade: "D", bump: false, score: 52, heldBy: "bugs" }`;
    without a cap → no `heldBy` key; nothing ran → `overall.score === null`.
  - `validateRun` accepts: a record with scores; a record without any score keys (today's fixture); a record whose grades include `E`;
    `overall.score: null`.
  - `validateRun` rejects, one sentence each naming the field: `dimensions.x.score` of `101`, `-1`, `62.5`, `"63"`; `overall.score` of `100.5`;
    `overall.heldBy` that is not a string.
- [ ] **Step 2: Run** `node --test skills/audit/test/runjson.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement** in `runjson.mjs`; `buildRun` copies `score` from `grades[dim]` when it is a number and `overallScore` / `heldBy` into
  `overall`; `bump` is always `false`. Update `docs/subsystems/run-json.md`: `overall` row → `{ grade, bump, score, heldBy? }` (`bump` kept for old records,
  always `false` from now on), `grade` row → `A`–`F` read off `score` (SKILL.md §5), new `score` row.
- [ ] **Step 4: Run** `pnpm run test:skill` — expect PASS.
- [ ] **Step 5: Commit** `feat(skill): record health scores in run.json`.

### Task 3: The report, SKILL.md §5 and PLAN.md

**Files:**
- Modify: `skills/audit/render-report.mjs` (`LADDER` line 14, grade cell ~85, overall sentence ~87–92)
- Modify: `skills/audit/SKILL.md` (§5 Grade ~634–670, §6 report text ~722, and every other mention of the ladder, the bump or "no E")
- Modify: `docs/PLAN.md:220` (the ladder description)
- Test: `skills/audit/test/render-report.test.mjs`, `skills/audit/test/skill-doc.test.mjs`

**Interfaces:**
- Consumes: `run.dimensions[dim].score`, `run.overall.{grade, score, heldBy}`.

- [ ] **Step 1: Write the failing tests**:
  - report card cell for a dimension `{ grade: "B", score: 77 }` reads `B 77`; a dimension without `score` (old record) reads just the letter.
  - not capped: overall line is exactly `**Overall: C 70.**`.
  - capped: exactly `**Overall: D 52.** The average is 64; the overall is held to 15 points above the weakest dimension, bugs (37).` — the average is
    the rounded mean of the ran scores, recomputed from `run.dimensions`.
  - nothing ran: `**Overall: —.**` (as today).
  - the rendered report contains no `bumped`.
  - `skill-doc.test.mjs`: replace the test at line 40 with one asserting §5 states the score formula, the six bands, the overall cap of 15 and
    "never grade by hand", and that SKILL.md no longer contains `there is no E` or `bump`.
- [ ] **Step 2: Run** `node --test skills/audit/test/render-report.test.mjs skills/audit/test/skill-doc.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement**: drop `LADDER` and the bump sentence; rewrite §5 with the rule, the anchor table and the overall table from the spec, and
  "never grade by hand — `grade.mjs` writes `grades.json`"; bring §6 and the rest of SKILL.md in line; rewrite `docs/PLAN.md:220`'s formula line to
  name the score rule and point at the spec.
- [ ] **Step 4: Run** `pnpm run test:skill` — expect PASS.
- [ ] **Step 5: Commit** `feat(skill): print health scores in the report`.

### Task 4: Board regrade through the skill bridge

**Files:**
- Modify: `shared/types.ts` (`Grade`, `DimensionResult`, `Run`, `RunRecord`)
- Modify: `server/src/skill/skill.ts` (load `grade.mjs`; `Skill.grade`)
- Create: `server/src/records/regrade.ts`
- Modify: `server/src/records/reader.ts` (`parse`, after `validateRun`)
- Test: `test/server/regrade.test.ts` (new), `test/server/skill-bridge.test.ts`, `test/server/reader.test.ts`

**Interfaces:**
- Produces:
  - types: `Grade = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'`; `DimensionResult.score?: number | null`; `Run.overall?: { grade: Grade | null; bump: boolean;
    score?: number | null; heldBy?: string }`; `Run.imported?: { from: string; at: string }`; `Run.census.loc` becomes `{ total: number; source: number | null; docs: number | null } | null`; `RunRecord.regraded?: { printed: string | null }`.
  - `Skill.grade: { gradeDimension(c: { C: number; I: number; M: number; loc?: number }): { score: number; grade: string; note?: string };
    overallOf(entries: [string, number][]): { overallScore: number | null; overall: string | null; heldBy?: string } }`.
  - `regrade(run: Run, skill: Pick<Skill, 'grade' | 'DIMENSIONS'>): { run: Run; regraded?: { printed: string | null } }` — pure; never mutates its
    input.
- Consumes: Task 1's `gradeDimension` / `overallOf`.

Behaviour of `regrade` (spec, *What changes on the board*):
- *Recorded* when `overall` has the `score` key (null allowed) **and** every dimension in `dims.run` has the `score` key → returned unchanged, no
  `regraded`.
- Otherwise regraded whole: for each dimension in `dims.run`, in `DIMENSIONS` order — if `dimensions[d]` is missing or any of `C` / `I` / `M` is not a
  number: `score: null, grade: null`, out of the mean and the cap; else `gradeDimension` with the denominator below, keeping `score` and `grade` and
  dropping any `note`. Overall from `overallOf`; `overall` becomes `{ grade, bump: false, score, heldBy? }`. `regraded.printed` = the record's own
  `overall.grade` (null when absent).
- Denominator: `census.loc.source` (`census.loc.docs` for `docs`) when a number above 0; else, only when `run.imported` is present, `census.loc.total`
  when a number above 0; else none.

- [ ] **Step 1: Write the failing tests** in `test/server/regrade.test.ts` (use `test/fixtures.ts` runs; load the real skill with `loadSkill()`):
  - a record with scores is returned as is (same values, no `regraded`), including one whose stored score differs from what the rule would give
    (`bugs` C 1, stored score 60) — stays 60.
  - `overall: { grade: null, bump: false, score: null }` with nothing run → recorded, not regraded.
  - a record with no score keys → regraded: dimension scores from C/I/M, `regraded.printed` = old letter (e.g. `F`), `bump` false.
  - a record with scores on `overall` but one ran dimension missing `score` → regraded whole.
  - a ran dimension with no `dimensions` entry (as in `strippedRun()`) → `score: null, grade: null`, and the overall equals the overall of the other
    dimensions alone.
  - denominators: native record with `loc.source` 100,000 and 10 Minors → 91; `docs` uses `loc.docs`; imported record with `loc.source` null and
    `loc.total` 100,000, 10 Minors → 91; native record with `loc.source` null and `loc.total` 100,000, 10 Minors → 100; imported record with
    `census: { loc: null }` (as `legacy-chain.mjs:177` writes) → Minor term 0, no throw; imported record with no `census` → same.
  - a regraded dimension has no `note` even if the record had one.
  - the input object is not mutated (deep-equal to a copy taken before).
  - `skill-bridge.test.ts`: `loadSkill()` exposes `grade.gradeDimension` and `grade.overallOf`, and `gradeDimension({ C: 1, I: 0, M: 0, loc: 100000 })`
    → `{ score: 50, grade: 'D' }`.
  - `reader.test.ts`: `readRow` on a repo with one scored and one unscored record → the unscored `RunRecord` has `regraded`, its `run.overall.score` is
    a number; the scored one has no `regraded`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/server/regrade.test.ts test/server/skill-bridge.test.ts test/server/reader.test.ts` — expect FAIL.
- [ ] **Step 3: Implement**: load `grade.mjs` in `loadSkill` beside the other three; write `regrade.ts`; in `reader.ts`'s `parse`, regrade after
  `validateRun` succeeds so the memo keeps the regraded record.
- [ ] **Step 4: Update the existing tests the regrade changes.** The shared fixture `baseRun()` (`skills/audit/test/fixture-report/run.json`) has
  no scores, so from now on it is served regraded: fe-be 77 B, runtime 97 A, docs 92 A, security 100 A, overall A 92, `bump: false`. Update
  `test/server/rows.e2e.test.ts` (~36–38, 47, 49, 61, 101: letters from `overall.grade` overrides become the regraded letter — give those records
  `score` keys where the test means a stored letter) and `test/server/reader.test.ts:127-134` (the memo test: change something the regrade keeps,
  e.g. `runId` or a finding count, instead of the overall letter). Then run `pnpm test && pnpm typecheck` — PASS (type fallout in the server here,
  not in the client).
- [ ] **Step 5: Commit** `feat(server): regrade unscored records with the skill's rule`.

### Task 5: API shapes — rows, runs, detail, trends

**Files:**
- Modify: `shared/types.ts` (`LatestSummary`, `RowSummary`, `RunListItem`, `RunDetail`, `TrendColumn`, `TrendsResponse`)
- Modify: `server/src/rows/rows.service.ts` (`summary` ~31–57, `runs` ~74–82, `detail` ~84–96)
- Modify: `server/src/rows/trends.ts` (whole `buildTrends`)
- Test: `test/server/trends.test.ts`, `test/server/rows.e2e.test.ts`

**Interfaces:**
- Consumes: `RunRecord.regraded`, `run.overall.{score, heldBy}`, `run.dimensions[d].score` (Task 4).
- Produces:
  - `OverallView = { grade: string | null; score: number | null; heldBy: string | null; regraded: { printed: string | null } | null }` — replaces
    `{ grade, bump }` in `LatestSummary.overall` and `RunListItem.overall`.
  - `RowSummary.priorScore: number | null` beside `priorGrade`.
  - `RunDetail.regraded: { printed: string | null } | null`.
  - `TrendColumn`: `overall: string | null` stays; add `overallScore: number | null`, `regraded: boolean`, `added: number` (findings with status
    `new`), `resolved: number` (status `resolved`); each `grades[d]` becomes `{ grade, score: number | null, carried }`.
  - `TrendsResponse.newest` is removed.

- [ ] **Step 1: Write the failing tests**:
  - `trends.test.ts`: a carried cell carries the last real `score` with `carried: true`; the carry never reaches a run before the range (range starting
    mid-history: first column's not-run dimension is `{ grade: null, score: null, carried: false }`); columns carry `added` / `resolved` counted from
    each run's own findings (two columns: older 3 new, 2 resolved, 1 refuted → `added 3, resolved 2`; newer 1 new,
    4 resolved → `added 1, resolved 4`); `regraded` true only on a column whose `RunRecord` has
    `regraded`; `overallScore` from the record; the response has no `newest` key (update the empty-range `toEqual` at line ~111).
  - `rows.e2e.test.ts`: a scored, capped record (`overall: { grade: 'D', bump: false, score: 52, heldBy: 'bugs' }`, scores on every ran dimension)
    → `latest.overall` exactly `{ grade: 'D', score: 52, heldBy: 'bugs', regraded: null }`; the unscored `baseRun()` → `{ grade: 'A', score: 92,
    heldBy: null, regraded: { printed: 'B' } }`; with a scored prior run at `{ grade: 'C', score: 65 }` before the `baseRun()` → `priorGrade: 'C',
    priorScore: 65`; `/runs` items carry those `OverallView`s; `/runs/:runId` detail carries `regraded: { printed: 'B' }` for `baseRun()` and `null` for
    the scored one. Update the remaining `bump` expectations (~169, 177) to the new shape.
- [ ] **Step 2: Run** `pnpm run test:app -- test/server` — expect FAIL.
- [ ] **Step 3: Implement**; build `OverallView` in one helper in `rows.service.ts` used by `summary` and `runs`.
- [ ] **Step 4: Keep the client compiling.** Make the smallest client edits the new types force — read `overall.grade` from `OverallView`, stop
  passing `newest` to `OpenBars` and drop its line, drop the bump text — and update the client tests that break only on shape. No visible change beyond
  those removals; the new UI comes in Tasks 7–9. Run `pnpm test && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(server): serve scores, held-by and run flow`.

### Task 6: E chip and one letter-to-class map

**Files:**
- Create: `client/src/lib/grades.ts`
- Modify: `client/src/styles.css:111-115` (add `.gE`)
- Modify: `client/src/components/SideRail.tsx:5`, `client/src/views/Overview/GradeGrid.tsx:7`, `client/src/views/Run/ReportCards.tsx:3`,
  `client/src/views/Trends/GradeMatrix.tsx:4`
- Test: `test/client/grades.test.ts` (new)

**Interfaces:**
- Produces: `gradeClass(grade: string | null | undefined): 'gG' | 'gC' | 'gD' | 'gE' | 'gF' | 'gN'` — A and B → `gG`, C → `gC`, D → `gD`, E → `gE`,
  F → `gF`, anything else → `gN`.

The chip classes live in `client/src/styles.css` (not `shared/theme.css`; the spec and `00-mock-audit.md` were corrected on this branch with the
plan) and use the theme's tokens, so `.gE` goes there, beside `.gD` and `.gF`: background `var(--t-amber)`, colour `var(--red)` (mock: `docs/design/mockups/Trends.dc.html` `.gE`). One definition,
every theme.

- [ ] **Step 1: Write the failing test**: `gradeClass` for each of `A B C D E F`, `null`, `undefined`, `'Z'`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/client/grades.test.ts` — expect FAIL.
- [ ] **Step 3: Implement**; the four components import `gradeClass` and their local `GRADE_CLASS` constants are deleted
  (`grep -rn GRADE_CLASS client/src` → no hits).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(client): E chip and one grade class map`.

### Task 7: Trends view

**Mock:** `docs/design/mockups/Trends.dc.html` (render: `docs/design/mockups/html/Trends.html`). Spec *Trends*.

**Files:**
- Modify: `client/src/views/Trends/GradeMatrix.tsx`, `client/src/views/Trends/OpenBars.tsx`, `client/src/views/Trends/TrendsView.tsx:140`,
  `client/src/views/Trends/Trends.css`
- Test: `test/client/trends-view.test.tsx`

**Interfaces:**
- Consumes: `TrendColumn.{overallScore, regraded, added, resolved, grades[d].score}` (Task 5), `gradeClass` (Task 6).

- [ ] **Step 1: Write the failing tests** (fixture of 5 columns, 3 regraded):
  - each matrix cell shows the letter chip and the score beside it (`C` + `65`); a carried cell keeps the outlined chip and its score has the muted
    class; a cell with no grade shows `–` and no score.
  - the subtitle text is exactly `health score 0–100 · A 90+ · B 75+ · C 60+ · D 45+ · E 30+ · F below 30 · outlined = not run that time, last score carried`.
  - with 3 of 5 columns regraded, the line under the table reads exactly `3 of 5 runs regraded with the current rule · their markdown reports still print the older letter`;
    with 1 → `1 of 5 runs regraded with the current rule · its markdown report still prints the older letter`; with 0 → no such line.
  - under each bar, that column's `+N` and `−N` (e.g. `+16`, `−0`); the `+` element carries the Critical-red class, the `−` the good-grade green.
  - the pane header shows `in range: +28 found · −18 resolved · 10 open now` for the mock's data (found = Σ added, resolved = Σ resolved, open now =
    newest column's C+I+M); a fixture where the three do not reconcile still shows each as computed.
  - the legend's last item is `under each bar: +new −resolved in that run`; the old `+3 new · −2 resolved · 1 refuted` line is gone (replace the test
    at ~132–138).
  - the chart's `aria-label` summary includes each run's `+N new` and `−N resolved`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/client/trends-view.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement** to the mock: matrix grid `130px repeat(n, 116px)`; totals computed on the client from `columns`; `OpenBars` no longer
  takes `newest`. No colour on the score itself.
- [ ] **Step 4: Run** `pnpm run test:app -- test/client && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(client): scores and run flow on Trends`.

### Task 8: Run view

**Mock:** `docs/design/mockups/Run.dc.html` (render: `docs/design/mockups/html/Run.html`). Spec *Run*.

**Files:**
- Modify: `client/src/views/Run/Facts.tsx:21-30`, `client/src/views/Run/ReportCards.tsx`, `client/src/views/Run/Run.css`
- Test: `test/client/run-view.test.tsx` (replace the bump test at ~101–107)

**Interfaces:**
- Consumes: `RunDetail.regraded`, `run.overall.{grade, score, heldBy}`, `run.dimensions[d].score` (Tasks 4–5), `gradeClass` (Task 6).

Overall fact: `Overall <letter> <score>` (`Overall –` when there is no score) beside the big chip; the line under it, first match wins:
1. `regraded — report printed <printed>` when `detail.regraded` and `printed` is not null;
2. `held by <dim> (<that dim's score>)` when `heldBy` is set;
3. nothing.
When line 1 shows and `heldBy` is set, the big chip's `title` is the held-by text.

- [ ] **Step 1: Write the failing tests** — the four states: plain (`Overall B 78`, no second line); capped (`Overall D 52` + `held by bugs (37)`);
  regraded (`regraded — report printed F`); regraded and capped (regraded line, chip `title="held by fe-be (63)"`, no held-by line); plus regraded
  with `printed: null` and capped → shows the held-by line. Dimension card with score → chip, bold `77`, then the name; skipped dimension → dash, no
  score; no element says `one-letter bump applied`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/client/run-view.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement** to the mock.
- [ ] **Step 4: Run** `pnpm run test:app -- test/client && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(client): health score on the Run page`.

### Task 9: Overview and side rail

**Mock:** `docs/design/mockups/Main.dc.html` (render: `docs/design/mockups/html/Main.html`); the side rail is drawn in every board. Spec *Other views*.

**Files:**
- Modify: `client/src/lib/rows.ts` (`worst`, `vsPrior`), `client/src/views/Overview/GradeGrid.tsx`, `client/src/views/Overview/OverviewView.tsx:60-65`
  (legend, subtitle), `client/src/views/Overview/Overview.css` (grid columns)
- Modify: `shared/derive.ts:46-51` (delete `GRADE_ORDER` and `gradeIndex` once unused), `test/server/derive.test.ts:66-71`
- Test: `test/client/sort-rows.test.ts`, `test/client/overview.test.tsx`, `test/client/app-shell.test.tsx` (fixture shape)

**Interfaces:**
- Consumes: `LatestSummary.overall: OverallView`, `RowSummary.priorScore` (Task 5), `gradeClass` (Task 6).

- [ ] **Step 1: Write the failing tests**:
  - `vsPrior`: prior D 52 → now C 65 → `{ text: '↑ D 52 → C 65', dir: 'up' }`; B 76 → C 65 → `↓ B 76 → C 65`, `down`; 82 → 82 → `= B 82`, `eq`;
    prior score null → now D 52 → `↑ – → D 52`; prior D 52 → now null → `↓ D 52 → –`; both null → `= –`; a move inside one letter (D 46 → D 52) → `up`. No prior → `first record`.
  - worst-first: scores 65, 78, 93, null, 52 → 52, 65, 78, 93, null; equal scores tie on open C, then I, then name.
  - Overview row: big chip with its score beside it (`C 65`); the subtitle names `overall health score 0–100` as the mock does; per-dimension chips letter only; legend as the mock draws it (`Main.dc.html:122-126`): five chips — `B` labelled `A 90+ · B 75+`, `C` `60+`, `D` `45+`, `E` `30+`, `F`
    `below 30`; the change text keeps green ↑ / red ↓ / muted = classes.
  - side rail: letter only (no score) — assert in `app-shell.test.tsx`.
  - `derive.test.ts`: the `GRADE_ORDER` / `gradeIndex` assertions are removed with the exports.
- [ ] **Step 2: Run** `pnpm run test:app -- test/client test/server/derive.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** to the mock (grid `minmax(170px,1.4fr) 84px repeat(8,46px) 104px 100px 118px`, `min-width: 944px`).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — all PASS.
- [ ] **Step 5: Commit** `feat(client): health score on Overview`.

### Task 10: Real-data check

No code; evidence for the final report.

- [ ] **Step 1:** Start the API from this worktree on a free port, against the real registry: `pnpm run build:server`, then
  `PORT=4399 node dist/server/src/main.js & echo $! > "$SCRATCH/am-api.pid"` (`$SCRATCH` = your scratchpad directory; record the pid in a file — shell calls do not share variables; kill only it at the end).
- [ ] **Step 2:** `curl -s localhost:4399/api/rows` — every row of ixray, lookout and claude-agents-dashboard has `state: "ok"` and `unreadable: []`.
- [ ] **Step 3:** `curl -s 'localhost:4399/api/rows/<ixray id>/trends?last=all'` — the four imported columns' `overall` / `overallScore` are, oldest
  first, E 42, C 65, E 44, D 52, each with `regraded: true`.
- [ ] **Step 4:** `kill "$(cat "$SCRATCH/am-api.pid")"`. If a value differs, stop and debug (`superpowers:systematic-debugging`) before Task 11; do not change expected values.

### Task 11: `/backlog-review`

- [ ] **Step 1:** Invoke the `backlog-manager:backlog-review` skill on this branch against `main`.
- [ ] **Step 2:** Fix every Critical and Important finding on the branch, each with its own commit; re-run `pnpm test && pnpm typecheck`.

### Task 12: `/ui-verify`

- [ ] **Step 1:** Invoke the `ui-verify` skill with the mocks `docs/design/mockups/Main.dc.html`, `Run.dc.html`, `Trends.dc.html` (renders in
  `docs/design/mockups/html/`) against the live board, with fixture data where the live repos lack a state (capped, regraded and capped, E chip).
- [ ] **Step 2:** Fix its defects on the branch; re-run `pnpm test && pnpm typecheck`; pass its report and the mock paths to the final review.

## After merge (not part of execution)

Push, then `pnpm run plugin:sync`, or `/audit` keeps grading with the old ladder.
