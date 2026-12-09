# Parallel runs — design

Date: 2026-12-09 · Status: draft · Size: project

## 1. Intent

Today a repo carries one run at a time: `isRepoBusy` (`skills/audit/launch-record.mjs`) refuses a second `/improve` loop, Measure or board launch while
anything is live ("one run at a time"). A full improve pass over several dimensions is therefore strictly serial, a deep measurement cannot be split
across sessions, and two machines that audit the same repo meet only at a hand-resolved merge. The user wants all three:

1. **Several `/improve` loops at once** on different dimensions (say `docs` and `tests`), so the repo improves faster.
2. **One measurement split** into several sessions, each auditing some dimensions, so it finishes sooner or spreads usage.
3. **Different machines** (or people) auditing the same repo, reconciled afterwards.

All three reduce to one missing piece: runs that started from the same (or different) commits must land on the default branch as **one coverage ledger
(`audits/coverage.json`) and one state (the `state` block of the newest run record)**, with no hand merge and without the board falling back to a refold.

### Goals

- Runs on disjoint dimensions may be live on one repo at the same time; two runs that claim a common dimension still refuse each other.
- Each run lands on its own, as now (its own audits PR, squash-merged). Whichever lands second **reconciles** its audit files onto the moved default
  branch before it merges: ledger merged, report renamed on a name clash, state rebuilt so its `basis` covers every record.
- After any mix of parallel landings, `stateOf` returns a stored block (no refold) and `changedSince` is known for every measured dimension.
- A fix PR whose code conflicts with another loop's merged fixes gets **one resolve session**, like the CI-fix session; a second conflict ends the loop
  `failed` with the PR left open.
- The two-machine case uses the same reconcile through the existing `merge-ledger.mjs` CLI.
- The driver's git and GitHub work stays zero-model, and everything under `skills/` stays zero-dependency Node.

### Non-goals

- A database. Considered and rejected (§3): it removes merging only if ledger and state leave the repo, which breaks the two-machine case and the
  in-repo audit history. A DB as a board read index can come later; it is unrelated to this problem.
- A `split` launcher. A split measurement is several `/improve measure <dims>` started side by side, each producing its own record; the state block
  joins them. One combined record (one run id, one report) for a split is out of scope.
