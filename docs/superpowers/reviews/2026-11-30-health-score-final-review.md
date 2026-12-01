# Health score — final whole-branch review

Range e227db3..b815454 (branch `docs/health-score-spec`). Reviewed against the spec `docs/superpowers/specs/2026-11-30-health-score-design.md` (authority),
the plan `docs/superpowers/plans/2026-11-30-health-score.md`, the SDD ledger, the /backlog-review merged report, the /ui-verify report and the real-data
check. Read-only: nothing in the worktree, index or HEAD was changed; the only probe run was `node -e` against `skills/audit/grade.mjs` (below) and a
read-only look at two claude-agents-dashboard run records.

## Strengths

- **One rule, really one.** `grade.mjs` is the only place the formula lives; the board reaches it through the existing skill bridge
  (`server/src/skill/skill.ts` loads `grade.mjs` beside `runjson.mjs` / `census.mjs` / `register.mjs`) and never re-derives it. `shared/derive.ts` lost
  `GRADE_ORDER` / `gradeIndex` once nothing called them, as the spec asked.
- **Constants as named exports** (`WEIGHT_CRITICAL`, `WEIGHT_IMPORTANT`, `SCORE_DIVISOR`, `CAP_ABOVE_WEAKEST`, frozen `BANDS`), and the old ladder
  exports are asserted absent in `grade.test.mjs:61`.
- **Spec arithmetic holds.** Every anchor row and both overall tables check out by hand (e.g. 89 Minors at 80k → 11.125 → 47; ixray 27 Nov mean
  63.875 → 64, cap 52, held by bugs), and the SKILL.md §5 worked example (security 50, tests 63, four at 100 → mean 86, cap 65 → C 65 held by security)
  is correct.
- **Regrade is pure and whole-record.** `server/src/records/regrade.ts` shallow-copies, never mutates its input (tested), regrades whole when any score
  key is missing, keeps scored records exactly as recorded (even when a stored score disagrees with the current rule — tested), and follows the spec's
  denominator ladder (`loc.source` / `loc.docs`; `loc.total` only for `imported`; none otherwise) with a test per branch.
- **Backward compatibility is real.** `validateRun` accepts records with and without the new fields, schema stays 1, `bump: false` is kept in the shape,
  `regraded.printed` keeps the letter the markdown report shows, and the real-data check loaded every run of ixray, lookout and
  claude-agents-dashboard with `unreadable: []` and the expected ixray E42 C65 E44 D52.
- **Client consolidation done right.** Four copies of the letter-to-class map collapsed into `client/src/lib/grades.ts`; the E chip is one CSS rule on
  theme tokens (`styles.css:119`, D's amber tint with F's red ink as the spec says).
- **Run fact precedence matches the spec exactly**, including the "regraded, no printed letter, capped → held-by line" branch and the tooltip for
  "regraded and capped"; each of the four states plus the edge cases has its own test.
- **Trends**: `TrendsResponse.newest` removed with its only reader; per-run `added` / `resolved`, header totals, the regraded footnote with the
  singular/plural wording, the screen-reader summary carrying both numbers, and carried cells carrying their score muted.
- Tests are behavioural (fixture repos, e2e through Nest, jsdom renders), not mocks of the code under test. The process evidence (ledger, two spec
  reviews, two plan reviews, backlog-review, ui-verify, real-data) is unusually complete.

## Issues

### Critical

None.

### Important

**I1. A run record with a negative C / I / M count now takes the whole board down.** `server/src/records/regrade.ts:4` (`isNum`), reached from
`server/src/records/reader.ts:43`.

- What: `regrade` accepts any `typeof v === 'number'` as a count. `validateRun` does not check counts. A record without scores whose dimension has,
  say, `C: -2` gives penalty −20 → `scoreOf` = −100 → `letterOf(-100)` finds no band and throws `TypeError: Cannot read properties of undefined
  (reading '0')` (probed: `gradeDimension({C:-2,I:0,M:0})` and `gradeDimension({C:0,I:0,M:-200,loc:1000})` both throw). `parse()` only guards
  `JSON.parse`, `readRow` has no try around `parse`, and `RowsService.list()` maps every registry entry through `readRow` — so one such file makes
  `/api/rows` (and the Run / Trends routes of that repo) fail for every repo, every request (the throw is not memoised, so it repeats). A penalty
  between −10 and 0 instead yields a score above 100 that is served as is.
- Why it matters: before this branch the same record rendered (its stored letter was shown). The reader's contract is per-file containment — a bad
  record lands in `unreadable` with a cause and the rest of the board works; this path breaks that contract with a blank board. No skill-written or
  legacy-imported record can reach it (counts come from `countSeverities` or `\d+` parses), so the trigger is a hand-edited or corrupted file — low
  likelihood, total blast radius, one-line fix.
- Fix (any one, the first is enough): in `regrade.ts` treat a count as recorded only when `Number.isInteger(v) && v >= 0` (so the dimension takes the
  existing "no recorded counts → no score, left out of the mean" path); and/or have `validateRun` reject a non-integer or negative `C` / `I` / `M`
  on a ran dimension (then the file shows as `unreadable`); and/or wrap the `regrade` call in `parse()` so a throw becomes `{ cause }`. Add one Jest
  case to `test/server/regrade.test.ts` (negative count → null score, no throw).

