# Mock audit — the board as currently designed

Source: Design canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), its one page `Audit board — current`, canvas Version 27 (State and StateRunModal: version 1796911396-8e74, 2026-12-10; State, Run and Settings: version 1797268252-6527, 2026-12-14; Coverage, and the Coverage tab on State, Run and Trends: version 1797843754-06eb, 2026-12-21). The
`.dc.html` files here are that page's boards; `html/` holds static renders of them, made by `node docs/design/render-mocks.mjs` (initial state, no
interaction). This folder and the canvas always hold the latest design only; older versions live in git history and the canvas's version list.

**The spec wins.** Where a mock and a spec disagree, build what the spec says. Every known difference is listed below, with the spec that owns it;
anything not listed, the mock is the layout to match. A spec that changes the design updates the boards here and its rows below in the same branch.

Specs: **P1** = [board phase 1](../../superpowers/specs/2026-11-30-board-phase1-design.md), **HS** = [health score](../../superpowers/specs/2026-11-30-health-score-design.md), **CR** = [CI + releases](../../superpowers/specs/2026-12-01-ci-release-design.md), **RS** = [repo state](../../superpowers/specs/2026-12-03-repo-state-design.md), **RT** = [Run and Trends redesign](../../superpowers/specs/2026-12-03-run-trends-design.md), **#50** = backlog item [#50](https://github.com/futin/audit-manager/issues/50) (no spec; a bug fix), **BR** = [board Run](../../superpowers/specs/2026-12-04-board-run-design.md), **PB** = [board parallel runs](../../superpowers/specs/2026-12-10-board-parallel-runs-design.md), **CT** = the coverage tag (no spec; a small board change), **PS** = [provisional score](../../superpowers/specs/2026-12-14-provisional-score-design.md), **AO** = [audit observability](../../superpowers/specs/2026-12-18-audit-observability-design.md), **shared-db** = [shared database](../../superpowers/specs/2026-12-21-shared-db-foundation-design.md), **deps** = [dependencies dimension](../../superpowers/specs/2026-12-22-dependencies-dimension-design.md).

