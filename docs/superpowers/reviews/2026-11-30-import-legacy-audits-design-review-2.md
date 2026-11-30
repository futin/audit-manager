## Verdict: APPROVE WITH FIXES

Review 2 of `docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md` (`spec` below), read at `68f0055`. Legacy reports were read from each
repo's `HEAD` with `git show`; `cad` = claude-agents-dashboard. Repo code was read at `HEAD` of this repo.

## What this proposes

A zero-dependency script, `skills/audit/import-legacy.mjs`, converts each markdown-only audit report in a repo's `audits/` folder into a schema-1 run
record written beside it, so the board can list the four legacy repos and chart their history with no board change. Header values, the report card
and every listed finding are copied from the report text; what the report does not state stays empty, and lines that look like findings but cannot be
read go to `unparsed`. Reports are processed oldest first and *Still open* / *Resolved* rows are matched to the previous record in three tiers
(`(was …)`, same file within ±3 lines or overlapping ranges, the only open finding left in that file and dimension), so one defect keeps one id and
its first-seen date. Open findings in dimensions a partial run did not run are carried as `carried-not-run`. The script is a dry run unless `--write`
is given, never replaces a `.json`, stops a repo's chain at the first failed report, registers the repo, and for ixray also converts one scoped
report under `apps/web/audits/` as the chain's first link without giving it a board row.

## How the existing system works, per this document

The board reads only run records (`audits/<day>[-N]-audit[-N].json`, accepted when `validateRun` passes) and the registry; a markdown report with no
record is only counted. It reads optional fields defensively, so a record without cost, mode, buckets, commit or LOC renders, and the Run view serves
the `.md` beside the record. `/audit` writes records through `runjson.mjs`, with `docs/run-json.md` as the schema's source of truth. On a re-run,
SKILL.md §3b takes a sibling `.json` as the prior instead of the markdown, and `reconcile.mjs` sends a prior finding with no cited-file version to
its auditor and carries one whose dimensions do not run. `register.mjs` exports the registry helpers, honours `AM_HOME`, and only warns on failure.

## Verified as stated

- 21 reports (brickwright 2, cad 10, ixray 4, lookout 5) plus `ixray/apps/web/audits/2026-09-03-audit.md`; none has a `.json` sibling (spec:9, 286).
- `RECORD_RE` (`server/src/records/reader.ts:8`), runs sorted by `runId` (`:85`), the row copy quoted at spec:8 (`client/src/lib/rows.ts:46`).
- Board tolerance: cost (`client/src/views/Run/Facts.tsx:45`), buckets and mode (`client/src/views/Run/ReportCards.tsx:13-15,31,38`), commit and tier
  (`client/src/views/Run/RunView.tsx:60`, `shared/derive.ts:21-37`), `loc: null` (`Facts.tsx:10-12`), omitted `line` (`FindingDetail.tsx:6`,
  `AgingList.tsx:18`), `unparsed` under Refuted (`client/src/lib/findings.ts:33`).
- `validateRun`, `STATUSES`, `SEVERITIES`, `CARRIED_REASONS` (`skills/audit/runjson.mjs:20-48`), `DIMENSIONS` incl. `runtime`
  (`skills/audit/census.mjs:1408`), registry helpers and the two warning lines (`skills/audit/register.mjs:17-83`, `:110`, `:123`), `scopePathOf`
  (`skills/audit/scope.mjs:312,359`), `helpers.mjs` exists.
- Header dressings: `- **Tier:**` (cad), `**Tier:**` (ixray), `Tier:` in a `·` paragraph (brickwright, lookout); `Tier: **deep**`
  (brickwright 10-24:3); `**F**` cards (ixray); `**—**` skipped rows (scoped prior :18, :20).
- `bump`, recomputed for all 22 reports from the rule at spec:121: every value agrees with the report (true for brickwright 10-24, cad 10-30,
  cad 11-27, lookout 10-15, 10-15-2, 10-20, 10-24; false elsewhere, including cad 11-29).
