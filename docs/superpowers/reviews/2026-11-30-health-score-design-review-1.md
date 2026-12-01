## Verdict: APPROVE WITH FIXES

Review 1 of `docs/superpowers/specs/2026-11-30-health-score-design.md` (read at HEAD `1faafb5`). No Critical findings; nine Important ones, each a
small edit to the spec.

## What this proposes

Replace the five-letter grade ladder with an integer health score from 0 to 100 per dimension, computed as `round(100 / (1 + penalty / 10))` where the
penalty is `10·Critical + 3·Important + Minors per 10 KLOC`. A letter (now six, with E) is read off the score by fixed bands. The overall score is the
rounded mean of the dimensions that ran, capped at 15 points above the lowest one, and the one-letter bump is dropped. The rule lives only in
`skills/audit/grade.mjs`; the skill writes scores into `grades.json`, the run record and the markdown report, and the board loads the same module to
regrade records that carry no score. Trends also gains per-run `+found` / `−resolved` counts and range totals.

## How the existing system works, per this document

Today a dimension gets the worse of two letters: a severity ladder over `10·C + 3·I` (F above 12) and a Minor-density ladder over Minors per 10 KLOC,
with `loc.source` (or `loc.docs` for `docs`) as the denominator and a `severity only: no denominator` note when there is none. The overall grade is
the worst dimension, bumped one letter when more than one dimension ran and exactly one holds the worst. Counted findings are those with status `new`,
`still-open` or `carried-unchanged`, once per dimension they name. Legacy import copies the letter and counts the old markdown report printed, and
those reports were graded with an older `10·C + 3·I + 1·M` rule. The board reads schema-1 run records through a skill bridge that already loads
`runjson.mjs`, `census.mjs` and `register.mjs`, and never writes into an audited repo.

## What was checked

- Every row of both anchor tables was recomputed by hand; all scores, letters, means, caps and overalls agree with the rule (lines 96–124). The mock's
  `Overall B 78` / `held by fe-be (63)` agrees with the cap (63 + 15), and the Trends mock totals (`+28`, `−18`, `10 open now`) agree with its bars.
- Claims about `grade.mjs`, `runjson.mjs`, `legacy-chain.mjs`, `legacy-parse.mjs`, `import-legacy.mjs`, `render-report.mjs`, `skill.ts`,
  `shared/derive.ts`, `client/src/lib/rows.ts`, `server/src/rows/trends.ts` and the client views were read against the code.
- Not verifiable from this repo: the ixray figures (four runs overall F, 188 resolved, line 10–11; the per-dimension scores on line 122; `42, 65, 44,
  52` on line 194). ixray's records live outside the repo. They are internally consistent with each other and with the Overview examples on line 178.
- Checklist 6: nothing in the spec breaks `CLAUDE.md` or `.claude/rules/design.md`. The skill stays zero-dependency, `dimensions.md` is untouched,
  the board stays read-only, prose is within 160 columns, the spec points at `docs/design/mockups/`, and `00-mock-audit.md` carries HS rows.

## Critical

None.

## Important

1. **Line 27–28 — the two "always moves" goals are false under the rule on line 74.** With integer rounding, a fix stops moving the score once the
   penalty is high. 21 Important (penalty 63, 13.70) and 20 Important (penalty 60, 14.29) both round to 14; 12 Critical (7.69) and 11 Critical (8.33)
   both round to 8. One Important is worth less than a point above penalty 45 or so (score 18), one Critical above penalty 90. These are the bad
   dimensions the Intent is about. Fix: state the bound in the goals ("moves for every fix while the score is above about 18"), or say that the rule
   keeps a fraction and only the display rounds.

2. **Line 44 — the anti-goal overclaims.** "A repo with one open Critical must not read better than C overall" holds only when the Critical's
   dimension ran. `carried-not-run` is not graded (`skills/audit/grade.mjs:59-60`) but the board counts it as open (`shared/derive.ts:4`), so a partial
   run over clean dimensions reads A beside "Open Critical 1". Fix: scope the sentence to "a Critical in a dimension that ran", or say what a partial
   run does.

3. **Line 45 against line 148 — "the board follows without an edit" contradicts "shown as recorded".** A record that has `score` fields is never
   regraded, and nothing in the record says which rule produced it. After any later change to the skill's rule, the board would show old scored
   records under the old rule beside new ones, unmarked, which also breaks the "History is comparable" goal on line 32. Fix: say which of the two
   wins for scored records, in one sentence.

