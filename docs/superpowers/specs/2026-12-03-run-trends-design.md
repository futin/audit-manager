# Run and Trends redesign — design

**Status:** draft, 2026-12-03. Builds on the handoff brief [2026-12-03-run-trends-brief.md](2026-12-03-run-trends-brief.md) and the boards in
`docs/design/mockups/` (`Run.dc.html`, `RunFinding.dc.html`, `Trends.dc.html`, `Pickers.dc.html`; static renders under `html/`). The brief's decisions
D1–D15 stand as written there and are not repeated in full; this spec settles its open points O1–O8 and fixes what the code does.

## Intent

The Run and Trends pages read as walls of text: label-plus-sentence cards, a side detail pane that squeezes the findings list, a grade matrix with no sense
of movement. The design rounds turned them into numbers you can scan (tiles with hover detail, a one-row-per-dimension report card, sparklines and bars)
and a findings list you can walk one finding at a time in a modal. This work builds those boards on live data, and first lifts the pieces State, Run and
Trends repeat into shared components so the three views stay one design.

**Success:** the Run page, the finding modal and the Trends page match their boards on live records; State looks exactly as it does today, on shared parts;
every number shown has its denominator and its source; nothing on the page is a sentence that a tile, chip or hover could carry.

**Goals**

- Shared components in `client/src/components/`, used by State, Run and Trends (D15).
- Run: header with ‹ › and the new run picker, summary tiles, report card, full-width findings list with a dimension filter, finding modal.
- Trends: summary tiles, the dimensions table with a Lines / Scores toggle, open-findings bars, the longest-open list opening the same modal.
- The three small server additions those views need (§ Data).

**Non-goals**

- No change to the skill, to `run.json`, or to what any audit writes.
- No change to Main, State's layout, or Settings.
- No history strip in the modal (offered in the brief, not requested).
- No markdown rendering of the report (still opens as plain text).
- No filter or modal state in the URL beyond today's `findingId`.

**Anti-goals** (would fail even if it works)

- A view that invents data the record does not hold: no reason for a dimension "not in run", no skeptic verdict on a finding no skeptic saw.
- State changing visibly while its parts move into `components/`.
- Components that know about runs where it costs nothing to keep them generic (the DatePicker stays run-agnostic).

## Approaches

1. **Shared components first, then rebuild each view on them (chosen).** D15 decided the order: lift the tile, chips, bars, ledger, toggle, tooltip into
   `client/src/components/`, switch State onto them with its tests as the no-change proof, then replace Run's and Trends' parts. One design language,
   each view's diff is the view, and the modal is written once for Run and Trends.
2. **Restyle each view in place, extract later.** Faster first diff, but Run and Trends would each grow their own tile, chip and modal, and the extraction
   becomes a second rewrite. Rejected: D15 and the repeated pieces in the brief's Part 0 table.
3. **New views beside the old behind a flag.** Nothing to gain on a single-user local board, and two copies to keep in step. Rejected.

## Open points settled

