# Board Run: /ui-verify report (Task 13)

Branch `feat/board-run`. Method: headless Chromium (cached playwright 1.63; the Playwright MCP was down), the branch's own Vite on a spare port, the API stubbed
with `page.route`, light theme (daylight). Viewports 1440x1000 (the mocks') and 600 (the client folds at `@media (max-width: 700px)`). Boxes in the fixtures
are computed with the branch's own `shared/run-box.ts` `toBox`, from hand-written launch and loop records.

Harness (scratchpad, re-run, never rebuilt): `/private/tmp/claude-501/-Users-andrejajevtic-Documents-custom-projects-audit-manager/e868539c-63d5-403f-825e-70857d3cad67/scratchpad/ui-verify/run.mjs` (State scenarios, `--long` for long dimension names), `modal.mjs` (Run modal cases),
`prlist.mjs` (the 9-PR list), `fixtures.ts`, `mock.mjs` (static mock render). Screenshots: `/private/tmp/claude-501/-Users-andrejajevtic-Documents-custom-projects-audit-manager/e868539c-63d5-403f-825e-70857d3cad67/scratchpad/ui-verify/shots/` (not committed).

## Inventory

| View | Mock | Opened by | Data | States drawn |
|---|---|---|---|---|
| State | `State.dc.html` (static `html/State.html` = Tweak default; other Tweak values read from the .dc.html template, which needs `support.js` and cannot be toggled standalone) | `#/r/cad` | stubbed state, run view per scenario | loop on tests, audit on runtime, Desktop audit, whole repo; 20 fixture scenarios |
| Run modal | `StateRunModal.dc.html` (static `html/StateRunModal.html`) | Run on a card or the summary | stubbed health and run view | Measure and Improve, card and summary, Quick, Desktop, live run, dashboard down, no Desktop, auto-merge off (both tabs), a dimension at 100 |

Scenarios, one per box-table row of spec §6 plus overflow: starting (Dashboard, Desktop "Waiting for you in the app"), Measure live (quick/deep, PR open, merge step),
Improve live (round, CI-fix hover, final audit), summary box (whole repo "Auditing the whole repo", several dimensions), typed audit (live, no word, "Audited"),
Measure with no word, reached, needs you, failed, lost, refused, stopped at budget, stopped at stalled, opened, "merged · pull to see it", Measured, Stopped,
5-round trail, 9 PRs, long dimension names.

## Geometry (step 4)

Every scenario at 1440 and 600, State and modal: no overflow line from the box, card or modal, after the fixes. Lines that remain, all outside this branch's work:
`SPAN.rail-sublabel 143>134` (the side rail's "this machine" sub line, 1440 only; SideRail is untouched by the branch) and `DIV.scroll 804>494` at 600 (the
Measurements table, which scrolls by design below its min-width). A spill probe (child past its parent's right edge) is clean too. A 9-PR list opened at 1440 and
600 stays inside its box.

## Per-region lines

State, against `State.dc.html`:

- Head, summary strip (grade, facts, Run on the right): match (fixture values differ: BR "runs, scores, sessions, PRs, times").
- Card head, grade, bar, tiles, Ledger, Open row: match. Card box bottom-aligned above the Run row (`margin-top:auto`): match.
- Run row (Run left, copy icon right), greyed Run with the `run-live` hover while a run is live: match.
- Box tone (green reached/measured, amber needs you/opened, red failed/lost/refused, grey stopped): match.
- Box head, dot (pulsing green only on a live run), trail `B 84 › A 91 › …`, steps (done green, current ink, rest grey), Session / PR buttons: match.
- Live box time: **defect, fixed.** The box drew every run's time in the head row; the mock draws a live run's time at the right of the trail row (Improve) or of the
  buttons row (no trail), and only an ended box's in the head. The summary box drew it after the buttons; the mock draws it before them.
- "<k> PRs" arrow: deviation, BR row added ("<k> PRs" opens an in-box list; each PR button there has the arrow).
- Reached / needs you / budget / stalled / failed / lost / refused / stopped / opened / Measured / "merged · pull to see it" / starting / Desktop waiting /
  final audit / typed audit: deviation, BR rows "live box, states", "ended and final-audit boxes", "box for an /audit typed in a terminal" (the mock does not draw them; they use the mock's box parts).
- Session hover on a loop ("To stop it, run: <stopCommand>"): deviation, BR row "Session button hover".
- Overflow cases (5-round trail wraps inside the box, 9 PRs, long dimension names, long reason line): match the mock's wrapping rules, no defect.
- Narrow (600): cards two to a row as the client already folds; boxes wrap, no sideways scroll: match.
- Not BR, noticed: the mock's legend has a "check" key and the docs card a "check" pill; the live view draws neither. Both are older work, not this branch's.

Run modal, against `StateRunModal.dc.html`:

- Header grade chip, title "Run · fe-be": match.
- Header sub line: **defect, fixed.** Live read "71 now · measured 1 Dec"; the mock reads "71 now · measured 1 Dec, 2 days ago · caps overall at 86". Now the day, "<n> days ago",
  and "caps overall at <score>" when that dimension holds the overall down.
- Tabs, Dimensions chips (db disabled, All), Depth, Options, Run on, Model + effort, Result chips, command and buttons rows: match.
- Command chip `/improve measure deep fe-be`: deviation, BR row. Tiles' values: deviation, BR rows; tiles' labels: deviation, BR row added (BR §8 names).
- Improve tab (tiles, Dimension chips with scores, Target field and letters, Rounds stepper "1 fixes once · 5 at most", Run on with Desktop disabled and its hint, "Each round" rules): match; Target and
  dimension disabling and "measure it first": BR rows.
- Notes (live run, dashboard down, auto-merge off on Measure amber / Improve red with "(as last seen; the session checks again)"): deviation, BR rows.
- Narrow (600): the modal is full-width, tiles in two rows, nothing overflows: deviation, RT row "widths".

## Defects

| # | Defect | Where | Status |
|---|---|---|---|
| 1 | Elapsed time in the head of a live box; mock has it on the trail row or the buttons row; the summary box put it after the buttons | `client/src/views/State/RunBox.tsx` | fixed |
| 2 | Run modal header sub lacked "<n> days ago" and "caps overall at <score>" | `client/src/views/State/RunModal.tsx` | fixed |
| 3 | "<k> PRs" drawn without the mock's arrow; modal tile labels differ from the mock's | design | deviation recorded in `00-mock-audit.md` (two BR rows) |

Re-run after the fixes: all State scenarios and every modal case, no new line. Tests pinning the old shape: `test/client/state-view.test.tsx` (time placement) and
`test/client/state-run-modal.test.tsx` (header line) now assert the new one.

## Unverified

The Tweak values of `State.dc.html` other than its default and every `StateRunModal.dc.html` Tweak were compared from the mock's template and script (the .dc.html needs
`support.js`, which the repo does not carry), not from rendered pixels. The static modal render greys its chips and Run button; that is a render artifact, not read as the design.
