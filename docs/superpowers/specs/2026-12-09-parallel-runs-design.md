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
- After any mix of parallel landings, `stateOf` returns a stored block (no refold) and `changedSince` is known for every measured
  dimension where git can know it (null only where `runjson.mjs` would leave it null today, 4.2 step 3).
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

`isRepoBusy` becomes dimension-aware. Every live run claims a set of dimensions (the claim rule is in §8 "Reading a claim"); a run with no dimension
list (a bare `/audit`, a launch with `dims: null`) claims **all** dimensions. `isRepoBusy(home, repo, now, { exceptLaunchId, dims })`:

- with `dims` (a non-empty list): busy only when a live run's claim overlaps it;
- without `dims`: repo-wide, busy when any run is live — today's behaviour, used unchanged by the board (§6).

The not-busy answer stays exactly `{ busy: false }`. The busy answer is today's object — `busy: true`, the first holder's `what`, and its `launchId`
/ `loopId` top-level when it has them — plus `holders`: every live run that made it busy, each `{ what, dims, launchId?, loopId? }`, in the order
today's scan meets them (launch records, then unpaired loops). Existing callers and their strings therefore do not change; tests that assert the whole
busy object gain the `holders` field.

The improve and Measure preflights pass their dimensions (a whole-repo Measure passes every dimension) and refuse with exactly
`<what> is running on this repo: one run per dimension (<shared>)` for one holder, and `<what>, <what> are running on this repo: one run per
dimension (<shared>)` for several, the holders in `holders` order. `<shared>` is the requested dimensions that any holder claims, in `DIMENSIONS`
order, joined by `, `. Example: a whole-repo Measure while a `docs` loop runs → `docs is running on this repo: one run per dimension (docs)`.

`/audit`'s trace (`skills/audit/trace.mjs`) passes the dimensions of the audit being started (all of them for a bare `/audit`). On a disjoint answer
it writes its launch record as when nothing is live, so a typed audit beside a loop is claimed and guarded; on an overlap it keeps today's warning
and writes no record, as today.

### 4.2 Reconcile: one step, three callers

A new module `skills/audit/reconcile-land.mjs` (zero-dependency, `isMain` CLI; `reconcile.mjs` is taken by §3b prior routing) turns "the landing
run's audit files on a branch that has just merged the default branch" into a consistent tree. In order:

1. **Ledger.** `audits/coverage.json` = `mergeLedgers(defaultSide, landingSide, currentVersions)`: the default branch's ledger first (it supplies
   `scope` and wins a full tie), the landing branch's ledger before the merge second, `currentVersions` from the merged tree. This runs **on every
   merge of the default branch into an audits branch, conflicted or not**: a clean textual merge of two JSON ledgers is not a valid merge (duplicate
   keys, a stale `lastFull`, `runs` out of step).
2. **Report name.** If the landing run's report name is taken on the default branch (a `.json` of that name there holds another run id, or a `.md`
   of that name exists there without a `.json` of the landing run id; a `.json` of that name with the landing run id that differs from the landing
   record outside `state` is a duplicate run id, below), the **landing run's** `.md` and `.json` move to the next free
   `<date>-audit-N` and its `reportPath` follows. Never the default branch's files (anti-goal). Note the existing `merge-ledger.mjs` moves *theirs*:
   in the driver's merge direction (default branch merged into the run's branch), theirs is the default branch, so the driver cannot reuse that rule
   as is — the side to move is a parameter (the landing run), not a fixed git stage. Reconcile prints the record's final file name (moved or not).
   The driver reads a round's record by the file name in `round-<n>.json` (`run`), or `measure.json` for a Measure, and pushes `loop.rounds[]` (with
   that `run`) only after both PRs land; the next round reads its previous record by that name. So after reconcile the driver writes the printed name
   to the in-flight step (`loop.step.run`) and saves `loop.json` at once; every read of the round's or Measure's record — the score read, the
   `loop.rounds[]` entry, and the same reads after a resume — uses `loop.step.run` when present over the session's file. A stale name would compare
   findings against another run's record with no error.
   **Duplicate run id.** A run id is `YYYYMMDDTHHMMSS-<sha7>` (`makeRunId`), so two runs started from one commit in the same second share it, and
   `distinctRecords` would silently keep one. If the landing record's run id equals a record already on the default branch from another file,
   reconcile refuses ("duplicate run id <id>") and the driver ends the loop `failed` with the PR open: a measurement is never dropped silently.
