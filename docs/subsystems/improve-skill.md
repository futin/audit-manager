# The /improve skill

`skills/improve/` and `skills/improve-round/` are `/improve`: given one dimension (`tests`, `docs`, `security`, …) it raises that dimension's audit score by
repeated audit, fix, pull-request and squash-merge rounds that run unattended, until the target score is reached or a stop rule fires. The work is split three
ways. [`improve/SKILL.md`](../../skills/improve/SKILL.md) is read by the typing session, which only starts or inspects a loop and says where its state and log
are. `loop.mjs`, the driver, uses no model: it makes worktrees, spawns headless sessions, does every `git` and `gh` step and applies the stop rules.
[`improve-round/SKILL.md`](../../skills/improve-round/SKILL.md) is read by one headless session per round, which does the judgment work (audit, decide, fix) and
leaves it on local branches plus one JSON file. The files the loop writes are specified in [improve-json.md](improve-json.md); the audit it drives is
described in [audit-skill.md](audit-skill.md).

## Mechanism

1. **Start.** `/improve <dim> [to <target>] [max <N>]` runs `node loop.mjs start --repo <repo> <tokens>`. `request.mjs` parses the request (default target 100,
   `max` 3, allowed 1 to 5; a letter target is the lowest score of its band in `BANDS`, and `F` is refused). `preflight.mjs` refuses, with one line naming what
   to fix, when the dimension is unknown, the repo has no GitHub remote, `gh` is not authenticated, the repo does not allow auto-merge,
   the repo has no CI checks (no Actions workflows and no check run or commit status on the default branch's head; an unknown answer never refuses), another
   loop (or any run) that claims one of the same dimensions is running, the default branch has no run record, the dimension is `not-applicable` in the newest
   record, or the repo is not registered. A passing start creates
   the loop directory under `$AM_HOME/improve/<loopId>/` and spawns `loop.mjs run` detached, so the loop outlives the typing session.
2. **A round, session side.** The driver fetches, makes a fresh worktree at `origin/<default>`, installs dependencies from the lockfile it finds, and spawns one
   headless `/improve-round` session, with `--add-dir <loop dir>` so its report there is an allowed write. The session audits (`/audit deep <dim>`, or reuses
   the newest record when it is a deep run that measured the dimension and nothing outside `audits/` has changed since its commit; `decide.mjs --reusable`),
   decides (`decide.mjs`: reached, stalled, or the list of open findings), fixes every open Minor and Important finding of the dimension, runs the repo's
   checks, and writes `round-<n>.json`. A specialist (`references/specialists.md`, today `docs`) adds steps to the fix: the docs one trims `docs-budget:` and
   restates-code findings unattended and never writes a budget exemption. Its audit files go on the local branch `improve/<loopId>/r<n>-audit`, its fixes on
   `improve/<loopId>/r<n>-fix`.
3. **A round, driver side.** Before it pushes anything the driver holds `round.json` against the run record and the branches — a `reached` the score does not
   bear out, a graded Critical not recorded `skipped` in a round with fix commits, fix commits that change `audits/` — and fails the loop on any of them
   ([improve-json.md](improve-json.md)). Then for the audits branch, then the fix branch (when it has commits): push, open the PR from `round.json`'s text, wait
   for every check (the non-required `tests-sync / check` included), update the branch by a local merge when GitHub reports it behind, and squash-merge with
   `gh pr merge --squash` once everything is green. A red check on the fix PR gets one CI-fix session; a second red ends the loop `failed`. `github.mjs` classifies
   a PR from `gh` JSON (merged, closed, conflicted, behind, pending, none, red, green); `none` is an empty check rollup, which the driver waits out like
   `pending` but fails the PR after 10 min of it (`TIMEOUTS.noChecksMs`, reset by any other state or a push): no checks reported means the repo runs no CI on
   the PR, so it could never go green, and "no checks" is never treated as green.

   **Parallel loops.** Every live run claims dimensions: a loop its one `dimension`, a Measure its `dims`, a bare audit or a run with no list all of them
   (`isRepoBusy` in `launch-record.mjs`, with `dims`). Loops and Measures on disjoint dimensions may be live on one repo at once, started by typing; two that
   share a dimension refuse with `<what> is running on this repo: one run per dimension (<shared>)`. The board launches one run per dimension too, with two
   rules of its own: its whole-repo Run waits until nothing is live, and at most one several-dimension Measure runs at a time ([board.md](board.md) § Run).
   Each run lands on its own, so the driver **reconciles every audits PR** before squash-merging it: whenever `origin/<default>` has commits the branch lacks
   (not only when GitHub says `behind`) it merges the default branch in, held open with `--no-commit` so an interrupted pass leaves `MERGE_HEAD` for the
   next one to abort, runs `reconcile-land.mjs` ([run-json.md](run-json.md) § Reconcile: ledger merged,
   report renamed on a name clash, state rebuilt with `asOf`), commits, checks the branch still holds only `audits/` files, pushes and waits for checks again.
   A branch the default branch has not moved past is merged as it is. A Measure with no run that adds no report or several is never reconciled, before or
   after its merge: nothing names its landing record.
   At most 5 passes per PR (`step.reconciles`). A moved report name is kept in `step.run`, which every later read of the record uses. A fix PR whose merge
   with the default branch conflicts (or that GitHub reports `conflicted`) gets **one resolve session**, a `/improve-round <dim> resolve round <n>` run in
   the round's worktree with the merge in progress, which writes `resolve-r<n>.json`; the driver pushes a valid `pass` that finished the merge and touched
   no `audits/` file (a red check afterwards may still get the CI-fix session). A second conflict on that PR ends the loop `failed`
   ([improve-json.md](improve-json.md) lists the reasons).
   **The last window.** The default branch can still move between the last check and `gh pr merge`, and GitHub then squash-merges a clean textual merge. That is
   accepted and repaired after the merge: the driver fetches the tip and checks it has a stored state (`storedState`) and that merging the tip's ledger with the
   PR head's changes nothing. If either is off it reconciles on a fresh branch from the tip (`improve/<loopId>/r<n>-reconcile`, `measure/<loopId>-reconcile`
   for a Measure) and ships a reconcile-only audits PR; a reconcile that stages nothing ships nothing. `step.checked` is set only once that ran, so a driver
   killed in between runs it on resume. Until it lands readers refold (correct scores, `changedSince` null).
   Known effects: a loop's next audit measures a default branch that also carries the other loops' fixes, so a score may move because of another loop's
   work (`stalled` and `reached` judge the score, not who moved it); `decide.mjs --reusable` reuses less often as other loops merge; delta audits read the
   ledger at their base, and disjoint dimensions touch disjoint entries, so the ledgers merge without a `pick`.