- A guard that sees across machines. `isRepoBusy` reads `$AM_HOME`, which is per machine; reconcile-on-land is the cross-machine safety net.
- Board UI for several live runs beyond keeping today's views correct (§6). A redesign of the live view gets its own canvas round and spec.
- Changing the score formula, `references/dimensions.md` (the auditors' contract) or what `/audit` reports.

### Anti-goals

- A reconcile that rewrites a record another run wrote. Only the landing run's own files change.
- A state that silently loses a measurement or keeps an older one over a newer one because of landing order.
- Parallel loops that end `failed` on the routine case (an audits PR behind another loop's audits PR). Only a code conflict a session cannot resolve, or
  a second one, may fail a loop.

## 2. How it works today (what this changes)

- **Ledger.** `audits/coverage.json` holds one entry per (file, dimension) plus `runs` and `lastFull`. `mergeLedgers(a, b, currentVersions)` in
  `skills/audit/merge-ledger.mjs` already merges two ledgers entry by entry (matches the merged tree, then deeper tier, then later date, then larger run
  id), unions `runs` and keeps the later `lastFull`. Its CLI resolves a conflicted merge between two machines' branches and moves **theirs'** colliding
  report to the next free `<date>-audit-N`.
- **State.** Every run record carries a `state` block (`skills/audit/state.mjs`, `docs/subsystems/run-json.md` § `state`): `basis` (run ids folded,
  oldest first, ending in the record's own), `overall`, and one entry per dimension with `changedSince` computed with git by `runjson.mjs`. `stateOf`
  trusts **only the newest record by run id**, and only when its `basis` is exactly the set of run ids present; otherwise it refolds every record in run-id
  order and nulls `changedSince` for every dimension the newest record did not measure.
- **Driver.** `skills/improve/loop.mjs` ships a round as an audits branch (`improve/<loopId>/r<n>-audit`, only `audits/` files) and a fix branch (no
  `audits/` files — the driver refuses otherwise). It merges `origin/<default>` into a PR's branch only when GitHub reports it `behind`; a conflict there,
  or a `conflicted` PR, ends the loop `failed` with the PR open (`loop.mjs` around the behind-update and conflicted handlers).
- **Guard.** `isRepoBusy(home, repo, now, { exceptLaunchId })` returns the first live launch record or loop; the improve preflight, the Measure
  preflight, the board's Run gate (`server/src/launches/launches.service.ts`, 409 `run-live`) and the board's live view (`what`) all use it.

## 3. Approaches

Three ways to reconcile were weighed (user picked **A**, 2026-12-09):

- **A. Reconcile in the driver, zero-model (picked).** A reconcile step runs on every merge of the default branch into an audits branch: merge the
  ledger with `mergeLedgers`, rename a clashing report, rebuild the landing record's state, re-render its report, commit. Code conflicts go to a resolve
  session. The two-machine case gets the same state rebuild through `merge-ledger.mjs`. Reuses the existing merge code; no format migration.
- **B. Conflict-free by construction.** One ledger file per run (`audits/coverage/<runId>.json`), no stored state, readers fold. Nothing shared to
  merge, but a format migration, and it brings back refold-on-read, which the user rejected on 2026-12-03 ("cache it").
- **C. A git merge driver** (`.gitattributes` → custom driver for `coverage.json` and run records). Automatic in local merges, but GitHub's server-side
  merges and "Update branch" never run it, and every clone must register it. Only helps locally.

A database was raised as a fourth option and declined (Non-goals): it relocates the problem rather than removing it.

Landing model (user picked, 2026-12-09): **each run lands on its own and reconciles when second**, rather than a join step that gathers runs into one
PR at the end (which would stop loops auto-merging per round and let a slow run hold the rest).

Code conflicts (user picked, 2026-12-09): **one resolve session**, rather than failing as today or redoing the round's fixes from the new default branch.

## 4. Design

### 4.1 Guard: claims by dimension

`isRepoBusy` becomes dimension-aware. Every live run claims a set of dimensions: a loop its `dimension`, a launch record its `dims`, a run with no
dimension list (a bare `/audit`, a launch without `dims`) **all** dimensions. A new start passes the dimensions it would claim; it is refused only when a
live run claims one of them, and the refusal names the holder and the shared dimensions (e.g. "docs is running on this repo: one run per dimension").
The old repo-wide answer stays available for callers that want it (board views, §6).

### 4.2 Reconcile: one step, three callers

A new module `skills/audit/reconcile.mjs` (zero-dependency, `isMain` CLI) turns "the landing run's audit files on a branch that has just merged the
default branch" into a consistent tree. In order:

1. **Ledger.** `audits/coverage.json` = `mergeLedgers(ours, theirs, currentVersions)` where ours is the landing branch's ledger before the merge and
   theirs the default branch's, `currentVersions` from the merged tree. This runs **on every merge of the default branch into an audits branch, conflicted
   or not**: a clean textual merge of two JSON ledgers is not a valid merge (duplicate keys, a stale `lastFull`, `runs` out of step).
2. **Report name.** If the landing run's report name is taken on the default branch, the **landing run's** `.md` and `.json` move to the next free
   `<date>-audit-N` and its `reportPath` follows. Never the default branch's files (anti-goal). Note the existing `merge-ledger.mjs` moves *theirs*:
   in the driver's merge direction (default branch merged into the run's branch), theirs is the default branch, so the driver cannot reuse that rule
   as is — the side to move is a parameter (the landing run), not a fixed git stage.
3. **State.** The landing record's `state` block is rebuilt as a **full fold** of every record now in `audits/`, in run-id order, from nothing — the
   same fold `stateOf` falls back to (`applyRun` over `regradeRun`, imported records and not-applicable entries handled exactly as there), never an
   incremental update of the default branch's newest block. So "latest measurement per dimension" means the highest run id that measured it, whatever
   the landing order (anti-goal). `basis` is every run id present in run-id order (the fold order); it ends in the record's own id only when that record
   is also the newest by run id (4.3). `changedSince` is computed with git for every measured dimension, against the tip of the default branch that was
   merged in (the "as of" commit of a reconciled block), because the landing run's own audited commit may be older than other dimensions'
   measurements. The per-dimension file lists it needs come from running `runCensus` (`census.mjs`, without `--trusted`: only `scope` is read) on the
   merged tree; a committed record carries census totals only, and today's lists live in a run's temporary `$STATE/census.json`.
4. **Report.** Re-render the landing run's markdown report from its record (`render-report.mjs`) when anything it shows changed.
5. **Commit** the result on the audits branch (a merge commit, or a follow-up commit after a clean merge), validated by `validateRun` and
   `validateState`.

Callers:

- **`/improve` driver, audits PR.** Before squash-merging an audits PR the driver checks whether the default branch moved past the PR's base (not only
  when GitHub says `behind`: a repo that does not require up-to-date branches would otherwise merge a stale state). If it moved: merge it in locally, run
  reconcile, push, wait for checks again. Because an audits branch holds only `audits/` files, every conflict on it is reconcile's to resolve; a conflict
  outside `audits/` there is a driver bug and fails the loop.
- **`/improve measure`.** The Measure path's audits PR goes through the same step, which is what makes a split measurement (several Measures side by
  side) land as one state.
