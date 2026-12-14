# Provisional score Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show on the board how much of each score the auditors actually read, mark scores under the firm threshold *provisional*, and stop an `/improve`
loop `provisional` instead of `reached` when it meets its target on a provisional read.

**Architecture:** One rule, `isProvisional(readShare, firmPct)`, implemented twice (zero-dep in `skills/improve/`, TypeScript in `shared/`) against the
same case table. The skill side gates `decide.mjs`, the round/loop contracts and the driver; the board side adds a `firmReadPct` setting, passes it into
the launch command, draws the read-share bar on State and the provisional marks on State and Run, and gives the run box a `provisional` state.

**Tech Stack:** Node ESM (built-ins only) under `skills/`; NestJS server, React/Vite client, shared TS; `node --test` and Jest.

**Spec:** `docs/superpowers/specs/2026-12-14-provisional-score-design.md`. Mocks: `docs/design/mockups/State.dc.html`, `Run.dc.html`,
`Settings.dc.html`, `StateRunModal.dc.html` (static renders under `docs/design/mockups/html/`); deviations from the mocks are the **PS** rows of
`docs/design/mockups/00-mock-audit.md`.

**This plan specifies behaviour, signatures and exact test cases, never literal code.** Write the bodies yourself; where the plan and the code disagree,
the code's facts win and you say so in your report. Size: keep diffs proportionate — no size budget here is load-bearing.

## Global Constraints

- `skills/` stays zero-dependency Node ESM; nothing under `skills/` imports `shared/`, `server/`, `client/` (CLAUDE.md).
- `skills/audit/references/dimensions.md` is not touched.
- Scores, grades, letter bands and the overall formula are unchanged; only marks and the /improve stop change.
- The rule: provisional ⇔ `readShare === null` or `Math.round(readShare * 1000) < firmPct * 10` (integer per-mille compare, never `readShare * 100`).
- Shown percentage everywhere it is printed beside the threshold: `Math.floor(Math.round(readShare * 1000) / 10)` (floored, never rounded).
- Board setting `firmReadPct`: values `[60, 70, 80, 90, 100]`, default `80`. `/improve` arg `read <pct>`: integer 1–100, default 80.
- Copy is exact as the spec gives it (amber ink for `provisional`); "80" in any copy is the current threshold, never a literal.
- Authored prose wraps at 160 columns; commit bodies at 72. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never `git add -A`; add files by path. Run only the suites a task touches (`node --test <file>`, `pnpm exec jest <path>` with the `test:app` env:
  `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest <path>`).

## Review Focus

1. **Floating point at the threshold** — share 0.29 at 29, 0.57 at 57, 0.58 at 58 must read firm; 0.799 at 80 provisional. Pinned in Task 1 and Task 4.
2. **Old loop.json without `target.readPct`** (a loop resumed after upgrade) — must validate, read as 80, and its round prompt must carry `read 80`. Task 2
   and Task 3.
3. **A session that writes `reached` on a provisional read** — the driver must fail the loop with nothing pushed. Task 3.
4. **Null `readShare`** (pre-ledger record, census unavailable) on every surface — provisional, `no coverage ledger`, no tick-less crash. Tasks 1, 3, 7,
   8.
5. **Display at 0.795–0.799** — must print `79%`, never `80%` next to `firm at 80% read`. Tasks 3, 4, 7, 8.

---

### Task 1: Skill-side rule and the `decide.mjs` gate

**Files:**
- Create: `skills/improve/read-share.mjs`
- Modify: `skills/improve/decide.mjs` (USAGE line 11; `decide()` lines 41-61; CLI options ~line 70-90)
- Test: `skills/improve/test/read-share.test.mjs` (new), `skills/improve/test/decide.test.mjs`

**Interfaces:**
- Produces (in `read-share.mjs`): `isProvisional(share: number | null, firmPct: number): boolean`; `shownPct(share: number): number`;
  `dimReadShare(run: object, dim: string): number | null` (reads `run.dimensions[dim].buckets.readShare`; null when absent or not a finite number);
  `DEFAULT_READ_PCT = 80`. A short comment beside `isProvisional` gives the rule's reason (spec §Docs: "the rule's reason lives in a code comment").
