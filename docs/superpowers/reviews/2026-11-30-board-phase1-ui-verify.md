# Board phase 1 — ui-verify

Verdict: **PASS** after fixes in ae13286 (`fix(board): match the mocks`). Base df9d96b, branch feat/board-phase1.

Driver: Playwright MCP failed to connect; fallback headless Chromium from the cached npx playwright package (no download). One harness script, re-run per
pass. Data: a scratch AM_HOME seeded with four registry entries covering every state the mocks draw — a long-named repo with three runs (middle run skips
runtime, newest holds a Critical, each with a markdown report), a scoped entry `brick › apps/web` with 1234 extra Important findings, a markdown-only repo
and a repo whose folder is gone. Viewports 1440×1000 (the mocks') and 600 (100 px under the app's only breakpoint, 700), daylight theme.

## Inventory

| View | Mock | Route | States checked |
|---|---|---|---|
| Overview | mockups/html/Main.html | `#/` | ok, no-run-record, folder-not-found, scoped name, long name, big counts |
| Run | mockups/html/Run.html | `#/r/<id>` | Critical finding, skipped dimension, not-run dimensions, Not covered, markdown report |
| Trends | mockups/html/Trends.html | `#/r/<id>/trends` | carried grade (outlined), stacked bars, aging list, range picker |
| Settings | mockups/html/Settings.html | `#/settings` | long folder paths, folder-not-found tag, all panes |
| Date picker | mockups/html/Pickers.html | chip on Run and Trends | single mode, range mode with From/To picked |

The plan cited the mock file in every view task.

## Geometry (after fixes)

| Scenario | Overflow lines | Verdict |
|---|---|---|
| all views 1440 | `span.rail-sublabel` | intended ellipsis |
| settings 1440 | `span.st-path-text` ×4 | intended ellipsis (full path in `title`) |
| main 600 | `div.scroll 1060>494` | intended: grid min-width 1060 scrolls, as in the mock |
| trends 600 | `div.tr-scroll 660>494` | intended table scroll |
| settings 600 | `div.st-scroll 560>494` | intended table scroll, as in the mock |
| run / trends picker open | none beyond rail ellipsis | fixed (popover pushed the page sideways before) |

No page-level sideways scroll anywhere; no console or page errors.

## Defects found and fixed (21)

Systemic: tint tokens `--t-green/--t-amber/--t-red/--t-must/--mustard-ink` were undefined (no chip/pill/tag backgrounds in any theme) — now defined in
client/src/styles.css per theme via color-mix, shared/theme.css untouched; scoped names were double-appended (`brick › apps/web › apps/web`, `legacy-notes › .`)
— the entry's `name` is now shown as-is (spec §Overview).
Shell: inset rounded board, full-height rail, green status dot in the rail footer.
Overview: symmetric open-count spacing; big tinted overall chip.
Run/Trends header: picker and Run/Trends segment on the right of the title row; chip labels `29 Nov 2026 · deep · f791402` and `12 Nov – 29 Nov · 5 runs`.
Run: Markdown report button right-aligned in the facts strip; 4-column report cards; Not covered is a collapsed `<details>` after Findings.
Trends: fixed-width matrix columns; bar stacks Critical/Important at the bottom; big age number over "days"; `since 20 Nov`; `29 Nov:` prefix on the newest line.
Settings: folder cell ellipsizes; pane header icons; Projects folder right-aligned.
Date picker: popover anchors to the chip's right edge; days outside the month are blank.

## Deviations (accepted)

- Run header keeps its `<date> · <tier> · <short commit>` line under the path (spec §Run header wins over the mock, which folds it into the chip only).
- Intended differences in mockups/00-mock-audit.md: dimension order, no coverage ledger, "Not in this run" without a reason, LOC wording, "importers" plural.
- Nightshift and the dark themes use backlog-manager's shared theme set, not the mock's palette.

## Themes

Overview checked once in each of daylight, midnight, graphite, amber, nightshift: readable, no overflow, no errors.

Screenshots: session scratchpad, `shots/` (before) and `shots2/` (after); not committed.
