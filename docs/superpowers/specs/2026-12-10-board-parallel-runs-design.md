# Board parallel runs — one run per dimension from the Run button

Date: 2026-12-10 · Follows [parallel runs](2026-12-09-parallel-runs-design.md) (§6 left board launches one at a time) · Mocks:
`docs/design/mockups/State.dc.html`, `docs/design/mockups/StateRunModal.dc.html` (canvas round of 10 Dec, folded into the current boards).

## 1. Intent

PR #161 made `/improve` loops, Measures and typed audits run side by side on one repo when their dimensions do not overlap, but only when typed in terminals.
The board still holds the whole repo while any run is live: with `docs` improving, the `tests` card's Run is greyed with "docs is running on this repo: one
run at a time". The user wants to start a second run from the board on a free dimension, the same way the terminal can.

Success: with `docs` improving, the `tests` card's Run is live, starts an Improve or a Measure of `tests`, and both cards show their own box.

### Goals

- The board's launch gate is one run per dimension, as the skill's preflight already is.
- A card's Run greys only while a live run claims that card's dimension; its hover names that run.
- The summary's Run greys while anything runs (the user's pick, 10 Dec): a whole-repo run waits until nothing runs.
- The Run modal greys busy dimensions in both pickers and says why.
- At most one Measure of several dimensions (or of the whole repo) at a time, from the board: its box owns the summary slot, which holds one box.

### Non-goals

- A view of several several-dimension runs in the summary (typed runs can still make two; the summary keeps showing the newest, as today).
- Any change to the skill side: `isRepoBusy`, `claimOf`, `oneRunPerDimension`, preflight, reconcile-on-land are used as they are.
- A per-run `allowAutoMerge` (the view keeps the newest flagged run's value).

### Anti-goals

- The board and the skill disagreeing on what overlaps. The overlap rule stays in `skills/audit/launch-record.mjs`; the board never re-derives it.
- A card greyed with no way to tell why.

## 2. Approaches

- **A. Server sends the busy wording per dimension (picked).** `LaunchesService.live` asks `isRepoBusy` per dimension and sends a map of messages; the client
  only reads it. One rule, one wording, built where the 409 is built.
- **B. Server sends the holders and their claims; the client intersects them.** Same screens, but the overlap rule would live in TypeScript as well as in the
  skill's `.mjs`, the drift #161 avoided for `pairLoop`. Rejected.
- **C. Leave the view alone and rely on the 409.** Every card stays greyed, which is the bug. Rejected.

The user asked to see it rather than read it; the choice between A and B does not show on screen, so A was taken as the builder's call and the screens were
picked on the canvas.

## 3. Rules

**Claim of a board launch** (what the gate checks): an Improve claims `[dim]`; a Measure with `dims` claims those; a Measure with `dims: null` (All) claims
every dimension (no `dims` passed to `isRepoBusy`, so any live run refuses it — today's repo-wide check).

**Several-dimension rule** (board only): a Measure whose claim has more than one dimension is refused while any live holder claims more than one dimension. A
one-dimension Measure or an Improve of a free dimension is not affected.

**Live run** means `isRepoBusy`'s notion (live launch records and live unpaired loops, typed or board), unchanged.

## 4. Server

`server/src/launches/launches.service.ts`:

- `create`: under the existing per-repo lock, call `isRepoBusy(home, repo, now, { dims: claim })` (no `dims` for All). Busy → 409 `run-live` with
  `oneRunPerDimension(busy, claim)` as the message; for All, the repo-wide wording below. Then the several-dimension rule: with a claim of more than one
  dimension, the repo-wide holders are read and any holder with `dims.length > 1` refuses with 409 `run-live`, message
  `<what> is running on this repo: one audit of several dimensions at a time`. Everything after (health, surface, ceiling, project) is unchanged.
- `live`: the run view's `what: string | null` is replaced by `busy`:

  ```ts
  busy: {
    repo: string | null;           // non-null exactly when `live`: the summary Run's hover
    dims: Record<string, string>;  // a dimension a live run claims → that card's hover; absent = free
    several: string | null;        // non-null while a holder claims more than one dimension: the several-dimension refusal's message
  }
  ```

  `repo` = `<whats> is|are running on this repo: a whole-repo run waits until nothing runs`, `<whats>` every holder's `what` joined by `, ` (`A run` when the
  view is live but the gate names nothing, as `ANY_RUN` today). `dims[d]` = `oneRunPerDimension` over a copy of `busy` whose `holders` are only those
  claiming `d` (it joins every holder it is given, so the unfiltered `busy` would name `docs` on the `tests` card), for each applicable `d` that a holder
  claims, read from one repo-wide `isRepoBusy` call's `holders` (their `dims` are `claimOf`'s), not one call per dimension. With `docs` and `tests` both
  improving, the `tests` card reads "tests is running on this repo: one run per dimension (tests)". `several` (and the `create` 409 for the several-dimension
  rule) names the first holder with more than one dimension, in `holders` order — builder's call. `busy.dims`'s keys are inserted in `DIMENSIONS` order
  (`skills/audit/dimensions.mjs`), the board's own order, whatever order the holders came in. `buildRunView`'s return type becomes
  `Omit<RunView, 'busy'>`.
