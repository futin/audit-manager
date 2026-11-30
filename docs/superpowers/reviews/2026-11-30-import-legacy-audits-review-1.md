## Verdict: APPROVE WITH FIXES

Plan: `docs/superpowers/plans/2026-11-30-import-legacy-audits.md` (cited below as `plan:<line>`).
Spec: `docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md` (cited as `spec:<line>`).

## What this proposes

Three new zero-dependency modules under `skills/audit/`. `legacy-parse.mjs` reads one markdown report into a plain shape (header, card, overall, Not
covered, finding rows, unparsed lines). `legacy-chain.mjs` turns that shape plus the previous report's record into a schema-1 run record: runId, ids and
firstSeen through three matching tiers, carried-not-run findings and warnings. `import-legacy.mjs` is the CLI that discovers and orders reports, follows
an out-of-folder prior, skips existing `.json` files, writes atomically, registers the repo and sets the exit code. A fifth task runs it over copies of
the 22 real reports and checks the board in a browser.

## How the existing system works, per this document

The board reads only `audits/<date>[-N]-audit.json` records that pass `validateRun` in `skills/audit/runjson.mjs`, plus the registry that
`skills/audit/register.mjs` maintains under `AM_HOME`. `runjson.mjs` exports `STATUSES`, `SEVERITIES` and `CARRIED_REASONS`, `census.mjs` exports the
fixed `DIMENSIONS` order, and the server's `RECORD_RE` decides which filenames count as records. Skill tests are `node --test` files under
`skills/audit/test/` that build repos in tmpdirs through `helpers.mjs`, and every CLI guards `main` behind a realpath'd `process.argv[1]`.
`docs/run-json.md` is the schema's source of truth and gains a field before the code does.

## Checklist results

1. **Coverage:** gaps, see I-4, I-8, I-11, I-12, I-13 and the Minor list.
2. **Values:** copy strings match the spec (`skip — <name>.json exists`, `no legacy reports`, `prior <path> not found`, `no report card`, runId shape,
   exit codes). One count is wrong (I-4).
3. **Reality:** all checked and true, except two fixture sources (I-1, I-2).
   - Create targets absent at HEAD: `skills/audit/legacy-parse.mjs`, `legacy-chain.mjs`, `import-legacy.mjs`, their three test files and
     `skills/audit/test/fixture-legacy/` (`git show HEAD:skills/audit/` and `HEAD:skills/audit/test/`).
   - Modify targets present: `docs/run-json.md` (Header table at line 10), `README.md`, `skills/audit/test/helpers.mjs`.
   - Names present: `validateRun`, `STATUSES`, `SEVERITIES`, `CARRIED_REASONS` (`skills/audit/runjson.mjs:20-22,27`); `DIMENSIONS`
     (`skills/audit/census.mjs:1408`, eight entries including `runtime`); `registryFile`, `readRegistry`, `upsertEntry`, `saveRegistry`
     (`skills/audit/register.mjs:17,22,51,72`); `RECORD_RE` (`server/src/records/reader.ts:8`); `test:skill` and `build` scripts (`package.json`);
     `PORT` (`server/src/main.ts:8`); `Facts.tsx:10-12` reads `loc` as the spec says.
   - 22 real reports exist: brickwright 2, claude-agents-dashboard 10, ixray 4 + 1 scoped, lookout 5.
4. **Interfaces:** consistent in spelling and type. Two loose ends are Minor.
5. **Order:** one violation (I-10).
6. **Tests:** several fixtures do not discriminate (I-5, I-6, I-7) and Review Focus 1 and 2 are not pinned by a test (I-5, I-8). CLAUDE.md rules
   (zero-dependency, tmpdir fixtures through `helpers.mjs`, realpath main guard, 160 columns) are followed.
7. **Own conventions:** "behaviour, never literal code" holds throughout. "Fixtures are trimmed excerpts of the real reports, layout kept exactly"
   (plan:32-33) is broken by I-2.

## Critical

None.

## Important

**I-1. `bullets-still-open.md` names source files that do not hold the layout.** plan:63-64 says the fixture comes from lookout
`2026-10-15-audit.md` or `2026-10-20-audit.md` and holds a partial run ("Not requested: …") plus the bullet-list *Still open* ending
`(fe-be, Important)`. In `2026-10-15-audit.md` the *Still open* section is `None.` (line 60-62) and the header says `Skipped: db`, not "Not requested".
In `2026-10-20-audit.md` the section is `None. The three prior …` (line 38). The bullet list and the "Not requested" header are both in
`lookout/audits/2026-10-15-audit-2.md` (lines 3 and 45-50). Fix: name `2026-10-15-audit-2.md`.