### Minor (new in this review)

- **m1** `server/src/records/regrade.ts:22` — the doc comment says a recorded record has "a `score` on every ran dimension, null allowed", but
  `validateRun` (`skills/audit/runjson.mjs:37`) rejects a null dimension score, and the spec's "null allowed" applies to `overall.score` only. Reword
  to "null allowed on `overall`". Leave or fix with I1.
- **m2** `client/src/views/Overview/GradeGrid.tsx:192` — unverified suspicion: the overall column is 84 px with 6 px padding each side (72 px
  content); the big chip (40 px) + 8 px margin + a three-digit `100` at 17 px bold tabular (~31 px) is ~79 px, so a repo scoring 100 overall may push
  its score into the first dimension column. /ui-verify's data had no 100. The mock uses the same 84 px, so check one 100 row visually; if it
  overflows, 92 px (or 15 px score) fixes it. Leave unless confirmed.
- **m3** `skills/audit/render-report.mjs:100-102` — the capped sentence recomputes the mean itself rather than taking it from `grade.mjs`; the anti-goal
  "two rules" is about the score, and the mean is the same expression today, but a future change to `overallOf`'s averaging would desynchronise the
  sentence from the number. (Same as ledger T3 Minor.) Leave; consider exporting a `meanOf` from `grade.mjs` next time the rule is touched.
- **m4** `README.md:4`, `docs/DESIGN.md:164` still describe "an A–F grade per dimension" / "letter grade (A–F)". Not wrong (the letter remains) but
  silent about the 0–100 score that is now the primary figure. Leave, or one-phrase touch-ups.
- **m5** `client/src/lib/rows.ts:41` — a new comment at 162 columns (repo prose wrap is 160). Trivial.

## Triage of earlier deferred Minors

### SDD ledger (`progress.md`)

| Task | Minor | Verdict | Why |
|---|---|---|---|
| T1 | fp-half coverage (no test of a .5 boundary via real floats) | leave | anchor table pins 62.5→63 via the formula; Math.round semantics are fixed |
| T1 | unknown-dimension order untested in `gradeRun` | leave | skill only emits DIMENSIONS names |
| T1 | bump references → T2/T3 | resolved | `render-report.mjs` LADDER / bump sentence gone; runjson writes `bump: false` |
| T2 | `runjson.mjs:117` and test:70 over 160 cols | leave | code lines, not prose; no formatter config |
| T2 | "nothing ran" test title overstated | leave | cosmetic |
| T3 | `SKILL.md:797` example `overall C` lacks score | **fix before merge** | same as backlog #9 — agent-facing instruction contradicts itself; the model copies examples |
| T3 | render-report local mean duplicates `overallOf` | leave | see m3 |
| T3 | nested ternary on the overall line | leave | readability only |
| T4 | dimension not in DIMENSIONS skipped by regrade | leave | same as backlog #3; unreachable from the skill |
| T4 | note-strip duplicated | leave | two lines |
| T4 | bridge doesn't check `grade.mjs` exports at load | leave | only a broken checkout hits it; would surface on first request in dev |
| T5 | OpenBars doc comment + `tr-sp` spacer, GradeMatrix cell type | resolved in T7 | doc comment rewritten, `tr-sp` now used in the header, `Cell` type carries `score` |
| T5 | `priorScore` from a regraded prior untested | leave | e2e "prior score" covers the field; reader regrades every record the same way |
| T6 | stray blank lines where GRADE_CLASS was (`SideRail.tsx:5`, `ReportCards.tsx:3`), import order | leave | cosmetic |
| T7 | `tr-new` / `tr-res` lack a comment on why not `.up` / `.down`; header colour classes not asserted | leave | cosmetic / coverage nit |
| T8 | regraded-printed test uses an uncapped run | leave | "regraded and capped" has its own test |
| T9 | overview test lacks a prior-but-no-current row; `vsPrior` −1 sentinel uncommented | leave | behaviour matches spec; nit |

### /backlog-review's 18 Minors