- Produces: `decide({ repoDir, dim, target, readPct = 80, prevRunFile, final, reused })`; on a provisional stop the result has `stop: "provisional"`,
  `open: []`, `readShare` (number or null). CLI flag `--read-pct <n>`.

- [ ] **Step 1: Write the failing tests.** `read-share.test.mjs`: the rule table — `(0.35,80)→true`, `(0.8,80)→false`, `(0.799,80)→true`,
  `(1,100)→false`, `(0.999,100)→true`, `(null,80)→true`, `(0,60)→true`, `(0.29,29)→false`, `(0.57,57)→false`, `(0.58,58)→false`; `shownPct`:
  `0.35→35`, `0.799→79`, `0.29→29`, `0.57→57`, `1→100`; `dimReadShare` on a record with `buckets.readShare: 0.35` → 0.35, with no `buckets` → null.
  `decide.test.mjs` (use its existing fixture helpers): score 94, target 90, share 0.35, readPct 80 → `stop: "provisional"`, `open: []`,
  `readShare: 0.35`; same with share 0.86 → `stop: "reached"`; score 85, target 90, share 0.35 → `stop: null` with the open findings; no `buckets` at
  score ≥ target → `"provisional"`; `readPct` omitted → behaves as 80 (share 0.79 → provisional, 0.8 → reached). CLI: `--read-pct 0`, `--read-pct 101`,
  `--read-pct x` exit non-zero with the usage line; `--read-pct` absent works as 80. **Non-default threshold:** score 94, target 90, share 0.75 →
  `--read-pct 70` / `readPct: 70` gives `reached`, readPct 80 gives `provisional` (both through `decide()` and the CLI).
  **Fixtures:** the `record()` helper (`decide.test.mjs:14-19`) gains a firm default `buckets: { readShare: 1 }` per dimension, so existing `reached`
  tests keep passing; tests that need a low or null share set it explicitly.
- [ ] **Step 2: Run** `node --test skills/improve/test/read-share.test.mjs skills/improve/test/decide.test.mjs` — expect FAIL (module missing; no
  `provisional` stop).
- [ ] **Step 3: Implement** `read-share.mjs` and the `decide` change: the `score >= target` branch splits on `isProvisional(dimReadShare(newest.run,
  dim), readPct)`. Parse `--read-pct` as a strict integer 1–100 (refuse blank, as `--target` is) and add it to USAGE.
- [ ] **Step 4: Run** the same command — expect PASS.
- [ ] **Step 5: Commit** `feat(improve): provisional stop in decide when the read share is under the threshold`.

### Task 2: `/improve read <pct>` — request, loop.json, docs

**Files:**
- Modify: `skills/improve/request.mjs` (`parseRequest` lines 47-73, USAGE / help constants), `skills/improve/loop-state.mjs` (validation lines 30-40),
  `skills/improve/loop.mjs` (start usage line 6 and 1213; loop creation ~line 1362), `skills/improve/SKILL.md`, `docs/subsystems/improve-json.md`
  (loop.json table near line 29-30; example near line 67)
- Test: `skills/improve/test/request.test.mjs`, `skills/improve/test/loop-state.test.mjs`, `skills/improve/test/loop.test.mjs` (the start
  test, harness near `:1371`), and whichever of `skill-doc.test.mjs` / `contract-docs.test.mjs` pin these docs (run them).

**Interfaces:**
- Consumes: `DEFAULT_READ_PCT` from Task 1.
- Produces: `parseRequest` result `target: { score, grade, source, readPct }` (`readPct` integer, 80 when absent); loop.json `target.readPct` written
  at start; `readPctOf(loop): number` exported from `loop-state.mjs` (the recorded value, or 80 when absent).