- Status cells: `re-checked`, `re-checked — merged into this run's …` (cad 10-24), `not re-checked — dimension not run` (cad 10-30-2, 3 rows),
  `still open` (ixray 11-17, falls to the default). Partial runs: lookout 10-15-audit-2 ran fe-be and bugs, 10-20 ran bugs and security.
- ixray 11-06:8 link text and target as quoted at spec:300; 31 `re-checked` rows (ixray 11-06:268-303).
- The `scan.ts` chain 164-180 → 175 → 175 → 198 → 206 → 198 → 198 → 197 (cad 10-24:89 … 11-29:110).
- Not checked: "~49 rows unmatched under strict ±3" (spec:195) needs the parser to exist.

## Critical

None.

## Important

### I1. spec:168 — `(was …)` in the Status cell is not read, and real rows carry it there

The spec reads `(was file:line)` from "the location cell, the claim, or a bullet's `; was …` suffix". cad's last two reports write it in the
**Status** column: `re-checked (was \`server/lib/scan.ts:198\`)` (cad 11-29:110), and five rows in cad 11-27 (`:86-91`), three in cad 11-29. Two of
them name a different file, so only tier 1 can match them: `docs/guides/learning/hooks/guide/stop-loop.md:191` `(was …/held-socket.md:38)`
(cad 11-27:90). As written those rows miss tier 1, fail tier 2 (other file) and tier 3 (other file), and get a fresh id and a first-seen date of the
previous report, which breaks the goal at spec:21-22 for cad's oldest docs findings.

Fix: add the Status cell to the places `(was …)` is read from, and add an acceptance case with `re-checked (was y.ts:10)` in the Status column.

### I2. spec:204-205, 270-271 — the tier-order example and its test do not exercise the rule

