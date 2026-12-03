# Run and Trends redesign — handoff brief

**What this is:** the hand-off from the design session (2026-12-03) to the session that writes the spec, the plan and the code. It is not the spec. It
records every decision the user made on the canvas, what each board draws, where each number comes from today, and what is still open. The taking-over
session starts from here: confirm the open points with the user, write the spec (`docs/superpowers/specs/2026-12-03-run-trends-design.md`), offer
Autopilot / `/doc-review` / Skip, write the plan, build it.

**Branch:** `docs/run-trends-redesign` (worktree `.worktrees/run-trends-redesign`), cut from `main` at `96803c4` (State view merged as #86). Spec, plan
and code all go on this branch, or the spec branch is split later if the user prefers.

**Mocks:** `docs/design/mockups/` — `Run.dc.html`, `RunFinding.dc.html` (new board), `Trends.dc.html`, `Pickers.dc.html`, copied in this branch from the
canvas (live version `1796321731-66ee`) and re-rendered under `html/`. Main, State and Settings are unchanged and already match the canvas. Open the
boards in the canvas's Play view to try them: hovers, the Lines / Scores toggle, the run picker and the finding modal are interactive there, not in
the static renders. The note on the canvas beside the boards (`canvas.json` → `notes.p01run`) states the same rules in short.

## Decisions the user made (do not reopen)

| # | Decision | Where it shows |
|---|---|---|
| D1 | Mock now, code later: Run / Trends spec and code wait for the State PR. **Met: #86 merged.** | — |
| D2 | Run = option C, the list layout: summary tiles, a report card with one row per dimension, findings below. | Run |
| D3 | Summary numbers are **tiles**; extra text goes in a **hover**, never a sentence on the page. A tile with a dotted label has a hover. | Run, Trends |
| D4 | "4 of 8 dimensions" tile; **no "1 skipped"** on it: a skipped dimension shows only in its report-card row. | Run |
| D5 | Ledger column reads "120 of 300 files" + "40%" + a bar, headed "Ledger · files read so far"; full sentence on hover. | Run |
| D6 | Findings: **full-width list**, the side detail pane is gone; a row opens a **modal** with prev / next. | Run, RunFinding |
| D7 | Keep the **dimension filter** on findings; a row's Found chips set it. | Run |
| D8 | Text in findings: backtick spans draw as **code chips**; no invented sub-sections (run.json holds each field as one string). | Run, RunFinding, Trends |
| D9 | Moving between runs = option A: calendar stays, **one dot per run** on a day, the day's runs **listed beside the calendar**, ‹ › step run by run, the chip carries the **time of day**. | Run, Pickers |
| D10 | **Picking a run closes the picker and loads it** (a row in the day's list, a day with one run, or a preset). A day with several runs only lists them and stays open. Escape or a click outside closes with nothing changed. | Run, Pickers |
| D11 | Trends = options **A + B mixed**: one row per dimension, a **Lines / Scores** toggle swaps a sparkline for one score tile per run. | Trends |
| D12 | Trends tile numbers (found, resolved, open now) are as large as the first tiles; the sign sits inside the number ("+28"). | Trends |
| D13 | Hover on a sparkline point / score tile / bar shows its **run and numbers**. Trends shows **every run in the picked range**, not a fixed 10. | Trends |
| D14 | Trends' "Open the longest" rows open the **same finding modal** as Run. | Trends |
| D15 | **Shared components** are pulled into `client/src/components/` as the **first task** of this work, then Run, RunFinding and Trends build on them. | all |

User feedback to carry into every view: label-plus-sentence cards read as "pure text"; show numbers as tiles, bars and chips with short labels (`0 C`,
`1 I`, `9 M`); when a count is shown, show its denominator ("of 300", "of 8") and where it comes from (the ledger).

## Part 0 — Shared components (first task, D15)

Lift what State already built and what Run / Trends repeat into `client/src/components/`, then switch State to them with no visible change (State's
tests stay green as the proof). Today only `DatePicker` lives there; State's pieces are in `client/src/views/State/` (`DimensionCard.tsx` has the tile,
score bar, ledger and C/I/M chips inline).

| Component | Today | Used by after this work |
|---|---|---|
| Stat tile: big value, small label, optional hover text, optional link | State summary (`rv-fact`), Run `Facts.tsx` | State, Run, Trends, finding modal |
| Grade chip (sizes; outlined = score kept, not measured) | `gradeClass` in `lib/grades.ts`, markup repeated per view | all |
| Score bar coloured by grade | State card `sv-bar` | State, Run report card |
| Severity chips `N C` / `N I` / `N M` and a single severity chip | State card Open row, Run findings `pill` | State, Run, Trends |
| Location chip (mono, file icon, optional copy) | Run `FindingDetail` (`where`) | Run, modal, Trends |
| Tag chip (dimension, status) | Run `pill` | Run, modal, Trends |
| Code-chip text (backtick spans) | `lib/inlineMd.tsx` | Run, modal, Trends |
| Ledger cell (count of total, %, bar, hover) | State card Ledger row | State, Run |
| Segmented toggle | `.seg` in Run findings tabs | Run filters, Trends Lines / Scores, State / Run / Trends tabs |
| Finding row | — (new) | Run findings, Trends Open the longest |
| Finding modal with prev / next | — (new; replaces `FindingDetail` pane) | Run, Trends |

Exact component APIs are the spec's call. Keep them free of audit knowledge where that costs nothing (the DatePicker precedent: the page passes data,
the component knows nothing about runs).