| Spec | Mock | Where | Mock draws | Spec says |
|---|---|---|---|---|
| dispatch-budget | Run.dc.html, RunFinding.dc.html | Changed (229), status maps (326–327, 324–325 respectively) | changed only, full shows all, no deferred status | Changed includes unread and stale. Tooltip reads “Files read in this run because they changed, were never read, or were read under an older rubric”. A capped full shows dispatched of in scope. Open `carried-deferred` reads “carried” and “still open · over this run's read budget”. |
| dispatch-budget | Run, RunFinding, StateRunModal | Full legend, mode tooltip and option | every file | Full ignores prior coverage within the read budget. |
| P1 | all | grades, scores, repos, counts | sample values for six repos | live data from the registry and each repo's run records |
| P1 | Main | Grades by repo | one row per repo | one row per registry entry; a scoped audit is its own entry and reads `name › apps/web`. The mock has no scoped repo |
| P1 | Main, Trends | dimension columns / rows | architecture, fe-be, db, tests, docs, bugs, runtime, security | the skill's order: architecture, fe-be, db, runtime, tests, docs, bugs, security |
| P1 | Main | lookout row | "31 Oct quick" | same rule written down: a quick-tier run has no mode label |
| P1 | Main | backlog-manager row | a run from 28 Nov | its reports now sit in `docs/audits/`, which the board does not read: `no-run-record` until its next `/audit` |
| P1 | Main | guide-manager row | registered with markdown-only reports | same; a repo gets there by a manual `register.mjs` call (no run record yet) |
| P1 | Main | KPI "Open Critical" / "Open Important" | counts | open = findings with status `new`, `still-open`, `carried-unchanged`, `carried-deferred`, `carried-not-run`, each counted once |
| P1, RT | Run | report card, a dimension not in the run | "on State · measured 12 Nov" and the State score | a dimension is not in the run when it is absent from `dims.run` and either absent from `dims.skipped` or skipped as `not requested`; the line and score come from the repo state, and a dimension the state has not measured shows nothing under its name. Only census skips are drawn as skipped |
| P1 | Run | Report tile | "markdown ›" | opens the run's `.md` as plain text in a new tab; no markdown rendering |
| #50 | Run | Report tile | always drawn | drawn only when the run's `.md` exists beside its `.json` (`RunDetail.hasReport`); nothing in its place otherwise |
| P1, RT | Run | findings | three findings in the New tab | the Refuted tab also lists `unparsed` auditor lines last, tagged `unparsed`, under "All dimensions" only; they open the modal in its plain form |
| CT | Run, RunFinding | finding row meta, modal head | dimension and status tags only | a census coverage row (its `key` starts `tests-sync:`) also gets a `coverage` tag before the status tag, so it reads apart from the tests auditor's judgment findings |
| P1, RT | Pickers | single mode | days without a run dimmed, dots, the day's runs | the component takes a "can this day be picked" predicate, a per-day count (dots, three at most) and the rows for a day; it knows nothing about runs. The Run page passes "has a run record", records per day, and each record's time, what it measured, grade and score |
| P1 | Pickers | both | November 2026, today 30 | the calendar opens on the month of the current value |
| P1 | Settings | Theme cards | Daylight, Midnight, Graphite, Amber, Nightshift | backlog-manager's theme set as it stands at build time |
| P1 | Settings | Stale after | a select showing "14 days" | options 7, 14, 30, 60 days |
| P1 | Settings | Registered repos | one row per repo | one row per registry entry, scoped ones included; Remove drops that entry |
| HS | Main, Trends | E chip | D's amber tint with F's red ink, in the mock's own palette | one `.gE` class in `client/src/styles.css`, on the theme tokens (every theme) |
| HS | Main | legend | five chips with band edges | same bands; the chips come from the shared letter-to-class map |
| HS, RT | Trends | regraded line in the dimensions legend | always drawn ("3 of 8 runs regraded with the current rule") | only when a shown run is regraded, with HS's tail: "· its markdown report still prints / their markdown reports still print the older letter" |
| HS | Trends | +new / −resolved | fixed sample counts that add up to the bars | `new` and `resolved` statuses of each shown run; totals over the shown columns |
| HS | Run | fe-be report-card row | `2 I`, so the cap shows; the findings list below has one fe-be finding | live data |
| HS, RT | Run | Overall tile hover | the capped state only | four states: regraded, capped, both (regraded sentence first), neither ("Average of N dimensions"); RT gives the words |
| HS | Settings | side rail | letters only | same: the rail shows no score |
| CR | all | rail version chip | "v0.1.0", from `package.json` | label from git tags via ui-kit's `chipLabel`: `vX.Y.Z` on the tag, `vX.Y.Z+N` N commits past it; ui-kit's unseen-release dot; absent with no tag or a failed `/api/releases` read |
| CR | all | chip click | nothing | opens ui-kit's What's new drawer (no board: the drawer's markup is ui-kit's, shared with backlog-manager); Escape closes it; full width at ≤ 700 px |
| RS | State, Main, Trends | scores, dates, file counts, costs | sample values for one repo and four runs | live data from the state block of the repo's records |
| RS | State, Main | `check` pill, the 3 Dec check run, "last audit 29 Nov" on the docs card | a no-agent check as the newest measurement | check runs arrive with the next spec: until then every measurement is an audit, the pill always reads `audit`, and no card has a second date line |
| RS | State | Measurements, Run column | pills `check`, `dimension`, `deep`, `full` with a second label | the board's existing mode label for the run, and the count of dimensions it measured; no new run kinds |
| RS | State | Measurements | four rows | the newest five records; "All runs ›" opens Trends |
| RS | State | dimension cards | one flag per card | same: "stale · N d" wins over "caps overall at N" when both apply |
| RS | State | db card | the only unmeasured card, crossed out | the crossed slot is for a dimension recon skipped. A dimension nobody has requested yet is a dashed slot without the cross, "not measured yet", with its command chip |
| RS | State | files tile, Ledger row | always a count, a total and a share | `changedSince` null reads "–"; `inScope` null drops "of N"; `readShare` null reads "no coverage ledger" |
| RS | State | Open row | chips and a chevron | links to the newest run's Run page, unfiltered (no dimension filter in this spec); counts are that record's open findings, not the graded counts in the state block, and a finding naming several dimensions counts on each of their cards |
| RS | State | command chip | `/audit <dim>` | copies the command; a scoped entry's command carries its scope if the skill's grammar needs one. No Run button in this phase (BR adds it) |
| RS | State | summary, "4 runs · built from" | every run of the repo | the size of the state's `basis`, with its first and last run day |
| RS | Main | "Last measured" column | "3 Dec / check · docs" | the newest record's day and mode label, plus the dimensions it measured when it did not measure every applicable one |
| RS | Main | "vs prior state" | an arrow and a score change | the state's overall minus the overall of the state before the newest record; nothing on a repo with one record |
| RS | Main | row pill | "1 stale", "all stale" | counts measured dimensions older than Stale after; replaces the P1 row's single "stale" pill |
| RS, RT | Run | "state after run ›" tile | always drawn | only when the run did not measure every applicable dimension (`RunDetail.stateAfter` non-null); links to State |
| RS | State | summary line | "capped by … · average 87"; the mock's code would print "average of 1 dimensions" | one scored dimension: "average of 1 dimension"; none scored: overall "–" and "no dimension scored yet" |
| RS | State | whole view | a repo with records | a `no-run-record` or `folder-not-found` row shows the empty state the Run view shows today for that row state |
| RS | State | age tile on the measuring day | "measured" | "today" |
| RS | Run | tabs | State / Run / Trends / Coverage | State is the repo's landing view (`#/r/<row>`); Run opens the newest run |
| RS | Settings | Stale after hint | "older latest run gets the stale tag" | "a dimension measured longer ago gets the stale tag" |
| RS | Trends | overall row | the state's overall after each run | same, from each record's state block (or the fold up to that record) |
| RS, RT | Trends | a not-applicable dimension (db) | "–" for Now and Change, no points | same; in Scores mode its cells are empty with the reason on hover, and "–" stays for a dimension with no grade |
| RS | Settings | Overview sort | "Newest run" | "Newest measurement", the Main board's word: the sort orders repos by their newest record, and both views share one label |
| RT | Run, RunFinding, Trends | skeptic verdict | upheld whenever the finding has a `verification` text | read from `status` and the exact `verification` strings the skill writes (`unverified`, `census-verified`, `re-checked by its auditor`, `not re-checked…`, the docs-sync texts, a skeptic's reason); a resolved finding's text is shown neutrally; the spec's verdict table |
| RT | RunFinding | blocks after Verification | none | **Fix** when the finding has one, and **Cited files** as location chips with their short version |
| RT | Run, Pickers, Trends | time of day | sample times | the runId's UTC stamp in the browser's local time; an imported record (the API's `imported` flag, never the runId's shape) shows the day alone |
| RT | Pickers | presets | Latest run, First run | same: "Previous run" is dropped, ‹ › replace it |
| RT | Trends | input tokens tile hover | "Auditors + skeptics, all 8 runs in range." | same, or "…, k of N runs in range; N−k carry no cost." when imported runs have none |
| RT | Trends | Lines / Scores | Lines on | Lines is the default and is not remembered |
| RT | Trends | Open the longest rows | no verdict chip | the shared FindingRow, with the verdict chip as on Run |
| RT | Run | report card, Found on a dimension with no finding | `0 C 0 I 0 M ›` | the zero chips with no › and no click |
| RT | Trends | Change on one scored column | "= 0" | `–` when the last column has no score or fewer than two columns have one |
| RT | Trends | Last measured, a dimension scored only by carried cells | not drawn | "before this range"; Low – high `–` |
| RT | Run, RunFinding | ‹ › and the Ledger cell hovers | native `title`s | Tips (the shared component); the column headers, Found, row and copy titles stay native |
| RT | Pickers | single mode, a day with one record | the open day's list always drawn | the list shows only when the open day has several records |
| RT | Run, Pickers | duplicate run ids in the runs list | not drawn | one entry per run id (the first) for ‹ ›, dots, day lists and presets |
| RT | Trends | Change tile hover | "76 after the first run in range (12 Nov) → 78 now." | "<X> after the first scored run in range (<day>) → <last> now.", X from the first column with an overall score |
| RT | Run, Trends, RunFinding | widths | desktop only | at ≤ 700 px the report card drops Changed / Importers / Re-check and the line under each name, Scores scrolls, the modal is full-width |
| RT | Pickers | single mode, the open value's day | drawn filled in ink (the `.one` state in the render) | outlined in ink, as the mock's `.cur` ring; range endpoints stay filled. The Run picker's note says "outlined day = the run that is open" |
| RT | Trends | open bars, Minor | `--minor` (#c9c9c6) | `--hairline2`: the mock's grey has no theme token, and hairline2 is the closest grey defined in every palette |
| RT | Trends | Lines table, Low – high cells | "76 – 83" (en dash with spaces) | "76–83": an en dash with no spaces, the spec's "min–max" |
| RT | Run, Trends, State | C grade chip, score bar, sparkline point | the mock's mustard #cdb93a | the daylight theme's `--mustard` #5f530b, darkened by `shared/theme.css`'s contrast guard so the token also passes as text; a C draws darker than the mock |
| BR | State, StateRunModal | runs, scores, sessions, PRs, times | sample values (tests loop, runtime audit, a whole-repo audit) | live from `AM_HOME/launches/*.json` and `AM_HOME/improve/*/loop.json` (BR §6); nothing drawn when the repo has no run |
| BR | State | Tweak `running` | six states on one board | not a control: one state per row of BR §6's table, chosen by the data |
| BR | State | live box, states | running, needs you, reached | also starting ("Waiting for you in the app" on Desktop), failed, lost, refused, stopped at budget / stalled, opened ("PR open · merge it", amber), and "merged · pull to see it" (BR §6) |
| BR | State | Session button, Desktop run | the same Session button | opens `claude://resume?session=<id>`; a Dashboard run opens the dashboard's session page at `AM_AGENTS_PUBLIC_URL` |
| BR | StateRunModal | Measure command chip | `/audit [deep] [serial] [full] [dims]` | `/improve measure [deep] [serial] [full] [dims]`, the command the session is given (BR §5.1) |
| BR | StateRunModal | tiles "files to read", "est. tokens" | fixed sample numbers | estimates from the state block and ledger, labelled as such (BR §8) |
| BR | StateRunModal | Tweak `situation` | five states | notes from what the board knows: a live run, the dashboard's health, auto-merge when a past preflight recorded it (BR §8, §10) |
| BR | StateRunModal | Target field | letter chips and a score | same; letters whose band floor is at or below the current score disabled; score 1–100 above the current score |
| BR | State | box for an `/audit` typed in a terminal | not drawn | the same box: "Auditing · quick/deep", sub "typed in a terminal", elapsed, no steps; ends "Audited" (BR §6, §7.6) |
| BR | State | Session button hover | "Opens this run’s session in claude-agents-dashboard…" / "…in the desktop app…" | same, plus on a loop: "To stop it, run:" and the loop's full `stopCommand` from `loop.json` (BR §4 decision 6, §6, §7.7) |
| BR | State | ended and final-audit boxes | reached, needs you, budget only | also "Measured", "Stopped", "Improving · final audit", and a "<k> PRs" list of PR buttons (BR §6) |
| BR | StateRunModal | Improve auto-merge note | red, Run disabled | same text plus "(as last seen; the session checks again)"; Run stays enabled, since the value is a past preflight's (BR §8) |
| BR | StateRunModal | Improve dimension never scored | not drawn | disabled with "measure it first" (BR §8) |
| #246 | StateRunModal | header for one never-measured Measure pick | not drawn | `Run · <dim>`, the `–` chip and `never measured · <repo>`; a pick of two or more is `Run · N dimensions` with the overall line, measured or not |
| BR | StateRunModal | Improve with no dimension below 100 | not drawn | the tab reads "Nothing to improve: no scored dimension is below 100", Run disabled (BR §8) |
| BR | State | "<k> PRs" button on reached, stopped and budget boxes | "3 PRs" with the external-link arrow | no arrow: it opens the list of the loop's PRs in the box, and each PR button in the list carries the arrow (BR §6) |
| BR | StateRunModal | stat tiles' labels | "input tokens, estimated", "files since measured" | "est. tokens", "changed": the names BR §8 gives the tiles, the first still labelled an estimate |
| PB | State | busy card's Run hover | "docs is being improved on docs: one run per dimension. The other cards can still run" | `busy.dims[dim]`, `oneRunPerDimension`'s words: "docs is running on this repo: one run per dimension (docs)" (PB §4) |
| PB | State | summary Run hover while anything runs | "tests, docs are running on this repo: the whole-repo Run waits until nothing runs. Start another dimension from its card" | `busy.repo`: "tests, docs are running on this repo: a whole-repo run waits until nothing runs" (PB §4) |
| PB | StateRunModal | busy dimension chip hover | "tests is being improved: one run per dimension" | `busy.dims[d]` (PB §5) |
| PB | StateRunModal | neutral note (`situation` two loops / audit of fe-be, bugs) | "tests and docs are being improved on this repo, so they are greyed: one run per dimension. Any other dimension can start now." / "An audit of fe-be, bugs is running, so they are greyed: one run per dimension." | names the busy dimensions: "tests, docs are running on this repo, so they are greyed: one run per dimension." / "fe-be, bugs are running on this repo, so they are greyed: one run per dimension." (PB §5) |
| PB | StateRunModal | red note (`situation` audit of fe-be, bugs) | "An audit of fe-be, bugs is running … Pick one dimension, or improve one." | `busy.several`: "An audit of 2 dimensions is running on this repo: one audit of several dimensions at a time" (PB §4) |
| PS | State, Run | threshold tick, "80%" texts | a fixed 80 | the Settings `firmReadPct` (PS §Settings) |
| PS | State | sample read shares | security 35%, bugs 46%, to show the provisional state | live `readShare` |
| PS | State | read-share bar with a null share | not drawn | empty track, no tick, `no coverage ledger` beside the score; provisional (PS §The rule) |
| PS | Main, Trends | overall and dimension scores | no provisional marker | unchanged in this round (PS §Non-goals) |
| PS | Run | Ledger cell with no ledger | a muted `no coverage ledger` | `provisional ·` (amber) before `no coverage ledger` (PS §Run view) |
| PS | StateRunModal | Improve copy chip | `/improve <dim> to <t> max <n>` | `… max <n> read <firmReadPct>` (PS §/improve gate) |
| PS | State | run box on a provisional dimension | a green `Reached 100` | amber `Reached 100 · provisional`, state `provisional` (PS §/improve gate) |
| PS | State | score row with the read note | `on N% of files` on one line, which pushes the depth pill and day past the card edge (dates clipped) | the read note wraps at its phrase boundary to at most two lines (the no-ledger note may break at every space, up to three tight lines); pill and day stay whole on the right, and drop together to a second line only when they cannot fit (ui-verify) |
| AO | Coverage | all numbers, paths and runs | sample values for claude-agents-dashboard's deep run of 17 Dec | live data from the evidence database through the read-only contract (AO §6) |
| AO | Coverage | whole board | no side rail | the shared app shell of State, Run and Trends: side rail, crumb and repo header as on those views |
| AO | Coverage | Header, run chip | a chip with ‹ › | the Pickers board's single mode, offering deep runs that are not imported; the default anchor is the newest of them (AO §6.1) |
| AO | Coverage | One file | lines 2,662–2,723 of a 4,000-line file, one line hovered | the whole file in virtualized rows; dragging over line numbers lists that range's events below the file, which the board does not draw (AO §6.4) |
| AO | Coverage | One file, tooltip | `read 4× · security · 1 — 3 repeats` | the count, then each reader with its own count: `read 4× · security · 1 ×3, fe-be · 1`; no repeats tail, which is always the count less one (AO §6.4) |
| AO | Coverage | One file, source line | `git show 6fbdf34:<path>` | the server reads `git cat-file blob <commit>:<path>` through `gitSafe`; the line names the commit and path, not a command (AO §6.5) |
| AO | Coverage | One file, no-source cards | three cards: not mounted, commit not in repo, too large or binary | one message per typed state (`not-mounted`, `commit-missing`, `mismatch`, `too-large`, `binary`) in place of the code column; “Choose the repo folder” only in a secure context, else “Source preview needs localhost or HTTPS” (AO §6.5) |
| AO | Coverage | One file, agent chips | `All agents`, two agents, `+4` | the filter applies to the counts and tints; it uses the header's shard/agent filter, not a second one |
| AO | Run | reads tile | `61% of lines · reads ›` on the 29 Nov fixture | unique observed lines of eligible lines for this run; drawn for a run with `evidenceId`, “≥ N%” with incomplete evidence, “–” until its own summary request answers, when local evidence is missing, while the package is pending (“Evidence waiting to be ingested”) and when it was rejected (“Evidence rejected”); opens Coverage anchored on this run (AO §6 Read-only contract) |
| AO | State, Run, Trends | tabs | a Coverage tab | same, on every repo view; a repo with no deep audit opens it on “No deep audits yet” |
| AO | Coverage | sections | seven sections stacked on one sheet | three sub-views under the header: overview (summary, plan versus actual, files), one file, next run (AO §6 Layout) |
| AO | Coverage | Header, evidence pill | `8 of 10 runs have evidence`, green, beside “This run” | only for a range of more than one run; amber when a run is missing (AO §6.1) |
| AO | Coverage | Header, range segment | `Last 10 deep` and `Loop` as plain buttons | N is typed in the segment (1–50); Loop opens a menu of the loops that include the anchor, disabled with its reason when there is none (AO §6.1) |
| AO | Coverage | Summary, banner | “Evidence complete” only | with a shard missing its trace: amber “Evidence incomplete … lower bounds”, `≥` numerators, a repeat count with no percentage (AO §6.2) |
| AO | Coverage | Summary, metrics | four static bars | each is a button that opens its denominator line and sets the files list to match (AO §6.2) |
| AO | Coverage | Summary, repeats bar | one orange fill | four named parts with counts: within an agent, between agents of a dimension, across dimensions, across runs (AO §6.2) |
| AO | Coverage | Plan card, plan line | `3,990 / 4,000 units` and a bar against that budget, on a dimension of two shards | `N files · U units in K shards`; the bar is picked against deferred units (AO §6.3) |
| AO | Coverage | Plan card, shard chips | a chip per shard, nothing behind it | a chip expands that shard's row: files, charge, dispatched bytes, trace, unique lines, repeats, incidental lines, missed targets, tokens, attempts, agent session (AO §6.3) |
| AO | Coverage | Plan card, `Session ›` | one link per card | the run's parent session; an agent's own session is in its shard row (AO §6.3) |
| AO | Coverage | Files, list | the “assigned, no read” filter only: File, strip, Lines, Calls, Plan, Why no read; four rows | the default list sorted by repeats, with coverage, repeats, credit and next columns; Runs only for a range of more than one run, the version tag only when a path has more than one listed version; the reason column only under a signal; “Show 100 more”; no tree (AO §6.4) |
| AO | Coverage | One file, viewer | a 1,242px box, long lines cut with `…`, no border (`--line` is not defined on the board) | fills the viewport under a fixed toolbar; the code column scrolls sideways; the panes' hairline border (AO §6.4) |
| AO | Coverage | One file, rail | bands at their percentage heights | per pixel row: never-read when any of its lines is unread, else the highest bucket; unknown only when all its lines are (AO §6.4) |
| AO | Coverage | One file, lines | read and never-read lines only | also unknown lines (“?” count, no hatch, no tint) under a notice when a shard's trace is missing or a run in the range has no evidence, and `~N×` for a line whose reads are all inferred (AO §6.4) |
| AO | Coverage | One file, colours | fixed daylight values and white mixes; dark text on the 10×+ swatch at about 3.8:1 | five theme tokens in every board theme, the count text at 4.5:1 or better (AO §6.4) |
| AO | Coverage | Next run | an available preview with no later run | unavailable: one warning with the reason in place of totals and transitions; a comparison pill when a later run has the same inputs; the transitions line also counts files with no earlier ledger entry (AO §6.6) |
| AO | Coverage | Empty states | three notices | also a 503 with Retry (`busy`, `unavailable`, `not-configured`), “Evidence for this run is waiting to be ingested.” with Retry, red notices for a rejected run and an unsupported schema, the header line for a pending or rejected update, and “Anchor comparison unavailable” in place of the totals (AO §6.7) |
| AO | Coverage, State, Run | read numbers | `61% of lines`, `Ledger credit 61 · observed 66` | a Coverage read number is observed lines unless labelled ledger credit (the plan cards' figure, the files list's credit column); State's read share and Run's ledger stay ledger credit; never one under the other's label (AO §6 Two read numbers) |
| shared-db | Settings | Board pane label | `settings.json` | `database` (shared-db §5.6) |
| shared-db | Settings | subtitle | "Display saves in this browser · Board and repos save in ~/.audit-manager/ · nothing is written into a repo" | "Display saves in this browser · Board saves in the database · repos save in ~/.audit-manager/ · nothing is written into a repo", the path still in mono |
| shared-db | Settings | Board pane, while showing defaults | no notice | "Showing defaults — settings have not loaded from the database." in muted small text, one line at the bottom of the pane above the error line; absent otherwise |
| deps | State | dimension cards | eight cards | nine: `dependencies` is one more card of the same component; the grid wraps by itself |
| deps | Main | dimension columns | eight columns | a ninth, last, headed `deps` |
| deps | Run, RunFinding | finding dialog, verdict tile | no tile for a dependency finding | `Dependencies`, neutral, no row chip, like `Docs-sync` and `Tests-sync` |
