# Design sessions — one canvas, one current design

No `paths:` frontmatter on purpose: a design session starts before any file is touched, so this rule must load in every session.

- **The canvas:** Design canvas "Audit Manager" — https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD (private to the owner's claude.ai account).
  Every audit-manager UI mock lives there. Read it and its `project/canvas.json` with this session's artifact tools before mocking; never create a
  second canvas.
- **Only the latest design, never versions side by side.** The canvas has one page, `Audit board — current`, with one board per view (Main, State, StateRunModal,
  Run, RunFinding, RunReads, Trends, Coverage, CoverageFile, CoverageNext, Settings, Pickers). A design round edits those boards in place; a new view gets a new
  board on that page. Options shown while a round is
  open may sit as extra boards beside them, but once the user picks, the pick is folded into the view's board and the extras are deleted. No
  per-round pages, no `— locked` copies: history is the canvas's version list and git. (Decided 2026-11-30 — side-by-side versions would confuse
  later work, and `/ui-verify` and FE tests need one current mock per view.)
- **The repo mirrors the canvas.** `docs/design/mockups/` holds the same `.dc.html` boards, their static renders under `html/` (regenerate with
  `node docs/design/render-mocks.mjs` after copying boards in), and `00-mock-audit.md`, which lists every place a spec overrides a mock, tagged by
  spec. A branch that changes the design copies the changed boards there, re-renders, and updates its spec's audit rows in the same commit. Specs,
  plans, `/ui-verify` and FE tests point at `docs/design/mockups/`, never the canvas.
- **Look:** backlog-manager's daylight restyle — its `shared/theme.css` tokens and Hanken Grotesk; no design system installed on the canvas.
