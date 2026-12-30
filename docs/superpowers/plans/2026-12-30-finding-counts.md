# Finding counts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new finding says whether its line is recent or old, and all files without a current coverage measurement are one finding that still weighs what it
did.

**Architecture:** A new leaf module `skills/audit/origin.mjs` dates cited lines with one hardened `git diff` per baseline, called by `runjson.mjs`.
`census-findings.mjs` files one `tests-stamp` Minor carrying `standsFor`; `grade.mjs` weighs it by that number and the record keeps the weight as
`minorsWeighed`. The report, the server's trends and the board read the three optional fields.

**Tech Stack:** Node ESM without dependencies (`skills/`), Nest + Jest (`server/`), React + Jest/Testing Library (`client/`), git.

**Spec:** `docs/superpowers/specs/2026-12-30-finding-counts-design.md` — read the section a task names before writing its tests. Where this plan and the spec
disagree, the spec wins; say so in the task report.

**Plan convention (overrides superpowers' step format):** steps give behaviour, signatures, exact values and test cases, never literal test or implementation
code. The implementer writes both and may disagree with a detail, with a reason. Size hints are soft.

## Global Constraints

- `skills/` scripts are zero-dependency Node ESM; nothing there imports an app dependency. `run-schema.mjs` imports nothing.
- `skills/audit/references/dimensions.md` does not change. No change to the score formula, weights or bands.
- Anti-goal: for the same census, dimension and overall scores equal those of the per-file findings.
- Every git call goes through `gitSafe`; a revision from a record passes `isCommitId` first. A missing origin never blocks the record.
- `origin`: `introduced` | `older`. New key: `tests-stamp`. `standsFor` and `minorsWeighed` are whole numbers of at least 1. Schema stays 1.
- New settle texts start `tests-sync` or `not re-checked`.
- Prose wraps at 160 columns, commit bodies at 72. Lasting docs and code comments never cite `docs/superpowers/`.
- Run only the suites a task touches: `node --test --import ./skills/audit/test/tmp-cleanup.mjs <files>` for skills; `TZ=Europe/Berlin
  NODE_OPTIONS=--experimental-vm-modules npx jest <files>` for the app; `pnpm typecheck` after a TypeScript change. CI is the full gate.
- Commit by path at the end of each task (never `git add -A`). Do not push.

## Review Focus

1. The merge step runs twice on the same state (a resumed audit): the second run changes nothing and `tests-stamp` keeps its id. → Task 3
2. The baseline is not in the clone (shallow or fresh checkout): the record is written, the finding has no origin. → Task 4
3. An `/improve` or board reader meets a record whose newest run did not measure tests: the state's `minorsWeighed` survives the fold. → Task 2
4. A finding in two dimensions under the Run page's dimension filter: the count line counts it once in each filter and once in All. → Task 8
5. A run whose only new findings are script-filed: no origin anywhere, so every surface renders as today. → Tasks 5, 7, 8, 9

## File map

| File | Change | Task |
|---|---|---|
| `docs/subsystems/run-json.md`, `skills/audit/run-schema.mjs`, `skills/audit/state.mjs` (validateState), `shared/types.ts` | Modify | 1 |
| `skills/audit/grade.mjs`, `skills/audit/runjson.mjs`, `skills/audit/state.mjs` | Modify | 2 |
| `skills/audit/census-findings.mjs` | Modify | 3 |
| `skills/audit/origin.mjs`, `skills/audit/test/origin.test.mjs` | Create | 4 |
| `skills/audit/runjson.mjs`, `skills/audit/git.mjs` (header comment), `skills/audit/test/git-hardening.test.mjs` | Modify | 4 |
| `skills/audit/render-report.mjs`, `skills/audit/references/report.md` | Modify | 5 |
| `skills/tests-sync/tools/worklist.mjs`, `skills/tests-sync/SKILL.md`, `skills/audit/SKILL.md`, `skills/audit/references/merge.md`, `skills/improve/references/specialists.md` | Modify | 6 |
| `shared/derive.ts`, `shared/types.ts`, `server/src/rows/trends.ts` | Modify | 7 |
| `docs/design/mockups/{Run,RunFinding,State,Trends}.dc.html`, `docs/design/mockups/html/`, `docs/design/mockups/00-mock-audit.md`, the canvas | Modify | 0 |
| `client/src/lib/findings.ts`, `client/src/components/{FindingRow,FindingModal}.tsx`, `client/src/views/Run/{FindingsList,ReportCard}.tsx`, `client/src/views/State/DimensionCard.tsx` and their css | Modify | 8 |
| `client/src/views/Trends/OpenBars.tsx`, `Trends.css` | Modify | 9 |

---

### Task 0: Mock boards

Done by the session that holds the artifact tools, not by a subagent. Independent of Tasks 1–7; must be committed before Tasks 8 and 9.

- [ ] Read `.claude/rules/design.md`. Open the canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), list its files, and compare the four
  boards with `docs/design/mockups/`. If the canvas is newer than the repo, start from the canvas copy.