3. **State.** The landing record's `state` block is rebuilt as a **full fold** of every record now in `audits/`, in run-id order, from nothing — the
   same fold `stateOf` falls back to (`applyRun` over `regradeRun`, imported records and not-applicable entries handled exactly as there), never an
   incremental update of the default branch's newest block. So "latest measurement per dimension" means the highest run id that measured it, whatever
   the landing order (anti-goal). `basis` is every other run id present in run-id order, then the record's own id **last** — so today's
   `validateState` rule "basis must end with the record's own runId" still holds and an install that has not updated still accepts the record (4.3).
   `changedSince` is computed with git for every measured dimension, against the tip of the default branch that was merged in, written as
   `state.asOf` (that commit's full sha). `asOf` is written **only** on a reconciled block, and its presence is what marks one; today's
   `validateState` ignores an unknown top-level key of the block (it restricts only `dims` keys), so older readers accept it. The landing run's own
   audited commit may be older than other dimensions' measurements, which is why the reference is the merged tip. The per-dimension file lists it
   needs come from running `runCensus` (`census.mjs`, without `--trusted`: only `scope` is read) on the merged tree; a committed record carries census
   totals only, and today's lists live in a run's temporary `$STATE/census.json`. `changedSince` is null where it cannot be known, exactly as
   `runjson.mjs` does today (a null commit, no file list for the dimension, a git failure); if `runCensus` throws, every `changedSince` except the
   landing run's own dimensions (0) is null and the block is still written, with `asOf`.
4. **Report.** Re-render the landing run's markdown report from its record (`render-report.mjs`) when anything it shows changed.
**CLI.** `node reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default <ref> --landing <ref>`, flags parsed with `parseCli`
(`skills/audit/cli.mjs`), main guarded by `isMain`. `--record` is the landing record as it stands on `--landing`; `--default` and `--landing` name
the two ledger sides. It works on the checked-out tree, which must already contain the default side (after a merge, or the repair branch), stages
the result and commits nothing; the driver commits (step 5). Stdout on success is one line, `record <final audits/ path>`; exit 0. A refusal
(scope differs, duplicate run id, an invalid record) prints one line to stderr and exits 1 with nothing written; a usage error exits 2.
`merge-ledger.mjs` imports the same functions from `reconcile-land.mjs`; the file name is fixed.

5. **Commit** the result on the audits branch (a merge commit, or a follow-up commit after a clean merge), validated by `validateRun` and
   `validateState`.

Callers:

- **`/improve` driver, audits PR.** Before squash-merging an audits PR the driver checks whether the default branch moved past the PR's base (not only
  when GitHub says `behind`: a repo that does not require up-to-date branches would otherwise merge a stale state). If it moved: merge it in locally, run
  reconcile, push, wait for checks again. Because an audits branch holds only `audits/` files, every conflict on it is reconcile's to resolve; a conflict
  outside `audits/` there is a driver bug and fails the loop.
  **The last window.** Between the final "moved?" check and `gh pr merge --squash` the default branch can still move, and GitHub then squash-merges a
  clean textual merge. That window is accepted, not closed, and repaired after the fact: after every audits-PR merge the driver fetches and checks the
  default branch's fetched tip with `stateOf`'s stored-block test and by checking that `mergeLedgers(tip ledger, PR-head ledger)` equals the tip's
  ledger (the tip may already be past the squash commit: another run may have landed since, and its entries must survive). If either is off, it runs
  reconcile on a fresh branch from the tip with the just-merged record as the landing record, and ships that as a reconcile-only audits PR through
  the same path (it touches only `audits/`); a reconcile that stages nothing ships nothing. Until that merges, readers refold (correct scores,
  `changedSince` null), which is today's behaviour. In this repair there is no merge, so the two ledger sides are named explicitly: the default side
  is the tip, the landing side the PR head the driver pushed; the landing record's own file at the tip holds its own run id, so step 2 does not count
  it as taken. The driver records the check as done on the step
  (`step.checked`) only after it ran, so a driver that dies between the merge and the check runs it on resume.
- **`/improve measure`.** The Measure path's audits PR goes through the same step, which is what makes a split measurement (several Measures side by
  side) land as one state.
