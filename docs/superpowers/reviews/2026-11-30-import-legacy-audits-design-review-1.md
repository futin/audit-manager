## Verdict: REVISE

Review 1 of `docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md` (referred to as `spec` below). Legacy reports were read from each
repo's `HEAD` (`git show`); `cad` = claude-agents-dashboard.

## What this proposes

A zero-dependency script, `skills/audit/import-legacy.mjs`, reads every markdown-only audit report in a repo's `audits/` folder and writes a schema-1
run record beside it, so the board can show those repos and chart their history without any board change. Grades, counts, dimensions, tier, census
topline and *Not covered* are copied from the report text; findings are parsed from three layouts (5-field lines, tables, bullets) and anything not
stated stays empty. Reports are processed oldest first so a finding that stays open keeps one id and its first-seen date, using a three-tier match
(`(was …)`, same file ±3 lines or overlapping range, sole open finding in that file and dimension). Findings in dimensions a partial run skipped are
carried forward as `carried-not-run`. It is a dry run unless `--write` is given, never replaces an existing `.json`, registers the repo on write, and
for ixray also converts one scoped prior under `apps/web/audits/` as the chain's first link.

## How the existing system works, per this document

The board reads only run records (`audits/<date>[-N]-audit.json`, validated by `validateRun`) plus the registry, counts markdown-only reports without
charting them, and is said to tolerate records with no cost, mode, buckets or commit. `/audit` writes a record per run through `runjson.mjs`;
`docs/run-json.md` is the schema's source of truth and new fields go there first. On a re-run, SKILL.md §3b prefers a `.json` prior over the markdown,
and `reconcile.mjs` sends every prior finding without a cited-file version to its auditor and carries findings whose dimensions did not run.
`register.mjs` exports the registry helpers and honours `AM_HOME`. Twenty-one legacy reports exist across four unregistered repos, plus one scoped
ixray report outside the root `audits/` folder.

## Verified as stated

- 21 reports: brickwright 2, cad 10, ixray 4, lookout 5; plus `ixray/apps/web/audits/2026-09-03-audit.md` (spec:9, 237).
- `RECORD_RE` shape and the board's sort by `runId` (`server/src/records/reader.ts:8`, `:85`); `-nogit` runId shape (`docs/run-json.md:15`).
- Exports reused: `validateRun`, `STATUSES`, `SEVERITIES`, `CARRIED_REASONS` (`skills/audit/runjson.mjs:20-27`), `DIMENSIONS`
  (`skills/audit/census.mjs:1408`), registry helpers (`skills/audit/register.mjs:17-83`).
- Card counting rule and open statuses (`docs/run-json.md:45`, `shared/derive.ts:4`); unparsed shown under Refuted (`client/src/lib/findings.ts:33`);
  the `.md` beside the record is served (`server/src/rows/rows.service.ts:98-106`).
- No `v` routes a prior to its auditor; no dimension run gives `carried-not-run` (`skills/audit/reconcile.mjs:44-58`).
- 8 of 21 headers carry only a language-prefixed "N LOC" (cad 10-15, 10-30, 10-30-2, 11-12, 11-23, 11-25, 11-27; ixray 11-06).
- lookout plain open counts 18 → 12 → 4 → 27; ixray 11-06 has 31 *Still open* rows from the scoped prior; cad 08-27 *Refuted* 4-field bold lines;
  `api.ts:646-986`, `transcript.ts:readTail`, `; was` bullet (cad 10-15:125), `re-checked — merged into this run's …` (cad 10-24:110),
  `*Dimensions:* bugs+architecture+tests` (cad 10-24:37), cad 11-29's later "bumped" sentence.

## Critical

### C1. spec:102 — a null `census.loc.total` crashes the board's Run view

The spec writes `census.loc` as `{ total: null, source: null, docs: null }` whenever the header has no unprefixed "N LOC". The Run view's summary
strip does `const num = (n: number) => n.toLocaleString('en-US')` (`client/src/views/Run/Facts.tsx:7`) and, when `loc` is an object with a null
`source`, returns `` `${num(loc.total)} total` `` (`client/src/views/Run/Facts.tsx:10-12`). `null.toLocaleString` throws, so the Run view fails to
render for that record. This affects 10 of the 21 real reports: the 8 the spec itself counts, plus both brickwright headers, which have no "N LOC"
figure at all (`brickwright/audits/2026-10-24-audit.md:3`). It contradicts the goal "the board renders with no board change" (spec:17-18) and the
non-goal's tolerance claim (spec:29-30), which lists cost, mode, buckets and commit but not LOC.