- [ ] Edit in place, with the spec's section 3 as the content:
  - `Run`, `RunFinding`: the count line under the tabs (New tab only); row tags `new · introduced`, `new · older code`; one `tests-stamp` row with the tags
    `tests`, `coverage`, `212 files`, `new`; the Found cell's title `1 Minor finding, weighed as 212`; the sample numbers agree with each other
    (parts sum to the New count).
  - `RunFinding`: the dialog status `new in this run · introduced since the last audit`; a second drawn state for `tests-stamp` with 20 cited files, then
    `and 192 more`. If the board has no room for a second state, record it in `00-mock-audit.md` instead.
  - `State`: the tests card's Open row ends with muted `weighs 212`.
  - `Trends`: `+1 +27 −5` under the bars that have a split, `+28 −5` under at least one older bar; the caption `+introduced +other new −resolved`; the tooltip
    text of the spec; columns at least 84 px wide (room for `+12 +342 −211`).
- [ ] Publish the boards to the same canvas (no second canvas, no extra page), copy them into `docs/design/mockups/`, run `node docs/design/render-mocks.mjs`,
  and look at the four renders.
- [ ] Add `finding-counts` rows to `00-mock-audit.md` for what the boards do not draw: old records without a split, *not dated* findings, the `older` dialog
  status.
- [ ] Commit: `docs(design): draw new versus older findings and the coverage stamp`.

### Task 1: Record contract

**Files:** see the map. **Tests:** `skills/audit/test/run-schema.test.mjs`, `state.test.mjs`, `contract-docs.test.mjs`.

**Produces:** `Finding.origin?: 'introduced' | 'older'`, `Finding.standsFor?: number`, `DimensionResult.minorsWeighed?: number`, measured
`StateEntry.minorsWeighed?:
number`, `AgingItem.standsFor?: number` in `shared/types.ts`; the same fields accepted and checked by `validateRun` / `validateState`.