**I-2. `dot-paragraph.md` cannot be excerpted from one report.** plan:58-60 sources it from brickwright `2026-10-24-audit.md` and lists a *Still open*
table and a *Resolved* table. In that report both sections are `None.` (lines 112-118); the tables exist only in `2026-10-31-audit.md` (lines 69-77),
as does "143 files changed" and `Census: 1212 files` (10-24 says 1184 files, line 3). The bump sentence the fixture test needs (plan:89) exists only
in 10-24 (line 19); 10-31 says "no bump applies" (line 20). The implementer has to splice two reports, which breaks plan:32-33. Fix: two fixtures (one
per report), or base the fixture on 10-31 and leave the bump-true case to the inline test at plan:97.

**I-3. The plain-paragraph layout and three fixture layouts have no parser assertion.** Task 2's fixture tests (plan:125-136) cover the `###` heading,
`### file:line` + line, backtick line and bullets. Nothing asserts: a plain 5-field paragraph line with no heading (every brickwright and lookout
Important, e.g. brickwright 10-24 line 28); italic labels `*Failure scenario:*` / `*Verification (UPHELD):*` (brickwright 10-24 lines 30, 35;
spec:152 "bold or italic"); any row from a *Resolved* section getting status `resolved` (spec:139); the Minor / *Still open* / *Resolved* tables that
plan:59-60 puts into `dot-paragraph.md`. `dot-paragraph.md` has no Task 2 assertion at all. Fix: add those four cases against `dot-paragraph.md`.

**I-4. Wrong warning count.** plan:182 says "the spec's three warnings"; spec:244-249 lists four. The one with no test and no mention is "the header
names no tier / census figures" (spec:249). Fix: say four, and add a test case for a header with no tier and no census.

**I-5. The range tests pass without range support, so Review Focus 2 is not pinned.** With one predecessor finding in the file, tier 3 (same file,
shared dimension, exactly one candidate; spec:202) matches regardless of ranges. That covers plan:204 (`x.ts:100-120` vs `x.ts:110`), plan:205 (aids
range `[164, 180]` vs `x.ts:175`) and the interrupted-run test at plan:274-277 (`x.ts:10-30` vs `x.ts:25`), which is the only test for re-parsing a
skipped imported record's `.md` (plan:39-40). An implementation that ignores ranges and aids passes all three. Fix: in each, give the predecessor a
second open finding in the same file and dimension outside the range (or give the row a different dimension), so only tier 2 can match.

**I-6. Matching fixtures are under-specified for discrimination.** Task 3 builds inputs inline but fixes no values (plan:184-185):
- plan:200 and plan:213-214: the matched finding's `firstSeen`, the predecessor's `date` and the report's `date` must be three distinct dates, or
  "always use the predecessor's date" passes both the matched and the unmatched case.
- plan:201-202: tier 3 is scoped per file and per dimension but is tested with one dimension. Add a case with predecessors `x.ts:12` in one
  dimension and `x.ts:30` in another, where the row matches only the one sharing its dimension.
- spec:196 limits matching (and spec:225 the carry) to open predecessor findings; no case has a `resolved` or `refuted` predecessor finding at the
  row's location that must not be matched or carried.

**I-7. `no finding has line: null` (plan:197) only bites with a symbol-location row.** The plan does not say the input holds one. Review Focus 5
(plan:45-46) relies on this assertion. Fix: state that the input includes a row without `line` and a carried predecessor finding without `line`, and
assert `'line' in finding === false` for both.

**I-8. Warnings: two streams stated, none tested at the CLI.** plan:254 sends "errors and warnings to stderr"; plan:306 puts "each warning, indented"
in the per-report dry-run line, which the spec prints with the report (spec:70-71). The implementer must guess. No Task 4 case asserts that the
`unparsed` count or a warning reaches the output (plan:259-263, plan:307), so Review Focus 1's "counted in the dry run" (plan:37) has only the manual
Task 5 behind it. Fix: name one stream per kind (per-report warnings with the report line; `prior … not found` and registry warnings on stderr), and
add a dry-run case with a garbled row asserting the unparsed count and the warning text.

**I-9. Predecessor for a skipped imported record differs from the spec.** plan:303-304 makes the in-memory rebuilt record the predecessor.
spec:77-79 says the record on disk is still loaded and the `.md` is re-parsed only for the aids. After a parser fix between runs (Task 5 Step 2,
plan:323) the rebuilt ids can differ from the ids on disk, and later records would chain to ids no file holds. Fix: predecessor findings come from
the `.json` on disk; the rebuild supplies only the aids.

**I-10. `imported` reaches code before the doc.** plan:27-28 and spec:47 require `docs/run-json.md` to gain the field first, and
`docs/run-json.md:8` states the same rule. Task 3 (plan:191) commits `buildRecord` writing `imported`; the doc edit is in Task 4 (plan:241-244).
Fix: move the `run-json.md` edit to the start of Task 3.

**I-11. The 100-reports failure has the wrong reach and no test.** plan:176-177 has `runIds(orderedNames)` throw for the whole list; spec:109 makes it
"a failure for that report", so earlier reports of the repo are still written (spec:82). No case in Task 3 or 4 covers it. Fix: state how the CLI
turns the throw into a chain stop at the 101st report of that day, and add a test for the throw and its message.

