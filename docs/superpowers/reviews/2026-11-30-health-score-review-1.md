## Verdict: APPROVE WITH FIXES

Reviewed: `docs/superpowers/plans/2026-11-30-health-score.md` (commit 4312efd) against `docs/superpowers/specs/2026-11-30-health-score-design.md`, the
code on the branch, `CLAUDE.md` and `.claude/rules/design.md`. "Plan:N" is a line of the plan; "Spec:N" a line of the spec.

## What this proposes

The plan replaces the five-letter ladder in `skills/audit/grade.mjs` with a 0–100 score per dimension (`round(1000 / (10 + penalty))`) and an overall
that is the rounded mean of the ran dimensions, held to 15 points above the weakest one; the letter A–F is read off the score. The skill writes the
scores into `grades.json`, `run.json` and the markdown report (Tasks 1–3). The board loads `grade.mjs` through the skill bridge and, at read time,
regrades any record that has no score keys, marking it `regraded` with the letter the record stored (Task 4); the API then serves score, held-by and
per-run new / resolved counts (Task 5), and Trends, Run and Overview show them (Tasks 6–9). Tasks 10–12 check real records, run a backlog review and
verify the UI against the mocks.

## How the existing system works, per this document

Today `grade.mjs` exports `severityGrade`, `densityGrade`, `DENSITY_THRESHOLDS` and an overall with a one-letter bump; `runjson.mjs` copies `grade`,
`note`, `overall` and `bump` into the record, and `render-report.mjs` prints the letter and a bump sentence from its own `LADDER`. The board reads
each repo's `audits/*.json` through `server/src/records/reader.ts`, validates with the skill's `validateRun` via `server/src/skill/skill.ts` (which
loads `runjson.mjs`, `census.mjs` and `register.mjs`), and serves letters and `bump` from `rows.service.ts` and `trends.ts`. The client keeps four
copies of a letter-to-class map, sorts Overview by `gradeIndex`, and Trends shows only the newest run's new / resolved / refuted line. I checked each
of these against the code; the descriptions hold except where a finding below says otherwise.

## Checklist summary

1. Coverage — every spec section and spec test case maps to a task. Gaps are in test fixtures, not in tasks (I-3, I-5).
2. Values — anchor and overall tables match the spec (recomputed: 511 / 8 = 63.875 → 64, cap 52; 750 / 8 → 94, cap 65). One wrong value (I-1).
   Mock strings checked: Trends subtitle and regraded line (`Trends.dc.html:103,113`), `+28 / −18 / 10` (`Trends.dc.html:185-187`), Overview grid
   (`Main.dc.html:49`), Run `held by fe-be (63)` (`Run.dc.html:102`).
3. Reality — every Modify path and cited line exists (`render-report.mjs:14,85,87-92`; `runjson.mjs:27-47,107-110,125`; `SKILL.md:634-670,722`;
   `docs/PLAN.md:220`; `styles.css:111-115`; the four `GRADE_CLASS` lines; `Facts.tsx:21-30`; `TrendsView.tsx:140`; `derive.ts:46-51`;
   `derive.test.ts:66-71`; `skill-doc.test.mjs:40`). Create paths (`server/src/records/regrade.ts`, `client/src/lib/grades.ts`,
   `test/server/regrade.test.ts`, `test/client/grades.test.ts`) do not exist. `main.ts:8` reads `PORT`, so Task 10's command works. One false
   statement about the test file (I-2).
4. Interfaces — names and types line up across tasks (`gradeDimension`, `overallOf`, `overallScore`, `heldBy`, `regraded.printed`, `OverallView`,
   `gradeClass`).
5. Order — no task consumes a later one, but Task 4 breaks tests the plan assigns to Task 5 (I-4).
6. Tests — see I-3, I-5, I-6. Review Focus items 1, 3, 4, 5 have tests; item 2's test does not use the real shape (I-3).
7. Own conventions — "exact expected values" is not met in Task 5's e2e cases (I-6); "green at the end of every task" is not met by Task 4 (I-4).

## Critical

None.

## Important

**I-1. Plan:81-82 — wrong expected value.** `gradeRun` with `loc: { source: 1_000_000, docs: 100_000 }` and 10 Minors in a code dimension: the Minor
term is `10 × 10000 / 1,000,000 = 0.1`, so the score is `1000 / 10.1 = 99.01 → 99`, not 100. (docs → 91 is right.) Fix: expect 99, or pick values
that give the intended number.

**I-2. Plan:71 — "keep the `countSeverities` ones" names tests that do not exist.** `skills/audit/test/grade.test.mjs:9` imports no
`countSeverities`. What the file has is three CLI tests (`grade.test.mjs:83-112`) that assert ladder letters, `bump: true` and `densityGrade(...)`;
they all break in Task 1 and the plan gives no expected values for them, nor any test that the CLI writes the new `grades.json`. Fix: say the three
CLI tests are rewritten and give their values (e.g. line 85's case becomes `bugs { score: 77, grade: "B" }`, `docs` and `tests` `{ 100, "A" }`,
`overall: "A"`, `overallScore: 92`, no `heldBy`, no `bump`).

**I-3. Plan:43-44 and Plan:183-184 — the "no crash" test does not use the shape imported records have.** `legacy-chain.mjs:177` always writes
`census: { files, loc: census.loc ?? null, ... }`, and `docs/run-json.md:40` says `census.loc` is null when the report gave no LOC total. So the real
risk is `census.loc === null`, not a missing `census`. An implementation reading `run.census?.loc.total` passes the plan's test and throws on real
data. Fix: add "imported record with `census.loc: null` → Minor term 0, no throw" (keep the missing-`census` case too).

