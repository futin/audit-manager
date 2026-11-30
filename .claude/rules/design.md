# Design sessions — one canvas for every audit-manager UI mock

No `paths:` frontmatter on purpose: a design session starts before any file is touched, so this rule must load in every session.

- **The canvas:** Design canvas "Audit Manager" — https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD (private to the owner's claude.ai account).
  Every audit-manager UI mock lives there. Read it (`Artifact` `action: "read"`) and its `project/canvas.json` before mocking; never create a
  second canvas.
- **One page per brainstorm round.** A new round adds a page (`01 Board — explore`, `02 …`). When a round's design locks, rename its page with a
  `— locked` suffix; older pages stay as history. Phase 1's locked page is `01 Board — locked` (canvas Version 9).
- **The repo is the record.** At spec time, copy the locked page's boards into `docs/superpowers/specs/<date>-<topic>-mockups/`: the `.dc.html`
  files, standalone renders under `html/`, and `00-mock-audit.md` listing every place the spec overrides a mock (see
  `docs/superpowers/specs/2026-11-30-board-phase1-mockups/`). Plans and `/ui-verify` read those copies, never the canvas.
- **Look:** backlog-manager's daylight restyle — its `shared/theme.css` tokens and Hanken Grotesk; no design system installed on the canvas.
