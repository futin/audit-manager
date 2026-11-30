# Mock audit — health score

Source: Design canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), page `02 Health score — locked`, canvas Version 17.
`TrendsScore.dc.html` and `RunScore.dc.html` are that page's boards, copied on 2026-11-30; `html/` holds standalone static renders of them.

**The spec wins.** Where the mock and `../2026-11-30-health-score-design.md` disagree, build what the spec says. Every known difference is listed
below; anything not listed, the mock is the layout to match.

| Mock | Where | Mock draws | Spec says |
|---|---|---|---|
| Trends | whole page | only the well: title, the grades pane, the bars pane | the side rail, breadcrumb, range picker and Run / Trends switch stay as in `../2026-11-30-board-phase1-mockups/Trends.dc.html` |
| Trends | layout | the bars pane full width, no aging list | the bars pane keeps its place beside *Open the longest*, as in the phase-1 Trends mock |
| Trends | line under the repo name | "health score 0–100 beside each grade · history regraded …" | the subtitle stays the phase-1 one ("N of M run records shown …"); the regraded note is one muted line under the grades table, only when a shown run is regraded |
| Trends | grades, counts | ixray's four imported runs, fixed values | live data; the values drawn are what the rule gives for those records (overall 42, 65, 44, 52) |
| Trends | carried cell | none drawn | outlined chip as in phase 1, with the carried score beside it in muted ink |
| Trends | `–` cell | a dash, no score | same |
| both | E chip | D's amber tint with F's red ink, in the mock's own palette | one E colour per theme in `shared/theme.css` |
| Trends | bars legend | "under each bar: +new −resolved in that run" | same wording; the phase-1 "newest run: +new · −resolved · refuted" line is removed |
| — | other views | not drawn | Overview and side rail change as the spec's "Other views" list says, on top of the phase-1 mocks |
| Run | everything but the overall fact and the card headers | the phase-1 Run board unchanged | same; `../2026-11-30-board-phase1-mockups/00-mock-audit.md` still applies to it |
| Run | fe-be card | 2 Important, so the cap shows; the findings list below still has the phase-1 fixture's one | live data |
| Run | line under `Overall B 78` | the capped state only | four states, in the spec's order of precedence: regraded, capped, none; regraded and capped together |