4. **Line 46–47 against line 177–178 — the down arrow on Overview is red today.** The anti-goal says no red "down" styling on the score. The Overview
   change text now contains scores (`↓ C 65 → E 44`) and is styled by `.down { color: var(--red) }` (`client/src/views/Overview/Overview.css:45`).
   Fix: say whether the change text keeps the red and green, or goes neutral.

5. **Line 91–92 — the tie between mean and cap is undefined.** "When the cap decided the result" does not say what happens when the rounded mean
   equals lowest + 15 (scores 100 and 70: mean 85, cap 85). The implementer must guess whether `heldBy` is written and whether the Run page shows
   `held by`. No anchor row covers it. Fix: define it as strictly lower than the mean (or not) and add the 100, 70 row to the overall table.

6. **Line 149–152 — the `loc.total` fallback is wrong for `docs` and disagrees with line 77.** For an imported record the `docs` dimension would be
   divided by the whole repo's lines, not doc lines. On the tree cited in `skills/audit/grade.mjs:28-29` that is about 89 KLOC against 22 KLOC, so
   the docs Minor term comes out about four times too low, not "a little low". Separately, a native pre-change record whose `loc.source` is null
   (`skills/audit/runjson.mjs:81`) would get a Minor term from `loc.total`, where the skill's own rule (line 77) gives 0 and a note. The spec also
   does not say whether a `loc.source` of 0 counts as "present", or whether a regraded dimension carries the `severity only: no denominator` note.
   Fix: limit the fallback to imported records, state the docs effect as accepted or use no denominator for imported `docs`, and answer the two open
   points.

7. **Line 181–182 — there are four copies of the letter-to-class map, not three.** `client/src/components/SideRail.tsx:5`,
   `client/src/views/Overview/GradeGrid.tsx:7`, `client/src/views/Run/ReportCards.tsx:3` and `client/src/views/Trends/GradeMatrix.tsx:4`. A builder
   who collapses three leaves one view drawing E as the neutral `gN` chip. Fix: write "four" and name the files.

8. **Line 191 — "the totals add up" does not say to what.** The mock's numbers happen to satisfy found − resolved = open now (28 − 18 = 10), and
   `00-mock-audit.md` row 34 calls that out as sample data. In real data it does not hold: the range can start after the first run (`last5`),
   and `open now` also counts `still-open` and carried findings (`shared/derive.ts:4`). Fix: state the assertions as "found = sum of the columns'
   `+`, resolved = sum of their `−`, open now = the newest column's open total", and say that the three are not expected to reconcile.

