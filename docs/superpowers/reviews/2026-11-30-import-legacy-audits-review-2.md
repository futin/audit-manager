## Verdict: APPROVE WITH FIXES

Narrow re-check of the lines changed by `plan-r1.diff` in `docs/superpowers/plans/2026-11-30-import-legacy-audits.md` ("plan"), against
`docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md` ("spec"), the repo and the real legacy reports. No Critical findings. Five
Important findings, all about test values or tests that do not discriminate. Line numbers are those of the current plan file.

## Critical

None.

## Important

1. **plan:166 — the `Dimensions:` test value contradicts the spec.** The case reads "a `Dimensions: bugs, tests` paragraph … →
   `dimensions: ['bugs', 'tests']`". The spec gives the paragraph as `bugs+architecture+tests` (spec:152-153) and says dimensions are split on `+`
   (spec:173). A parser built to the spec turns `bugs, tests` into one unknown dimension, so the test fails or the implementer has to add a comma
   split the spec never asks for. I did not find a real report with a comma-separated `Dimensions:` paragraph in the ones I read (cad 2026-08-27,
   cad 2026-10-15, ixray 2026-11-27, brickwright 2026-10-31, lookout 2026-10-15-audit-2).
   Fix: write the case as `Dimensions: bugs+tests`. If a real report does use commas, change the spec first.

2. **plan:93-94 — the `topLanguages` case does not name its fixtures or values, and leaves out the header that discriminates.** "The bullet,
   bold-line and `·`-paragraph header fixtures" is ambiguous: `bullets-still-open.md` is named for its *Still open* bullets, but its header is a
   `·`-separated paragraph (lookout `audits/2026-10-15-audit-2.md:3`). That header is the one where a wrong reading shows: its census separates
   languages with the same `·` that separates header labels, `Census: 269 files, 33,153 LOC (ts 15,173 · tsx 8,535 · md 6,120 · css 2,883) ·
   Prior report: …`. A parser that splits the paragraph on `·` instead of reading "up to the next header label" (spec:122) stops at `ts 15,173`.
   brickwright's census (`audits/2026-10-31-audit.md:4`) separates languages with commas, so it does not catch that.
   Fix: name the four fixtures and their expected lists. For `bullets-still-open.md`: `files` 269, `loc.total` 33153, `topLanguages`
   `[['ts',15173],['tsx',8535],['md',6120],['css',2883]]`. For `dot-paragraph.md`: `[['json',1063213],['ts',41507],['md',18972],['tsx',4007],
   ['css',3757]]` (the `json` entry carries a parenthetical in the real header).

3. **plan:320 — the outside-`--repo` case passes without the containment check.** The case links `../../elsewhere/audits/<day>-audit.md` and
   expects "the `not found` warning, nothing written outside", but does not say the file exists. If it does not exist, an implementation with no
   "outside `--repo`" check (spec:308) gives the same warning for the missing-file reason, and the test pins nothing.
   Fix: state the layout. Build one tmp tree with `makeLegacyRepo` holding `inner/audits/<root>.md` and a real
   `elsewhere/audits/<day>-audit.md`, pass `--repo <tmp>/inner`, and assert the warning, that no `elsewhere/audits/<day>-audit.json` exists and
   that the root record's `priorReport` is `null`.

4. **plan:232 — "never carried" is not pinned.** The case puts a `resolved` / `refuted` predecessor finding at the row's file:line and expects
   "never matched, and never carried". A finding is carried only when all its dimensions are outside `dims.run` (spec:225-226). If the finding's
   dimension ran, it is absent whatever the implementation does about its status, so an implementation that carries closed findings passes.
   Fix: say the closed predecessor finding's dimension is outside this report's `dims.run`, and assert that the record holds no finding with its
   id.

5. **plan:321 — the chained scoped priors case has no asserted value.** "Both scoped records are written, chained" does not say what to check.
   The implementer has to work out the later scoped record's `priorReport` from spec:119 (relative to its own `repo`, `<repo>/pkg`, so
   `audits/<earlier>-audit.md`, not `pkg/audits/…`), and nothing checks that ids cross both hops.
   Fix: list the assertions: both `.json` files exist with `scope: 'pkg'`; the later scoped record's `priorReport` is
   `audits/<earlier>-audit.md`; a finding first listed in the earlier scoped report keeps its id and firstSeen in the later scoped record and in
   the root record.