**I-4. Plan:194 (with Plan:152 and Plan:223) — Task 4 cannot end green.** Once `reader.ts` regrades unscored records, the shared fixture
(`skills/audit/test/fixture-report/run.json:41-44,84-152`, no scores) comes out fe-be 77 B, runtime 97 A, docs 92 A, security 100 A, overall 92 A,
`bump: false`. That breaks `test/server/rows.e2e.test.ts:36-38` (B and D overrides both become A), `:47`, `:49`, `:61` (`priorGrade: 'D'`), `:101`,
and `test/server/reader.test.ts:127-134` (the memo test tells its two writes apart by `overall.grade` B vs D; both become A). `rows.e2e.test.ts` is
listed only under Task 5, whose list (Plan:223) names lines 49, 101, 169, 177 and misses 36, 47 and 61. Fix: move these edits into Task 4, list the
lines, and give the regraded values; for the memo test, change a count or a stored score instead of the letter.

**I-5. Plan:219 — the per-run `added` / `resolved` test uses one fixture.** `trends.ts:34-40` today counts the newest run only. A test with a single
column, or with every column built from `baseRun()` (3 new, 2 resolved), passes when the implementation copies the newest run's counts onto every
column. Fix: two columns with different counts (e.g. 3 / 2 and 1 / 4) and assert each.

**I-6. Plan:221-222 — e2e cases give no values and cannot tell fields apart.** `{ grade, score, heldBy: null, regraded: null }` has placeholders;
`heldBy` is only ever asserted as null, so a server that never copies it passes; and `priorScore` is compared on two runs that both derive from
`baseRun()` and both regrade to 92, so returning the latest score as `priorScore` passes. Fix: one scored record with `heldBy` set (e.g.
`{ grade: 'D', score: 52, heldBy: 'bugs' }`), and a prior run whose score differs from the latest.

**I-7. Plan:244-246 — the E chip location contradicts the spec, and the plan's own rule says the spec wins.** Spec:203 and
`docs/design/mockups/00-mock-audit.md:31` say the E colour is defined in `shared/theme.css`; the plan puts `.gE` in `client/src/styles.css`. The
plan's reason is true (`client/src/styles.css:111-115` holds `.gG` … `.gN`), but Plan:20 tells the implementer to follow the spec when a step
disagrees with it, so the two instructions conflict. Fix: correct Spec:203 and the mock-audit row in this branch, or mark Plan:244 as an approved
exception to Plan:20.

## Minor

- Plan:84 — the "exports are gone" test lists `DENSITY_THRESHOLDS`, `severityGrade`, `densityGrade` but not `overallGrade` (`grade.mjs:52`), which
  the grep at Plan:88 treats as removed.
- Plan:68 — `gradeRun` "orders `dims` by `DIMENSIONS`" does not say where a dimension outside `DIMENSIONS` goes; `runjson.mjs:68` appends them.
- Plan:109 — no reject case for `overall.score` out of range (only `100.5`), and none for `dimensions.x.score: null` (Spec:145-146 allows null on
  `overall` only).
- Plan:130-135 — the overall line for a record without `overall.score` is not stated (presumably `**Overall: F.**`); the existing bump assertion at
  `render-report.test.mjs:116` has to be replaced and is not named.
- Plan:156 — `Run.census.loc` stays typed `{ total: number; source: number; docs: number }` (`shared/types.ts:64`) although regrade must handle a
  null `loc` and a null `source`.
- Plan:182 — "`docs` uses `loc.docs`" has no values; give `source` and `docs` different numbers.
- Plan:278 — "`+N new` and `−N resolved`" in the `aria-label`; the mock writes `16 new, 0 resolved` without signs (`Trends.dc.html:119`).
- Plan:282 and Plan:308 — "PASS for Trends files" / "for Run files" is weaker than Plan:37 (`pnpm test` and `pnpm typecheck` green after every task).
- Plan:325-326 — `vsPrior` has no case for a scored prior and a null latest (`↓ D 52 → –`).
- Plan:328 — the legend string differs from the mock, which prints `A 90+ · B 75+`, then `60+`, `45+`, `30+`, `below 30` beside lettered chips
  (`Main.dc.html:123-127`); say which one the test asserts.
- Plan:342 — `MYPID=$!` does not survive between separate shell calls; record the pid in the same command that kills it, or write it to a file.

## Rulings

| id | outcome | evidence |
|---|---|---|
| 1-1 | FIX | 1000/10.1 = 99.0; fixture changed to `loc { source: 100_000, docs: 10_000 }` → docs 50, code 91 |
| 1-2 | FIX | `grade.test.mjs:83-112` CLI tests assert ladder letters; plan now gives their score values (bugs 77 B, overall A 92) |
| 1-3 | FIX | `legacy-chain.mjs:177` writes `census.loc: null`; test added beside the missing-census case, Review Focus 2 reworded |
| 1-4 | FIX | recomputed `fixture-report/run.json` under the rule: fe-be 77, runtime 97, docs 92, security 100, overall A 92; test updates moved into Task 4 Step 4 |
| 1-5 | FIX | two columns with different new/resolved counts |
| 1-6 | FIX | exact `OverallView` values, a capped scored record, prior score 65 vs latest 92 |
| 1-7 | FIX | chip classes are in `client/src/styles.css:111-115`; spec line and `00-mock-audit.md` row corrected on this branch |
| Minor 84 | FIX | `overallGrade` added to the removed-exports test |
| Minor 156 | FIX | `Run.census.loc` typed nullable |
| Minor 282/308 | FIX | Tasks 7–8 end with full `pnpm test && pnpm typecheck` green |
| Minor 325 | FIX | `↓ D 52 → –` case added |
| Minor 328 | FIX | legend asserted as the mock draws it |
| Minor 342 | FIX | pid written to a file |
