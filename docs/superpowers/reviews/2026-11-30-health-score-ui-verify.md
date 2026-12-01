# /ui-verify — health score (plan Task 12)

Date 2026-12-01 · branch `docs/health-score-spec` · plan `docs/superpowers/plans/2026-11-30-health-score.md` · spec `docs/superpowers/specs/2026-11-30-health-score-design.md`

**Verdict: PASS.** No defects. Every difference between mock and live is either live data or a row in `docs/design/mockups/00-mock-audit.md`.

## How it was run

- The branch's own stack: `pnpm run build:server`, API `PORT=4399 node dist/server/src/main.js`, Vite `PORT=4399 WEB_PORT=5199 pnpm run dev:web`. The user's
  stack (4321–4323, 5176–5179) was not touched. Both processes were killed by recorded pid afterwards; 4399 and 5199 confirmed free.
- Playwright MCP failed to connect, so the skill's fallback drove headless Chromium from the cached `playwright` under `~/.npm/_npx/53b5ca06f5b71ebd` (nothing
  downloaded). Harness and scenarios, reusable for a later pass:
  `/private/tmp/claude-501/-Users-andrejajevtic-Documents-custom-projects-audit-manager-health-score/4d2b9e64-2e34-445b-93e1-50cca1a11139/scratchpad/harness.mjs`
  (`node harness.mjs [name-substring …]`) and `scenarios.mjs` beside it.
- Fixtures: `page.route` on the client's own fetches (`/api/rows`, `/api/rows/<id>/runs/<runId>`, `/api/rows/<id>/trends?…`), each one fetching the live
  response and mutating fields of `shared/types.ts` (`OverallView`, `RowSummary.priorScore`, `RunDetail.regraded`, `TrendColumn.regraded`, per-cell
  `{grade, score, carried}`), so no fixture has a shape the API cannot serve.