- [ ] First, `run-json.md`: the finding table gets `origin` (who has one, the baseline, when it is left out) and `standsFor`; the dimension table and the
  `state.dims[dim]` table get `minorsWeighed` (the weight of all the dimension's Minors, only when it differs from `M`); `key` lists `tests-stamp`;
  `verification` lists the three new texts: `not re-checked — coverage is not current`, `tests-sync: every source file measured`, `tests-sync: remaining files
  have their own findings`. Say that the score uses `minorsWeighed ?? M`.
- [ ] Failing tests for `validateRun`: a record without the fields is valid; `origin: "introduced"` and `"older"` on a `new` unkeyed finding are valid; errors
  for `origin: "recent"`, for an origin on a `still-open` finding, for an origin on a keyed `new` finding; `standsFor` 1 and 212 valid, 0, -1, 1.5 and `"2"`
  errors; `dimensions.tests.minorsWeighed` 284 valid, 0, 1.5, null errors. For `validateState`: the same for `state.dims.tests.minorsWeighed`. Each error names
  the finding or the dimension, in the style of its neighbours. In `contract-docs.test.mjs`, `tests-stamp` and the three new texts join the existing pin of keys
  and settle texts (near line 157).
- [ ] Implement, add the types (update the `key` comment in `shared/types.ts` to name `tests-stamp`), run the suites and `pnpm typecheck`.
- [ ] Commit: `feat(audit): record contract for origin and grouped coverage`.

### Task 2: The score weighs what a finding stands for

**Files:** `grade.mjs`, `runjson.mjs`, `state.mjs`. **Tests:** `grade.test.mjs`, `runjson.test.mjs`, `state.test.mjs`.

**Produces:** `minorsWeighed(findings, dim): number` in `grade.mjs` — over graded Minor findings of `dim`, the sum of `standsFor ?? 1`. `countSeverities` is
unchanged.

- [ ] Failing tests:
  - `minorsWeighed`: two plain Minors and one `standsFor: 212` in `tests` → 214, while `countSeverities` gives `M: 3`; a `carried-not-run` and a `resolved`
    finding with `standsFor` add nothing; an Important with `standsFor` adds nothing; a second dimension is counted on its own.
  - `gradeRun`: C 0, I 1, 72 plain Minors and one `standsFor: 212`, source LOC 31 660 → `tests` score 10, the same as 284 plain Minors; with the
    `standsFor` removed it is 28 (this pins the anti-goal's size).
  - `buildRun`: that input gives `dimensions.tests` `M: 73`, `minorsWeighed: 284`; with only plain Minors the key is absent; `standsFor` on a finding is
    copied to the record, and absent when absent.
  - `regradeRun` on a record without scores: (source LOC 31 660, C 0, I 1) with `minorsWeighed: 284` and `M: 73` it scores 10, without it 28.
  - `applyRun`: the measured entry copies `minorsWeighed` when there and has no such key otherwise; after a later run that did not measure tests, the entry
    still has it.
- [ ] Implement. `gradeDimension` keeps its signature: callers pass the weighed number as `M`. Refresh the header comments that say what the Minor term counts.
- [ ] Commit: `feat(audit): weigh a grouped Minor by the files it stands for`.

### Task 3: One finding for coverage that is not current

**Files:** `census-findings.mjs`. **Tests:** `census-findings.test.mjs` (existing cases from line 496 on change with the wording; `dimOfKey` is pinned at line
658). Spec §2 is the contract, including its phrase table.

**Consumes:** `standsFor` weighing from Task 2.

**Design (the spec leaves it to the builder):** the *file* step files the stamp for all rows neither `covered` nor `below`. The *merge* step knows the priors:
it works out which open `tests-sync:<path>` priors are gaps on such a row, and replaces the filed stamp by one built from the remaining rows — same function,
fewer rows — or drops it when none remain. The gap check (`tests-sync: [fresh ]<sha>; uncovered …` or `…; never loaded`) sits beside the code that writes
that text.

- [ ] Failing tests, *file*:
  - Each row of the spec's phrase table alone, one file: claim `1 source file has no current coverage: <phrase> (1)`; the stamp and fresh forms of `new`; no
    measured commit → `since the last measure`.
  - The 12-11 mix (129 inputs, 16 source, 2 new; stamp `1a2b3c4…`): the exact claim in the spec; `standsFor` 147; `cited` has the 147 paths in path order;
    `file` `.tests-sync/plan.json`, `line` 1, `severity` Minor, `key` `tests-stamp`, `fix` `Run /tests-sync to measure and stamp again.`
  - Equal counts: the phrase table's order decides.
  - Evidence: seven changed inputs → the first five and ` (+2 more)`; failed suites; an unreadable snapshot with its error; `no snapshot`; a fresh measure.
  - An unknown state `odd` joins the stamp as `reported odd by tests-sync`; a known state with an unknown `why` too.
  - Only `below` rows: no `tests-stamp`, their findings as today. All covered: nothing.
  - `scopePath` `packages/a` → `file` `../../.tests-sync/plan.json`.
- [ ] Failing tests, *merge*:
  - Filed and no prior → `new`, verification `census-verified`, `standsFor` and all `cited` kept, `fix` kept.
  - A `tests-stamp` prior → `still-open` with its id and this run's claim.
  - Old per-file stale priors `F-a` (firstSeen 12-05), `F-b` (12-01), `F-c` (12-01), record order a, b, c → the stamp is `still-open` with `priorId` `F-b` and
    its
    `firstSeen`; `F-a` and `F-c` are `resolved`, `tests-sync: duplicate of F-b`.
  - A `tests-stamp` prior beside old per-file stale priors: the `tests-stamp` prior keeps the id.
  - A gap prior on `src/x.ts` whose row is now stale: it comes back `carried-unchanged`, `not re-checked — coverage is not current`, own claim and evidence; the
    stamp's count, `cited` and `standsFor` leave `src/x.ts` out. Next run `below` again → same id, `still-open`. Next run stale again → carried again.
  - A gap prior in a measured but unknown state row: also carried.
  - Two stale files, both with gap priors → no stamp; a `tests-stamp` prior is then `resolved`, `tests-sync: remaining files have their own findings`.
  - Every file measured → `resolved`, `tests-sync: every source file measured`. Plan gone → `tests-sync plan removed`.
  - Plan unreadable, tests section missing, census error for tests: a `tests-stamp` prior is `carried-unchanged`, `not re-checked — tests-sync unavailable`,
    with
    `standsFor` and `cited` paths kept. Tests not run: `carried-not-run`, both kept.
  - No `census-findings.json`: the same result as with it. Merge run twice: the second output deep-equals the first.
  - `dimOfKey("tests-stamp")` is `tests`; docs and dependency keys as before; an old unknown key is still docs.
- [ ] Failing test, score (the anti-goal guard; put it in one named test block): for each shape build the census, run *file* + *merge* + `gradeRun`, and compare
  the
  dimension and overall scores with the same census graded as one plain Minor per non-covered row: 12-23 (212 `plan-changed`, plus 72 other Minors and one
  Important, LOC 31 660, both 10); 12-11 (129 + 16 + 2, LOC 30 000, both 17); three stale rows, one with a gap prior; an unknown state; a stamp carried over
  an unreadable plan and over a census error (equal to the prior run's score). Add a second dimension with a different score so the overall is checked too.
- [ ] Implement; refresh the file's header comment and the settle-text comment. Run `census-findings`, `reconcile`, `settle`, `runjson`, `census-tests-sync`
  suites.
- [ ] Commit: `feat(audit): file one finding for coverage that is not current`.

### Task 4: Origin of a new finding

**Files:** create `skills/audit/origin.mjs` and `test/origin.test.mjs`; modify `runjson.mjs`, `git.mjs` header, `git-hardening.test.mjs`, `runjson.test.mjs`.
Spec §1.

**Produces:** `originsOf({ repo, findings, baselines }): ("introduced" | "older" | undefined)[]`, one per finding, in order; `repo` is `manifest.repo`;
`baselines` maps a
dimension to a commit or undefined. It skips findings that are not `new` or have a `key`. It never throws. `origin.mjs` imports only built-ins and `git.mjs`.

**Git calls**, checked in a probe repo with git 2.56:
`-c core.quotePath=true diff --text -O/dev/null
--no-textconv --no-ext-diff --ignore-submodules=dirty --submodule=short --no-color --src-prefix=a/ --dst-prefix=b/ -U0
--inter-hunk-context=0 --diff-algorithm=myers --indent-heuristic -l1000 -w -M50% --relative --end-of-options <baseline>
--`, once per distinct baseline; and `ls-tree -r
--name-only -z <baseline>` (relative to the audited folder), once per baseline and only when a cited file is not in the diff. Timeout 60 s, `maxBuffer` 256 MiB.
Read hunks by their counts, so content never looks like a header. Unquote git's C-style paths (octal escapes are UTF-8 bytes); an unquoted `+++` path with a
space ends in a tab.

- [ ] Failing tests on real tmpdir repos (helpers in `test/helpers.mjs`), one case each from the spec's *Origin* list, with these results: line in an added
  range
  `introduced`; the line before and the line after it `older`; whitespace-only change `older`; pure rename `older`; rename with an edit: the edited line
  `introduced`, another `older`; new tracked file `introduced`; untracked file `introduced`; uncommitted edit `introduced`; `sp ace.txt` and a name with a
  quote, a tab
  and `é`: right answer on both sides; an added line `++ b/evil` in a file followed by another changed file: neither is misread; two dimensions with
  baselines that disagree `older`; both new `introduced`; one baseline undefined: the other decides; one baseline not in the clone and the other `introduced`:
  undefined, the other `older`: `older`; no baseline, `HEAD~1`, `--output=x`, a hex id not in the clone: undefined; no line: new file `introduced`, untouched
  file `older`, changed file undefined, renamed file undefined; `repo` undefined: undefined; same commit and clean tree `older`; a cited file that is nowhere:
  undefined; `repo` a subfolder with paths relative to it; `repo` a linked
  worktree
  whose tree differs from the main checkout; no git: undefined; a pure deletion before the line: `older`.
- [ ] Failing hardening tests: textconv, `diff.external`, a filter driver and fsmonitor set in the checkout write no marker; `diff.noprefix`,
  `diff.mnemonicPrefix`,
  `diff.context`, `diff.interHunkContext`, `diff.renames=false`, `diff.renameLimit=1`, `diff.algorithm`, `diff.orderFile` naming a missing file,
  `color.ui=always`, `diff.relative=false`
  and `*.txt diff=bin` with `diff.bin.binary=true` change no answer. Check the new argv against every key and hook in the `git.mjs` header and name `origin.mjs`
  in its
  list of calls that print a patch.
- [ ] Failing tests in `runjson.test.mjs`: with a sibling record that measured `bugs` at an older commit, a new `bugs` finding on a changed line gets `origin:
  "introduced"` in the written record; `db`, measured in an even older sibling, uses that sibling's commit; a retry's own earlier record is not a baseline;
  with no sibling no finding has one; a `still-open` and a keyed finding have none; a baseline missing from the clone still writes the record.
- [ ] Implement. In `main`, take the state before this run from the call that already folds the siblings, and set `origin` after `buildRun`, before validation.
- [ ] Commit: `feat(audit): say whether a new finding's line is new or old`.

### Task 5: Report

**Files:** `render-report.mjs`, `references/report.md` (its sample and rules). **Tests:** `render-report.test.mjs`. Spec §3 *The parts of `new`*, *Report*.

- [ ] Failing tests: 1 introduced, 26 older, 1 keyed → the line
  `New: 28 — 1 introduced since the dimension's last audit, 26 in older code, 1 filed by a script.` directly
  under the report card's table and overall line; four distinct parts →
  `New: 35 — 2 introduced since the dimension's last audit, 26 in older code, 3 filed by a script, 4 not dated.`; 0 introduced and 3 older →
  `New: 3 — 0 introduced since the dimension's last audit, 3 in older code.`;
  a Critical and an Important entry each have `**Origin:** introduced` (or `older`), none when undated; the Minor table has a last column `Origin` with
  `introduced`, `older`, `–`; the
  card's cell
  `0 / 1 / 73 (weighs 284)`; a record with no origin (keyed `new` findings only included) renders byte for byte as before: no line, no column.
- [ ] Implement, commit: `feat(audit): show new versus older findings in the report`.

### Task 6: Fix pass and skill texts

**Files:** `worklist.mjs`, and the four markdown files in the map. **Tests:** `skills/tests-sync/test/worklist.test.mjs`, the `skill-doc` suites of audit,
tests-sync and improve.

- [ ] Failing tests: default mode with an open `tests-stamp` citing `src/a.ts` and `src/b.ts` and `file` `.tests-sync/plan.json`: both sources are listed with
  the finding's id, the plan
  file is not, and `--limit 2` returns the two sources; a normal tests finding still contributes its `file`; a `tests-stamp` whose status is `resolved` adds
  nothing;
  a pin that passes already: `--findings` with `["tests-stamp"]` drops it with the existing message.
- [ ] Implement, then the texts: `skills/audit/SKILL.md` (one keyed Minor per `below` file; one `tests-stamp` for all others, with `standsFor`; the `census`
  route's key list),
  `references/merge.md` (the `tests-stamp` settle texts and the carried gap), `skills/tests-sync/SKILL.md` (default worklist takes the cited files of
  `tests-stamp`),
  `specialists.md` (`tests-stamp` is not passed to `worklist --findings`; `skipped`, note `a stamp, not a file: the next fresh measure settles it`; it is not a
  judgment
  finding).
- [ ] Commit: `feat(tests-sync): work the files a coverage stamp finding stands for`.

### Task 7: Shared counts and the trends API

**Files:** `shared/derive.ts`, `shared/types.ts`, `server/src/rows/trends.ts`. **Tests:** `test/server/trends.test.ts` (and the derive suite where one exists).

**Produces:** `type NewParts = { introduced: number; older: number; script: number; undated: number }` in `shared/types.ts`; in `shared/derive.ts`
`countNewParts(findings): NewParts` (status `new` only; a `key` → script, else by origin) and `newParts(findings): NewParts | null` (null when no finding has an
origin);
`TrendColumn.addedParts: NewParts | null` (required; the two column builders in `test/client/trends-view.test.tsx`, near lines 31 and 336, get
`addedParts: null` in this task so `pnpm typecheck` passes).

- [ ] Failing tests: a run with all four parts, distinct numbers 1, 26, 3, 2 → `added` 32 and those parts; a run with only keyed new findings → null; a run
  without
  findings → null; `still-open` findings do not count; aging rows carry `standsFor` when there.
- [ ] Implement, `pnpm typecheck`, commit: `feat(board): split new findings in the trends API`.

### Task 8: Run and State pages

**Mocks:** `docs/design/mockups/Run.dc.html`, `RunFinding.dc.html`, `State.dc.html` (as edited by Task 0) and `00-mock-audit.md`'s `finding-counts` rows. Open
them first.
**Files:** see the map. **Tests:** `test/client/findings.test.ts`, `run-view.test.tsx`, `finding-modal.test.tsx`, `state-view.test.tsx`.

**Consumes:** `countNewParts`, `newParts`, `NewParts` (Task 7); `origin`, `standsFor`, `minorsWeighed` in `shared/types.ts` (Task 1).

- [ ] Failing tests:
  - `isCoverageRow` is true for `tests-stamp`. `statusShort`: `new · introduced`, `new · older code`, `new`. `statusLong`:
    `new in this run · introduced since the last audit`,
    `new in this run · in older code`, `new in this run`. The dialog's `in this run` tile stays `new`.
  - Count line: `1 introduced since the last audit · 26 in older code · 1 filed by a script · 2 not dated`; zero parts left out except introduced; New tab only;
    absent for a run without any
    origin and for an empty filtered tab.
  - Count line with four distinct parts and the filter: new findings are one introduced in `["db", "bugs"]`, one introduced in `db`, three older in `bugs`, four
    keyed in `tests`, five undated in `bugs`. All: `2 introduced since the last audit · 3 in older code · 4 filed by a script · 5 not dated`; `db`:
    `2 introduced since the
    last audit`; `bugs`: `1 introduced since the last audit · 3 in older code · 5 not dated`; `tests`: `0 introduced since the last audit · 4 filed by a
    script`.
  - A `standsFor: 212` finding: row tag `212 files` (`1 file` for 1); dialog lists 20 cited files, then `and 192 more`; exactly 20 → no such line; a finding
    without
    `standsFor` with 25 cited files lists all 25, as today.
  - Found cell: title `1 Minor finding, weighed as 212` and `73 Minor findings, weighed as 284` when `minorsWeighed` is there; otherwise the title of today.
  - State: Open row shows muted `weighs 212` when the entry has `minorsWeighed` and Minors are open; absent otherwise.
- [ ] Implement within the existing tokens and classes, `pnpm typecheck`, commit: `feat(board): tell new code from old on the Run and State pages`.

### Task 9: Trends page

**Mock:** `docs/design/mockups/Trends.dc.html` (as edited by Task 0). **Consumes:** `TrendColumn.addedParts`, `NewParts` (Task 7). **Files:** `OpenBars.tsx`,
`Trends.css`. **Tests:** `test/client/trends-view.test.tsx`.

- [ ] Failing tests: a column with introduced 2, older 26, script 3, undated 4 and 5 resolved shows `+2`, `+33` (muted class), `−5`, and its tooltip has
  `+35 new (2 introduced, 26 in older code, 3 filed by a script, 4 not dated), −5 resolved`; with parts 1, 26, 1, 0 it shows `+1 +27 −5`; a column with null
  parts shows `+28 −5`; the tooltip
  has `+28 new (1 introduced, 26 in
  older code, 1 filed by a script), −5 resolved`, and `+28 new, −5
  resolved` for null; the chart's `aria-label` carries the same words; the caption reads `+introduced +other
  new −resolved` when any shown column has parts, else today's; the `found` tile keeps the total; the grid's `minWidth` is `columns × 52 +
  16` px when no shown column has parts and `columns × 84 + 16` px when one has (`.tr-col`'s css minimum follows).
- [ ] Implement, commit: `feat(board): split new findings under the Trends bars`.

### Task 10: `/ui-verify`

- [ ] Run `/ui-verify` for `Run`, `RunFinding`, `State` and `Trends` against `docs/design/mockups/`, with fixture data that holds: all four parts, a
  `tests-stamp` standing for 212
  files, `minorsWeighed` beside other Minors, an old record without origins, and a narrow and a wide Trends range. Fix defects on the branch and re-check them.
- [ ] Run every suite the branch touched once more, plus `pnpm typecheck`. Commit fixes as `fix(board): …`.
- [ ] Write the PR body from `.github/pull_request_template.md` to the scratchpad and quote its `## What's new` in the final report. It must say that on the
  first tests audit after this lands open Minors drop sharply while the score does not move, and that this is the counting change, not work done.