| # | Settled | By |
|---|---|---|
| O1 | Report card columns read `run.dimensions[d].buckets`: **Changed** = `changed`, **Importers** = `dependents`, **Re-check** = `sample`, **Ledger** = `round(readShare × inScope)` of `inScope` and `round(readShare × 100)`%. `readShare` is the share of in-scope files holding `read` coverage after the run, over every run (`docs/subsystems/run-json.md`), which is what "files read so far" means; `read` / `dispatched` count this run only and stay unused. The three columns, first match wins: no `buckets`, or tier `quick` (its dimensions carry `mode: full`, buckets all 0) → `–` in all three; `run.mode[d].mode` `full` (a census-unavailable fallback included) → `all`, `–`, `–`; else the three counts; a null `readShare` (or no buckets) reads "no coverage ledger". | skill contract |
| O2 | The skeptic verdict is read from `status` and `verification` (see § Verdict). The mock's rule (any text = upheld) is wrong: real records carry `unverified`, `re-checked by its auditor`, `not re-checked` and `census-verified` in that field too. | skill contract (`skills/audit/SKILL.md` step 4) |
| O3 | The modal keeps the finding id (footer, as the mock), and adds **Fix** and **Cited files** blocks the mock dropped. | user |
| O4 | The run picker drops the **Previous run** preset; ‹ › replace it. Presets: Latest run, First run. | my call: the mock, and ‹ › do the same in one click |
| O5 | `TrendColumn` gains `inputTokens`; the Trends tile sums it. | user |
| O6 | `AgingItem` carries the finding's text fields, so the Trends modal needs no extra fetch. | my call: the server already holds the finding |
| O7 | "Not covered (N)" stays a collapsed section under the findings list. `unparsed` lines stay last in the Refuted tab, shown only under "All dimensions", tagged `unparsed`; they open the modal in its plain form and are part of its walk. | my call: Not covered as `Run.dc.html` draws it (a collapsed `details`); the unparsed rows have no mock and keep P1's rule |
| O8 | At ≤ 700 px: tiles wrap (already a fluid grid); the report card drops the Changed / Importers / Re-check columns and the line under each dimension name, and scrolls sideways if still too wide; Scores scrolls sideways; the Lines sparkline compresses; the modal is full-width with no side margin. | my call |

## Data (server and shared types)

All three are additive; no field changes meaning.

1. **`RunListItem.measured: { dims: string[]; all: boolean }`.** `dims` = the dimensions the record ran and scored, in skill order (the list `Measurement` uses); `all` = the record measured every
   dimension applicable in the state after it (the same test as `Measurement.dims === null`). The run picker's day list reads it (§ Run picker).
2. **`TrendColumn.inputTokens: number | null`** = `cost.auditors.inputTotal + cost.skeptics.inputTotal`, null when the record has no `cost` (imported
   records). Same sum as `Measurement.inputTokens`; one shared helper computes both.
3. **`AgingItem`** additionally carries `evidence`, `failureScenario`, `verification`, `fix`, `cited` when the finding has them (each copied only when
   present, as the existing fields are).

**Time of day.** A runId is `YYYYMMDDTHHMMSS-<sha7>` in UTC (`skills/audit/ledger.mjs` `makeRunId`). A client helper turns it into the browser's local
`HH:MM`; it returns null for an imported record's runId (`^\d{8}T0000\d{2}-nogit$`, `docs/subsystems/run-json.md`) and for anything that does not
match `^\d{8}T\d{6}-([0-9a-f]{7}|nogit)$`, and every place that shows a time then shows the day alone. A run outside git (`…T101500-nogit`) has a real
time and shows it; only the imported shape is dropped. The day shown is always the record's `runDay` (file day), as today.

## Shared components (`client/src/components/`)

Each component takes plain values and knows nothing about runs unless its name says finding. Exact prop names are the plan's; the behaviour below is the
contract. CSS lives beside each component (or in one `components.css`), on the theme tokens, with the mocks' measurements.