## Part 1 — Run (`Run.dc.html`, `RunFinding.dc.html`)

### 1.1 Header and moving between runs (D9, D10; also `Pickers.dc.html`)

- **‹ ›** beside the chip step to the older / newer run; hover names it ("Older run · 29 Nov 11:26"); disabled at the ends ("This is the first run" /
  "This is the latest run").
- **Chip label:** `29 Nov 2026 · 18:19 · deep · f791402` — day, time of day, tier, short commit. Time comes from the runId (`YYYYMMDDTHHMMSS-sha7`);
  today's label has no time (`RunPicker` in `RunView.tsx`).
- **Popover:** calendar with one dot per run on each day (several runs a day are real); the open run's day is outlined. Clicking a day with one run
  loads it; a day with several lists them beside the calendar under "Runs on 29 Nov · 3 runs": each row shows a check on the open run, time, what it
  measured ("4 of 8 dims", "all 7 dims", or the dimension names), grade chip and score. Presets: **Latest run** and **First run**, each with day +
  time. Today's presets also have Previous run — ‹ › replaces it in the mock; the spec confirms dropping it.
- **Close and load** (D10). A day with several runs stays open until a row is picked. Escape / click outside close with nothing changed.
- **DatePicker changes** (generic, single mode): the page passes a count per day (dots) and the rows for a picked day; the component still knows
  nothing about runs. Today it takes `isSelectable` and picks the newest run of a day on click. Range mode (Trends) is unchanged.
- Today's existing State / Run / Trends tabs stay as merged in #86.

### 1.2 Summary tiles (D3, D4)

One row: a big grade chip, then tiles. Hover texts below are the mock's; the spec fixes final wording.

