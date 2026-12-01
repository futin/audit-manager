## Verdict: APPROVE WITH FIXES

Narrow re-check of the lines changed by `db5096b docs: address plan review 1` in `docs/superpowers/plans/2026-11-30-health-score.md` (plus the one-line
edits to the spec and `docs/design/mockups/00-mock-audit.md`). Nothing outside the diff was reviewed. No test was run; every claim below was checked by
reading the cited file.

## Critical

None.

## Important

1. **Plan line 160 against lines 201–202 — the new `census.loc` type breaks the client typecheck that the same task says stays green.**
   Line 160 makes `Run.census.loc` `{ total: number | null; source: number | null; docs: number | null } | null`. `client/src/views/Run/Facts.tsx:12`
   calls `num(loc.total)` where `num` takes a `number` (`Facts.tsx:7`), `tsconfig.json` is `strict` and includes `client/**/*`, so `pnpm typecheck`
   fails in Task 4. Step 4 (lines 201–202) says it passes with "type fallout in the server here, not in the client", and Task 4's file list
   (lines 151–155) names no client file. Nothing writes a null `total` inside a `loc` object: `skills/audit/legacy-parse.mjs:77` writes
   `{ total, source: null, docs: null }` or `null`, and `skills/audit/runjson.mjs:81` always writes a number.
   Fix: make the type `{ total: number; source: number | null; docs: number | null } | null` (the `!loc` guard at `Facts.tsx:11` already covers the
   outer null), or add `Facts.tsx` to Task 4's files and drop the "not in the client" wording.

2. **Plan lines 339–340 — the legend description does not match the mock it cites.** The line says "legend as the mock draws it
   (`Main.dc.html:123-127`): chips A … F, each followed by `90+`, `75+`, `60+`, `45+`, `30+`, `below 30`" — six chips, six labels. The mock draws five
   chips: a `B` chip (class `gG`) labelled `A 90+ · B 75+` (`docs/design/mockups/Main.dc.html:123`), then `C` `60+`, `D` `45+`, `E` `30+`, `F`
   `below 30` (`:124-127`). `docs/design/mockups/00-mock-audit.md:32` also says "five chips". The existing legend has the same one-chip-for-A-and-B
   shape (`client/src/views/Overview/OverviewView.tsx:61`). An implementer has to guess between six chips and the mock, and the test asserts
   whichever they pick. Line 340's leftover "with an `E` chip" no longer parses after the rewrite.
   Fix: state the five chips and their exact labels — `B` chip `A 90+ · B 75+`, `C` `60+`, `D` `45+`, `E` `30+`, `F` `below 30` — and delete the
   dangling clause.

## Minor

