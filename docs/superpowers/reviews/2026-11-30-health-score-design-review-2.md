## Verdict: APPROVE WITH FIXES

Review 2 of `docs/superpowers/specs/2026-11-30-health-score-design.md` (read at HEAD `eef66ce`, after the fixes for review 1). No Critical findings;
three Important ones, each a small edit to the spec.

## What this proposes

Replace the five-letter grade ladder with an integer health score from 0 to 100 per dimension, computed as `1000 / (10 + penalty)` rounded half up,
where the penalty is `10·Critical + 3·Important + Minors per 10 KLOC`. A letter (six now, with E) is read off the score by fixed bands. The overall
score is the rounded mean of the dimensions that ran, capped at 15 points above the lowest one, and the one-letter bump goes. The rule lives only in
`skills/audit/grade.mjs`: the skill writes scores into `grades.json`, the run record and the markdown report, and the board loads the same module to
regrade any record that has no scores, marking it as regraded. Trends also gains per-run `+new` / `−resolved` counts and totals for the shown range.

## How the existing system works, per this document

Today a dimension gets a letter from a five-step ladder with a floor (F above 12 points), and Minors are measured per 10 KLOC against `loc.source`
(`loc.docs` for `docs`), with a `severity only: no denominator` note when there is none. The overall grade is the worst dimension, one letter better
when exactly one dimension holds it. Counted findings are those with status `new`, `still-open` or `carried-unchanged`, once per dimension they name;
`carried-not-run` is not graded. The legacy import copies the letter and counts an old markdown report printed, and those reports were graded with an
older `10·C + 3·I + 1·M` rule. The board reads schema-1 run records through a skill bridge that already loads `runjson.mjs`, `census.mjs` and
`register.mjs`, and never writes into an audited repo.

## What was checked

- Every row of both anchor tables (lines 103–132) was recomputed; all penalties, scores, letters, means, caps and overalls agree with the rule. The
  copy examples agree too: `B 77`, `D 52` with average 64 and bugs (37), `Overall B 78` held by fe-be (63), `E 44`, `C 65`, and the subtitle's bands.
- The ixray figures were checked against the records in the ixray repo. `audits/2026-11-27-audit.json` (`loc.total` 80,499) regrades to 49, 91, 52, 52,
  52, 79, 37, 99 and overall 52 D, as line 129 says. `audits/2026-11-17-audit.json` (`loc.total` 76,465) regrades to overall 44 E (mean 62, cap
  29 + 15), the third value on line 216. Both records store overall F. The two older records and the "188 resolved" figure were not checked.
- Code claims read and found true: `skills/audit/grade.mjs:11-78` (ladder, thresholds, denominator, note, graded statuses),
  `skills/audit/runjson.mjs:15,27-47,125`, `skills/audit/render-report.mjs:14,87-93`, `skills/audit/legacy-chain.mjs:7`,
  `skills/audit/legacy-parse.mjs:80`, `skills/audit/import-legacy.mjs:152-157`, `server/src/skill/skill.ts:53`, `shared/derive.ts:46-51`,
  `client/src/lib/rows.ts:8-41`, `client/src/views/Run/Facts.tsx:27`, `client/src/views/Trends/OpenBars.tsx:61`, the four letter-to-class maps,
  `docs/run-json.md:15,28,50`, `docs/PLAN.md:220`, `package.json:24`.
- Mocks: the static renders of Main, Run and Trends were read. The Trends subtitle, the regraded line, the `+` red / `−` green colours, the header
  totals (`+28`, `−18`, `10 open now`) and the Run overall fact match the spec; `00-mock-audit.md` carries the HS rows.
- Checklist 6: the skill stays zero-dependency, `dimensions.md` is untouched, the board stays read-only, the spec points at `docs/design/mockups/`.
  The one miss is the 160-column wrap (Minor below).

## Critical

None.

## Important

1. **Lines 27–29 — the two bounds are false once the Minor term is a fraction.** They hold for whole-number penalties only. 9 Critical + 1 Important
   + 9 Minors on 40,000 lines is penalty 95.25, score 9.50 → 10; fix one Critical and it is 85.25, 10.4987 → still 10. 15 Important + 21 Minors on
   100,000 lines is penalty 47.1, 17.51 → 18; fix one Important and it is 44.1, 18.48 → still 18. A property test written from the goal would fail.
   Fix: write the bounds as 11 and 19 (the gap is then more than one point for any Minor term), or say "about".