The spec says lookout 10-31's *Still open* `bootstrap.ts:178` "should match 2026-10-24's `bootstrap.ts:178`". 10-24 has no finding at that line: its
architecture findings in the file are `bootstrap.ts:114` and `bootstrap.ts:147` (lookout 10-24:35-36), and the row continues `:147`. That is why the
rule is needed: 178 is outside ±3 of 147, so only tier 3 matches it, and only after the *Resolved* row `:114` (lookout 10-31:56) has taken its
predecessor in tier 2. The acceptance case copies the wrong value ("a predecessor holding `b.ts:114` and `b.ts:178`, with a *Still open* row
`b.ts:178`"): both rows then match in tier 2 by equal line, and the test passes with per-row tier order too.

Fix: predecessor `b.ts:114` and `b.ts:147`, same dimension; *Still open* row `b.ts:178` listed before *Resolved* row `b.ts:114`; expect 178 → the
`:147` finding's id. Correct the prose at spec:204-205 to `bootstrap.ts:147`.

### I3. spec:154-155 — table cells holding an escaped pipe (`\|`) have no stated reading

Table rows are split into columns "located by header name". Five real rows hold `\|` inside a cell, e.g. `` `recs\|all` `` in a *Still open* claim
(ixray 11-27:186), and one row each in cad 11-27, cad 11-29, ixray 11-17 and lookout 10-31. Split on every `|`, such a row has more cells than the
header, the claim is cut short and the Status cell shifts; the row still yields a finding, so it is neither `unparsed` nor warned about.

Fix: state that `\|` is a literal pipe inside a cell (unescaped in the stored text), that a body row whose cell count differs from the header's goes
to `unparsed`, and add one acceptance case.

## Minor

- spec:286 is 195 columns; `CLAUDE.md:8` wraps authored prose at 160 (raised in review 1, still open).
- spec:49 says `npm test`; the repo's command is `pnpm test` (`CLAUDE.md:5`, `package.json` `test` script) (raised in review 1, still open).
- spec:161-162 "~37 rows": ixray 11-17's Minor table has 30 rows (`:149-178`; the report says "30 new, 6 still open") (raised in review 1).
- spec:175 says "the seven findings sections"; the table at spec:135-140 names six (Critical, Important, Minor, Still open, Resolved, Refuted).
- spec:118: lookout's partial runs write `—` rows with the note "Not requested (this run: …)" (lookout 10-15-audit-2:9-15, 10-20:9-13); they become
  `dims.skipped` with that note as the reason, though `docs/run-json.md:23` defines the field as dimensions recon skipped. Say this is intended.
- spec:240-242: the warning assumes a multi-dimension finding counts in each dimension. cad 11-23 … 11-29 and lookout 10-24 count it once, under the
  first dimension (cad 11-27:22, lookout 10-24:18-19), so the warning fires on a correct parse. Say so, or it reads as a parser fault.
- spec:150-152: a label is defined by form (bold or italic, ends in `.` or `:`), but only five are mapped to fields. `**Merged:**`
  (cad 11-12:34) and `*Found by both bugs shards (merged).*` (cad 10-15:30) fit the form; say whether an unmapped label ends the previous field and
  what happens to its text.
- spec:156-157: two bullets inside a table-era *Still open* section (`- Minor | architecture | …fieldStats.ts:257 — merged into …`,
  ixray 11-09:146-147) are candidates; shape 3 is described for "older reports" only. Say whether they parse as bullets or go to `unparsed`.
- spec:168: say whether a `(was …)` found in the claim is removed from the stored claim (brickwright 10-31:73 has it there).
- spec:122: `files` from "N files" does not say "the first"; cad 11-12:5 has "843 files … 257 test files over 315 source files" inside the census
  text. The same text holds "over 315" and "against 165" (ixray 11-17:6), which a loose `lang N` pattern reads as language pairs.
- spec:123: *Not covered* bullets are hard-wrapped over several lines in brickwright (10-24:131-132); say continuation lines are joined.
- spec:199, 260: say a single line counts as a one-line range, so `x.ts:100-120` against `x.ts:110` falls under "ranges overlap" (review 1).
- spec:75: "the number in either position" has no reading for `<day>-2-audit-3.md`, which `RECORD_RE` accepts (`server/src/records/reader.ts:8`).
- spec:88-91: a repo with no reports is registered although it shows as a row with no record, and the next bullet refuses to register a failed
  chain for that same reason. Both behaviours are defined; the stated reason does not hold for both.
- spec:223 with 77-79: a carried finding keeps "id, firstSeen, severity, file, line, claim and evidence" but not its range or `(was …)`. Say the
  match aids are dropped at a carry in an uninterrupted run too, or the interrupted-run guarantee at spec:79 does not cover carried findings.
- spec:232-233: "routes every one of them to its auditor" holds only for open findings with a dimension that runs; `reconcile.mjs:45-47` carries the
  others first. A finding with no `line` also reaches the known-findings splice `<file>:<line>` (`skills/audit/SKILL.md` §3b).
- spec:72: the existence check and the rename are two steps; a `.json` written between them (a concurrent `--write` or a live `/audit`) is
  replaced. Writing with an exclusive link/`wx` closes it.
- spec:196: the `scan.ts` chain starts at `148-165` (cad 10-15:88) and holds two more steps than listed (review 1).

## Checklist

1. Facts: true except spec:204-205 (I2) and spec:161-162 (Minor). spec:195's "~49" not checked.
2. Contradictions: the example at spec:204-205 and the test at spec:270-271 against the rule at spec:203 (I2); "seven" at spec:175 (Minor).
3. Edge cases: I1, I3; the rest are Minor.
4. Copy: no user-facing copy is fixed here; `no legacy reports`, `skip — <name>.json exists` and `prior <path> not found` are each used once and
   consistently. Warning wording is left to the builder (spec:314-315).
5. Scope: out-of-scope items are named; nothing in scope depends on a board change (verified against the client code above).
6. CLAUDE.md: zero-dependency ESM, realpath main guard, `dimensions.md` untouched and a read-only board are respected; the 160-column wrap is
   broken at spec:286 and the test command is misnamed at spec:49 (both Minor).

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 2-1 | FIX | cad 2026-11-27:86-91 Status cells read `re-checked (was …)`; Status cell added as a `(was …)` source, case added |
| 2-2 | FIX | lookout 2026-10-24:35-36 holds `bootstrap.ts:114` and `:147`, no `:178`; example and acceptance case corrected so only across-row tiers pass |
| 2-3 | FIX | ixray 2026-11-27 holds `recs\|all`; escaped pipe rule and cell-count → `unparsed` rule added, case added |
