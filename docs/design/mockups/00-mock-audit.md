# Mock audit — the board as currently designed

Source: Design canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), its one page `Audit board — current`, canvas Version 27. The
`.dc.html` files here are that page's boards; `html/` holds static renders of them, made by `node docs/design/render-mocks.mjs` (initial state, no
interaction). This folder and the canvas always hold the latest design only; older versions live in git history and the canvas's version list.

**Pending (2026-12-03):** the Run, RunFinding, Pickers and Trends boards are the Run / Trends redesign, copied from the canvas before its spec
exists. Until that spec rewrites them, the rows below on those boards describe the previous boards; the brief
[2026-12-03-run-trends-brief.md](../../superpowers/specs/2026-12-03-run-trends-brief.md) lists them.

**The spec wins.** Where a mock and a spec disagree, build what the spec says. Every known difference is listed below, with the spec that owns it;
anything not listed, the mock is the layout to match. A spec that changes the design updates the boards here and its rows below in the same branch.

Specs: **P1** = [board phase 1](../../superpowers/specs/2026-11-30-board-phase1-design.md), **HS** = [health score](../../superpowers/specs/2026-11-30-health-score-design.md), **CR** = [CI + releases](../../superpowers/specs/2026-12-01-ci-release-design.md), **RS** = [repo state](../../superpowers/specs/2026-12-03-repo-state-design.md), **#50** = backlog item [#50](https://github.com/futin/audit-manager/issues/50) (no spec; a bug fix).

| Spec | Mock | Where | Mock draws | Spec says |
|---|---|---|---|---|
| P1 | all | grades, scores, repos, counts | sample values for six repos | live data from the registry and each repo's run records |
| P1 | Main | Grades by repo | one row per repo | one row per registry entry; a scoped audit is its own entry and reads `name › apps/web`. The mock has no scoped repo |
| P1 | Main, Trends | dimension columns / rows | architecture, fe-be, db, tests, docs, bugs, runtime, security | the skill's order: architecture, fe-be, db, runtime, tests, docs, bugs, security |
| P1 | Main | lookout row | "31 Oct quick" | same rule written down: a quick-tier run has no mode label |
| P1 | Run | security card | "read 100% of 42" on a census-unavailable dimension | a dimension with null `readShare` reads "no coverage ledger" |
| P1 | Main | backlog-manager row | a run from 28 Nov | its reports now sit in `docs/audits/`, which the board does not read: `no-run-record` until its next `/audit` |
| P1 | Main | guide-manager row | registered with markdown-only reports | same; a repo gets there by a manual `register.mjs` call (no run record yet) |
| P1 | Main | KPI "Open Critical" / "Open Important" | counts | open = findings with status `new`, `still-open`, `carried-unchanged`, `carried-not-run`, each counted once |
| P1 | Run | line under the cards | "Not in this run: architecture, tests, bugs (delta run — no changed files in their scope)" | lists the dimensions in neither `dims.run` nor `dims.skipped`, with **no reason**: run.json carries none, so the board invents none |
| P1 | Run | "Markdown report" fact | a link | opens the run's `.md` as plain text in a new tab; no markdown rendering in phase 1 |
| #50 | Run | "Markdown report" fact | always drawn | drawn only when the run's `.md` exists beside its `.json` (`RunDetail.hasReport`); nothing in its place otherwise |
| P1 | Run | findings | three findings in the New tab | the Refuted tab also lists `unparsed` auditor lines, marked `unparsed` |
| P1 | Trends | aging list | "1 days" | singular: "1 day" |
| P1 | Pickers | single mode | days without a run dimmed | the component takes a "can this day be picked" predicate; it knows nothing about runs. The Run page passes "has a run record" |
| P1 | Pickers | both | November 2026, today 30 | the calendar opens on the month of the current value |
| P1 | Settings | Theme cards | Daylight, Midnight, Graphite, Amber, Nightshift | backlog-manager's theme set as it stands at build time |
| P1 | Settings | Stale after | a select showing "14 days" | options 7, 14, 30, 60 days |
| P1 | Settings | Registered repos | one row per repo | one row per registry entry, scoped ones included; Remove drops that entry |
| HS | Main, Trends | E chip | D's amber tint with F's red ink, in the mock's own palette | one `.gE` class in `client/src/styles.css`, on the theme tokens (every theme) |
| HS | Main | legend | five chips with band edges | same bands; the chips come from the shared letter-to-class map |
| HS | Trends | regraded line under the grades | always drawn ("3 of 5 runs regraded …") | only when a shown run is regraded; the spec gives the exact words and the one-run form |
| HS | Trends | +new / −resolved | fixed sample counts that add up to the bars | `new` and `resolved` statuses of each shown run; totals over the shown columns |
| HS | Run | fe-be card | 2 Important, so the cap shows; the findings list below still has the fixture's one | live data |
| HS | Run | line under `Overall B 78` | the capped state only | four states, in the spec's order of precedence: regraded, capped, none; regraded and capped together |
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
| RS | State | command chip | `/audit <dim>` | copies the command; a scoped entry's command carries its scope if the skill's grammar needs one. No Run button in this phase |
| RS | State | summary, "4 runs · built from" | every run of the repo | the size of the state's `basis`, with its first and last run day |
| RS | Main | "Last measured" column | "3 Dec / check · docs" | the newest record's day and mode label, plus the dimensions it measured when it did not measure every applicable one |
| RS | Main | "vs prior state" | an arrow and a score change | the state's overall minus the overall of the state before the newest record; nothing on a repo with one record |
| RS | Main | row pill | "1 stale", "all stale" | counts measured dimensions older than Stale after; replaces the P1 row's single "stale" pill |
| RS | Run | line under the overall fact | not drawn | a run that did not measure every applicable dimension (`RunDetail.stateAfter` non-null) adds "state after this run: B 86", linking to State |
| RS | State | summary line | "capped by … · average 87"; the mock's code would print "average of 1 dimensions" | one scored dimension: "average of 1 dimension"; none scored: overall "–" and "no dimension scored yet" |
| RS | State | whole view | a repo with records | a `no-run-record` or `folder-not-found` row shows the empty state the Run view shows today for that row state |
| RS | State | age tile on the measuring day | "measured" | "today" |
| RS | Run | tabs | State / Run / Trends | State is the repo's landing view (`#/r/<row>`); Run opens the newest run |
| RS | Settings | Stale after hint | "older latest run gets the stale tag" | "a dimension measured longer ago gets the stale tag" |
| RS | Trends | overall row | the state's overall after each run | same, from each record's state block (or the fold up to that record) |
| RS | Trends | a not-applicable dimension's cells | "–" in every column, as for never measured | an empty cell with the reason on hover; "–" stays for a dimension with no grade |
| RS | Settings | Overview sort | "Newest run" | "Newest measurement", the Main board's word: the sort orders repos by their newest record, and both views share one label |