- `dismiss`'s 409 names only the run being dismissed: "`<what>` is still running: only a run that has stopped can be dismissed", `<what>` the holder
  whose `launchId` or `loopId` matches that run (`A run` when none does). Today it goes through `runLive()` with the repo's first holder; `runLive()`'s
  "one run at a time" text goes.
- The skill bridge type (`server/src/skill/skill.ts`) gains `oneRunPerDimension`.

`shared/types.ts` `RunView` changes as above; `docs/subsystems/board.md`'s route table and the run-live paragraphs follow.

## 5. Client

- `client/src/views/State/liveRun.ts`: `runLiveNote` goes; callers read `view.busy` directly (`live` stays the "anything live" flag).
- `StateView.tsx`: a card's `busy` = `runView?.busy.dims[dim] ?? null`; the summary's `busy` = `runView?.busy.repo ?? null`. Boxes are unchanged: each run
  already draws on its own card (`run-view.ts`).
- `RunModal.tsx` (opened from a free card while others run; the summary's Run cannot open it while anything runs):
  - Opening selection: Measure starts on the card's own dimension, which is free when its Run was clickable. Improve starts on the card's dimension when it
    is improvable; otherwise (never measured, or at 100) on the weakest improvable dimension not in `busy.dims`, or on none (Run disabled) when every
    improvable one is busy. That fallback is computed when the live view arrives, and only while the user has not picked in the Improve picker; until then,
    and when the read fails, it is the plain weakest improvable dimension (today's rule, `RunModal.tsx` at mount). A 409 re-read recomputes it under the
    same condition: only while the user has not picked.
  - Measure picker: a dimension in `busy.dims` is disabled with that message as its hover; **All** is disabled while `live`, hover "Not while a dimension
    has a run: pick the free ones" (builder's call: gating on `live`, not on `busy.dims`, covers a holder that claims only non-applicable
    dimensions). The Measure selection gets separate values for All (`null`) and empty (`[]`): unpicking the last chip leaves it empty with Run disabled,
    never All. While empty, the title reads "Run · pick a dimension", the command chip is not drawn (`/improve measure` with no dimensions is the
    whole-repo command), and the estimate tiles read "—" (the em dash unknown tiles draw today). All already pressed while the view says `live` (a stale view,
    or a 409 re-read after an All submit) stays pressed and disabled, with Run disabled until the user picks dimensions.
  - Improve picker: the same disabling and hover.
  - Note (neutral, Run enabled) while `busy.dims` has keys: `<busy dims joined by ", "> <is|are> running on this repo, so <it is|they are> greyed: one run
    per dimension.` — e.g. "tests, docs are running on this repo, so they are greyed: one run per dimension." and "fe-be, bugs are running on this repo, so
    they are greyed: one run per dimension."
  - Note (red, Run disabled) when the Measure selection has more than one dimension and `busy.several` is set: `busy.several`'s message.
  - The modal's live view is read at open (as today); until it arrives, Run stays disabled; a failed read leaves Run enabled with no note and the route decides
    (today's rule). A 409 `run-live` on submit re-reads the view once and redraws the pickers and notes from it; the 409's message shows as the error. A
    selected dimension that has become busy stays selected and Run stays disabled until the user picks another — builder's call: the modal never changes
    the user's pick behind their back. A selected Measure chip stays enabled so it can be unpicked; the Improve chip is drawn disabled while pressed.
  - The `ApiDownError` re-read counts the launch as taken only when every dimension of the submitted claim is now in `view.busy.dims` (for All, when
    `view.live`: All is only enabled while nothing was live); otherwise the error shows. `view.live` alone is not enough: other runs were already live.
    Each claimed dimension must also have been free in the view held before the POST (for All, that view not live); with no view before (the read on
    open failed, so Run was enabled blind) the error shows. Added after the final review (2026-12-10).

## 6. Mocks

The boards in `docs/design/mockups/` are the 10 Dec canvas versions: State's Tweak `running` now offers two loops (tests and docs), a loop plus a
two-dimension audit, a Desktop audit, a whole-repo audit, nothing; StateRunModal's `situation` offers two loops running and a two-dimension audit running. The
spec overrides their copy (rows tagged **PB** in `00-mock-audit.md`):

| Where | Mock draws | Spec says |
|---|---|---|
| State, a busy card's Run hover | "docs is being improved on docs: one run per dimension. The other cards can still run" | `oneRunPerDimension`: "docs is running on this repo: one run per dimension (docs)" |
| State, summary Run hover | "tests, docs are running on this repo: the whole-repo Run waits until nothing runs. Start another dimension from its card" | `busy.repo`: "tests, docs are running on this repo: a whole-repo run waits until nothing runs" |
| StateRunModal, busy chip hover | "tests is being improved: one run per dimension" | `busy.dims[d]` |
| StateRunModal, neutral note | "tests and docs are being improved on this repo, so they are greyed: one run per dimension. Any other dimension can start now." / "An audit of fe-be, bugs is running, so they are greyed: one run per dimension." | names the dimensions, not the runs: "tests, docs are running on this repo, so they are greyed: one run per dimension." / "fe-be, bugs are running on this repo, so they are greyed: one run per dimension." |
| StateRunModal, red note | "An audit of fe-be, bugs is running … Pick one dimension, or improve one." | `busy.several`: "An audit of 2 dimensions is running on this repo: one audit of several dimensions at a time" (`what` names counts, not lists) |

The existing BR row for the live-run note (`situation` running, "one run per repo at a time") is replaced by these.

## 7. Testing

- Server e2e (`test/server/launches.e2e.test.ts`): with a live improve loop on `docs`, a `tests` Improve and a `tests` Measure are accepted; a `docs` Improve
  and a Measure of `docs,tests` are 409 with `oneRunPerDimension`'s message; a Measure with `dims: null` is 409 with the repo-wide sentence. With a live
  two-dimension Measure, a second two-dimension Measure of other dimensions is 409 (several), a one-dimension Measure of a free dimension is accepted.
- Run view: `busy.dims` holds exactly the claimed applicable dimensions; `busy.repo` joins every holder; `busy.several` is set only with a holder of more than
  one dimension; nothing live → `repo` null, `dims` empty, `several` null.
- Client (`state-view.test.tsx`, `state-run-modal.test.tsx`): with `docs` live and the view showing it before the POST, an `ApiDownError` on a `tests`
  launch shows the error unless the re-read lists `tests` in `busy.dims`; a failed live-view read leaves Run enabled; unpicking the last Measure chip leaves Run
  disabled, not All; a never-measured card's Improve opens on the weakest free improvable dimension.
- Client, also: a busy card's Run is disabled with its hover, a free card's is enabled; the summary's Run is
  disabled while anything is live; the modal disables busy chips and All, shows the neutral note, and the red note only for a several-dimension Measure while
  `several` is set; a 409 re-reads the view.
- Server e2e, also: dismissing a live, non-dismissable `tests` loop while `docs` also runs is 409 naming `tests` only. Client: the neutral note lists busy
  dimensions in `DIMENSIONS` order whichever started first; an empty Measure selection draws no command chip.
- Existing tests that assert "one run at a time" are updated to the new wording.
- `/ui-verify` last, against the two boards.

## 8. Left to the builder

- Exact names of helpers and where the message builders sit in `launches.service.ts`.
- A card greys from `busy` (live holders only); its box comes from `run-view.ts`'s winner map, which also keeps ended and dismissed runs. The two diverge on
  purpose: an ended box never greys a Run.
- Whether the e2e fixtures write loops or launch records for the live holders, as long as both a board launch and a typed loop are covered once.