## Minor

- plan:64 with plan:144-145 (the second is unchanged text). Every *Still open* bullet in lookout `2026-10-15-audit-2.md:45-50` names a severity,
  so "severity `Minor` when the bullet names none" cannot come from this fixture as excerpted. Move that clause to the inline cases. Dropping
  `2026-10-20` as a source is right: its *Still open* section is `None.` (`2026-10-20-audit.md:38`).
- plan:59 says "Minor tables". brickwright `2026-10-31-audit.md:45-67` has one Minor table, and its last column is `Verification`, not `Status`.
- plan:60 is wrapped short (a leftover line break after "no heading,").
- plan:180-183. Task 3 lists the `docs/run-json.md` edit under Files, but none of its five steps does the edit, and its commit message (plan:265)
  does not mention it. Add a step before Step 1. Task 4's commit message (plan:344) still says "docs", which now means the README only.
- plan:194. The message `more than 100 reports on <date>` is produced by the CLI, and no Task 4 case covers it. The Task 3 case at plan:207-208
  covers the `null`.
- plan:290. "One garbled line" must be a candidate shape (spec:177-187) to reach `unparsed`; plain prose would not. Name the shape, for example
  a line with four ` | ` separators and an unknown severity word, and assert the line appears verbatim in the record's `unparsed` (spec:292).
- plan:338-339. "Keyed by the on-disk ids" does not say what happens when the re-parse gives an id the file on disk does not hold. One clause is
  enough: aids for ids not on disk are dropped.

## Checked and found correct

- plan:27, plan:180, plan:267. The `docs/run-json.md` edit moved to Task 3, ahead of the first code that writes `imported`. The file has a
  `## Header` table (`docs/run-json.md:10`).
- plan:58-61. brickwright `2026-10-31-audit.md` has every layout listed: `Tier: **deep, scoped to changes**` and "143 files changed" (:3),
  `Census: 1212 files; LOC by language — …` with no total (:4), "no bump applies" (:20), a plain-paragraph 5-field line (:32),
  `*Failure scenario:*` (:34), a *Still open* table (:71-73) and a *Resolved* table (:77-118).
- plan:89-90. `files` 1212, `loc` null and `bump` false match that report. The bump-true case stays inline (plan:102), as spec:270 requires.
- plan:91. The scoped prior has `**—**` rows (ixray `apps/web/audits/2026-09-03-audit.md:18,20`).
- plan:159. `auditor at line cap` is in `CARRIED_REASONS` (`skills/audit/runjson.mjs:22`) and in spec:138.
- plan:188-189. `validateRun`, `STATUSES`, `SEVERITIES` and `CARRIED_REASONS` are exported from `skills/audit/runjson.mjs:20-22,27`.
- plan:193-195, plan:207-208. A `null` runId for a day's 101st report fits spec:109, and `validateRun` rejects a non-string runId
  (`runjson.mjs:31`).
- plan:200, plan:255. Four warnings, as spec:244-249.
- plan:217-218, plan:220-221, plan:225-231, plan:250-251, plan:302. The added fixture detail does what it says: three distinct dates, a second
  finding that rules out tier 3 in the range and aids cases, two dimensions for tier 3, and a second dimension with a matching count for the
  mismatch warning.
- plan:279-281. Registry warnings on stderr match `skills/audit/register.mjs:85,110,123`.
- plan:319, plan:322, plan:328-331. These follow spec:80-90 and spec:306-315.
- plan:277-278. `registryFile`, `readRegistry`, `upsertEntry` and `saveRegistry` are exported (`register.mjs:17,22,50,72`). The line is within
  160 columns in the current file.

## Rulings

| Id | Outcome | Evidence |
|---|---|---|
| 2-1 | FIX | spec:152-153, 173 split dimensions on `+`; case now `Dimensions: bugs+tests` |
| 2-2 | FIX | four fixtures named; lookout values pinned from `2026-10-15-audit-2.md:3` |
| 2-3 | FIX | outside-repo case now links an existing file and asserts no `.json` written and `priorReport` null |
| 2-4 | FIX | closed predecessor finding sits in a dimension not run; asserts its id is absent |
| 2-5 | FIX | chained scoped-prior case asserts scope, `priorReport` and id/firstSeen across both hops |
