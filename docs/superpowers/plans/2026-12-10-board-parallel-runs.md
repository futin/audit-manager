# Board parallel runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The board's Run button starts a run on any dimension no live run claims, as `/improve` typed in a terminal already can.

**Architecture:** The server keeps the overlap rule in the skill (`isRepoBusy`, `oneRunPerDimension`) and turns one repo-wide `isRepoBusy` answer into a
`busy` block on the run view: a sentence for the whole repo, one per busy dimension, and one for the several-dimension rule. The client only reads it: cards
grey on `busy.dims[dim]`, the summary on `busy.repo`, the modal greys chips and draws its notes from the same block.

**Tech Stack:** NestJS server, React/Vite client, Jest (ts-jest) for both, zero-dependency Node ESM skill side (unchanged).

**Spec:** `docs/superpowers/specs/2026-12-10-board-parallel-runs-design.md`

**Plan convention (overrides writing-plans' template):** this plan states behaviour, signatures and exact test cases, never literal code. Where a step names
a value, use it verbatim; where it leaves a choice, make it. Disagree with the plan when the code says otherwise, and say so in your report.

## Global Constraints

- The overlap rule stays in `skills/audit/launch-record.mjs`; nothing under `skills/` changes. The server never re-derives which dimensions overlap.
- Exact copy (spec §4–§6), each a template filled in at runtime:
  - Per dimension: `oneRunPerDimension`'s own text, e.g. "docs is running on this repo: one run per dimension (docs)".
  - Whole repo: "`<whats>` is|are running on this repo: a whole-repo run waits until nothing runs" — `<whats>` every holder's `what` joined by ", "; "A run"
    when live with no holder.
  - Several: "`<what>` is running on this repo: one audit of several dimensions at a time".
  - Dismiss: "`<what>` is still running: only a run that has stopped can be dismissed".
  - Modal All hover: "Not while a dimension has a run: pick the free ones".
  - Modal neutral note: "`<dims joined by ", ">` is|are running on this repo, so it is|they are greyed: one run per dimension."
  - Modal empty Measure title: "Run · pick a dimension".
- The old "one run at a time" text disappears from code, tests and `docs/subsystems/board.md`.
- Authored prose and comments wrap at 160 columns; commit bodies at 72. Code comments cite `docs/subsystems/`, never `docs/superpowers/`.
- `pnpm test` and `pnpm typecheck` are green at the end of every task.

## Review Focus

1. A holder whose claim includes a not-applicable dimension (a whole-repo audit on a repo without `db`): `busy.dims` has no key for it, so no hidden card
   is "busy" and the neutral note never names it (Task 1).
2. The view says live but the gate names no holder (gate and view disagree for a moment): `busy.repo` is "A run is running on this repo: …", `dims` is
   empty, so every card stays clickable and the summary is greyed (Task 1).
3. Two holders on one dimension (a typed loop and a board launch both on `docs`, a race the lock does not cover for typed runs): `busy.dims.docs` names
   both, joined (Task 1).
4. A 409 after the user's pick became busy: the pick stays selected and disabled, Run stays disabled, the modal does not switch dimension (Task 4).
5. The live-view read fails at open: Run enabled, no note, Improve on the plain weakest dimension (Task 4).

---

### Task 1: The run view's `busy` block and the server gate

Server side of spec §3–§4. The client keeps compiling through a one-line shim in `liveRun.ts` (Task 2 removes it).

**Files:**
- Create: `server/src/launches/run-busy.ts` (pure: holders in, `busy` block and sentences out)
- Modify: `server/src/skill/skill.ts:55-66` (`LaunchRecordModule` gains `oneRunPerDimension`)
- Modify: `server/src/launches/launches.service.ts:15-16` (`ANY_RUN`), `:89-91` (`runLive`), `:101-103` (`create` gate), `:163-180` (`live`), `:204-206`
  (`dismiss` 409)
- Modify: `server/src/launches/run-view.ts:71` (`buildRunView` returns `Omit<RunView, 'busy'>`)
- Modify: `shared/types.ts:339-347` (`RunView.what` → `busy`)
- Modify: `client/src/views/State/liveRun.ts:8-12` (shim only: `runLiveNote` returns `view.busy.repo` when `live`, so client compiles; Task 2 deletes it)
- Create: `test/server/run-busy.test.ts`
- Modify: `test/server/launches.e2e.test.ts` (lines 105, 113, 120, 127, 157, 202, 241-243, 315 assert the old wording or `what`)
- Modify: `test/client/state-view.test.tsx`, `test/client/state-run-modal.test.tsx` — only fixtures that build a `RunView` with `what:` (replace with a `busy`
  block of the same meaning); their assertions change in Tasks 2–4.

**Interfaces:**
- Produces (`shared/types.ts`): `RunView = { live; repo; dims; allowAutoMerge; busy: RunBusy }` with
  `RunBusy = { repo: string | null; dims: Record<string, string>; several: string | null }` (export `RunBusy`).
- Produces (`run-busy.ts`):
  - `type Holder = { what: string; dims: string[]; launchId?: string; loopId?: string }` (the shape `isRepoBusy` already returns).
  - `repoBusyText(holders: Holder[]): string` — the whole-repo sentence; empty `holders` → "A run is …".
  - `severalText(what: string): string`, `dismissText(what: string): string`.
  - `severalHolder(holders: Holder[]): Holder | null` — the first holder with `dims.length > 1`, in `holders` order.
  - `busyOf(input: { live: boolean; holders: Holder[]; dimensions: readonly string[]; applicable: readonly string[]; perDim: (busy: { holders: Holder[] },
    dims: string[]) => string }): RunBusy`. `perDim` is the skill's `oneRunPerDimension`, passed in so this file stays pure.
- Produces (`skill.ts`): `LaunchRecordModule.oneRunPerDimension(busy: { holders: { what: string; dims: string[] }[] }, dims: string[]): string`.

- [ ] **Step 1: Write the failing unit tests** in `test/server/run-busy.test.ts`, using the real `oneRunPerDimension` from `loadSkill()` (as
  `test/server/run-view.test.ts:7-16` loads the skill) and `DIMENSIONS` = `["architecture","fe-be","db","runtime","tests","docs","bugs","security"]`:
  - nothing live (`live: false`, no holders) → `{ repo: null, dims: {}, several: null }`.
  - `live: false` with a holder (gate and view disagree) → all three empty as above.
  - `live: true`, no holders → `repo` "A run is running on this repo: a whole-repo run waits until nothing runs", `dims` `{}`, `several` null.
  - holders in order `docs` (`dims ['docs']`) then `tests` (`['tests']`) → `repo` "docs, tests are running on this repo: a whole-repo run waits until nothing
    runs"; `dims.tests` "tests is running on this repo: one run per dimension (tests)"; `dims.docs` "docs is running on this repo: one run per dimension
    (docs)"; `Object.keys(dims)` is `['tests', 'docs']` (DIMENSIONS order, not holder order); `several` null.
  - one holder `docs` → `repo` uses "is": "docs is running on this repo: a whole-repo run waits until nothing runs".
  - holders `tests` (`['tests']`) and "An audit of 2 dimensions" (`['fe-be','bugs']`) → `dims['fe-be']` "An audit of 2 dimensions is running on this repo: one
    run per dimension (fe-be)", `dims.tests` names only `tests`; `several` "An audit of 2 dimensions is running on this repo: one audit of several dimensions
    at a time".
  - holder "An audit of the whole repo" claiming all 8, `applicable` without `db` → `dims` has 7 keys, no `db`; `several` names that holder.
  - two holders both on `docs` ("docs" from a loop, "docs" from a launch record) → `dims.docs` "docs, docs are running on this repo: one run per dimension
    (docs)".
  - `severalHolder` returns the first multi-dimension holder when two exist; `dismissText('tests')` is "tests is still running: only a run that has stopped
    can be dismissed".
- [ ] **Step 2: Run** `pnpm jest test/server/run-busy.test.ts` — expect FAIL (module not found).
- [ ] **Step 3: Implement `run-busy.ts`** per Interfaces. `dims[d]` for each `d` of `dimensions` (in that order) that is in `applicable` and claimed by some
  holder = `perDim({ holders: <only holders claiming d> }, [d])`. Every sentence builder lives here; `launches.service.ts` imports them.
- [ ] **Step 4: Add `oneRunPerDimension` to `LaunchRecordModule`** in `skill.ts` (the module object already carries every export of `launch-record.mjs`; only
  the type changes). Run `pnpm jest test/server/run-busy.test.ts` — expect PASS.
- [ ] **Step 5: Update `launches.e2e.test.ts` to the new rules** (spec §7); these fail until Step 6:
  - Existing cases (`measure` at :61 is a quick Measure of `['docs']`; `writeLoop` defaults to `dimension: 'tests'`):
    - :105 race of two `docs` Measures → loser "docs is running on this repo: one run per dimension (docs)".
    - :113 live whole-repo Measure vs a `tests` Improve → "An audit of the whole repo is running on this repo: one run per dimension (tests)".
    - :117-121 a live typed `tests` loop vs the `docs` Measure → now 200 (rename the case: a typed loop on another dimension does not block).
    - :123-128 loops on `docs` and `tests` vs the `docs` Measure → 409 "docs is running on this repo: one run per dimension (docs)" (rename the case: the
      board refuses only the overlapping dimension).
    - :157 the second `docs` Measure still overlaps the first, so the clearing stays; its comment says "one run per dimension".
    - :205-221 whole-repo Measure: `before.what` → `before.busy` `{ repo: 'An audit of the whole repo is running on this repo: a whole-repo run waits until
      nothing runs', dims: <all 8 dimensions, `db` included (the fixture skips none, :42), each with the holder's per-dimension sentence>, several: 'An audit of the whole repo is running on this repo: one audit of several dimensions at a
      time' }`; `after.what` → `after.busy.repo` 'An audit of 2 dimensions is running on this repo: a whole-repo run waits until nothing runs' and
      `after.busy.several` naming "An audit of 2 dimensions".
    - :223-235 gate names nothing: `body.what` → `body.busy` `{ repo: 'A run is running on this repo: a whole-repo run waits until nothing runs', dims: {},
      several: null }`; rename the case ("busy.repo is non-null exactly when live").
    - :311-315 dismissing a live `tests` loop → "tests is still running: only a run that has stopped can be dismissed".
  - Line 202: `live` with nothing running → `{ live: false, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: null, dims: {}, several: null } }`.
  - Line 241-243 (stubbed gate busy, view not live) → `busy` all empty.
  - New, with a live improve loop on `docs` (one case writes it as a typed `loop.json`, another as a board launch record — spec §8 wants both covered once):
    a `tests` Improve → 200; a `tests` Measure → 200; a `docs` Improve → 409 `{ message: 'docs is running on this repo: one run per dimension (docs)',
    code: 'run-live' }`; a Measure of `docs,tests` → 409, same message; a Measure with `dims: null` → 409 "docs is running on this repo: a whole-repo run
    waits until nothing runs".
  - New, with a live Measure record of `fe-be,bugs`: a Measure of `tests,docs` → 409 "An audit of 2 dimensions is running on this repo: one audit of
    several dimensions at a time"; a Measure of `tests` → 200.
  - New: `GET live` with `docs` and `tests` loops live → `busy.dims` has exactly `tests` and `docs`, keys in that order; `busy.repo` names both.
  - New: loops `A-docs` (`dimension: 'docs'`) and `B-tests` (`'tests'`), no launch records, so `isRepoBusy` lists `docs` first (records first, then loops
    by sorted id, `launch-record.mjs:286-298`); dismissing `{ loopId: 'B-tests' }` → 409 `{ message: 'tests is still running: only a run that has
    stopped can be dismissed', code: 'run-live' }`.
- [ ] **Step 6: Implement the service.**
  - `create`: claim = `[body.dim]` (improve), `body.dims` (measure with dims), none (All). `isRepoBusy(home, repo, now, claim ? { dims: claim } : {})`; busy
    → 409 `run-live`, message `oneRunPerDimension(busy, claim)` or, for All, `repoBusyText(busy.holders)`. Then, for a claim of more than one dimension, a
    repo-wide `isRepoBusy` and `severalHolder(holders)` → 409 `run-live` with `severalText`. Both checks stay under the existing per-repo lock and before the
    health check.
  - `live`: one repo-wide `isRepoBusy` → `busy: busyOf({ live: view.live, holders: busy.busy ? busy.holders : [], dimensions: ctx.dimensions, applicable:
    ctx.applicable, perDim: lib.oneRunPerDimension })`. `ANY_RUN` and the old `what` comment go.
  - `dismiss`: the holder whose `launchId` or `loopId` matches the run named (the same `named` the lookup uses) → `dismissText(holder.what)`; none →
    `dismissText('A run')`. `runLive()` keeps only building the 409 from a message.
  - `buildRunView`'s return type → `Omit<RunView, 'busy'>`; `shared/types.ts` per Interfaces, with a one-line doc per field (from spec §4's block).
  - `liveRun.ts` shim and client fixtures: `what: X` → `busy: { repo: <the sentence the test expects>, dims: {}, several: null }` so existing client
    assertions about the summary still hold; Task 2 rewrites them.