2. **Lines 161–162 — the regrade does not say what happens when a dimension that ran has no recorded `C` / `I` / `M`.** `validateRun` checks
   nothing inside `dimensions` (`skills/audit/runjson.mjs:27-47`), and the board's own fixture is such a record: `dims.run: ['fe-be']` with
   `dimensions: {}` (`test/fixtures.ts:55-56`). Read as zeros, it regrades to 100 A over findings nobody counted; read as they are, the score is
   `NaN`. Fix: say that such a dimension gets no score and no letter and is left out of the mean (or that the server counts from `findings`), and
   add the case to the Jest list on line 210.

3. **Line 160 — "have a `score`" is undefined for a record where nothing ran, and the regraded line has no form for a missing stored letter.**
   A new-format record with empty `dims.run` has `overall.score: null` (line 143), so it can be read as "has none" (line 161) and be marked
   regraded, counted in the Trends "N of M runs regraded" line, and shown as `regraded — report printed` with no letter (line 187). The same
   empty letter appears for an old record whose `overall.grade` is null (`skills/audit/runjson.mjs:125`). Fix: define "as recorded" as the `score`
   key being present on `overall` (null allowed) and on every dimension that ran, and say what the Run line shows when there is no stored letter
   (nothing).

## Minor

- Lines 172–173 and 213 — over the 160-column wrap of `CLAUDE.md:8` (229 and 167 characters). The subtitle's code span on 172 also breaks across two
  lines, so the exact copy has a line break and an indent inside it; put the string on its own line.
- Line 200 — the chip classes are in `client/src/styles.css:111-114`, built from theme tokens; `shared/theme.css` holds tokens only. Say whether E is
  a new token per theme or a `.gE` class that reuses `--t-amber` and `--red`, as the mock does. `Run.dc.html` has no E chip class, although
  `00-mock-audit.md` row 31 names Run.
- Lines 147–148 — the capped sentence prints the average (64), which the run record does not store; `render-report.mjs` renders from the record
  alone (`docs/run-json.md:4`). Say that it recomputes the rounded mean from the dimension scores, or store it.
- Line 96 — "half rounds up" is stated for the dimension score (line 80) but not for the mean (77 and 64 give 70.5).
- Line 34 against line 167 — "the markdown report, the run record and the board all show the same score and letter for a run" does not hold for a
  regraded run, by design. Scope the goal to runs written under this rule.
- Lines 150–151 — the catch-all names "the five-letter ladder, the bump or 'there is no E'". `skills/audit/SKILL.md:147` ("grade on the severity
  ladder alone") and `:722` (report card "then overall grade and the bump") are outside §5; name them.
- Line 122 — "the last-but-two pair" is hard to read; say "the 89 Minors and 2 Critical rows at `loc` 80,000".
- Lines 139 and 197–198 — `shared/types.ts:1` has `Grade = 'A' | 'B' | 'C' | 'D' | 'F'` with no `E`; it is not named among the board changes.
- Lines 174–176 — "3 of 5 runs" does not say that 5 is the number of columns shown; the mock and `00-mock-audit.md` row 33 imply it.
- Lines 187–189 and 214 — the "four states" leave out a run with no overall score (today `Overall –`, `client/src/views/Run/Facts.tsx:26`).
- Line 216 — only the 27 Nov and 17 Nov values could be confirmed in this review (52 D and 44 E); 42 and 65 rest on the two older records.

## Rulings

| id | outcome | evidence |
|---|---|---|
| 2-1 | FIX | recomputed: 85.25 → 10.498 → 10; bounds 11 / 19 hold for any Minor term (10-point step at p ≤ 85.2 moves ≥ 1.23; 3-point step at p ≤ 44 moves ≥ 1.09) |
| 2-2 | FIX | `strippedRun()` has `dimensions: {}` with `fe-be` ran (test/fixtures.ts:55-56); such a dimension gets no score, stays out of the mean; Jest case added |
| 2-3 | FIX | "as recorded" defined by `score` key presence (null allowed on overall); regraded line omitted when no stored letter (runjson.mjs:125 stores null) |