1. **Plan line 234 — one more existing assertion breaks in Task 5 and is not listed.** `test/server/rows.e2e.test.ts:79` asserts
   `toMatchObject({ ..., newest: null })`; once `TrendsResponse.newest` is removed the key is `undefined` and the assertion fails. Line 229 lists only
   `trends.test.ts` ~111 and line 234 only the `bump` lines. It fails loudly at Step 2, so an implementer will find it; add `:79` to the list.
   (`test/server/trends.test.ts:104-108`, the `newest counts` test, also goes — line 227's two-column case replaces it but does not say so.)

2. **Plan lines 71–74 — the second of the three CLI tests gets no expected values.** The text says all three tests at ~83–112 are rewritten on scores,
   then gives values for the first and the third only. The middle one (`skills/audit/test/grade.test.mjs:88-100`) should become bugs 53 D
   (3 Important) and db 77 B (1 Important); state them.

3. **Plan lines 199–200 — "give those records `score` keys" is short of what makes a record count as recorded.** Per line 168 the key must be on
   `overall` and on every dimension in `dims.run`; `runAt` merges overrides shallowly (`test/fixtures.ts:46`), so the test at
   `test/server/rows.e2e.test.ts:31-32` must replace the whole `dimensions` map with scored entries for all four ran dimensions. Say "on `overall` and
   on each of the four ran dimensions".

4. **Plan line 230 — the scored fixture names `heldBy: 'bugs'`, a dimension `baseRun()` did not run** (`skills/audit/test/fixture-report/run.json:26-31`
   runs fe-be, runtime, docs, security). The server passes a recorded value through, so the assertion holds, but a ran dimension (e.g. `fe-be`) would
   make the fixture self-consistent.

5. **Plan lines 293 and 319 — Tasks 7 and 8 end on `pnpm run test:app -- test/client && pnpm typecheck`**, while Global Constraints line 37 asks for
   `pnpm test` at the end of every task. Harmless (no skill or server file changes there), but the two disagree.

6. **Plan line 353 — `$SCRATCH` is described as a placeholder but written as a shell variable** in a step whose own note says shell calls share no
   variables. Workable as written; `<scratchpad>` would read more plainly.

## Verified correct (changed lines)

- Line 43–44, 187: `skills/audit/legacy-chain.mjs:177` writes `loc: census.loc ?? null`; `legacy-parse.mjs:77` gives `null` when the report has no LOC.
- Lines 71–74: `stateWith` defaults are `loc { source: 10000, docs: 2000 }`, dims bugs/docs/tests (`grade.test.mjs:69`); the CLI tests sit at 83–112.
  One Important → 1000/13 = 76.9 → 77 B; mean (77+100+100)/3 = 92.3 → 92; cap 77+15 = 92, not strictly below → A 92, no `heldBy`. Third test:
  5 Minors at 10,000 → 67 C, at 2,000 → 29 F — they differ.
- Line 84–85: 10 Minors at `loc.docs` 10,000 → penalty 10 → 50; at `loc.source` 100,000 → penalty 1 → 91. Discriminates.
- Line 87: `overallGrade` is an export today (`skills/audit/grade.mjs:52`).
- Lines 197–198: `baseRun()` regraded — fe-be 1 I → 77 B; runtime 2 M / 66,683 → 97 A; docs 2 M / 22,175 → 92 A; security 100 A; mean 91.5 → 92,
  cap 92, not capped → A 92. Stored letter is `B` (`fixture-report/run.json:42`), so `printed: 'B'` on lines 231–233 is right.
- Lines 199–201: the cited lines exist and do break — `rows.e2e.test.ts:36-38, 47, 49, 61, 101`, `reader.test.ts:127-134`. Lines 169 and 177 keep
  passing in Task 4 (`{ grade: null, bump: false }`) and are correctly left to Task 5. `trends.test.ts` calls `buildTrends` directly and is unaffected
  by the reader regrade.
- Lines 227–228: `baseRun()` has 3 `new`, 2 `resolved`, 1 `refuted` findings; the second column gives each field a second, different value.
- Line 337: `↓ D 52 → –` matches today's rule that a null grade ranks below F (`client/src/lib/rows.ts:31-40`) and the spec's "shows `–` for it".
- Lines 255–257: `.gD` and `.gF` are in `client/src/styles.css:113-114`; `--t-amber` and `--red` are used there. The spec (line 203) and
  `00-mock-audit.md:31` now agree with the plan.
- Lines 352–357: `server/src/main.ts` reads `PORT`; `dist/server/src/main.js` is the `start` path in `package.json`.

## Checklist notes

- 1 Coverage: the diff adds the `census.loc` null case and the `prior → null` change text; no spec test case lost a task.
- 3 Reality, 4 Interfaces, 5 Order: no new name or path in the diff is missing; no new forward dependency.
- 6 Tests: the reworked fixtures discriminate (two trend columns, scored and unscored records with different letters and scores).
- 7 Conventions: the changed lines stay with behaviour and values, no literal code.

## Rulings

| id | outcome | evidence |
|---|---|---|
| 2-1 | FIX | `client/src/views/Run/Facts.tsx:12` reads `loc.total` as a number; no writer emits a null `total` inside `loc` (`legacy-parse.mjs:77`, `runjson.mjs:81`) → `total: number`, `loc` itself nullable |
| 2-2 | FIX | `Main.dc.html:122-126` draws five chips; plan now names each label and the dangling clause is gone |