| # | Finding | Verdict | Why |
|---|---|---|---|
| 1 | `client/src/lib/grades.ts:6` prototype key lookup | leave | input is A–F or null |
| 2 | `Facts.tsx:30` regraded with `printed: null` falls through to held-by | leave | that is the spec's stated precedence ("when the record stored no letter, the line is left out" → next rule) |
| 3 | `regrade.ts:33` name outside DIMENSIONS skipped | leave | unreachable from the skill; hand-edit only, and not a crash |
| 4 | run-view test: ran dimension with grade but no score | leave | guard is simple; nice-to-have test |
| 5 | regrade test only sets `M` non-numeric, doesn't check mean exclusion | leave | code is right; fold into I1's new test if convenient |
| 6 | rows.e2e detail test doesn't assert `d.run` scores | leave | nice-to-have pin |
| 7 | board-phase1 spec keeps the canvas link | leave | primary pointer is the repo folder |
| 8 | `SKILL.md:640` grades.json `{score, grade, note?, C, I, M}` — grades.json has no C/I/M | **fix before merge** | agent-facing; §5 exists "so you can explain a score", and it sends the model looking for counts that are not there; one-token edit on a line this branch rewrote |
| 9 | `SKILL.md:797` example `overall C` | **fix before merge** | as T3 above; e.g. `overall C 70` |
| 10 | plan Task 7/8 step-4 test commands drift | leave | executed plan |
| 11 | plan aria-label wording drift | leave | executed plan; code follows the mock |
| 12 | plan lines over 160 cols | leave | executed plan |
| 13 | spec `Status: draft` | **fix before merge** | the spec is the authority for later work (the next spec "builds on this one's score"); merging it as draft misleads; one word |
| 14 | spec lines over 160 cols | leave | cosmetic; optional while touching #13 |
| 15 | board-phase1 spec "mocks in this folder" | leave | shipped spec |
| 16 | run-view `withOverall` silently skips unknown dims | leave | tests pass for the right reason today |
| 17 | `00-mock-audit.md:10` 175 cols | leave | cosmetic |
| 18 | `00-mock-audit.md:31/37` E-chip row lists Run, side-rail row lists Pickers | **fix before merge** | `.claude/rules/design.md` makes this file the record of spec-vs-mock overrides that specs, plans and /ui-verify read; a wrong board name sends the next verifier looking for an E chip on Run; two-cell edit |

## Declined to judge

- Imported records regrading far better than their printed letter (claude-agents-dashboard latest: printed F, board A 90; its imported records have
  `loc.source: null` and use `loc.total` 189,949, one has `loc: null`) — the spec explicitly accepts the low Minor term for imported records and
  requires the "regraded" marking, which is present.
- Whether 15 is the right cap, or 10/3 the right weights — product decisions picked by the user in the spec.
- Old markdown reports keeping the old letter — spec non-goal (never rewrite an audited repo).
- Coverage % / new-code split — next spec.
- Severity rubric and `references/dimensions.md` — out of scope by spec.
- Visual fidelity to the mocks beyond m2 — /ui-verify PASS covers it; I did not re-render.
- `legacy-parse.mjs` / `import-legacy.mjs` still speaking of bumps — the spec keeps legacy import recording the old letter and bump as printed.
- `.claude/rules/design.md` and the mock move into `docs/design/mockups/` — process/design-repo housekeeping, not health-score behaviour; consistent
  with the rule it adds.
- Plugin sync after merge — operational step the spec lists under "After merge", not branch content.
- Performance of regrading on every read — reader memoises parsed records by path/mtime/size, and regrade is O(dimensions); not a concern.

## Recommendations

1. Fix I1 (count guard in `regrade.ts`, plus one test). Optionally tighten `validateRun` on counts in the same change, which also protects
   `render-report.mjs`.
2. Apply the four doc fixes triaged above: `SKILL.md:640` (drop `C, I, M`), `SKILL.md:797` (`overall C 70`), spec `Status: approved` (or
   implemented), `00-mock-audit.md` E-chip / side-rail Mock cells.
3. Look at one Overview row with an overall of 100 (m2) before or after merge.
4. After merge: push, then `pnpm run plugin:sync`, or `/audit` keeps writing old-ladder records (the board will regrade them, but the markdown report
   will disagree).

## Assessment

**Ready to merge? With fixes.**

The branch implements the spec faithfully end to end — skill rule, record shape, report, server regrade through the bridge, API, and all three views —
with good tests and real-data proof. Nothing is Critical. The one Important issue is a robustness regression: a hand-edited record with a negative
count crashes the whole board instead of showing as unreadable. It cannot come from the skill, but the fix is one line and the failure mode is total,
so it should land before merge together with the four small doc corrections (three of them agent- or verifier-facing). No re-review is needed beyond
confirming the new regrade test passes.


---

# Fix wave (0fdd0bc, a7f42e9) — scoped re-review

# Final re-review (b815454..a7f42e9)

## Finding verdicts
1. ADDRESSED. regrade.ts `isCount` = Number.isInteger && >= 0 now guards C/I/M, so negative/fractional counts leave the dimension unscored (null/null) instead of reaching letterOf. Jest cases (negative, non-integer) added in test/server/regrade.test.ts using the existing runWith helper; report claims red-then-green. `isNum` is still used legitimately for LOC denominators.
2. ADDRESSED. SKILL.md:640 now `{score, grade, note?}`.
3. ADDRESSED. SKILL.md verdict example now `overall C 70`.
4. ADDRESSED. Spec status now "implemented".
5. ADDRESSED. E-chip row now "Main, Trends"; side-rail row now "Settings".

## New issues in the fix diff
None.

## Out-of-scope observations
- No try/catch added around regrade in reader.ts (implementer's choice; cause removed). Other letterOf throw sources, if any, remain uncaught.
- Fractional/negative counts are silently treated as unscored with no note.