Fix: pick one and state it. Either write `census.loc: null` when the total is unknown (`Facts.tsx:11` then prints `–`), as an exception to the rule at
spec:83; or bring a one-line guard in `Facts.tsx` into scope and drop "no board change". Add an acceptance case that renders a record with no LOC
total.

## Important

### I1. spec:144 — `line: null` renders as `file:null` on the board

Symbol locations are written with `line` `null`. The board tests for `undefined` only: `f.line === undefined ? f.file : \`${f.file}:${f.line}\``
(`client/src/views/Run/FindingDetail.tsx:6`, `client/src/views/Trends/AgingList.tsx:18`), and `server/src/rows/trends.ts:58` passes null through. A
real open finding hits this: `cad/audits/2026-11-12-audit.md:219` (`server/lib/transcript.ts:readTail`). The next `/audit` would also splice
`<file>:null` into a known-findings line (`skills/audit/SKILL.md:465`). The spec also does not say how a row with no line matches a predecessor
(tiers 1 and 2 need a line; cad 11-23:245 is the *Resolved* row for this finding).

Fix: omit `line` for a symbol location (say so beside spec:83's rule), and state that such a row can match only by tier 3 or by an identical symbol.

### I2. spec:101 — the "first sentence only" bump rule gives the wrong value for a real report

`brickwright/audits/2026-10-24-audit.md:19` reads "**Overall: D.** The worst grade is F (tests). Only tests has F and seven dimensions ran, so the
overall grade is bumped one letter, from F to D." The first sentence after the grade says nothing about a bump, so the rule yields `false`; the report
says the bump applied.

Fix: read the first sentence in the Overall paragraph that mentions a bump, stopping before any sentence that names another date; add brickwright
10-24 to the `bump` acceptance cases (spec:229).

### I3. spec:94, 97-98 — bold markup in header values and card cells is not covered

Unwrapping is specified only for finding lines (spec:128). Real headers and cards carry bold too: `Tier: **deep**` and
`Tier: **deep, scoped to changes**` (brickwright 10-24:3, 10-31:3) do not "start with" `deep`, so both tiers become `null`; every ixray card writes
grades as `**F**` (`ixray/audits/2026-11-17-audit.md:16-23`), which is not an "`A`–`F` grade" as written, and the scoped prior writes skipped rows as
`**—**` (`ixray/apps/web/audits/2026-09-03-audit.md:18`).

Fix: state that emphasis markers and backticks are stripped from header values and card cells before the tier, grade and `—` rules apply; add one
acceptance case for each.

### I4. spec:102 — `files` from "N files" picks the wrong number in real headers

The header is one line in brickwright and lookout, and an earlier clause can hold another "N files": "every one of the 143 files changed … Census:
1212 files" (`brickwright/audits/2026-10-31-audit.md:3-4`), "deep over the 107 files changed … Census: 365 files"
(`lookout/audits/2026-10-31-audit.md:3`). Within the census segment, later figures also match ("131 test files").

Fix: read `files`, the LOC total and the language pairs only from the text after the `Census:` / `Census topline:` label up to the next header field,
and take the first "N files" there.

### I5. spec:127-131 — real finding layouts the three shapes do not cover

- Backtick-wrapped 5-field lines under `### <n>. <title>` headings: every Important entry of the scoped prior
  (`ixray/apps/web/audits/2026-09-03-audit.md:38-40`). Its findings are the predecessors of 31 rows in ixray 11-06, so missing them breaks the chain
  the last section exists for (spec:243-245).
- Several labels inside one paragraph, not at its start: "*Found by both bugs shards (merged).* **Failure scenario:** … **Fix:** … **Verification:**
  UPHELD …" (`cad/audits/2026-10-15-audit.md:30-33`, `:39-40`).
- The label `Verification (UPHELD):` (7 entries, e.g. `brickwright/audits/2026-10-24-audit.md:35`); the list has `Verification` and
  `Verification note (…)` only.
- Refutation text with no label, on the line after the bold finding line: "REFUTED — …" (`cad/audits/2026-08-27-audit.md:132-133`), in the fixture
  spec:217 names. As written its `verification` is `""`.

Fix: add these to the line shapes and the label rule (labels matched anywhere in an entry's prose, optional parenthetical, unlabelled `REFUTED`
paragraph as verification), with one acceptance case each.

### I6. spec:150-151 — no rule separates an unreadable finding line from prose

"A row whose dimension or file … cannot be read … goes to `unparsed`" and "Prose … are not findings and not unparsed" give no test for which is
which. The scoped prior's six *Refuted* entries are findings in a non-pipe form, `**1. \`apps/web/src/api.ts:1\` — "god file…"
(architecture+fe-be).**` (`ixray/apps/web/audits/2026-09-03-audit.md:188-191`); read as prose they vanish, against the anti-goal at spec:38-39.

Fix: define a candidate line (for example: any table body row, any bullet in *Still open*, any line with three or more ` | ` separators, any
bold line in *Refuted* holding a `file:line`), and send every candidate that fails to parse to `unparsed`.

### I7. spec:160-169 — tier order per row or across all rows is undefined, and it changes real output

"Trying these in order and taking the first that hits" reads as per row, in report order. Tier 3's "exactly one unmatched open finding" then depends
on which rows came first. `lookout/audits/2026-10-31-audit.md:49` (*Still open*, `server/src/bootstrap.ts:178`, architecture) should continue 10-24's
`bootstrap.ts:147`; when it is processed, 10-24's `bootstrap.ts:114` (architecture) is still unmatched, because its *Resolved* row comes later
(10-31:56), so tier 3 sees two candidates and the row gets a fresh id. Running tier 1 for all rows, then tier 2, then tier 3 matches it.

Fix: state that each tier runs over every unmatched row before the next tier starts, and add this case to acceptance (spec:221-222).

### I8. spec:143, 145-146 with 76-77 — match-only data is lost when the predecessor is loaded from a `.json`

Line ranges and `(was …)` are "for matching only (not a record field)", yet a skipped report's record is the predecessor on any re-run. cad's oldest
open finding depends on it: `server/lib/scan.ts:164-180` (10-24:89) to `scan.ts:175` (10-30:45) matches only through the range; from the stored
`line: 164` it fails tier 2, and tier 3 fails because 10-24 has three open architecture findings in that file (10-24:89-91). A run interrupted after
10-24 was written therefore produces different ids than one uninterrupted run.

Fix: when the predecessor record has `imported`, re-parse its `.md` for the match-only data (or store the range in the record and document it in
`run-json.md`).

### I9. spec:78-79 — a failed report in the middle of a chain

"That report is not written, the others are" does not say what the next report uses as its predecessor. If it uses the report before the failure, or
none, its *Still open* rows get fresh ids and wrong first-seen dates; because an existing `.json` is never replaced (spec:40), a later corrected run
cannot repair them.

Fix: stop that repo's chain at the first failed report (later reports are reported as not converted, exit 1), and say so.

### I10. spec:74-75, 89 — N and runId uniqueness for the two suffix forms

`RECORD_RE` accepts `<day>-2-audit.md`, `<day>-audit-2.md` and both together (`server/src/records/reader.ts:8`). The spec orders by "date, then N" and
derives `NN` from N without saying which suffix is N, so two same-day reports can get the same runId, and the board looks runs up by runId
(`server/src/rows/rows.service.ts:69`). "Unique per repo" is not guaranteed; N above 100 overflows two digits.

Fix: define the order key as (date, `-N-audit` number, `-audit-N` number), take `NN` from the report's position within its day, and fail a day with
more than 100 reports.

### I11. spec:247-251 — the scoped record's `repo`, `reportPath` and the root's `priorReport` are unspecified

The field table gives `repo` as the `--repo` path and `reportPath` as `audits/<name>.md` (spec:90, 100); the scoped section changes only `scope`. A
real scoped run records the package folder as `repo` and that folder's path from the repo root as `scope` (`docs/run-json.md:16-17`,
`skills/audit/scope.mjs:312`, `:359`). The spec also does not say how the header's link is resolved: its text is repo-relative and its target is
relative to `audits/` (`ixray/audits/2026-11-06-audit.md:8`), nor what happens when the named file does not exist.

Fix: state `repo` (`<repo>/apps/web`), `reportPath`, and the root record's `priorReport` value for this case; resolve the link target relative to the
report's folder; a named prior that does not exist is a warning and the chain starts at the root report.

### I12. spec:72-73, 78-79 — missing edge cases for registration and inputs

Not stated: the exit code and output when the registry is unreadable or the save fails (`register.mjs` only warns, `skills/audit/register.mjs:110`,
`:123`); whether the repo is registered when every report was skipped, when one failed, or when none exist; and what a `--repo` path that does not
exist, has no `audits/` folder, or has no matching report does (usage error 2, failure 1, or a no-op 0).

Fix: add one line per case to the CLI section and one acceptance case for an unreadable registry.

## Minor

- spec:237 is 195 columns; `CLAUDE.md:8` wraps authored prose at 160.
- spec:49 says `npm test`; the repo's command is `pnpm test` (`CLAUDE.md:5`, `package.json` `test` script calls `pnpm run`).
- spec:140-141 "~37 rows": ixray 11-17's Minor table has 30 rows (`:149-178`; the report itself says "30 new, 6 still open").
- spec:162: the `scan.ts` chain starts one step earlier, at `148-165` in cad 10-15:88.
- spec:56 "identical output every run" does not hold for `imported.at` (spec:88); say the timestamp is the one varying value.
- spec:241: the scoped-prior section sits under *Acceptance* and amends spec:74 ("Reports considered") and spec:155; move it into *Design*. The Intent
  still says 21 reports.
- spec:106: say `dimensions` holds only the dimensions in `dims.run` (`docs/run-json.md:39`).
- spec:212: the `run-json.md` sentence omits the other values an imported record changes: null `tier`, null `commit`, null census figures
  (`docs/run-json.md:20`, `:28`; `shared/types.ts` types them non-null).
- spec:165, 223: say a single line counts as a one-line range, so `x.ts:100-120` against `x.ts:110` is covered by "ranges overlap".
- spec:172: say n counts only findings that get a new id, as `assignIds` does (`skills/audit/runjson.mjs:55`).
- spec:190-191: findings dropped under this rule leave no trace; lookout 10-20 drops the open Important at `server/src/static.ts:56`
  (lookout 10-15:27) because `security` ran. Consider counting them in the dry-run output next to the unmatched rows (spec:176).
- spec:128: a location field naming two places, `server/lib/pending.ts:251-278, server/lib/plans.ts:166-193` (cad 08-27:140), has no stated reading.
- spec:122-123: a prior finding merged into a new finding and not listed (ixray 11-06:303, 11-27:210) loses its id and first-seen date; the spec
  implies this at spec:157-158 but does not say it.

## Checklist

1. Facts: mostly true; false or incomplete at spec:29-30 (C1), 101 (I2), 140 (Minor).
2. Contradictions: goal at spec:17-18 against the field values at spec:102 and 144 (C1, I1).
3. Edge cases: I7 to I12.
4. Copy: no user-facing copy is fixed by this spec; output wording is left to the builder (spec:261-262).
5. Scope: out-of-scope items are named; "no board change" depends on board behaviour that does not hold (C1, I1).
6. CLAUDE.md: zero-dependency ESM, realpath guard and `dimensions.md` untouched are respected; the 160-column wrap is broken once (Minor).

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 1-1 (C) | FIX | `client/src/views/Run/Facts.tsx:10-12` prints `num(loc.total)` for any object `loc`; spec now writes `census.loc: null` when the total is unknown |
| 1-2 | FIX | `FindingDetail.tsx:6` / `AgingList.tsx:18` test `line === undefined`; symbol locations now omit `line`, matching via tier 3 or `(was …)` |
| 1-3 | FIX | brickwright 2026-10-24:19 states the bump in its 2nd sentence; rule is now the first bump-mentioning sentence not naming another date |
| 1-4 | FIX | brickwright 10-24:3 `Tier: **deep**`; markup stripped from header values and card cells |
| 1-5 | FIX | brickwright 10-31:3-4 "143 files changed … Census: 1212 files"; census read only after the `Census:` label |
| 1-6 | FIX | scoped ixray 09-03:38-40 backtick line under `### 1.`; added heading form, backtick unwrap, multi-label paragraphs, `Verification (UPHELD)`, unlabelled UPHELD/REFUTED |
| 1-7 | FIX | ixray apps/web 09-03:188-191 bold-numbered Refuted entries; candidate-line rule added, failures go to `unparsed` |
| 1-8 | FIX | tiers now run across all unmatched rows before the next tier; lookout `bootstrap.ts` case added |
| 1-9 | FIX | an imported predecessor's `.md` is re-parsed for ranges / `(was …)`; interrupted-run case added |
| 1-10 | FIX | a failure stops that repo's chain; later reports not converted; case added |
| 1-11 | FIX | order key = date, N in either position, filename; NN = position within the day |
| 1-12 | FIX | `scope.mjs:359` runs from the package root; scoped `repo`/`scope`/`reportPath`/root `priorReport` stated; link resolved relative to the report folder; missing prior warns |
| 1-13 | FIX | edge cases for missing repo, no `audits/`, all skipped, chain stopped on first report, registry failure (`register.mjs:110,123`) |