9. **Line 136–137 and line 201 — printed copy is left to the builder but tested.** The capped sentence goes into every markdown report and line 188
   tests "both overall sentences"; the Trends regraded line already has exact words in the mock ("3 of 5 runs regraded with the current rule · their
   markdown reports still print the older letter"). Neither is fixed in the spec, and the singular case ("1 of 5 runs") is not covered. Fix: write
   both sentences out, with the singular form.

## Minor

- Line 74 — `2 Important` is exactly 62.5 before rounding (line 102 expects 63). The spec does not say half rounds up, and `100 / (1 + 6 / 10)` in
  floating point lands on 62.5 only narrowly. State "half rounds up" or write the formula as `1000 / (10 + penalty)`.
- Line 79 — "the two constants" leaves out the weights `10` and `3` and the cap's `15`. Say whether they are named exports as well.
- Line 130–131 — `grades.json` gets `overallScore` by name but the held-by field has no name, while the run record's is `overall.heldBy`. Also say
  whether `grades.json` still writes `bump` (`skills/audit/runjson.mjs:125` reads it and defaults to false).
- Line 132 — `render-report.mjs` imports nothing from `grade.mjs`; it has its own `LADDER` (`skills/audit/render-report.mjs:14`), used only by the
  bump sentence. `legacy-chain.mjs:7` and `runjson.mjs:15` import only `countSeverities`, which stays.
- Line 135 — `validateRun` does not check grade letters at all (`skills/audit/runjson.mjs:27-47`), so "accepts `E`" needs no change. The same line
  says a `score` must be an integer 0–100 while line 133 allows `overall.score` to be null; say null is valid there.
- Line 135 and line 148 — a record with `score` on some dimensions but not all, or without `overall.score`, validates. The spec does not say whether
  the board regrades it or shows it as recorded.
- Line 140–141 — true as the code stands (`skills/audit/import-legacy.mjs:151-157` skips a report whose `.json` exists). If a new-format report
  ever loses its `.json`, `parseCard` reads a `B 77` cell as no grade (`skills/audit/legacy-parse.mjs:108`) and the import records the dimension
  as skipped. Worth one sentence.
- Line 149 — an imported card row with a letter but no readable `C / I / M` cell is stored as 0 / 0 / 0 (`skills/audit/legacy-parse.mjs:109-113`), so
  the regrade shows 100 A over a report that printed something else.
- Line 158 — the Trends subtitle copy is not given; the mock has "health score 0–100 · A 90+ · B 75+ · C 60+ · D 45+ · E 30+ · F below 30 ·
  outlined = not run that time, last score carried", which replaces today's text (`client/src/views/Trends/GradeMatrix.tsx:16`).
- Line 163 — removing the old line also removes the refuted count from Trends (`client/src/views/Trends/OpenBars.tsx:61`), and
  `TrendsResponse.newest` (`shared/types.ts:152`) becomes unused. Neither is mentioned.
- Line 177–179 — the Overview pane subtitle and legend in the mock ("latest run of each · overall health score 0–100 · …", chips with band edges)
  are not in the spec; they are covered only by "the mock is the layout to match" and `00-mock-audit.md` row 32.
- Line 177–179 — the change text does not say what it shows when one side has no score. Today a null grade shows `–` and ranks below F
  (`client/src/lib/rows.ts:33-41`).
- Line 177–182 — `GRADE_ORDER` has no E (`shared/derive.ts:46`) and `test/server/derive.test.ts:66` pins it. Once sort and change text use
  scores, `gradeIndex` has no caller left; say whether it goes.
- Line 138–139 — `docs/PLAN.md:220` and the header comment of `skills/audit/grade.mjs:2-6` also describe the old ladder; `docs/run-json.md:28`
  and `:50` describe `overall` and `grade`. Only `run-json.md` is named.

## Rulings

| id | outcome | evidence |
|---|---|---|
| 1-1 | FIX | rounding plateau real (20 vs 21 Important → 14); goals state the bounds (Critical ≥ 10, Important ≥ 18) |
| 1-2 | FIX | `GRADED` excludes `carried-not-run` (skills/audit/grade.mjs:59); anti-goal scoped to dimensions that ran |
| 1-3 | FIX | scored records keep their scores; the follow-the-skill promise is limited to unscored records |
| 1-4 | FIX | change text keeps phase-1 green/red/muted (client/src/views/Overview/Overview.css:45), as the mock draws it; anti-goal says so |
| 1-5 | FIX | capped only when lowest + 15 is strictly below the rounded mean; row 100, 70 → 85 B added |
| 1-6 | FIX | `loc.total` fallback only for records with `imported`; docs effect stated; native null `loc.source` → no denominator; regraded dims carry no note |
| 1-7 | FIX | four copies, files named |
| 1-8 | FIX | three header totals stated separately; need not reconcile |
| 1-9 | FIX | capped report sentence and both forms of the Trends regraded line written out; removed from "Left to the builder" |
| Minor 74 | FIX | half rounds up, `1000 / (10 + penalty)` |
| Minor 79 | FIX | all constants named exports |
| Minor 130 | FIX | `heldBy` named; `bump` no longer in grades.json |
| Minor 132 | FIX | import facts corrected |
| Minor 135 (both) | FIX | no letter check today; null `overall.score` valid; partial scores → regraded whole |
| Minor 158 | FIX | subtitle copy given |
| Minor 163 | FIX | refuted leaves Trends; `newest` goes if unused |
| Minor 177 (null side) | FIX | `–` as today |
| Minor 177 (gradeIndex) | FIX | goes once unused |
| Minor 138 | FIX | PLAN.md, grade.mjs header, run-json.md rows named |
| Minor 140 | DECLINE | the import skips any report that has a `.json` (import-legacy.mjs:151); a lost `.json` is out of scope |
| Minor 149 | DECLINE | legacy parse behaviour predates this spec and is unchanged by it |
| Minor 177 (Overview copy) | DECLINE | covered by the mock and 00-mock-audit; the spec does not restate mock-only copy |