| Component | Draws | Notes |
|---|---|---|
| **Tip** | A hover / focus tooltip on any trigger: dark bubble below the trigger, max 270 px wide (the mocks' `[data-tip]`). | The text is in the DOM as `role="tooltip"`, linked by `aria-describedby`; shown on hover and keyboard focus; a non-interactive trigger gets `tabIndex=0`. Every hover in this spec is a Tip, including ‹ › and the Ledger cell, which the mocks title natively. Native `title`s stay on: the report card's column headers, the SeverityCounts chips (no title in the mock; kept from State), and the three action titles the mocks draw — the Found button "Show this dimension's findings below", a FindingRow "Open the finding", the copy button (LocationChip). State's existing `title`s stay as they are (no visible change). |
| **StatTile** | Big value (optional muted suffix, the mocks' `<i>`), small label; optional Tip (label then dotted-underlined); optional link (label ends in ›); `warn` tone; board (grey) or white background. | State's card tiles (`sv-tile`) become StatTiles with no visible change. |
| **GradeChip** | Letter chip, sizes `sm` / `md` / `big`; `kept` = outlined (score kept, not measured); no grade = the empty chip `–`. | Class from `lib/grades` `gradeClass`; replaces `Grade` in `views/Run/ReportCards.tsx` and the hand-written chips. |
| **ScoreBar** | 6 px bar, fill = score % in the grade's colour family; a `ledger` variant fills in ink. | Replaces State's `sv-bar` / `sv-b*`. |
| **SeverityCounts** | `N C` `N I` `N M` chips; a zero chip is outlined and muted; each titled Critical / Important / Minor; size `md` / `lg`. | State's Open row, Run's Found column, Trends' tile hovers use the text form. |
| **SeverityChip** | One finding's severity (`Critical` red, `Important` amber, `Minor` neutral). | Replaces `sevClass` pills. |
| **LocationChip** | Mono `file:line` with a file icon; size `md` / `lg`; optional copy button. | Copies the text the chip shows (`file:line`, or `file` alone). Button title "Copy the path"; when the clipboard is missing (plain-HTTP tailnet URL) it selects the text and the title becomes "Copy failed: the path is selected, press Ctrl+C". The routine is lifted from State's command chip and takes its noun from the caller, so State keeps "Copy the command" / "Copy failed: the command is selected, press Ctrl+C". |
| **Tag** | Neutral rounded tag (dimension, status, `unparsed`). | |
| **CodeText** | Text whose backtick spans render as code chips (and `**bold**` as strong), as React nodes, never HTML. | `lib/inlineMd` keeps doing the split; CodeText adds the chip class. Every claim, evidence, scenario, verification, fix and Not-covered bullet goes through it. |
| **Ledger** | Coverage: layout `line` (State's row: label, bar, `N% read`) or `cell` (Run: `120 of 300 files`, `40%`, bar); null share = "no coverage ledger". | `cell` takes the read count, the in-scope count and the share; its Tip is O1's sentence. |
| **Segmented** | A group of toggle buttons, one `on`, each with an optional count. `role="group"` with a label, `aria-pressed` per button. | Status tabs, dimension filter, Lines / Scores. RepoHeader's State / Run / Trends stay links with the same `.seg` look. |
| **FindingRow** | One finding as a full-width button: severity chip, claim (CodeText), then a meta line of location chip, dimension tags, status tag, verdict chip, "first seen <day>", and ›. Optional lead slot (Trends' age chip). An `unparsed` row: `unparsed` tag and the mono text. | Click or Enter opens the modal. |
| **FindingModal** | § Finding modal. Takes the list it walks, the open index, and callbacks to move and close. | One component for Run and Trends. |

**No-change proof for State.** `test/client/state-view.test.tsx` passes unchanged after State switches to the shared parts (a selector that names a
moved class may be updated to the new one, with the assertion itself unchanged; any such edit is listed in the PR).

## Verdict and status (`client/src/lib/findings.ts`)

**Verdict** (row chip, modal tile, Verification block tone), first match wins:

| Record | Verdict | Row chip | Modal tile | Verification block |
|---|---|---|---|---|
| status `refuted` | refuted | `✕ refuted` (red) | Refuted | red, the text |
| `verification` = `census-verified` | census | `census-verified` (outlined) | Census-verified | neutral: "Measured by the census script, not an LLM claim." |
| `verification` missing, empty or `unverified` | none | `not verified` (outlined) | Not verified | neutral: "Not verified — skeptics check Critical and Important findings only." on a Minor; "Not verified." otherwise |
| `verification` = `re-checked by its auditor` | auditor | — | Re-checked by its auditor | neutral, the text |
| `verification` starts with `not re-checked` (covers `not re-checked — docs-sync unavailable`) | carried | — | Not re-checked | neutral, the text |
| `verification` starts with `docs-sync` or `left docs scope`, or = `docs-sync plan removed` | docs-sync | — | Docs-sync | neutral, the text |
| other text, status `resolved` | closed | — | Closed | neutral, the text |
| other text | upheld | `✓ upheld` (green) | Upheld | green, the text |

Matching is on the trimmed text, case-sensitive, as the skill writes it (`skills/audit/census-findings.mjs`, `SKILL.md` § carry-over). A resolved
finding's text is shown neutrally and never as a refutation: the skill writes a re-check's REFUTED reason and a docs-sync close reason to the same field,
and the record does not say which.

**Status**, short (row tag) and long (modal header):

| status | Short | Long |
|---|---|---|
| `new` | new | new in this run |
| `still-open` | re-checked | still open · re-checked |
| `carried-unchanged` | carried | still open · file unchanged |
| `carried-not-run` | carried | still open · dimension not run (or · auditor at line cap, from `reason`) |
| `resolved` | resolved | resolved since last audit |
| `refuted` | refuted | refuted by skeptic |

## Run view (`Run.dc.html`, `RunFinding.dc.html`, `Pickers.dc.html`)

### Header and moving between runs

- RepoHeader as today, with no line under the path on Run (the chip carries it). Before the chip, **‹** and **›** step to the older / newer record of
  the row (`GET …/runs` order, over distinct run ids: a repeated id is skipped, since the server opens the first record with an id,
`rows.service.ts` `find`). Each has a Tip naming the target ("Older run · 29 Nov 11:26"), and at the ends is disabled with "This is the first run" /
  "This is the latest run".
- **Chip label:** `29 Nov 2026 · 18:19 · deep · f791402` — `formatDayFull(runDay)`, local time from the runId, tier, short commit; parts that are absent
  are left out.

### Run picker (DatePicker, single mode)

DatePicker gains three generic props for single mode, and keeps every other current behaviour:

- **marks:** `(day) => number` — items that day; the cell draws that many dots under the number, at most three.
- **dayItems:** `(day) => rows | null` — for a day with several items, the rows to list beside the calendar. Each row: a key, cells the page draws (opaque
  React nodes), and whether it is the current one. Picking a row calls `onChange({ kind: 'item', key })` and closes.
- **note:** the footer note in single mode; default "Picks on click" (today's). The Run page passes the mock's "one dot per run that day · a day with
  one run opens on click · outlined day = the run that is open".

Single-mode click on a day: no items → nothing (disabled, as today); one item → `onChange({ kind: 'day', day })` and close (as today); several → the list
opens beside the calendar under "Runs on 29 Nov · 3 runs" (the page passes the heading) and the popover stays open until a row is picked. On
opening, the open value's day is listed (current row checked) when it has several items, as the boards draw it; otherwise only the calendar shows. The open
value's day is outlined. Escape and a click outside close with nothing changed (as today). Range mode is unchanged; it gains the same dots from
`marks` (the board draws them in both modes).

The Run page first reduces `GET …/runs` to one entry per run id (the first, the record the server opens) for ‹ ›, the picker and the presets. It
passes: `isSelectable` = has a record; `marks` = records that day; `dayItems` = that day's records newest first, each row a check on the
open run, the local time, what it measured, the overall grade chip and score. "What it measured": `all N dims` when `measured.all`; the names joined by
` · ` when it measured one or two; otherwise `K of 8 dims` (8 = the skill's dimension count). Presets: **Latest run** and **First run**, each with hint
`<day> <time>` (O4). A day with one record loads it.

### Summary tiles

A big GradeChip of `run.overall.grade`, then one row of StatTiles in this order:

| Tile | Value | Label | Tip | Shown |
|---|---|---|---|---|
| Overall | `run.overall.score`, else `–` | overall · this run | regraded first: "The report printed <F>; this older run is shown under the current rule." (`printed` null: "The report printed no letter; this older run is shown under the current rule.") Then capped: "Capped by <dim>: <held score> + <overall − held>. The average of the <N> measured dimensions is <mean>." Neither: "Average of <N> dimensions." (singular "1 dimension"). Regraded and capped: both sentences. | always; no tip when the score is null |
| State after run | GradeChip `sm` + score | state after run › (links to State) | "The repo's state once this run was applied: every dimension's latest measurement, whichever run made it." | `RunDetail.stateAfter` non-null |
| Mode | tier (`deep` / `quick`), else `–` | the mode label (`incremental` / `full`), else `mode` | "Tier <tier>." (left out with no tier) + for incremental "Incremental: changed files, their importers and a ~15% re-check." + each `fullDims` entry as "<dim> ran full — <reason>." (no reason: "<dim> ran full."); for full "Full: every file in scope."; no Tip when tier and mode label are both absent (an imported record) | always |
| Source LOC | compact `census.loc.source` (`66.7K`) | source LOC | "<source> lines of source · <total> lines in total" (thousands separators) | source null → value = compact total, label `total LOC`, no tip; no `loc` → `–` |
| Dimensions | `<run.dims.run.length>` + suffix ` of <8>` | dimensions | — | always (D4: no skipped count) |
| Input tokens | compact sum of auditors + skeptics `inputTotal` | input tokens | "<agents> agents: auditors + skeptics" | `cost` null → `–`, no tip |
| Prior run | `<day>` + suffix ` <time>`, links to that run | prior run | — | no prior → value `–`, Tip "This is the repo's first run record." |
| Report | file icon + `Report` | markdown › (opens `…/report` in a new tab) | "Opens the run's markdown report in a new tab" | `RunDetail.hasReport` (#50) |

**Compact numbers:** below 1,000 as is; below a million one decimal and `K` (`66,683` → `66.7K`); else one decimal and `M` (`17,300,000` → `17.3M`,
`1,000,000` → `1.0M`). The unit is picked after rounding, so a value that would print `1000.0K` moves up: `999,950` → `1.0M`.

**Mean of measured dimensions** (for the capped tip): the rounded mean of `run.dimensions[d].score` over `dims.run` dimensions with a numeric score; N is
that count.

### Report card

Header "Report card", muted "what this run measured", and the legend: `incremental` pill "changed files, their importers, a ~15% re-check", `full` pill (ink)
"every file in scope". A table (`role="table"`), one row per dimension, **all of the skill's dimensions in the skill's order**:

| Column | Ran (`dims.run`) | Not in this run | Skipped (`dims.skipped`) |
|---|---|---|---|
| Dimension | name, and `dimensions[d].summary` under it | dimmed; "on State · measured <day>" under it, linking to State, when the repo state has it measured; else nothing under it | dimmed; the skip reason under it |
| Score | GradeChip, score, ScoreBar | GradeChip and score of its State entry, dimmed (mock: `B 80`); none when not measured | `–` |
| Mode | first match: tier `quick` → `quick` pill (the skill writes `mode full`, reason "quick tier", for every quick dimension); `run.mode[d].mode === 'delta'` → `incremental`; `full` → `full` (ink), including a census-unavailable fallback (its reason is in the Mode tile's Tip); no `run.mode[d]` → `–` | `not in run` | `skipped` |
| Changed / Importers / Re-check | O1 | `–` | `–` |
| Ledger · files read so far | Ledger `cell` (O1), Tip "The auditors have read <r> of the <n> files in this dimension's scope so far (<p>%), counting every run" | — | — |
| Found | SeverityCounts of `C`/`I`/`M` + ›; a click sets the findings' dimension filter to this dimension and scrolls the findings into view (D7). A dimension with no finding in this run (any status) shows the zero chips with no › and no click, since the filter has no such entry. A missing or non-numeric `C`/`I`/`M` count draws `–` in its chip (as today); the › follows the findings list, not the counts | — | — |

"Not in this run" = not in `dims.run`, and either absent from `dims.skipped` or skipped with the reason the skill writes for a dimension the run did not request
(`not requested`; every skill-written record lists such dimensions that way). The client cannot reach the skill's `isNotRequested`
(`skills/audit/run-schema.mjs`), so `shared/derive.ts` exports its own `isNotRequested` with the same rule (trimmed, case-insensitive), and a server test
pins it to the skill's `NOT_REQUESTED` constant. "Skipped" = in `dims.skipped` with
any other reason (a census skip such as "no datastore in scope"). A not-in-run dimension's State entry is the row's current state,
`RowSummary.repoState.dims[d]` (already in the Run view's props; it carries `grade`, `score` and `runDay`), so no extra fetch. The P1 cards and the "Not in this
run: …" line are gone.

Column header titles (native `title`, as the mock): Changed "Files read in this run because they changed"; Importers "Files read in this run because they import
a changed file"; Re-check "Unchanged files read again in this run (~15%)"; Ledger "Coverage ledger: how many of the dimension's files the auditors have read
so far, over all runs, at their current version".

### Findings list

- Head: "Findings", the **dimension filter** (Segmented: `All dimensions`, then each dimension in skill order that has at least one finding in this run,
  any status; a finding with several dimensions counts in each), and the **status tabs** New / Still open / Resolved / Refuted with counts inside the
  current dimension filter.
- **Start:** filter All; tab = the first non-empty tab (today's `initialTab`); no modal open.
- **Rows:** FindingRows of the tab under the filter, grouped Critical, Important, Minor in report order (today's `tabRows`); under All, the Refuted tab
  ends with the `unparsed` rows (O7).
- **Empty:** a run with no findings and no unparsed lines: "No findings in this run." (as today). A tab empty under All: "No findings in this tab."; under a
  dimension: "No findings for <dim> in this tab."
- **Changing the filter** keeps the tab. **Found ›** sets the filter; if the current tab is empty under it, the tab moves to the first non-empty one.
- **Not covered (N)** as today, a collapsed section after the list, bullets through CodeText.
- **URL:** opening a finding writes its id into the hash with `replaceState` (as today); stepping in the modal rewrites it; closing removes it. Loading a
  URL that names a finding of this run sets filter All, that finding's tab, and opens the modal on it. An id not in the run opens nothing. A later
  navigation to another finding id of the same run (a pasted URL) does the same; our own write echoed back does nothing (today's `written` ref rule).

### Finding modal (`RunFinding.dc.html`)

- A dialog over a scrim (`role="dialog"`, `aria-modal`, labelled by the claim). Focus moves into it on open and returns to the opening row on close.
  Escape, the close button and a click on the scrim close it. ← and → (and the prev / next buttons) step through **the list it was opened from, as
  filtered** (dimension + tab on Run; the longest-open list on Trends); the buttons are disabled at the ends and the keys do nothing there. Arrow keys
  inside a text selection or an input are not hijacked (none exist today; the rule stands).
- **Header:** SeverityChip, dimension Tags, the long status, "**k** of n", prev, next, close.
- **Body:** the claim (CodeText, large); LocationChip `lg` with copy when the finding has a file;
  four StatTiles, labelled as the mock — `severity`, `skeptic verdict` (modal tile column above), `first seen` (`formatDay`,
  `–` without one), `in this run` (the short status); then blocks, each only when its field is present: **Evidence** (neutral), **Failure scenario** (amber),
  **Verification** (tone and text from the verdict table; always shown), **Fix** (neutral), **Cited files** (a wrap of LocationChips, each with ` @ <v first 7>`
  when it has `v`).
- **Footer:** the finding id (mono) and "← → step through the list as filtered · Esc close" with `kbd` keys.
- **Unparsed** form: header Tag `unparsed`, "k of n", prev / next / close; body the line in mono and "An auditor line the skill could not read as a finding.";
  no tiles or blocks.

## Trends view (`Trends.dc.html`)

### Header

Unchanged in behaviour: the range chip and picker (presets `RANGE_PRESETS`, dates with Apply), the subtitle under the repo name (`subtitle()` today). The
range picker gains the per-day dots (`marks`). Every tile below counts from the **first column in range**,
except Change, which starts at the first column with a score (§ Dimensions). A range with no columns keeps
today's "No runs in this range." in place of the tiles and every section below them.

### Summary tiles

A big GradeChip of the last column's overall, then StatTiles:

| Tile | Value | Label | Tip |
|---|---|---|---|
| State now | last `overallScore` | state now › (links to State) | "The repo's state after the newest run in range, <day> <time>." |
| Change | `▲ N` / `▼ N` / `= 0` (the dimensions' Change rule on the overall row: X = the first column with an overall score); `–` when the last column has no score or fewer than two columns have one | since <day of X's column>; `–` case: since <first day in range>, no Tip | "<X> after the first scored run in range (<day of X's column>) → <last score> now." |
| Runs | `N runs` (`1 run`) | over <D> days (`1 day`), D = distinct run days | days with several runs, most runs first then newest: "3 runs on 29 Nov, 2 on 27 Nov." (left out when no day has two), then "<a> measured every dimension, <b> only some." — a column measured every dimension when each of its cells that is not `notApplicable` has a score and is not `carried` (a dimension no run has requested has a null, uncarried cell, `server/src/rows/trends.ts`, so it counts as not measured) |
| Found | `+<sum added>` | found | — |
| Resolved | `−<sum resolved>` (U+2212) | resolved | — |
| Open now | last column's C+I+M | open now | "<C> Critical · <I> Important · <M> Minor" |
| Oldest open | age of `aging[0]` (`1 day`, `N days`) | oldest open | "<dims> · <file:line> · first seen <day>" (location left out when absent); no aging → `–`, no tip |
| Input tokens | compact sum of non-null `inputTokens`; all null → `–` | input tokens | "Auditors + skeptics, all <N> runs in range." or, when some are null, "Auditors + skeptics, <k> of <N> runs in range; <N−k> carry no cost." |

Age = whole days from `firstSeen` to today, never below 0 (today's AgingList rule).

### Dimensions across runs

Header "Dimensions across runs", muted "<N> runs in range · oldest left · hover a point or a tile for its run", and the **Lines / Scores** Segmented
(default Lines; not persisted). Rows: **overall** first ("the state after each run" under it), then each dimension in skill order. Under a dimension name:
the not-applicable reason when the newest column holds it not applicable; "never measured" when no column has a score; else "measured by K of N runs"
(K = columns where it has a score and is not `carried`). Fixed columns in both modes:

- **Now:** GradeChip + score of the last column (`–` without one).
- **Change:** `▲ N` / `▼ N` / `= 0` and "from <X>": the last column's score minus X, X = the score in the first column that has one; `–` and no
  "from" when the last column has no score or fewer than two columns have one. The Change tile uses the same rule on the overall row.

**Lines mode** adds: a sparkline (one point per column, evenly spaced, oldest left; y scale 40–100, a score below 40 drawn at 40): a filled point in the
grade colour where the column measured it, a hollow point where `carried`, no point where null or not applicable; the line joins consecutive points. Day
ticks under the header, one per distinct day at its first column. Then **Low – high** (min–max over the K columns that measured it, carried cells left
out, as the mock; `–` when K = 0) and **Last measured** (`<day> <time>` of the last column that measured it; overall: "every run"; never: "never
measured", as the mock; scored only by carried cells, K = 0: "before this range"). One column in range: the sparkline is a single point, no line.

**Scores mode** adds: one cell per column, header grouped by day with the local time under the day when that day has several columns; each cell a
score tile in its grade colour, outlined when `carried`, `–` when no score, empty with the reason as Tip when not applicable. The table scrolls sideways.

**Hover** (both modes): each point and tile has a Tip `<day> <time> · <grade> <score>`, plus " · not measured by this run, score kept" when `carried`.

**Legend** (under the table), per mode as the mock draws it: Lines — a filled point "measured by that run, coloured by grade", a hollow point "not
measured, the state kept its score", "scale 40–100"; Scores — GradeChips with band edges from `bandLegend(meta.bands)` and an outlined tile "not measured,
score kept". Both modes end with — only when a shown column is regraded — "<k> of <N> runs regraded with the current rule" (HS wording kept,
including today's tail "· its markdown report still prints / their markdown reports still print the older letter").

Replaces `GradeMatrix.tsx`.

### Open findings after each run

Header "Open findings after each run" with the muted note "under each bar: +new −resolved in that run" (as the mock); the section's label is "Open findings per
run". One stacked bar per column (Critical red, Important amber, Minor neutral; heights to the range's max total), the total above, `<day>` and the local time
(when the day has several columns) under it, then `+<added> −<resolved>`. Tip per bar: "<day> <time> · <total> open: <C> Critical, <I> Important, <M> Minor ·
+<added> new, −<resolved> resolved". Keeps today's `role="img"` summary label. Replaces `OpenBars.tsx`.

### Open the longest

Header "Open the longest", muted "by first seen · a row opens the finding", link "All <open now> open ›" to the newest column's Run page (no finding).
Rows: FindingRow with the age chip lead (`10 days open`, `1 day open`), in the API's order; the row carries the verdict chip as on Run (the mock's
Trends rows draw none: one FindingRow serves both views). A row opens the FindingModal over Trends; its walk is this
list. The Trends URL does not change. Empty: "None." Replaces `AgingList.tsx`.

## Narrow widths (≤ 700 px)

O8. Tested in `/ui-verify` at 375 px, not in Jest.

## Tests

Jest (`test/client`, `test/server`), behaviour-level; exact cases are the plan's. Must cover:

- Each shared component: its states and its a11y hooks (Tip `aria-describedby`; Segmented `aria-pressed`; modal focus, Escape, ←/→, ends, scrim).
- Verdict and status tables, every row; compact numbers; runId → time (UTC → local with a pinned TZ, the imported pattern → null).
- DatePicker: dots (0 / 1 / 3 / capped at 3), one-run day closes and loads, several-run day lists and stays open, row pick closes with `kind: 'item'`,
  Escape and outside click change nothing; range mode unchanged.
- Run view: tiles and each Tip variant; ‹ › targets and disabled ends; report card rows for ran / not in run (absent, and skipped as `not requested`) /
  census-skipped / full / quick / no ledger / zero findings (no Found ›);
  filter and tab counts; Found › sets the filter; empty texts; modal open from row and from URL, walk, URL writes; unparsed rows; Not covered.
- Trends view: tiles; Lines / Scores; Now / Change / measured-by / Low–high / Last measured; NA and never-measured rows; legend and regraded line; bars;
  longest-open opening the modal.
- Server: `RunListItem.measured`, `TrendColumn.inputTokens`, `AgingItem`'s new fields (`test/server/trends.test.ts`, `rows.e2e.test.ts`);
  `shared/derive.ts` `isNotRequested` agrees with the skill's `NOT_REQUESTED` (`test/server/derive.test.ts`).
- State: `state-view.test.tsx` unchanged (§ No-change proof).

Last plan task: `/ui-verify` against `docs/design/mockups/` (Run, RunFinding, Trends, Pickers; State for the no-change proof), at desktop and 375 px.

## Docs

- `docs/subsystems/board.md`: the Run and Trends sections rewritten for the new views; the shared components listed; the three API additions.
- `docs/design/mockups/00-mock-audit.md`: the Run, Trends and Pickers rows rewritten (this spec, tag **RT**), the Pending note dropped.
- Code comments cite `docs/subsystems/board.md`, never this spec.

## Left to the builder

Component prop names and file split; the sparkline's drawing technique (points must carry Tips); CSS organisation; test file split.