| Tile | Value | Hover | Source today |
|---|---|---|---|
| Overall · this run | `78` | one of, in this order: regraded ("report printed F — an older run shown under the new rule"); capped ("Capped by fe-be: 63 + 15. The average of the 4 measured dimensions is 88."); "average of N dimensions" | `run.overall`, `RunDetail.regraded`, `OverallView.heldBy` |
| State after run › | grade chip + `78`, links to State | "The repo's state once this run was applied: every dimension's latest measurement, whichever run made it." Shown only when the run did not measure every state dimension | `RunDetail.stateAfter` (non-null exactly then) |
| Mode | `deep` / `incremental` | tier, what incremental means, which dims ran full and why ("security ran full — census unavailable") | `RunDetail.mode` (`tier`, `label`, `fullDims[].reason`) |
| Source LOC | `66.7K` | exact source and total lines | `run.census.loc.source` / `.total` |
| Dimensions | `4 of 8` | — | `run.dims.run.length` of the skill's 8 |
| Input tokens | `17.3M` | "9 agents: auditors + skeptics" | `run.cost` (State's `costText` already sums `auditors.inputTotal + skeptics.inputTotal`) |
| Prior run | `29 Nov 11:26` | — | `RunDetail.prior` + time from its runId |
| Report › | "markdown", opens the `.md` in a new tab | "Opens the run's markdown report in a new tab" | `RunDetail.hasReport`; no tile when false (#50) |

### 1.3 Report card (D2, D5)

Header "Report card · what this run measured", legend: `incremental` = changed files, their importers, a ~15% re-check; `full` = every file in scope.
**One row per dimension, all 8, in the skill's order** (architecture, fe-be, db, runtime, tests, docs, bugs, security). Columns:

| Column | Ran | Not in this run | Skipped |
|---|---|---|---|
| Dimension (+ line under the name) | name + the dimension's summary | dimmed; "on State · measured <day>" (links to State) | dimmed; the skip reason ("no datastore in scope") |
| Score | grade chip + score + score bar | empty | empty |
| Mode | `incremental` or `full` pill | "not in run" | "skipped" |
| Changed / Importers / Re-check | files read in this run for each reason | — | — |
| Ledger · files read so far | "120 of 300 files", `40%`, bar; hover: "The auditors have read 120 of the 300 files in this dimension's scope so far (40%), counting every run"; no ledger → "no coverage ledger" | — | — |
| Found | `0 C` `1 I` `3 M` chips + ›; click sets the findings' dimension filter (D7) | — | — |

Sources: `run.dimensions[d]` (`grade`, `score`, `summary`, `C`/`I`/`M`, `buckets`); per-dimension mode from `RunDetail.mode.fullDims`; skipped from
`run.dims.skipped[].reason`; "not in run" = in neither `dims.run` nor `dims.skipped`, its State day from the state block. Buckets: Changed =
`buckets.changed`, Importers = `buckets.dependents`, Re-check = `buckets.sample`, Ledger = `readShare` of `inScope` — **the spec must confirm these
field meanings against the skill** (`skills/audit/`), including whether `read` / `dispatched` is the better count. This replaces the P1 cards and the
"Not in this run: …" line.

### 1.4 Findings list (D6, D7, D8)

- Head: "Findings", a **dimension filter** (`All dimensions` + each dimension that has findings in this run), the **status tabs** New / Still open /
  Resolved / Refuted with counts inside the current dimension filter. Empty: "No findings for <dim> in this tab."
- **Row:** severity chip · the full claim (code chips) · then a line of: location chip, dimension tag(s), status (`new`, `re-checked`, `carried`,
  `resolved`, `refuted`), skeptic verdict (`✓ upheld`, `✕ refuted`, or none), "first seen <day>" · ›. Click opens the modal.
- **Skeptic verdict** is not a field in run.json. The mock derives it: status `refuted` → refuted; a `verification` text → upheld; otherwise not
  verified ("Not verified — skeptics check Critical and Important findings only."). The spec confirms this against the skeptic contract.
- Status long forms (modal header): `new` "new in this run"; `still-open` "still open · re-checked"; `carried-unchanged` "still open · file
  unchanged"; `carried-not-run` "still open · dimension not run"; `resolved` "resolved since last audit"; `refuted` "refuted by skeptic".
- Keep from today: the Refuted tab also lists `unparsed` auditor lines (P1); the collapsed "Not covered (N)" section at the bottom; the finding id in
  the URL (`findingId` via `replaceState`) so a link opens that finding — now meaning "opens the modal on it".

### 1.5 Finding modal (`RunFinding.dc.html`, new board)

- Header: severity chip, dimension tags, status (long form), "**1** of 3", prev / next, close. **← →** step, **Escape** closes; the walk follows the
  list **as filtered** (dimension + tab).
- Body: the claim (code chips); the location chip with a **copy-path** button; four tiles — severity, skeptic verdict, first seen, status in this run;
  then **Evidence**, **Failure scenario** (amber), **Verification** (green when upheld, red when refuted) as separate blocks.
- Today's detail pane also shows the finding id, cited files and the fix; the mock has none of them. Open point for the spec (O3).

## Part 2 — Trends (`Trends.dc.html`)

### 2.1 Header

Unchanged in behaviour: the range chip ("12 Nov – 29 Nov · 8 runs") opens the range picker with today's presets (`RANGE_PRESETS`: last 5 / 10 runs, last
30 days, all runs, or dates); the line under the repo name keeps "8 of 8 run records shown · 5 older audits are markdown-only and can't be charted"
(`TrendsResponse.total` / `mdOnly` / `unreadable`). Every tile and every Change counts from the **first run in range**.

### 2.2 Summary tiles (D3, D12)

| Tile | Value | Hover | Source today |
|---|---|---|---|
| (big grade chip) + State now › | `78`, links to State | "The repo's state after the newest run in range, 29 Nov 18:19." | last `TrendColumn.overall` / `overallScore` |
| Change | `▲ 2` since 12 Nov | "76 after the first run in range (12 Nov) → 78 now." | first vs last column |
| Runs | `8 runs` over 5 days | "3 runs on 29 Nov, 2 on 27 Nov. 4 measured every dimension, 4 only some." | columns; "measured" from `grades[d].carried` |
| Found | `+28` | — | sum of `added` |
| Resolved | `−N` | — | sum of `resolved` |
| Open now | `10` | "0 Critical · 1 Important · 9 Minor" | last column `open` |
| Oldest open | `10 days` | "runtime · server/lib/scan-snapshot.ts:91 · first seen 20 Nov" | oldest `aging[].firstSeen` |
| Input tokens | `96.4M` | "Auditors + skeptics, all 8 runs in range." | **not in `TrendColumn` today** (O5) |

### 2.3 Dimensions across runs (D11, D13)

Header "Dimensions across runs · N runs in range · oldest left · hover a point or a tile for its run" and the **Lines / Scores** toggle. Rows: **overall
first** ("the state after each run"), then the 8 dimensions in the skill's order; a dimension never measured reads its reason (db: "no datastore in
scope"); others "measured by K of N runs". The first three columns stay put in both modes: Dimension, **Now** (grade chip + score), **Change** (delta
+ "from X").