- Viewports: 1440×1000 (the mocks' width) and 600×1000 (100 px under the only fold breakpoint, `@media (max-width: 700px)` in `client/src/styles.css`). Light.
- Plan citations: every view task (Trends, Run, Overview) cites its mock file and render; nothing to log there.

## 1. Inventory

| View | Mock | Opened at | Data | States the mock draws → how covered |
|---|---|---|---|---|
| Overview | `docs/design/mockups/Main.dc.html` (render `html/Main.html`) | `#/` | `/api/rows` | big chip + score, `↑`/`↓`/`=` change text, E chip, legend → live (ixray `↑ E 44 → D 52`, claude-agents-dashboard `↓ A 92 → A 90`, lookout `↑ A 91 → A 96`, E in ixray bugs) + fixture `ov-fixture` (`=`, recorded E 44 `↓ C 65 → E 44`, a no-score row with a long scoped name) |
| Run | `docs/design/mockups/Run.dc.html` (render `html/Run.html`) | `#/r/<row>` | `/api/rows/<id>/runs/<runId>`, `/api/rows/<id>/runs` | `Overall B 78` + held-by line, cards chip · score · name, skipped card → live regraded+capped (ixray), live regraded (claude-agents-dashboard, skipped db), fixtures capped, plain, regraded with no printed letter + capped, and a mock-like `B 78 held by fe-be (63)` |
| Trends | `docs/design/mockups/Trends.dc.html` (render `html/Trends.html`) | `#/r/<row>/trends?range=last5` | `/api/rows/<id>/trends?last=5`, `/api/rows/<id>/runs` | chip + score cells, carried cell, regraded line, `+N −N` under bars, header totals → live (4 of 4 regraded, E chips), fixture one-regraded + carried security cell, fixture none regraded |

## 2. Geometry (step 4)

| Scenario | 1440 | 600 |
|---|---|---|
| mock Main / Run / Trends | none / none / none | `div.scroll 944>494` / none / `div.scroll 720>494` |
| ov-live, ov-fixture | `span.rail-sublabel 143>134` (+ `410>134` for the long fixture name) | `div.scroll 944>494` |
| run-live-regraded-capped, run-live-regraded, run-capped, run-plain | `span.rail-sublabel 143>134` | none |
| run-regraded-noprinted-capped, run-mocklike | `span.rail-sublabel 143>134` | — |
| tr-live, tr-one-regraded-carried | `span.rail-sublabel 143>134` | `div.tr-scroll 660>494` |
| tr-none-regraded | `span.rail-sublabel 143>134` | — |

None is a defect:

- `span.rail-sublabel` is the side rail's repo name, `overflow: hidden; text-overflow: ellipsis` by design (`client/src/styles.css:89`); it ellipsises
  `claude-agents-dashboard`, as the mock's narrower rail would wrap it. Not touched by this branch beyond the grade class map.
- `div.scroll` (Overview grid, `min-width: 944px`) and `div.tr-scroll` (Trends matrix, `min-width: 660px`) are the designed horizontal scrollers; the mock
  scrolls in the same place at 600. Both min-widths are under the 1440 viewport, where nothing scrolls. No page-level sideways scroll anywhere.
- No console or page errors in any scenario.

## 3. Regions (step 5)

### Overview — Main

- Header, KPI strip, sort toggle — **match** (not changed by this spec).
- Pane subtitle `latest run of each · overall health score 0–100 · open counts are Critical · Important · Minor` — **match**.
- Overall column: big chip with the score beside it (`D 52`, `E 44`, `A 96`) — **match**; a row with no score shows `–` and no number.
- Per-dimension chips letter only — **match**. Column order architecture, fe-be, db, runtime, tests, … — **deviation**, P1 row (skill's order).
- E chip: amber tint with red ink (live ixray bugs, fixture `E 44`) — **match**; one `.gE` on theme tokens — **deviation**, HS row.
- vs prior: `↑ E 44 → D 52` green, `↓ C 65 → E 44` / `↓ A 92 → A 90` red, `= A 96` muted — **match** (spec: Overview's change text keeps phase 1's colours).
  No-score side shows `–` (`↓ D 50 → –`) — **match**, spec "as today".
- Worst first orders by overall score, no-score row last (E 44, D 52, A 96, –) — **match**.
- Legend: `B A 90+ · B 75+`, `C 60+`, `D 45+`, `E 30+`, `F below 30`, `– dimension not run`, right-aligned `Row opens the repo's latest run` — **match**.
- Side rail letters only — **match** (HS row: the rail shows no score).
- Row values, repo set, `Open C·I·M` counts — **deviation**, P1 row (live data). The C chip reads greyer than the mock's mustard: the app's theme token
  `--t-must`, not this branch (P1 Settings row, backlog-manager's theme set).

### Run

- Overall fact: big chip, bold `Overall B 78`, line under it `held by fe-be (63)` (fixture `run-mocklike`) — **match**, same order and side as the mock.
- Four states, spec precedence — **match**: plain `Overall D 64` with no line; capped `held by bugs (37)`; regraded `regraded — report printed F` (live
  claude-agents-dashboard); regraded and capped `regraded — report printed F` with the chip's tooltip `held by bugs (37)` (live ixray). A regraded record
  with no printed letter drops the regraded line and falls through to `held by bugs (37)` — consistent with the spec's precedence. HS row.
- No "one-letter bump applied" text anywhere — **match**.
- Report cards: letter chip, bold score, name (`E 37 bugs`, `C 63 fe-be`) — **match**; skipped `db` keeps its dash and no score — **match**.
- Card summaries, counts, coverage text (`no coverage ledger`) — **deviation**, P1 rows (live data; null `readShare`). Card set and order — live `dims.run`.
- Remaining facts (mode, LOC, dimensions, agents, prior run, Markdown report) — **match**, not changed by this spec.
- 600: facts wrap under the chip, cards two up, nothing clipped — **match** of the mock's narrow behaviour.

### Trends

- Pane subtitle `health score 0–100 · A 90+ · B 75+ · C 60+ · D 45+ · E 30+ · F below 30 · outlined = not run that time, last score carried` — **match**.
- Cells: chip with score beside it, `–` for a dimension that did not run — **match**. Carried cell (fixture: security on 27 Nov) — outlined chip, score in
  muted ink — **match**. Scores carry no up/down colour — **match**.
- Regraded line under the table: `4 of 4 runs regraded with the current rule · their markdown reports still print the older letter` (live); one-run form
  `1 of 4 runs regraded … · its markdown report still prints the older letter`; absent when none is regraded — **match**, HS row.
- Open findings header, right-aligned: `in range: +249 found · −188 resolved · 92 open now`; `+` red, `−` green — **match**. Sums check: 85+53+42+69 = 249,
  5+111+50+22 = 188, newest bar 92.
- Under each bar's date `+N −N` (`+85 −5`, `+53 −111`, …) — **match**. Legend's last item `under each bar: +new −resolved in that run`; the old
  "newest run" line is gone — **match**.
- Chart's screen-reader text gains the pair per run (`6 Nov 1 Critical 26 Important 89 Minor, 85 new, 5 resolved; …`) — **match** of the spec.
- Run count, dates, column count — **deviation**, P1 row (live data: ixray has 4 runs). Aging list — not changed by this spec.

## 4. Screenshots

Folder `/private/tmp/claude-501/-Users-andrejajevtic-Documents-custom-projects-audit-manager-health-score/4d2b9e64-2e34-445b-93e1-50cca1a11139/scratchpad/shots/`,
one `<scenario>-<width>.jpg` per scenario and viewport: `mock-main-{1440,600}`, `mock-run-{1440,600}`, `mock-trends-{1440,600}`, `ov-live-{1440,600}`,
`ov-fixture-{1440,600}`, `run-live-regraded-capped-{1440,600}`, `run-live-regraded-{1440,600}`, `run-capped-{1440,600}`, `run-plain-{1440,600}`,
`run-regraded-noprinted-capped-1440`, `run-mocklike-1440`, `tr-live-{1440,600}`, `tr-one-regraded-carried-{1440,600}`, `tr-none-regraded-1440`,
`tr-live-full600-600` (full page). Mocks are full page; live shots are the viewport.

## 5. Fixes

None needed.

## 6. Final checks

`pnpm test`: node --test 318/318 pass, Jest 29 suites / 302 tests pass. `pnpm typecheck`: clean (exit 0).
