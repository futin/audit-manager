# Mock audit — health score

Source: Design canvas "Audit Manager" (https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD), page `02 Health score — locked`, canvas Version 16.
`TrendsScore.dc.html` is that page's one board, copied on 2026-11-30; `html/TrendsScore.html` is a standalone static render of it.

**The spec wins.** Where the mock and `../2026-11-30-health-score-design.md` disagree, build what the spec says. Every known difference is listed
below; anything not listed, the mock is the layout to match.

| Where | Mock draws | Spec says |
|---|---|---|
| whole page | only the well: title, the grades pane, the bars pane | the side rail, breadcrumb, range picker and Run / Trends switch stay as in `../2026-11-30-board-phase1-mockups/Trends.dc.html` |
| layout | the bars pane full width, no aging list | the bars pane keeps its place beside *Open the longest*, as in the phase-1 Trends mock |
| line under the repo name | "health score 0–100 beside each grade · history regraded …" | the subtitle stays the phase-1 one ("N of M run records shown …"); the regraded note is one muted line under the grades table, only when a shown run is regraded |
| grades, counts | ixray's four imported runs, fixed values | live data; the values drawn are what the rule gives for those records (overall 42, 65, 44, 52) |
| carried cell | none drawn | outlined chip as in phase 1, with the carried score beside it in muted ink |
| `–` cell | a dash, no score | same |
| E chip | D's amber tint with F's red ink, in the mock's own palette | one E colour per theme in `shared/theme.css` |
| bars legend | "under each bar: +new −resolved in that run" | same wording; the phase-1 "newest run: +new · −resolved · refuted" line is removed |
| other views | not drawn | Overview, side rail and Run change as the spec's "Other views" list says, on top of the phase-1 mocks |