**I-12. Spec branches of the CLI with no test.** Task 4 tests one failure cause, no report card (plan:279-283); spec:80-81 lists three more, of which
an unreadable existing `.json` predecessor is separate logic. For the out-of-folder prior (plan:284-290) there is no case for a bare path with no link
(spec:307-308), a resolved path outside `--repo` (spec:308), a prior that names its own prior (spec:314), or the prior's `.json` already existing
(spec:314-315). Fix: add one case each.

**I-13. Header and card values with no assertion.** No test reads `census.topLanguages` (spec:122; plan:81-93), although the real headers write it
three ways (`ts 23,306 · md 22,927`, `json 1,063,213 (almost all …), ts 38,231`, `(ts 15,173 · tsx 8,535)`). The `**—**` skipped rows that plan:65
puts into `scoped-prior.md` (spec:102) have no `grade: null` assertion. spec:260 asks that each fixture's record match its card in `dims.run`,
`dims.skipped`, `overall.grade` and every C/I/M; only `bullets-heading.md`'s card is compared (plan:83). Fix: assert `topLanguages` per header
dressing, the `**—**` row, and the card equality for all five fixtures.

## Minor

- plan:252 Task 4 Consumes omits `validateRun`, which the CLI needs to fail a report (spec:80) and the tests use (plan:265).
- plan:172 Task 3 Consumes omits `SEVERITIES` and `CARRIED_REASONS`, which plan:29 says to reuse.
- plan:178-179 `Predecessor.reportPath` duplicates the `priorReport` argument of `buildRecord`; say which one fills the record.
- plan:148-151 no case for `not re-checked — auditor at line cap` → `carried-not-run` / `auditor at line cap` (spec:138).
- plan:152-155 no case for an entry's `Dimensions:` paragraph replacing the line's dimensions, or for the `Fix` label (spec:150-153).
- plan:145-147 `(was …)` is tested in the location and Status cells only; spec:169-170 also names the claim and a bullet's `; was …` suffix.
- plan:232 "ties go to the nearest line" has no test.
- plan:135-136 "severity `Minor` when the bullet names none": every bullet in the real excerpt names one, so this needs an inline case.
- plan:257-258 says the CLI cases build repos from the Task 1 fixtures, but the cases at plan:270-277 need hand-written `x.ts` rows.
- plan:189-198 does not assert `census.deadCode: null`, `census.stamps: []`, `notCovered`, `unparsed`, `tier`, `reportPath` or `overall`.
- plan:223 the card-mismatch case should hold a second dimension whose counts match, so "one warning naming `tests`" discriminates.
- plan:296 exit 2 is tested for a missing `--repo` only; spec:84-85 also names an unknown flag.
- plan:293 no case for "every report skipped → registered under `--write`" (spec:90).
- plan:31 uses `pnpm run test:skill`, the spec says `npm test` (spec:49); the plan is the one that matches `package.json`.

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 1-1 | FIX | lookout `2026-10-15-audit-2.md:45-46` holds the bullet list; 10-15 and 10-20 say `None.` |
| 1-2 | FIX | brickwright 10-31 holds tables, "143 files", `Census: 1212`; fixture now based on 10-31, bump-true left to the inline case |
| 1-3 | FIX | added `dot-paragraph.md` cases: plain 5-field line, italic label, Minor / Still open / Resolved tables |
| 1-4 | FIX | spec:244-249 lists four warnings; plan says four and tests the missing-tier/census one |
| 1-5 | FIX | range, aids and interrupted-run cases now hold a second open finding in the same file and dimension |
| 1-6 | FIX | three distinct dates, a two-dimension tier-3 case and a resolved/refuted predecessor case added |
| 1-7 | FIX | record-shape case now feeds a symbol-location row and a carried finding without `line` |
| 1-8 | FIX | streams named per kind in Task 4 Produces; dry-run case with a garbled row added |
| 1-9 | FIX | spec:77-79: on-disk record is the predecessor; the `.md` re-parse supplies aids only |
| 1-10 | FIX | `run-json.md` edit moved to the start of Task 3 |
| 1-11 | FIX | `runIds` maps past-100 names to `null`; CLI fails that report and stops the chain; test added |
| 1-12 | FIX | added unreadable `.json` predecessor, bare-path prior, outside-repo prior, chained prior and existing prior `.json` cases |
| 1-13 | FIX | added topLanguages, `**—**` row and five-fixture card-equality cases |
| M | FIX | Consumes now list `validateRun`, `SEVERITIES`, `CARRIED_REASONS`; added line-cap, `Dimensions:`/`Fix`, two-dim mismatch, unknown flag, all-skipped and hand-written-report notes |
| M | DECLINE | `Predecessor.reportPath` dup, tie test, `(was …)` in claim/bullet, extra census fields, `pnpm` vs `npm`: low risk, the implementer follows the spec |