4. **Measure and stop.** The next round's audit is the measurement of the previous round's fixes; when the loop is about to end `budget` or `needs-human` after
   merged fixes, one final audit-only session measures them. `stop.mjs` applies the stop rules in order: `reached`, `needs-human`, `stalled` (the session's
   `stalled`, or a round whose fix branch had no commits: nothing to measure, so it ends here rather than `budget`), `budget`, otherwise the next round.
   `failed` and `stopped` are the driver's own: any failure on the way, and a PR closed by someone else or an abandoned loop, dead or running. The driver also
   writes a heartbeat (`beat`) with every state write and at least every 60 s, so the board can tell a live loop from a dead one, and a `stopCommand` at start.
5. **Measure form.** `/improve measure [deep] [serial] [full] [<dims>]` audits and ships the record without a fix loop. `loop.mjs measure-preflight` is
   `/improve`'s preflight minus what only a fix loop needs (no live run, GitHub remote and `gh` auth, the repo has CI checks, the repo registered, each named
   dimension known and applicable; `allow_auto_merge` is read, not required). The session, not the driver, then runs the audit, so it is the session the owner
   watches: `measure-id` mints the `loopId` and a worktree path and writes nothing, the session makes the worktree at `origin/<default>`, runs `/audit <words>
   --trusted --trace <launchId>` in it, commits the `audits/` files on `measure/<loopId>`, writes `measure.json` and runs `loop.mjs measure`, which writes
   `loop.json` and spawns the driver. The driver's Measure path is the audits PR alone: push, open the PR from `measure.json`, wait for every check,
   squash-merge when green and the repo allows auto-merge (reconciled first, like a round's audits PR, so several Measures side by side land as one state), then
   the
   fast-forward; outcome `merged`. With auto-merge off it leaves the PR open and ends `opened`.
   A red check ends `failed`.
6. **After a merge.** The driver fast-forwards the registered checkout's default branch only when that checkout has it checked out, no tracked file is
   modified and `git merge --ff-only origin/<default>` succeeds after a fetch; otherwise nothing is written into the main checkout. Either way it records
   `pulled: true | false` on the merged PR. The board reads it only for a Measure that ended `merged`, whose box then says "merged · pull to see it"; an
   /improve loop's ended box shows the loop's `reason`.
7. **Launch records.** Under `--launch <launchId>` (the board's Run button types it) the skill never asks: a refusal, including an unfinished loop (exit 3),
   is written as `status: 'refused'` with its line into `$AM_HOME/launches/<launchId>.json`, and a start as `status: 'started'` with the `loopId` and
   `allowAutoMerge` as preflight read it; the driver copies the launch id and `allowAutoMerge` into `loop.json`. A launch the board marked failed or dismissed
   starts nothing, and an id that names no record is ignored, so a typed command never fails on it. A typed `/improve measure` makes its own record once its
   preflight passes. The "no live run" preflight (per dimension, above) reads the launch records as well as loop pids, so a Measure still auditing, or an audit
   typed in a terminal,
   blocks a loop ([board.md](board.md) § Run).
8. **Resume.** `loop.json` records a `step` while running, rewritten at every phase change. `loop.mjs resume` re-reads GitHub for each recorded PR and
   continues from the step; a PR the user merged by hand counts as merged.
9. **Usage limit.** A round or CI-fix session that the account's usage limit stops before it writes its report is not a failed round. The driver reads how
   the session ended from its own stream-json (`sessionEnd` in `loop.mjs`: the last `result` event with `api_error: usage_limit_reached`, and the reset time of
   the last `rate_limit_event` marked `rejected`), records `step.waitUntil` (the reset plus two minutes), waits, and replays the step the way a resume does:
   the round from its base, or the CI fix. It waits at most three times per loop and only for a reset at most six hours away; otherwise, or with no reset time,
   the loop ends `failed` with `usage limit reached` and the session's own message as the reason. Any other error a session ended with is quoted after the
   missing-report reason.

## Interfaces

| Command | Does |
|---|---|
| `node loop.mjs start --repo <dir> <dim> [to <target>] [max <N>] [--launch <id>]` | Parse, preflight, create the loop, spawn `run` detached; exit 0 started, 1 refused, 2 a usage error, 3 an unfinished dead loop exists |
| `node loop.mjs run --loop <dir>` | The driver itself; only `start` and `resume` launch it |
| `node loop.mjs status --repo <dir>` | One line per loop of the repo: id, status, round, outcome |
| `node loop.mjs resume --loop <dir>` | Spawn `run` detached for a dead, unfinished loop |
| `node loop.mjs abandon --loop <dir>` | End an unfinished loop `stopped`; touches no branch, PR or worktree. A running loop's driver gets SIGTERM, kills its session or `gh` wait and writes the outcome itself; if its pid is still alive after 30 s, `abandon` writes the outcome and says the driver did not answer |
| `node loop.mjs measure-preflight --repo <dir> [--launch <id>] [deep] [serial] [full] [<dims>]` | The Measure form's preflight; prints `launch <id>` on a pass |
| `node loop.mjs measure-id --repo <dir>` | Prints the Measure session's `loopId` and worktree path; writes nothing |
| `node loop.mjs measure --repo <dir> --loop-id <id> --launch <id> [<dims>]` | Validate `measure.json`, write `loop.json`, spawn the driver detached |
| `node decide.mjs --repo <dir> --dim <dim> (--reusable \| --target <n> [--prev <run file>] [--final] [--reused])` | `--reusable`: whether the newest run record can be reused (step 1); `--target`: the round's step-2 decision |
| `node round.mjs --round <file>`, `--ci-fix <file>` or `--resolve <file>` | A session's own check of its report before it ends |

| Module | Role |
|---|---|
| `loop.mjs` | The driver and its CLI; every side effect (`gh`, `git`, sessions, install, clock) is injected so tests never touch the network |
| `loop-state.mjs` | `loop.json`: schema, atomic write, `findLoops`, liveness of the recorded pid |
| `round.mjs` | `round.json`, `ci-fix-r<n>.json`, `resolve-r<n>.json` and `measure.json` validation and reading |
| `decide.mjs`, `records.mjs` | Newest run record by `(date, n)`, finding matching by id between two records, the reached and stalled decisions |
| `stop.mjs` | The driver's stop rules after a round settles |
| `github.mjs` | PR-state classification and the repo slug |
| `preflight.mjs`, `request.mjs` | The refusals and the request grammar |

It imports only built-ins, its own siblings and eleven `skills/audit/` modules: `grade`, `dimensions`, `run-schema`, `report-name`, `cli`, `git`, `identity`,
`register`, `launch-record`, `reconcile-land` and `state`. The score formula lives in `grade.mjs` alone.

## Invariants

- **The dependency runs one way.** Nothing under `skills/audit/` imports from `skills/improve/`; `skills/audit/test/module-graph.test.mjs` holds it, and holds
  the import allowlist above.
- **`audits/` is never edited by hand.** Only `/audit` writes there, and a round commits what it wrote unedited; the board's read-only rule still holds.
  The driver enforces it: fix or CI-fix commits that change anything under `audits/` fail the loop before they are pushed.
- **No call hangs the driver.** Every `git` and `gh` call is killed after 5 minutes and counts as a failed call (retried once), the dependency install after 30
  minutes, a session after 90 (its whole process group, with SIGKILL 2 s after a SIGTERM it ignores); a check wait gives up after 45, and after 10 when the PR
  reports no check at all.
- **Red is never merged.** The driver merges only when every check on the PR, `tests-sync / check` included, is green, and it never turns on GitHub
  auto-merge (which would merge past a red non-required check). Preflight requires `allow_auto_merge` only as the repo's statement that unattended merges
  are fine.
- **A Critical is never fixed unattended.** A round records it `skipped: needs a person` and the loop ends `needs-human`. The session's word is not the
  only guard: `round.mjs` rejects a `round.json` whose Critical has any outcome but `skipped`, and the driver opens no fix PR while the run record has a
  graded Critical of the dimension that `round.json` does not list as `skipped` with `stop: needs-human` — the loop ends `failed` with nothing pushed.
- **Headless sessions never push, open a PR or merge.** They commit to two local branches and write one JSON file; the driver does every GitHub step.
- **A session never deletes true content** so that a finding disappears (the docs specialist's trim of prose that restates code is the exception), and
  never amends or rebases a commit (the driver pushes fast-forward only).
- **No run is ever started by the board alone.** The board spawns a session that types the command; the driver and the skill write the launch record's and
  `loop.json`'s fields, the board reads them. Nothing here is written into the audited repo's main checkout except the fast-forward of step 6.
- **No loop state is committed.** Its audits and fixes are already on the default branch, each with its PR; the board reads `$AM_HOME`.
- **A damaged state file refuses, it does not crash.** A reader that cannot parse `loop.json` returns one line, and writes are a temp file then `rename`.

<!-- docs-sync:
  sources:
    - skills/improve/
    - skills/improve-round/
  kind: subsystem
  verified: 84036a8bd295abe307e6c256df00614b002cceab
-->