- **Two machines.** `merge-ledger.mjs <repo>` (CLI shape unchanged) works in two entry states:
  - *A merge stopped on conflicts*: as today it merges the ledger and moves theirs' clashing report, but it reads the two ledgers from `HEAD` and
    `MERGE_HEAD` whether or not `coverage.json` itself conflicted (a textual merge of it is not a valid merge). It does not rebuild state: there is no
    merged commit to measure against yet. Once nothing is left unmerged it prints `commit the merge, then run merge-ledger.mjs again to rebuild the state`.
  - *A merge commit* (`HEAD` has two parents, nothing unmerged): it reads the ledgers from `HEAD^1` / `HEAD^2` (steps 1-2), then rebuilds the state
    (step 3) and re-renders (step 4) on the **newest record by run id** in the tree, so its basis ends in its own id naturally; `asOf` is `HEAD`, the
    merge commit, which is the merged tree.
  Either way it leaves the result staged and uncommitted for the user to commit. Anywhere else it prints
  `merge-ledger.mjs: run it in a merge stopped on conflicts or on a merge commit` and exits 2. A scope mismatch prints
  `audits/coverage.json: scope differs (<a> vs <b>) — resolve it by hand` and a duplicate run id `duplicate run id <id> — resolve it by hand`, both
  exit 1 with nothing written, like the CLI's existing refusals. The two-machine target may be the other machine's record: the "never rewrite a
  record another run wrote" anti-goal binds the unattended driver, not a person merging their own machines' branches with this CLI.

### 4.3 Readers: which stored block is the state

`stateOf` today trusts only the newest record by run id. A reconciled record need not be the newest: a loop that started at 10:00 (run id 10:00) and
lands after a run started at 10:30 has already merged is older by run id. So the reader rule becomes: **the state is the stored block of a record whose
`basis` is exactly the set of run ids present**; when several qualify, the newest of them by run id; when none does, the refold as today.
`validateState` keeps its basis rules unchanged (the own id is last in a reconciled basis, 4.2 step 3) and gains only: `asOf`, when present, is a
40-hex-character string. No schema bump: an install that has not updated accepts a reconciled record and, reading with the old rule, refolds when the
reconciled record is not the newest (correct scores, `changedSince` null) — degraded, never a skipped record. Every change here is documented in
`docs/subsystems/run-json.md` § `state`. `stateAfter(records, runId)` keeps its meaning (state up to and including a run,
in run-id order); it folds when no stored block matches the filtered set, as today.

The next run started on the default branch after a reconcile builds its block incrementally from `stateOf`, as today; nothing else in `runjson.mjs`
changes.

### 4.4 Code conflicts: one resolve session

When the driver's local merge of the default branch into a **fix** branch conflicts (or GitHub reports the fix PR `conflicted`), the driver spends one
resolve session instead of failing, on the pattern of the CI-fix session: a new `/improve-round <dim> resolve round <n> …` mode, run in the round's
worktree with the merge in progress. The session resolves the conflicts keeping both loops' intent, runs the repo's checks and writes
`resolve-r<n>.json` (validated in `round.mjs`, through a new `--resolve <file>` CLI mode beside `--round` / `--ci-fix`, like `ci-fix-r<n>.json`:
round number, result `pass`/`fail`, checks). The driver pushes only a valid `pass`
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

### 4.6 New failure reasons

Each ends the loop `failed` and is written as `loop.json`'s `reason`, in today's form (`<where>: …; PR left open`, `loop.mjs`'s behind-update and
conflicted handlers), `<where>` being today's round-and-PR prefix:

- `<where>: reconcile refused: scope differs (<default scope> vs <landing scope>); PR left open`
- `<where>: reconcile refused: duplicate run id <id>; PR left open`
- `<where>: merging origin/<default> into <branch> conflicts outside audits/ (<files>); PR left open` (an audits branch)
- `<where>: the default branch keeps moving (5 reconcile passes); PR left open`
- `<where>: the audits branch changes files outside audits/ (<files>); nothing pushed, PR left open`
- `<where>: still conflicted after the resolve session (<files>); PR left open` (the second conflict)
- `<where>: no valid resolve-r<n>.json (<error>); nothing pushed, PR left open`
- `<where>: the resolve session reports fail (<command>): <last line>; nothing pushed, PR left open`
- `<where>: the resolve session left the merge unfinished; nothing pushed, PR left open`
- `<where>: the resolve session changed audits/ (<files>); nothing pushed, PR left open`

Reconcile's own stderr line (4.2, CLI) follows `reconcile refused:` in the first two.