- [ ] **Step 1: Write the failing tests.** request: `["architecture","to","90","read","70"]` → `target.readPct: 70`; no `read` → 80; refused with
  `{ error }`: `read 0`, `read 101`, `read x`, `read` with no value, `read 70 read 80` (repeated). Not in the failing list (it already passes): `measure read 70` stays refused (`unknown dimension "read"`). loop-state: a loop.json with `target.readPct: 70` validates; one without it validates and `readPctOf` → 80; `readPct: 0`, `101`, `"80"`
  and `79.5` are refused with an error naming `target.readPct must be an integer from 1 to 100`. A `loop.mjs start` test (existing start harness) asserts
  the written loop.json has `target.readPct: 70` for `read 70` and `80` without it.
- [ ] **Step 2: Run** `node --test skills/improve/test/request.test.mjs skills/improve/test/loop-state.test.mjs skills/improve/test/loop.test.mjs` —
  expect FAIL.
- [ ] **Step 3: Implement** parse (same keyword loop pattern as `max`), validation (*checked when present*), and write `readPct` into loop.json at start.
  Docs: `improve-json.md` gets a `target.readPct` row — "integer | *checked* when present, Improve only: the firm read threshold 1–100 (`read <pct>`,
  default 80); absent (older loops) reads as 80" — and the example gains `"readPct": 80`; `/improve` SKILL.md documents `read <pct>` beside `to`/`max`.
- [ ] **Step 4: Run** the Step 2 command plus `node --test skills/improve/test/skill-doc.test.mjs skills/improve/test/contract-docs.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(improve): read <pct> argument, recorded as target.readPct`.

### Task 3: Round contract and driver — `provisional` stop and outcome

**Files:**
- Modify: `skills/improve/round.mjs` (`STOPS` line 9), `skills/improve/stop.mjs` (`afterRound` lines 7-15), `skills/improve/loop.mjs` (round prompt
  ~1026-1030; reached check 1051-1054; `reasonOf` 1116-1123), `skills/improve-round/SKILL.md` (arguments table; step 2; `stop` row ~line 239; stops
  table), `docs/subsystems/improve-json.md` (outcome row line 42; round.json `stop` row line 90)
- Test: `skills/improve/test/round.test.mjs`, `stop.test.mjs`, `loop.test.mjs` / `loop-edges.test.mjs` (with `fake-driver.mjs`), `skill-doc.test.mjs`,
  `contract-docs.test.mjs`

**Interfaces:**
- Consumes: `isProvisional`, `shownPct`, `dimReadShare` (Task 1); `readPctOf` (Task 2).
- Produces: round.json `stop` may be `"provisional"`; loop `outcome` `"provisional"`; the round prompt carries `read <pct>`.

- [ ] **Step 1: Write the failing tests.**
  - round: `stop: "provisional"` validates with no `addressed` findings; with an `addressed` finding it is refused (as `reached` is, `round.mjs:62`:
    the error names `provisional`).
  - stop: `afterRound({ round: { stop: "provisional" }, fixCommits: 0, ... })` → `{ outcome: "provisional", needsFinalAudit: false }` (not `stalled`);
    `final: true`, `priorOutcome: "budget"`, round stop `provisional` → outcome `provisional`; final with stop `null` → `priorOutcome` unchanged.
  - driver (fake driver): the round prompt carries `read <pct>` right after the target — `/improve-round <dim> round <n> of <N> target <t> read <pct>
    loop <dir> …` — so the exact-equality prompt assertions at `loop.test.mjs:305,335,360` gain `read 80`; it reads `read 70` for a loop with `readPct: 70`, and `read 80` for a loop.json without `readPct`; a round
    that writes `provisional` while the record's share is ≥ readPct fails the loop with "nothing pushed"; so does `provisional` with score < target; a
    `reached` whose record share is 0.35 at readPct 80 fails with "nothing pushed" (message names the share and the threshold); a valid `provisional`
    ends the loop with outcome `provisional` and reason exactly
    `round 2 met the target at 94, but only 35% of architecture's files are read (firm at 80%)` (round, score, `shownPct`, dimension, readPct from the
    fixture); a final audit-only session ending `provisional` gives reason starting `the final audit met the target at`.
  - Non-default threshold: readPct 30, share 0.35, score ≥ target → a `reached` round is accepted and the loop ends `reached`; readPct 70, share 0.35
    → valid `provisional` with reason ending `(firm at 70%)`.
  - Floor: share 0.797 at readPct 80 → reason says `only 79% of`.
  - Null share (record without `buckets`): a valid `provisional` ends with reason exactly
    `round 2 met the target at 94, but architecture has no coverage ledger (firm at 80%)`; a `reached` on it fails with a message naming
    `no coverage ledger` and `nothing pushed`.
  - **Fixtures:** the fake driver's / loop tests' record builders gain a firm default `buckets.readShare: 1` for the measured dimension, so the existing
    `reached` cases keep passing; low and null shares are set per test.
