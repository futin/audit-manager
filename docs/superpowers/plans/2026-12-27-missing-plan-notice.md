# Missing Plan Notice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans (recommended) to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The State view says when a repo has no tests-sync or docs-sync plan, and the Run dialog hands over the setup command.

**Architecture:** The server looks for two plan files at the repo's git root on each state read and answers `plans` inside `StateView.state`. The client draws one
amber line on the `tests` / `docs` card and one note on the dialog's Improve tab from that field. One shared table holds the paths, names and commands.

**Tech Stack:** Nest, React, Jest with supertest and Testing Library.

**Spec:** [2026-12-27-missing-plan-notice-design.md](../specs/2026-12-27-missing-plan-notice-design.md)

**Plan convention (overrides the writing-plans default):** tasks give behaviour, signatures and exact test cases, never literal code. The implementer may disagree
with a detail and say so.

## Global Constraints

- Card copy, exactly: `coverage not measured · no tests-sync plan` and `docs not tracked · no docs-sync plan`.
- Card hover, exactly: `Set up once: run /tests-sync in this repo` and `Set up once: run /docs-sync in this repo`.
- Dialog copy, exactly, each followed by the command button:
  - `No tests-sync plan in this repo. This run fixes audit findings only: it does not measure coverage or write tests for under-covered files. Set it up once, then merge the plan:`
  - `No docs-sync plan in this repo. This run fixes audit findings only: it does not check the docs against the code they describe. Set it up once, then merge the plan:`
- Only `false` draws anything; `true` and `null` draw nothing. Nothing here disables Run.
- The server only looks at the audited repo, it never writes into it, and no URL parameter is joined into a path.
- Comments and docs wrap at 160 columns; commit bodies at 72. Commit by path, never `git add -A`.

## Review Focus

1. A scoped row whose plan sits at the git root: no false notice (Task 1).
2. An unreadable plan path (`EACCES`): the board stays quiet instead of claiming the plan is missing (Task 1).
3. Two cards, only one plan missing: the line is on that card alone (Task 2).
4. The picked dimension changes in the dialog: the note and its command change with it (Task 3).
5. No clipboard (the tailnet page is plain HTTP): the note's command is selected for a manual copy, as the launch command is (Task 3).

---

### Task 1: The server answers `plans`

**Files:**
- Create: `shared/plans.ts`
- Modify: `shared/types.ts` (`StateView.state`), `server/src/rows/rows.service.ts` (`state`), `server/src/rows/repo-state.ts` (`stateView`), `CLAUDE.md` (the
  "The board never writes into an audited repo" bullet)
- Modify (the new required field in fixtures): `test/client/state-view.test.tsx`, `test/client/state-run-modal.test.tsx`, `test/client/app-shell.test.tsx`
- Test: `test/server/rows.e2e.test.ts`, inside `describe('repo state')`

**Interfaces:**
- Produces, in `shared/plans.ts`:
  - `type PlanDim = 'tests' | 'docs'`
  - `PLANS: Record<PlanDim, { file: string; name: string; command: string }>` — tests: `.tests-sync/plan.json`, `tests-sync`, `/tests-sync`; docs:
    `docs/.docs-sync.yml`, `docs-sync`, `/docs-sync`
  - `type PlansView = Record<PlanDim, boolean | null>`
  - `missingPlan(plans: PlansView, dim: string | null): PlanDim | null` — `dim` when it is a plan dimension whose value is `false`, else null
- Produces, in `shared/types.ts`: `StateView.state.plans: PlansView`, required.