## 5. Records and docs

- `docs/subsystems/run-json.md` § `state`: the new reader rule, the reconciled basis order (own id last), the `asOf` field.
- `docs/subsystems/improve-skill.md` and `improve-json.md`: dimension claims, reconcile before merging an audits PR, the resolve session and
  `resolve-r<n>.json`, the new failure reasons.
- `docs/subsystems/audit-skill.md`: `reconcile-land.mjs`, `merge-ledger.mjs`'s state rebuild and two entry states, and the dimension-aware guard (the
  `/audit` trace warning keeps the repo-wide form and its wording).
- `skills/improve/SKILL.md`, `skills/improve-round/SKILL.md` (resolve mode), and their skill-doc / contract-doc tests.

## 6. Board

The board stays read-only toward audited repos, and **board launches stay one at a time** in this spec: parallel runs are started by typing
`/improve` and `/improve measure` in terminals.

- The Run gate (`launches.service.ts`) and the live view keep the repo-wide guard (no `dims`), so the 409 `run-live`, the client's disabled Run
  (`client/src/views/State/liveRun.ts`, `RunModal.tsx`, `StateView.tsx`) and the mock-backed "one run at a time" copy (`State.dc.html`,
  `00-mock-audit.md`) are all unchanged; no mock-audit rows change. With several runs live, the live view names the first holder (`what`), as today.
- The State summary's basis span reads `basis[0]` as the first run and `basis[last]` as the newest (`server/src/rows/repo-state.ts`, the
  `RepoState` comment in `shared/types.ts`); a reconciled basis puts its own id last, which need not be the newest. The server computes `first` and
  `last` as the smallest and largest run id in `basis` instead (run ids sort by time); the client and its copy are unchanged.
- `docs/subsystems/board.md` gains one sentence: typed runs on disjoint dimensions may be live together; the board still launches only when nothing is
  live, and its live view shows the first.
- Board launches in parallel, and any view of several live runs, wait for a canvas round per `.claude/rules/design.md`, in their own spec.

## 7. Testing

- `reconcile-land.mjs` (`skills/audit/test/reconcile-land.test.mjs`): fixture repos (`skills/audit/test/helpers.mjs`) with two runs branched
  from one base on disjoint dimensions, landed in both orders —
  merged ledger equals `mergeLedgers` of both sides; the landing run's report moves on a name clash and the default branch's never does; the state block
  equals the run-id-order fold; `stateOf` returns it stored (no refold) whichever record is newest by run id; `changedSince` non-null for every measured
  dimension in the fixture (all have commits and census file lists); a `runCensus` throw leaves them null and still writes the block. A clean
  textual merge of the two ledgers still goes through `mergeLedgers`. Same-dimension overlap (two machines) keeps the higher run id's measurement.
  CLI: stdout `record <path>` and exit 0; each refusal exits 1 with nothing written; a usage error exits 2.
  A reconciled basis ends in the landing record's own id and carries `asOf`. Duplicate run id from another file → refusal, nothing written.
- `state.mjs`: the new reader rule (several qualifying blocks → newest; none → refold); `validateState` accepts a 40-hex `asOf` and rejects any other
  value; a reconciled record passes today's (unchanged) basis rules.
- `merge-ledger.mjs`: its existing cases; in a stopped merge the ledgers are read from `HEAD` / `MERGE_HEAD` also when `coverage.json` merged
  textually, no state is rebuilt and the "commit the merge" line is printed; on a merge commit the sides come from `HEAD^1` / `HEAD^2`, the newest
  record by run id gets the rebuilt block with `asOf` = `HEAD`; results staged and uncommitted; scope mismatch and duplicate run id exit 1 with
  their lines; exit 2 outside a merge.
- `launch-record.mjs`: claims by dimension — disjoint passes, overlap refuses; a board improve launch claims `[dim]` before its loop exists; a typed
  loop claims its `dimension`; a dimensionless run claims all; `holders` lists every overlapping live run and `what` is the first; without `dims` the
  not-busy answer is exactly `{ busy: false }` and the busy answer keeps `what` / `launchId` / `loopId` top-level. Preflight refusal copy for one
  and for two holders and for a whole-repo Measure beside a `docs` loop, exactly as 4.1. `/audit`'s trace writes its launch record beside a
  disjoint live run and keeps today's warning on an overlap.