- [ ] **Step 2: Run** `node --test skills/improve/test/round.test.mjs skills/improve/test/stop.test.mjs skills/improve/test/loop.test.mjs
  skills/improve/test/loop-edges.test.mjs` — expect FAIL.
- [ ] **Step 3: Implement.** `STOPS` gains `"provisional"`. `afterRound`: `provisional` maps before the `fixCommits === 0 → stalled` branch; in `final`,
  `provisional` replaces the prior outcome as `reached` does. Driver: prompt word `read ${readPctOf(loop)}`; the record check extends both ways
  (provisional needs score ≥ target and `isProvisional(share, readPct)`; reached also needs `!isProvisional`). improve-round SKILL.md: `read <pct>` in the
  arguments table (default 80), step 2 passes `--read-pct`, the `stop` row and stops table list `provisional` ("score met the target on a read share under
  `read`: nothing is fixed"). improve-json.md: outcome list (line 42) gains `provisional`; round `stop` row (line 90), the nothing-pushed paragraph (lines 80-82) and the
  `findings[].outcome` row (line 94: no `addressed` entry) gain `provisional` and the two-way driver check.
- [ ] **Step 4: Run** the Step 2 command plus `skill-doc.test.mjs` and `contract-docs.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(improve): end a loop provisional when the target is met on a low read share`.

### Task 4: Board rule and the `firmReadPct` setting

**Files:**
- Create: `shared/provisional.ts`
- Modify: `shared/settings.ts` (`BOARD_SETTING_VALUES`, `DEFAULT_BOARD_SETTINGS`), `client/src/views/Settings/BoardPane.tsx` (new row after "Stale
  after", lines ~27-43), `client/src/App.tsx` (pass `firmReadPct` like `staleDays`, lines 113-117), `client/src/views/State/StateView.tsx` and
  `client/src/views/Run/RunView.tsx` (declare the `firmReadPct: number` prop only, unused until Tasks 7-8), and the existing render sites in `test/client/state-view.test.tsx` and
  `test/client/run-view.test.tsx` (pass `firmReadPct={80}` everywhere they render `StateView` / `RunView`; ts-jest type-checks tests)
- Test: `test/client/provisional.test.ts` (new), `test/server/settings.e2e.test.ts`, `test/client/settings-view.test.tsx`
- Mock: `docs/design/mockups/Settings.dc.html` (row "Score is firm at", line 121)

**Interfaces:**
- Produces: `isProvisional(share: number | null, firmPct: number): boolean`, `shownPct(share: number): number` in `shared/provisional.ts` (same
  contract as Task 1; comment gives the rule's reason). `BoardSettings['firmReadPct']`. `App` passes `firmReadPct: number`
  (`board.settings?.firmReadPct ?? DEFAULT_BOARD_SETTINGS.firmReadPct`) to `StateView` and `RunView` as a new prop of that name.

- [ ] **Step 1: Write the failing tests.** `provisional.test.ts`: the Task 1 rule and display tables, verbatim. settings e2e: GET with no file →
  `firmReadPct: 80`; a file with `firmReadPct: 75` or `"80"` → 80; PUT each of 60/70/80/90/100 round-trips; PUT 75 → 400 `Unknown value for
  firmReadPct: 75`. Settings view: row labelled `Score is firm at`, sub-line text `a dimension with fewer files read shows its score provisional, and an
  Improve loop cannot end reached` (with `provisional` as an amber pill), options `60% read` … `100% read`, default `80% read`, changing it PUTs only
  `{ firmReadPct: 70 }`.
- [ ] **Step 2: Run** `pnpm exec jest test/client/provisional.test.ts test/server/settings.e2e.test.ts test/client/settings-view.test.tsx` (with the
  `test:app` env) — expect FAIL.
- [ ] **Step 3: Implement.** The server needs no code change if `ALLOWED` stays derived from `BOARD_SETTING_VALUES` — confirm. The control follows the
  Stale-after select pattern (`st-select`), labelled per the mock.
- [ ] **Step 4: Run** the Step 2 command plus `test/client/state-view.test.tsx test/client/run-view.test.tsx`, and `pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(board): firmReadPct setting and the shared provisional rule`.

### Task 5: Launch command carries `read <pct>`

**Files:**
- Modify: `shared/launch.ts` (`composeCommand` line 13-24), `server/src/launches/launches.service.ts` (constructor ~28-33; lines 142, 147),
  `server/src/launches/launches.module.ts` (import `SettingsModule`), `client/src/views/State/RunModal.tsx` (props line 13; call line 178),
  `client/src/views/State/StateView.tsx` (line 142 passes `firmReadPct`)
- Test: `test/server/launch-vocab.test.ts`, `test/server/launches.e2e.test.ts`, `test/client/state-run-modal.test.tsx`
- Mock: `docs/design/mockups/StateRunModal.dc.html` line 213 (chip copy; PS row: `… max <n> read <firmReadPct>`)

**Interfaces:**
- Consumes: `firmReadPct` prop from Task 4; `SettingsService.get()`.
- Produces: `composeCommand(body: LaunchBody, readPct: number, launchId?: string): string`; `RunModalProps.firmReadPct: number`. All existing
  calls in `test/server/launch-vocab.test.ts`, `test/server/launches.e2e.test.ts` and `test/client/state-run-modal.test.tsx` change to the
  new signature.

- [ ] **Step 1: Write the failing tests.** launch-vocab: Improve body (dim architecture, target 90, rounds 3) with 70 → `/improve architecture to 90
  max 3 read 70`, and with launch id `L1` → `… read 70 --launch L1`; a Measure body with 70 → exactly today's command (no `read`). launches e2e: with
  settings `firmReadPct: 90`, a launched Improve's recorded `command` ends `read 90 --launch <id>`; with no settings file, `read 80`. Modal: the copy chip
  for Improve reads `/improve <dim> to <t> max <n> read 70` when given `firmReadPct={70}`.
- [ ] **Step 2: Run** `pnpm exec jest test/server/launch-vocab.test.ts test/server/launches.e2e.test.ts test/client/state-run-modal.test.tsx` — FAIL.
- [ ] **Step 3: Implement.** The server reads `this.settings.get().firmReadPct` at launch time; the launch body and `validateLaunchBody` are unchanged.
- [ ] **Step 4: Run** the Step 2 command — PASS.
- [ ] **Step 5: Commit** `feat(board): launch Improve with the firm read threshold`.

### Task 6: Run box `provisional` state

**Files:**
- Modify: `shared/types.ts` (`BoxState` lines 297-312; `BoxTone` comment 314), `shared/run-box.ts` (`ENDED` lines 75-84),
  `client/src/views/State/RunBox.tsx` (`LIST_STATES` line 13)
- Test: `test/server/run-box.test.ts`, `test/client/state-view.test.tsx` (`StateView live boxes`)
- Mock: `docs/design/mockups/State.dc.html` run box (PS row: amber `Reached 100 · provisional`)

**Interfaces:**
- Produces: `BoxState` member `'provisional'`; an `ENDED` entry for outcome `provisional`: state `provisional`, head `Reached <score> · provisional`
  (`Reached · provisional` for a null score), tone `amber`.

- [ ] **Step 1: Write the failing tests.** run-box: a loop with `outcome: "provisional"` and last score 94 → state `provisional`, head
  `Reached 94 · provisional`, tone `amber`; with no score → `Reached · provisional`. State view: an ended provisional loop with **one** PR shows the box head
  and a `1 PR` list button (as `reached` does; more than one PR lists anyway, `RunBox.tsx:71`), with the amber tone class.
- [ ] **Step 2: Run** `pnpm exec jest test/server/run-box.test.ts test/client/state-view.test.tsx` — FAIL.
- [ ] **Step 3: Implement** the three edits; check any exhaustive `Record<BoxState, …>` or switch the compiler flags and give `provisional` the
  `reached` treatment there.
- [ ] **Step 4: Run** the Step 2 command and `pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(board): provisional run box state`.

### Task 7: State view — read-share bar, provisional line, legend, overall pill

**Files:**
- Create: `client/src/components/ReadShareBar.tsx`
- Modify: `client/src/views/State/DimensionCard.tsx` (score row ~119-126, Ledger line 136), `client/src/views/State/StateView.tsx` (props; legend
  lines 109-118; passes `firmReadPct` to cards and summary), `client/src/views/State/StateSummary.tsx` (overall lines 9-20, 60-65),
  `client/src/components/Ledger.tsx` (drop the `line` layout), `client/src/views/State/State.css`
- Test: `test/client/state-view.test.tsx`, `test/client/components.test.tsx` (Ledger cases for `line` go)
- Mock: `docs/design/mockups/State.dc.html` — card lines 205-215 (`.tbar`, `.unread`, `.tick`, provisional line), legend line 202, overall line 184,
  script lines 267, 336-337 for the hover copy. Look: render `docs/design/mockups/html/State.html`.

**Interfaces:**
- Consumes: `isProvisional`, `shownPct` (Task 4); `firmReadPct` prop (Task 4).
- Produces: `ReadShareBar({ share: number | null, firmPct: number, grade: string | null, inScope: number | null }): JSX` — solid fill (grade colour)
  for the read share, hatched remainder, tick at `firmPct`%; a null share is an empty track with no tick. Its hover is
  `N% of T files read; the score counts findings in read files only` + ` — provisional until P% are read` when provisional.

- [ ] **Step 1: Write the failing tests** (State view, `firmReadPct` 80 unless said):
  - share 0.35 → score row has `on 35% of files`; bar fill width 35%, hatched 65%, tick at `left: 80%`; line `provisional` + `· firm at 80% read`.
  - share 0.86 → `on 86% of files`, no provisional line.
  - share 0.797 → `on 79% of files`, provisional line shown.
  - share null → `no coverage ledger` beside the score, no tick, provisional line shown.
  - `firmReadPct` 60, share 0.7 → tick at 60%, no provisional line; hover for share 0.35 at 80 with `inScope` 120 is
    `35% of 120 files read; the score counts findings in read files only — provisional until 80% are read`.
  - No `Ledger` row on the card any more.
  - Legend has the read-share item `files read · tick: score firm at 80%`.
  - Overall: one provisional dimension → amber `provisional` pill after `Overall A 92`, sub-line ends ` · 1 under 80% read`, pill hover
    `1 of 7 dimensions is under 80% read: its score, and so this one, counts findings in read files only`; two → `2 of 7 dimensions are under 80% read:
    their scores, and so this one, count findings in read files only`; none → no pill, no suffix. Unmeasured / not-applicable dimensions do not count
    toward K or M. A fixture with 5 measured of 7 dimensions, one at 0.35 and one with a null share → K 2, M 5: ` · 2 under 80% read`, hover
    `2 of 5 dimensions are under 80% read: …`.
  - At `firmReadPct` 70 (non-80 copy): share 0.65 → tick at 70%, `· firm at 70% read`, hover `… — provisional until 70% are read`, legend
    `files read · tick: score firm at 70%`, overall sub-line ` · 1 under 70% read`; share 0.75 → firm.
- [ ] **Step 2: Run** `pnpm exec jest test/client/state-view.test.tsx test/client/components.test.tsx` — FAIL.
- [ ] **Step 3: Implement** per the mock; read vs unread differ by more than hue (the hatch). Delete Ledger's `line` layout and its CSS.
- [ ] **Step 4: Run** the Step 2 command — PASS.
- [ ] **Step 5: Commit** `feat(board): read-share bar and provisional marks on State`.

### Task 8: Run view — provisional Ledger cell and overall tile

**Files:**
- Modify: `client/src/views/Run/ReportCard.tsx` (pct ~line 90; Ledger cell 141-153), `client/src/components/Ledger.tsx` (`cell` layout: tick,
  `provisional ·`), `client/src/views/Run/RunTiles.tsx` (overall tile line 78), `client/src/views/Run/RunView.tsx` (props; passes `firmReadPct`),
  `client/src/views/Run/Run.css`
- Test: `test/client/run-view.test.tsx`
- Mock: `docs/design/mockups/Run.dc.html` — Ledger cell line 239, overall tile (`78 provisional`), `ledTip`; render `html/Run.html`.

**Interfaces:**
- Consumes: `isProvisional`, `shownPct`, `firmReadPct` (Task 4).
- Produces: `Ledger` cell props gain `firmPct: number`; `RunTiles` and `ReportCard` gain `firmReadPct: number`.

- [ ] **Step 1: Write the failing tests** (`firmReadPct` 80):
  - Ran row, share 0.35: cell shows `provisional ·` (amber) before `35%`, bar has the tick at 80%; hover is today's text plus
    `. Under 80% (Settings), the score counts findings in read files only: provisional`.
  - Ran row, share 0.86: no `provisional ·`, tick present.
  - Ran row, null share: `provisional · no coverage ledger`.
  - Overall tile: run measured fe-be (0.35) and docs (0.5) → `provisional` after the number, and the sentence `Provisional: fe-be and docs are under
    80% read.` is **appended** (after a space) to the tile's existing hover (`overallTip`, as `Run.dc.html:215` draws it) — test one capped run (hover
    starts `Capped by …`) and one uncapped run; when `overallTip` is null the sentence is the whole hover. docs (0.5) + db (null) →
    `Provisional: docs is under 80% read; db has no coverage ledger.`; db + bugs (both null) → `… db and bugs have no coverage ledger.`; three shares
    under → `a, b and c are under 80% read`; all firm → no marker. Dimensions not in `run.dims.run` never count.
  - At `firmReadPct` 60: a ran row at 0.7 is firm (no `provisional ·`, tick at 60%, no provisional hover suffix), and the same row at 80 is provisional.
    A second ran row at 0.35 is provisional at 60: its hover ends `. Under 60% (Settings), the score counts findings in read files only: provisional`,
    and the tile sentence names only it: `Provisional: <dim> is under 60% read.`
  - Percentages use `shownPct` (0.797 → `79%`).
- [ ] **Step 2: Run** `pnpm exec jest test/client/run-view.test.tsx` — FAIL.
- [ ] **Step 3: Implement** per the mock; the Score column bar stays unchanged.
- [ ] **Step 4: Run** the Step 2 command, then the full `test:app` Jest and `node --test 'skills/improve/test/*.test.mjs'` once (every suite this branch
  touched) — PASS.
- [ ] **Step 5: Commit** `feat(board): provisional marks on the Run report card`.

### Task 9: `/ui-verify`

- [ ] Run `/ui-verify` for State (cards: provisional, firm, null share, threshold changed in Settings; overall pill; run box `provisional`), Run (Ledger
  cells and overall tile) and Settings (new row), against `docs/design/mockups/State.dc.html`, `Run.dc.html`, `Settings.dc.html` and the PS rows of
  `docs/design/mockups/00-mock-audit.md`, with fixture data that covers each state and long dimension names for overflow. Fix its defects on this
  branch and commit them as `fix(board): …`.