- [ ] **Step 1: Write the failing server tests.** Each repo has one valid record (`makeRepo`, `runAt`) and is read through `GET /api/rows/:id/state`:
  - no plan files → `{ tests: false, docs: false }`
  - only `.tests-sync/plan.json` → `{ tests: true, docs: false }`
  - only `docs/.docs-sync.yml` → `{ tests: false, docs: true }`
  - a folder at `.tests-sync/plan.json` → tests `false`; a folder at `docs/.docs-sync.yml` → docs `false`; a symlink at `docs/.docs-sync.yml` to a real file → docs `false`
  - `lstatSync` planted to throw `EACCES` for the tests plan path only (as the file's own `readdirSync` plant does) → `{ tests: null, docs: false }`; for the docs
    plan path only → `{ tests: false, docs: null }`
  - scoped entry `<root>/apps/web`, scope `apps/web`, both plan files at `<root>`, none under the package → `{ tests: true, docs: true }`
  - the same scoped entry with the plan files only under `<root>/apps/web` → `{ tests: false, docs: false }`
  - scoped entry whose `path` does not end in its scope → `{ tests: null, docs: null }`
  - a plan written after a first answer of `false` → `true` in the second answer
- [ ] **Step 2: Run them.** `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/server/rows.e2e.test.ts` → the new cases fail on a missing
  `plans`.
- [ ] **Step 3: Implement.** The file check lives in `rows.service.ts` beside `reportFile` and follows its `lstat` + `isFile()` rule; `isAbsent` → `false`, any
  other error → `null`. `stateView` takes the result as a parameter and stays free of file access. In the client fixtures `plans` is `{ tests: true, docs: true }`.
- [ ] **Step 4: Update `CLAUDE.md`.** The bullet also names the two plan files the board looks for at each repo's root.
- [ ] **Step 5: Run** the same file, `test/client/state-view.test.tsx`, `test/client/state-run-modal.test.tsx`, `test/client/app-shell.test.tsx` and
  `pnpm run typecheck` → all pass.
- [ ] **Step 6: Commit** — `feat(board): answer whether a repo has its tests-sync and docs-sync plans`.

### Task 2: The card line

**Mock:** `docs/design/mockups/State.dc.html` (edited in this task). The Design canvas is not reachable from this account; the canvas copy is parked in the
autopilot log.

**Files:**
- Modify: `client/src/views/State/DimensionCard.tsx`, `client/src/views/State/StateView.tsx`, `client/src/views/State/State.css`
- Modify: `docs/design/mockups/State.dc.html`, `docs/design/mockups/html/` (re-rendered), `docs/design/mockups/00-mock-audit.md`
- Test: `test/client/state-view.test.tsx`

**Interfaces:**
- Consumes: `PLANS`, `missingPlan`, `StateView.state.plans` (Task 1).
- Produces: `DimensionCard` prop `noPlan?: PlanDim | null`, absent or null meaning no line.

- [ ] **Step 1: Edit the mock.** The `tests` card carries the line under its bar, in the `provisional` row's size and the amber ink; the `docs` card does not.
  Run `node docs/design/render-mocks.mjs`. Add a `plan-notice` row to `00-mock-audit.md`: the not-yet-measured card, which the mock does not draw, shows the line
  under `not measured yet`.
- [ ] **Step 2: Write the failing tests:**
  - `{ tests: false, docs: true }` → the tests card has the exact tests copy and hover; the docs card and every other card have no line
  - `{ tests: true, docs: false }` → the docs card has the exact docs copy and hover; the tests card has none
  - `{ tests: null, docs: null }` → no line anywhere
  - tests provisional (`readShare: 0.35`) and `tests: false` → both lines, `provisional` first
  - tests not measured yet (`null` entry) and `tests: false` → the line, after `not measured yet` and before the Run button
  - tests not applicable and `tests: false` → no line
- [ ] **Step 3: Run** `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/client/state-view.test.tsx` → the new positive cases fail.
- [ ] **Step 4: Implement.** One line element used by both card forms. It must wrap, not overflow, at the narrowest card width.
- [ ] **Step 5: Run** the same file, `test/design/render-mocks.test.ts` and the typecheck → pass.
- [ ] **Step 6: Commit** — `feat(board): say on the card when a repo has no tests-sync or docs-sync plan`.

### Task 3: The Run dialog note

**Mock:** `docs/design/mockups/StateRunModal.dc.html` (edited in this task).

**Files:**
- Modify: `client/src/views/State/RunModal.tsx`, `client/src/views/State/State.css`
- Modify: `docs/design/mockups/StateRunModal.dc.html`, `docs/design/mockups/html/` (re-rendered), `docs/design/mockups/00-mock-audit.md` if the live note differs
- Test: `test/client/state-run-modal.test.tsx`

**Interfaces:**
- Consumes: `PLANS`, `missingPlan`, `state.plans` (Task 1), the picked Improve dimension (`idim`), `Note`, `useCopy`.

- [ ] **Step 1: Edit the mock.** A new `situation`, `no tests-sync plan`: opened from the tests card, the Improve tab shows the amber note with the command as a
  small button at its end. Measure shows no note in that situation. The default situation is unchanged. Re-render.
- [ ] **Step 2: Write the failing tests:**
  - tests picked, `tests: false` → the exact tests copy and a button named `Copy /tests-sync`; Start loop is enabled
  - `{ tests: false, docs: true }`: tests → docs → tests: the note is there, gone, there
  - `{ tests: false, docs: false }`: docs picked → the docs copy and no tests copy, and a click on
    `Copy /docs-sync` writes exactly `/docs-sync`
  - Measure tab with tests picked and `tests: false` → no note
  - `tests: null` → no note
  - a click on the note's button writes exactly `/tests-sync` to the clipboard, and the launch command's own button still writes the `/improve …` command
  - no clipboard → the note's command text is selected and the button's title is the `Copy failed: …` one the launch command uses
- [ ] **Step 3: Run** `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest test/client/state-run-modal.test.tsx` → the new positive cases fail.
- [ ] **Step 4: Implement.** It is the last of the dialog's notes, so a red one that blocks the launch is read first.
- [ ] **Step 5: Run** the same file, `test/design/render-mocks.test.ts` and the typecheck → pass.
- [ ] **Step 6: Commit** — `feat(board): hand over the setup command in the Run dialog when a plan is missing`.

### Task 4: `/ui-verify`

- [ ] **Step 1:** Run `/ui-verify` on this plan: `State.dc.html` and `StateRunModal.dc.html` against the branch's own client. States: the tests line alone, with
  `provisional`, on a not-yet-measured card; the dialog note for tests and for docs, alone and under the auto-merge note. The dialog's static render draws the
  default situation only, so render the new one to the scratchpad from a copy of the board whose defaults are the new situation and the Improve tab.
- [ ] **Step 2:** Fix defects on the branch, re-measure, commit.