- `loop.mjs` (injected git/gh/session fakes, as today): an audits PR whose base moved is merged, reconciled, pushed and re-checked before squash-merge,
  also when GitHub does not report `behind`; a fix-branch conflict spawns one resolve session, a valid `pass` is pushed, a second conflict / `fail` /
  unfinished merge / `audits/` change fails the loop with the PR open, each with its 4.6 reason. A report moved by reconcile is saved as
  `loop.step.run` and used by the score read and the `loop.rounds[]` entry (and the Measure's `run`), also after a resume that re-reads
  `round-<n>.json`; the next round reads its previous record by the moved name. A post-merge check that finds a stale state opens a
  reconcile-only audits PR. Five reconcile passes on one PR end the loop `failed`. Both audits-only checks run before every push and pass after a
  merge of the default branch.
- Board server: unchanged behaviour with two typed loops live on different dimensions — the gate refuses (409 `run-live`) and `what` names the first.
  The State summary's basis span with a reconciled newest block whose own id is not the largest: `first` / `last` are the smallest / largest run id.
- Post-merge repair: sides read from the fetched tip and the pushed PR head (also when another run landed after the squash commit, whose entries
  survive); the landing record's own file is not "taken"; a repair that stages nothing opens no PR; a driver killed after the merge and before
  `step.checked` runs the check on resume.

## 8. Calls made after the builder check (author's calls, not the user's)

A builder-check pass (2026-12-09) raised these; each is settled here and open to the user's correction.

- **Reading a claim.** Read after `pairLoop` pairs a launch record with its loop: an improve launch claims `[launch.dim]` (the board writes `dim` at
  launch, `shared/launch.ts`; `launchWhat` already reads it), else `[loop.dimension]`; any other launch claims `launch.dims`, else `loop.dims`; `null`
  or absent everywhere claims every dimension. An unpaired loop claims `[loop.dimension]` (improve) or `loop.dims` (Measure). A typed `/improve` writes
  no launch record, so its loop's `dimension` is its claim. No field-ownership change in `launch-record.mjs`.
- **Several holders.** Shapes and copy are in 4.1. Since board launches stay repo-wide (§6), no board gate reads claims.
- **Start race.** Two typed starts that check the guard in the same instant can both pass; that window is accepted. Reconcile keeps the data correct
  either way, and a same-dimension overlap at worst costs a resolve session, a `failed` loop, or one of two measurements of that dimension (the
  higher run id wins). The board keeps its existing launch lock.
- **Re-reconcile.** When the default branch moves again between push and merge, the driver merges and reconciles again; each pass is zero-model. After
  5 passes on one PR the loop ends `failed` ("the default branch keeps moving (5 reconcile passes)") with the PR open.
- **Resolve and measurement.** Order is unchanged: a round's audits PR lands before its fix PR, and the audit measured the round's base. A resolved
  fix is measured by the next round's audit like any fix; the resolve session changes nothing about what was already measured.
- **Audits-only checks.** Today only the fix-branch check exists ("fix commits must not touch `audits/`"), run once before the first push against
  the round base. This spec adds an audits-branch check ("an audits branch changes only `audits/`") and runs **both before every push**, including
  after a reconcile or a resolve session. Each compares `git diff --name-only origin/<default>...<branch>` (three dots: since the merge base), so once
  the default branch is merged in, its files are behind the merge base and do not trip the check.
- **Ledger scope.** `mergeLedgers` takes `scope` from its first argument. Both sides must carry the same `scope`; if they differ, reconcile refuses and
  the loop ends `failed` (today every `/improve` audit uses scope `.`). The default branch's side is passed first (4.2 step 1).
- **Measure path.** The driver reconciles the Measure audits PR before merging it, exactly as for a round's audits PR. An auto-merge-off Measure that ends
  `opened` leaves the PR to the user; if it goes stale and is merged by hand, `stateOf` refolds (correct scores, `changedSince` null), and before merging
  it by hand the user can restore a stored block by merging the default branch into it and running
  `node "$CLAUDE_SKILL_DIR/../audit/reconcile-land.mjs" --repo . --record <its audits record> --default origin/<default> --landing HEAD^1`
  (`--landing HEAD` when the merge stopped on conflicts), then committing. The skill doc gives that command.

## 9. Left to the builder

- The resolve session's prompt wording and its `resolve-r<n>.json` field names beyond those named in 4.4.
- How the driver detects "the default branch moved past the PR's base" (merge-base vs fetched tip).