- **Lines:** a sparkline with a point per run; a filled point coloured by grade = measured by that run; a **hollow** point = not measured, the state
  kept its score; no point = never measured. Then **Low – high** and **Last measured**. Day ticks under the line. Scale 40–100. Many runs compress the
  line.
- **Scores:** one score tile per run, run columns grouped by day with the time of day when a day has several runs; an **outlined** tile = not
  measured, score kept; `–` = never measured. Many runs scroll sideways.
- **Hover** (both): `29 Nov 11:26 · C 70`, plus "not measured by this run, score kept" on a kept score.
- Legend: grade chips with band edges (the shared letter-to-class map), the kept-score sample, and "**3 of 8 runs regraded** with the current rule" only
  when a shown run is regraded (HS rule unchanged).
- Source: `TrendColumn.grades[d]` (`grade`, `score`, `carried`, `notApplicable.reason`) and `overall` / `overallScore` per column. Replaces
  `GradeMatrix.tsx`.

### 2.4 Open findings after each run

One stacked bar per run (Critical / Important / Minor), the total above each bar, day + time under it, `+new` `−resolved` under that. Hover: `29 Nov
18:19 · 10 open: 0 Critical, 1 Important, 9 Minor · +2 new, −4 resolved`. Source: column `open`, `added`, `resolved`. Replaces `OpenBars.tsx`.

### 2.5 Open the longest (D14)

Header "Open the longest · by first seen · a row opens the finding", link "All 10 open ›" → the newest run's Run page findings. Rows reuse the finding
row with an **age chip** in front (`10 days`; singular "1 day", P1 rule). A row opens the **same modal** as Run; prev / next walk this list, longest
open first. Source: `TrendsResponse.aging`; the modal needs evidence / failure scenario / verification, which `AgingItem` lacks (O6). Replaces
`AgingList.tsx`.

## Open points for the spec (ask the user only where the answer changes what gets built)

- **O1** Ledger and bucket fields: confirm Changed / Importers / Re-check / Ledger map to `changed` / `dependents` / `sample` / `readShare × inScope`
  (1.3).
- **O2** Skeptic verdict derivation (1.4).
- **O3** Modal: keep today's finding id, cited files and fix (the mock dropped them)? Suggest: keep as a small footer / block, since they exist today.
- **O4** Run picker presets: drop "Previous run" now that ‹ › exist (1.1)?
- **O5** Trends input-tokens tile needs per-run cost in `TrendColumn` (server change) — or drop the tile.
- **O6** Trends modal data: extend `AgingItem` with the finding's text fields, or fetch the finding's run detail on open.
- **O7** Where the "Not covered" section and `unparsed` rows sit in the new list / modal (no mock for either).
- **O8** Narrow widths: the report card has 8 columns and Scores scrolls; the spec states what collapses at ≤ 700 px.
- Not requested, offered only: a history strip in the modal (runs the finding appeared in, severity changes). Out unless the user asks.

## Bookkeeping this branch owes

- `docs/design/mockups/00-mock-audit.md`: the spec rewrites the rows on Run, Trends and Pickers (P1 Run security card / "Not in this run" line /
  Markdown fact; #50; P1 Trends aging; P1 Pickers predicate; HS Run fe-be card / line under Overall; HS Trends regraded / +new −resolved; RS Run line
  under overall / tabs; RS Trends overall row) and adds rows for this spec. Until then a note at the top of that file says those rows describe the old
  boards.
- `.claude/rules/design.md`: the board list now includes RunFinding (done in this branch).
- Tests: client Jest suites for each new component and for the Run / Trends views (`test/client/run-view.test.tsx`, a Trends test, the date-picker
  test for marks + day rows + close-and-load); server tests if `TrendColumn` / `AgingItem` change.
- Plan rules (user's): the plan states behaviour and exact test cases, never literal code; every task that draws a view cites its mock file; the
  last task is `/ui-verify` against `docs/design/mockups/`.
- PR: body from `.github/pull_request_template.md` with `## What's new`; last commit `node skills/tests-sync/tools/tests-sync.mjs measure --stamp` after
  taking `main`.
- Lasting docs (`docs/subsystems/` / `docs/*.md`) describe the new views after merge; code cites those, never this brief.
