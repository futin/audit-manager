# Mock audit — board phase 1

Source: Design canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), page `01 Board — locked`, canvas Version 9. The `.dc.html`
files here are that page's boards, copied on 2026-11-30; `html/` holds standalone renders of them (static, no interaction).

**The spec wins.** Where a mock and `../2026-11-30-board-phase1-design.md` disagree, build what the spec says. Every known difference is listed below;
anything not listed, the mock is the layout to match.

| Mock | Where | Mock draws | Spec says |
|---|---|---|---|
| all | grades, repos, counts | sample values for six repos | live data from the registry and each repo's run records |
| Main | Grades by repo | one row per repo | one row per registry entry; a scoped audit is its own entry and reads `name › apps/web`. The mock has no scoped repo |
| Main, Trends | dimension columns / rows | architecture, fe-be, db, tests, docs, bugs, runtime, security | the skill's order: architecture, fe-be, db, runtime, tests, docs, bugs, security |
| Main | lookout row | "31 Oct quick" | same rule written down: a quick-tier run has no mode label |
| Run | security card | "read 100% of 42" on a census-unavailable dimension | a dimension with null `readShare` reads "no coverage ledger" |
| Main | backlog-manager row | a run from 28 Nov | its reports now sit in `docs/audits/`, which the board does not read: `no-run-record` until its next `/audit` |
| Main | guide-manager row | registered with markdown-only reports | same; a repo gets there by a manual `register.mjs` call (no run record yet) |
| Main | KPI "Open Critical" / "Open Important" | counts | open = findings with status `new`, `still-open`, `carried-unchanged`, `carried-not-run`, each counted once |
| Run | line under the cards | "Not in this run: architecture, tests, bugs (delta run — no changed files in their scope)" | lists the dimensions in neither `dims.run` nor `dims.skipped`, with **no reason**: run.json carries none, so the board invents none |
| Run | "Markdown report" fact | a link | opens the run's `.md` as plain text in a new tab; no markdown rendering in phase 1 |
| Run | findings | three findings in the New tab | the Refuted tab also lists `unparsed` auditor lines, marked `unparsed` |
| Trends | aging list | "1 days" | singular: "1 day" |
| Pickers | single mode | days without a run dimmed | the component takes a "can this day be picked" predicate; it knows nothing about runs. The Run page passes "has a run record" |
| Pickers | both | November 2026, today 30 | the calendar opens on the month of the current value |
| Settings | Theme cards | Daylight, Midnight, Graphite, Amber, Nightshift | backlog-manager's theme set as it stands at build time |
| Settings | Stale after | a select showing "14 days" | options 7, 14, 30, 60 days |
| Settings | Registered repos | one row per repo | one row per registry entry, scoped ones included; Remove drops that entry |