- **Two machines.** `merge-ledger.mjs` gains the state rebuild (step 3) and re-render (step 4) for the record it keeps, so a hand merge of two
  machines' branches ends with a stored state that covers both. Its CLI shape stays `merge-ledger.mjs <repo>`.

### 4.3 Readers: which stored block is the state

`stateOf` today trusts only the newest record by run id. A reconciled record need not be the newest: a loop that started at 10:00 (run id 10:00) and
lands after a run started at 10:30 has already merged is older by run id. So the reader rule becomes: **the state is the stored block of a record whose
`basis` is exactly the set of run ids present**; when several qualify, the newest of them by run id; when none does, the refold as today.
`validateState`'s "basis must end with the record's own runId" is relaxed for a reconciled block to "basis must contain the record's own runId", and a
reconciled block records the commit its `changedSince` was measured against (a new optional field, e.g. `state.asOf`; name is the builder's). Every
change here is documented in `docs/subsystems/run-json.md` § `state`. `stateAfter(records, runId)` keeps its meaning (state up to and including a run,
in run-id order); it folds when no stored block matches the filtered set, as today.

The next run started on the default branch after a reconcile builds its block incrementally from `stateOf`, as today; nothing else in `runjson.mjs`
changes.

### 4.4 Code conflicts: one resolve session

When the driver's local merge of the default branch into a **fix** branch conflicts (or GitHub reports the fix PR `conflicted`), the driver spends one
resolve session instead of failing, on the pattern of the CI-fix session: a new `/improve-round <dim> resolve round <n> …` mode, run in the round's
worktree with the merge in progress. The session resolves the conflicts keeping both loops' intent, runs the repo's checks and writes
`resolve-r<n>.json` (validated in `round.mjs` like `ci-fix-r<n>.json`: round number, result `pass`/`fail`, checks). The driver pushes only a valid `pass`
whose merge is complete and touches no `audits/` file, then waits for checks as usual (a red check may still get the CI-fix session). A second conflict
on the same PR, an invalid or `fail` report, or a session that leaves the merge unfinished ends the loop `failed` with the PR left open, as today. The
resolve session never re-fixes findings and never edits `audits/`.

### 4.5 Known effects of parallel loops (documented, not prevented)

- A loop's next-round audit measures the default branch, which now also carries the other loops' fixes. A dimension's score can move because of another
  loop's work; `stalled` and `reached` judge the score, not who moved it. This is the intended meaning of "measured on main".
- `decide.mjs --reusable` (reuse the newest record instead of auditing) keeps its rule: nothing outside `audits/` changed since that record's commit. With
  other loops merging fixes, reuse simply happens less.
- Delta audits read `coverage.json` at their base. Parallel runs on disjoint dimensions touch disjoint (file, dimension) entries, so their ledgers merge
  without a `pick`; same-dimension overlap happens only across machines, where `pick` decides as today.

## 5. Records and docs

- `docs/subsystems/run-json.md` § `state`: the new reader rule, the relaxed basis rule, the "as of" field.
- `docs/subsystems/improve-skill.md` and `improve-json.md`: dimension claims, reconcile before merging an audits PR, the resolve session and
  `resolve-r<n>.json`, the new failure reasons.
- `docs/subsystems/audit-skill.md`: `reconcile.mjs`, `merge-ledger.mjs`'s state rebuild, the dimension-aware guard and the per-dimension wording of the
  "board run is live" warning.
- `skills/improve/SKILL.md`, `skills/improve-round/SKILL.md` (resolve mode), and their skill-doc / contract-doc tests.

## 6. Board

The board stays read-only toward audited repos. In this spec it only has to stay **correct** with several live runs:

- The Run gate (`launches.service.ts`) and the live view use the dimension-aware guard: a board launch refuses (409 `run-live`) only on an overlapping
  claim, and the live view's per-dimension boxes show the run that holds each dimension. `what` naming several holders is the builder's wording.
- `docs/subsystems/board.md`'s "at most one run is live per repo" becomes "at most one run per dimension".
- Any visual change beyond that (several live runs side by side, a combined progress view) waits for a canvas round per `.claude/rules/design.md`, in
  its own spec.

## 7. Testing

- `reconcile.mjs`: fixture repos (`skills/audit/test/helpers.mjs`) with two runs branched from one base on disjoint dimensions, landed in both orders —
  merged ledger equals `mergeLedgers` of both sides; the landing run's report moves on a name clash and the default branch's never does; the state block
  equals the run-id-order fold; `stateOf` returns it stored (no refold) whichever record is newest by run id; `changedSince` non-null for every measured
  dimension. A clean textual merge of the two ledgers still goes through `mergeLedgers`. Same-dimension overlap (two machines) keeps the higher run id's
  measurement.
- `state.mjs`: the new reader rule (several qualifying blocks → newest; none → refold), the relaxed `validateState` for reconciled blocks, and that a
  non-reconciled record keeps the old rule.
- `merge-ledger.mjs`: its existing cases plus the state rebuild after a two-machine merge.
- `launch-record.mjs`: claims by dimension — disjoint passes, overlap refuses and names holder and dimensions, a dimensionless run claims all.
- `loop.mjs` (injected git/gh/session fakes, as today): an audits PR whose base moved is merged, reconciled, pushed and re-checked before squash-merge,
  also when GitHub does not report `behind`; a fix-branch conflict spawns one resolve session, a valid `pass` is pushed, a second conflict / `fail` /
  unfinished merge / `audits/` change fails the loop with the PR open.
- Board server: the Run gate refuses only on overlap; the live view with two live loops on different dimensions.

## 8. Calls made after the builder check (author's calls, not the user's)

A builder-check pass (2026-12-09) raised these; each is settled here and open to the user's correction.

- **Reading a claim.** A run's claim is `launch.dims ?? loop.dimension ?? loop.dims`, read after `pairLoop` pairs the launch with its loop; only when
  all three are absent does it claim every dimension. The `/improve` launch writes `dims: [<dimension>]` into its launch record at start, so a launch
  whose `loop.json` does not exist yet still claims just its dimension.
- **Several holders.** The dimension-aware guard returns every live holder whose claim overlaps (the repo-wide form returns all live holders). The
  refusal names each holder and the shared dimensions. The board's Run gate claims the dimensions of the run being requested, which its request body
  already names; the gate reads them before the launch record exists.
- **Start race.** Two typed starts that check the guard in the same instant can both pass; that window is accepted. Reconcile keeps the data correct
  either way, and a same-dimension overlap at worst costs a resolve session or a `failed` loop. The board keeps its existing launch lock.
- **Re-reconcile.** When the default branch moves again between push and merge, the driver merges and reconciles again; each pass is zero-model. After
  5 passes on one PR the loop ends `failed` ("default branch keeps moving") with the PR open.
- **Resolve and measurement.** Order is unchanged: a round's audits PR lands before its fix PR, and the audit measured the round's base. A resolved
  fix is measured by the next round's audit like any fix; the resolve session changes nothing about what was already measured.
- **Audits-only guard.** The driver's "fix commits must not touch `audits/`" and "audits branch holds only `audits/`" checks diff against the round
  base today; after a merge of the default branch they diff against the merge's first parent chain (the branch's own commits), not the moved base, so
  the default branch's files do not trip them.
- **Ledger scope.** `mergeLedgers` takes `scope` from its first argument. Both sides must carry the same `scope`; if they differ, reconcile refuses and
  the loop ends `failed` (today every `/improve` audit uses scope `.`). On equal footing elsewhere, the default branch's side is passed first, so its
  run entries win a tie.
- **Measure path.** The driver reconciles the Measure audits PR before merging it, exactly as for a round's audits PR. An auto-merge-off Measure that ends
  `opened` leaves the PR to the user; if it goes stale and is merged by hand, `stateOf` refolds (correct scores, `changedSince` null), and running
  `reconcile.mjs` on the branch first restores a stored block. The skill doc says so.

## 9. Left to the builder

- The name and exact shape of the "as of" field on a reconciled state block, and whether `state.asOf` is also written (equal to the run's commit) on
  non-reconciled blocks for uniformity.
- Whether reconcile lives in a new `reconcile.mjs` that `merge-ledger.mjs` calls, or `merge-ledger.mjs` grows a mode — as long as the driver and the
  two-machine CLI run the same code.
- The resolve session's prompt wording and its `resolve-r<n>.json` field names beyond those named in 4.4.
- How the driver detects "the default branch moved past the PR's base" (merge-base vs fetched tip).