- [ ] **Step 7: Run** `pnpm typecheck && pnpm test` — expect all green.
- [ ] **Step 8: Commit** `feat(board): one run per dimension at the launch gate and in the run view` (files above, by path).

### Task 2: Cards and summary grey from `busy` (State view)

Mock: `docs/design/mockups/State.dc.html` (Tweak `running`: "loops on tests and docs", "loop on tests + audit of fe-be, bugs", "audit on the whole repo",
"nothing"). Spec §5 bullets 1–2; copy per Global Constraints (the mock's hover wording is overridden, `00-mock-audit.md` rows PB).

**Files:**
- Modify: `client/src/views/State/liveRun.ts` (delete `runLiveNote` and its doc; `isLive`, `elapsedText` stay)
- Modify: `client/src/views/State/StateView.tsx:11,85,97,130` (per-card and summary `busy`)
- Test: `test/client/state-view.test.tsx`

**Interfaces:**
- Consumes: `RunView.busy: RunBusy` (Task 1). `DimensionCard`'s `busy?: string | null` and `RunButton` are unchanged.

- [ ] **Step 1: Write the failing tests** in `state-view.test.tsx`, with a stubbed `getLive`:
  - `busy.dims = { tests: 'tests is running on this repo: one run per dimension (tests)', docs: '…(docs)' }`, `busy.repo` set: the `tests` and `docs` cards'
    Run buttons are disabled with those exact `title`s; the `security` card's Run is enabled with no title; the summary Run is disabled with `busy.repo` as
    title.
  - `busy.repo` set, `busy.dims` `{}` (live, gate names nobody): every card's Run enabled, summary disabled.
  - nothing live: every Run enabled, summary included.
  - an ended box on `docs` with nothing live: the `docs` card shows its box and its Run is enabled (spec §8).
- [ ] **Step 2: Run** `pnpm jest test/client/state-view.test.tsx` — expect the per-card cases to FAIL (today every card greys).
- [ ] **Step 3: Implement.** A card's `busy` = `runView?.busy.dims[dim] ?? null`; the summary's = `runView?.busy.repo ?? null`. Remove the `runLiveNote`
  import here (RunModal still imports it until Task 3; keep the export until then if needed, and say so).
- [ ] **Step 4: Run** `pnpm typecheck && pnpm jest test/client` — expect PASS.
- [ ] **Step 5: Commit** `feat(board): grey only the cards a live run claims`.

### Task 3: Run modal — pickers, selection and notes

Mock: `docs/design/mockups/StateRunModal.dc.html` (`situation`: "tests and docs being improved", "audit of fe-be, bugs running", "ready"). Spec §5
bullets 3–7 (not the submit flows: Task 4).

**Files:**
- Modify: `client/src/views/State/RunModal.tsx:76-89` (initial `sel`, `idim`), `:91-102` (view read and loading state), `:148-152` (`pick`), `:160-172`
  (notes, `blocked`, title), `:280` (old red live note), `:307-321` (Measure chips and All), `:366-389` (Improve chips), `:454-460` (command chip)
- Modify: `client/src/views/State/runEstimate.ts` only if `estimate` cannot take `[]` (tiles must read "—", the em dash `dash()`
  already draws, `RunModal.tsx:180`)
- Modify: `client/src/views/State/liveRun.ts` (delete `runLiveNote` if Task 2 kept it)
- Test: `test/client/state-run-modal.test.tsx` (`describe('RunModal: notes')` at :360 is rewritten; `where it opens` :101, `Improve` :182, `Measure` :251,
  `estimate tiles` :295 gain cases)

**Interfaces:**
- Consumes: `RunView.busy` (Task 1).
- Produces for Task 4: the modal's view state distinguishes "loading", "read failed" and "read" (any shape you like, e.g. `undefined | null | RunView`);
  `idimFallback: boolean` (true unless the modal opened from an improvable card's own dimension, until the user clicks an Improve chip: the summary
  opening is a fallback too); a function
  `freeWeakest(view)` that recomputes the Improve fallback. Name them as you like and list the names in your report. The recompute applies only while the pick
  is still the fallback: a modal opened from an improvable card's own dimension (spec §5: "starts on the card's dimension") never has its Improve pick moved,
  touched or not.

- [ ] **Step 1: Write the failing tests** (all with a stubbed `getLive`; `busy.dims` for `tests` and `docs` unless stated):
  - Fixture scores (`state-run-modal.test.tsx:22-30`): fe-be 71, bugs 83, tests 84, docs 92, runtime 97, security 100, db not applicable.
  - Opening from the `bugs` card: Measure has `bugs` pressed; Improve has `bugs` pressed.
  - Opening from a card made never-measured (override `architecture`), `busy.dims` = `fe-be`, `bugs`: Improve opens on `tests` (the weakest free
    improvable) once the view arrives. With every improvable dimension busy (`fe-be`, `bugs`, `tests`, `docs`, `runtime`): no Improve chip pressed, Run
    disabled.
  - Same never-measured card, live-view read rejects: Improve on `fe-be` (plain weakest), Run enabled, no note.
  - Before the view resolves: Run disabled; after it resolves with nothing live: Run enabled.
  - After the user clicks an Improve chip, a later view (Task 4's re-read) does not move the pick — test here by resolving `getLive` after the click.
  - Measure: `tests` and `docs` chips disabled with `title` = their `busy.dims` text; All disabled with title "Not while a dimension has a run: pick the free
    ones"; same for Improve chips.
  - Measure: unpicking the only picked chip leaves no chip pressed and All not pressed; Run disabled; title "Run · pick a dimension"; no command chip in
    the footer; all three estimate tiles read "—" (em dash, as today's unknown tiles).
  - Opened from the summary (`sel` All) with the first view already `live` (stale-summary race): All stays pressed and disabled, Run disabled; picking
    `bugs` → Run enabled.
  - Neutral note text with `busy.dims` written as `{ docs, tests }` (keys deliberately not in DIMENSIONS order): "tests, docs are running on this repo, so they
    are greyed: one run per dimension." (DIMENSIONS order); with only `docs`: "docs is running on this repo, so it is greyed: one run per dimension."; Run
    enabled; no note when `busy.dims` is empty.
  - Red note: `busy.several` set, a Measure of the free `architecture,security` → red note with `busy.several`, Run
    disabled; one picked dimension → no red note, Run enabled; Improve tab → no red note.
  - The old "one run at a time" red note never appears (replace the cases at :361 and :383).
- [ ] **Step 2: Run** `pnpm jest test/client/state-run-modal.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement.** `sel`: `null` = All, `[]` = empty; `pick()` returns `[]` when emptied. `blocked` adds: view still loading; Measure with
  `sel` empty, or `sel === null` while `view.live`, or any picked dimension in `busy.dims`, or `sel.length > 1 && busy.several`; Improve with `idim` null or
  in `busy.dims`. A disabled chip keeps `aria-pressed` when picked. The empty-selection command chip is not rendered at all.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm jest test/client` — expect PASS.
- [ ] **Step 5: Commit** `feat(board): run modal greys busy dimensions and says why`.

### Task 4: Run modal — submit flows (409 and `ApiDownError`)

Mock: `docs/design/mockups/StateRunModal.dc.html` (`situation` "dashboard not reachable"). Spec §5 bullets 8–9.

**Files:**
- Modify: `client/src/views/State/RunModal.tsx:183-210` (`run`'s catch)
- Test: `test/client/state-run-modal.test.tsx` (`describe('RunModal: command chip and Run')` :431; the case at :476 is inverted; the `ApiDownError` block at
  :484-510 is rewritten)

**Interfaces:**
- Consumes: Task 3's view state, `idimFallback`, `freeWeakest`. `ApiError.code` (`client/src/lib/api.ts:12-16`), `ERROR_CODES.runLive` (`shared/errors.ts`).

- [ ] **Step 1: Write the failing tests:**
  - 409 `run-live` on a `tests` Improve opened from the `tests` card (no click): `getLive` is called a second time; the error shows the 409's message; the
    `tests` chip is now disabled but still pressed (not moved: it was the card's own dimension); Run disabled; picking `bugs` enables Run.
  - 409 `run-live` on an Improve opened from a never-measured `architecture` card (fallback `fe-be`, nothing busy at open), re-read with `fe-be` busy: the
    pick moves to `bugs` (the next free weakest). Same with the modal opened from the summary (`from.dim` null).
  - 409 `run-live` after an All Measure submitted from the summary, re-read `live` with `docs`: All stays pressed and disabled, Run disabled, the error shows
    the 409's message.
  - Other 409 codes (`agents-down`) and 400s do not re-read.
  - `ApiDownError` on a `tests` launch with `docs` already live before the POST: re-read shows `busy.dims` with `docs` only → the error shows, Run enabled,
    `onLaunched` not called. Re-read shows `tests` and `docs` → no error, `onLaunched` once, modal open, `tests` chip disabled and pressed, Run disabled.
  - `ApiDownError` on an All Measure: re-read with `live` → taken; not live → error.
  - `ApiDownError` on a Measure of `security,architecture`: re-read busy on `security` only → error (not every claimed dimension is busy).
  - Re-read fails (rejects) → the original error, Run enabled.
- [ ] **Step 2: Run** `pnpm jest test/client/state-run-modal.test.tsx` — expect FAIL.
- [ ] **Step 3: Implement.** One re-read path for both cases, aborted on unmount as today. Taken (ApiDownError only) = every dimension of the submitted claim
  is in `view.busy.dims`, or for All `view.live`. On 409 `run-live` the re-read only refreshes the view; the 409 message stays the error.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test` — expect PASS.
- [ ] **Step 5: Commit** `feat(board): re-read the run view after a refused or unconfirmed launch`.

### Task 5: Reference docs

**Files:**
- Modify: `docs/subsystems/board.md:160` (route table: `{ live, repo, dims, allowAutoMerge, busy }` with the three fields), `:161` (dismiss 409 wording),
  `:168-172` (`run-live` wording: per dimension, whole repo, several), `:193-195` (the modal's re-read rule and the greying rule).

- [ ] **Step 1:** Rewrite those passages to match Tasks 1–4; no "one run at a time" left (`grep -rn "one run at a time" server client shared docs/subsystems
  test` → no hits). New prose wraps at 160; untouched lines are not reflowed.
- [ ] **Step 2: Run** `pnpm test` (docs-sync tests run there) — expect PASS.
- [ ] **Step 3: Commit** `docs(board): one run per dimension in the board subsystem doc`.

### Task 6: `/ui-verify`

- [ ] **Step 1:** Invoke `/ui-verify` for this branch against `docs/design/mockups/State.dc.html` (Tweak `running`: two loops, loop + two-dimension audit,
  whole repo, nothing) and `docs/design/mockups/StateRunModal.dc.html` (`situation`: two loops, two-dimension audit, ready, dashboard not reachable), with
  fixture data that makes `tests` and `docs` live. The spec's copy overrides (`00-mock-audit.md` rows PB) are expected differences, not defects.
- [ ] **Step 2:** Fix its defects on the branch, each its own commit; re-run until clean.
