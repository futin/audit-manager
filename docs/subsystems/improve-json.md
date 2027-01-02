# improve state files — schema 1

`/improve` keeps its JSON files per loop in its state directory, `$AM_HOME/improve/<loopId>/` (`AM_HOME` resolved as `registryFile` in
`skills/audit/register.mjs` resolves the registry, default `~/.audit-manager`): `loop.json`, the driver's live state, one `round-<n>.json` per round, the
headless session's report, a `ci-fix-r<n>.json` for each CI-fix session, a `resolve-r<n>.json` for each resolve session and, for a Measure, one `measure.json`.
Nothing here is committed to the audited repo; the board reads `$AM_HOME`.
`skills/improve/loop-state.mjs` reads and writes `loop.json` (`validateLoop`, `readLoop`, `writeLoop`); `skills/improve/round.mjs` validates and reads
`round.json` (`validateRound`, `readRound`) and, when a fix PR's check went red, the CI-fix session's `ci-fix-r<n>.json` (`validateCiFix`, `readCiFix`); its
CLI, `node round.mjs --round <file>`, `--ci-fix <file>` or `--resolve <file>` (`validateResolve`, `readResolve`), is the sessions' own check before they end
(prints `ok`, or the first problem and exits 1). All of
them refuse any `schema` other than 1, and a reader that cannot parse a file returns a one-line `{ error }` instead of throwing. The fields marked *checked* are
the ones the validator rejects on; every other field is read by its consumer with a default.

A field a consumer needs and this page lacks is added here first, then to the code — never improvised in one place.

## loop.json

Rewritten atomically (a temp file in the same directory, then `rename`) at every phase change, so a driver killed mid-write leaves the previous file whole.
Both `start` and `measure` create `loop.json` exclusively (`createLoop`: the temp file is hard-linked, which fails if one exists), so neither ever overwrites
a loop. A repeated `loop.mjs measure` for the same loop id changes nothing, starts no second driver and exits saying what the existing loop is doing. A
`start` whose id is taken refuses the same way when the loop there is the same clone's; when it is another clone's (or its `loop.json` is unreadable) it
tries the same id with `-2`, then `-3`, up to `-9`, and refuses once all are taken.
A loop is *running* while it has no `outcome` and its recorded `pid` is alive (signal 0; a pid the OS refuses to signal still exists) and is still the driver: the OS reuses pids, so the process must be the one the file recorded. Where both have a start id (Linux), `pidStartId` must equal the process's, and the start dates are not compared: a clock step moves the date `ps` prints for a running process, never its id. Elsewhere (macOS) the process's start time must equal `pidStart`. An older driver's file with a `pidStart` and no `pidStartId` also counts on Linux when the process started before the file's `beat` (else its `startedAt`), because a reused pid starts later. When `ps` cannot be run, the signal alone decides. A file without `pidStart` (an older driver's) needs a `beat`, else a `startedAt`, at most 5 minutes old instead. A loop whose pid now belongs to another process is dead: `resume` and `abandon` work on it and nothing signals that process. `abandon` on a running loop sends that pid SIGTERM; the driver ends the loop `stopped` with the reason "abandoned while running", or, if the pid is still alive after 30 s, `abandon` writes that outcome itself.
A session that outlived its driver (`step.sessionPid`) is killed before anything else happens: by a resumed driver before it touches the worktree, and by an
`abandon` that writes the outcome itself, whose `reason` then ends `; orphaned session <pid> killed`. When that group is alive but `ps` cannot say whose it is,
or it survives SIGKILL, the resumed driver stops before it saves anything (the line is in `logs/driver.log`, the loop stays dead and keeps `step.sessionPid`),
and an `abandon` still ends the loop, its `reason` naming the group that may still be running.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version; a reader refuses any other. |
| `loopId` | string | *checked.* `<YYYYMMDDTHHMMSS>-<dim>-<7-char start commit>[-<n>]`, UTC (`measure` in place of `<dim>` for a Measure); `-<n>` (2–9) is added only when another clone already took the plain id in that second. Also the state directory's name and the round branches' prefix `improve/<loopId>/`. |
| `kind` | string | *checked* when present: `improve` (the default when absent) or `measure`. A `measure` loop has `dims` and no `dimension` or `target`. |
| `dims` | string[] | *checked, Measure only:* a non-empty list of the dimensions the audit record measured. |
| `repo` | string | The main checkout's absolute path, the registry identity. |
| `dimension` | string | *checked, Improve only.* The one dimension the loop improves. |
| `target.score` | integer | *checked, Improve only.* The score the loop stops at, 1–100 (default 100). |
| `target.readPct` | integer | *checked* when present, Improve only: the firm read threshold 1–100 (`read <pct>`, default 80); absent (older loops) reads as 80. |
| `target.grade`, `target.source` | string | *Improve only.* The target score's letter grade (always set, whether the target was typed as a letter, typed as a score or left to its default), and `typed` or `default`. |
| `maxRounds` | integer | *Improve only.* Fix rounds allowed, 1–5 (default 3); a Measure loop has none. |
| `status` | string | *checked.* `round`, `merging`, `measuring` or `done`. |
| `step` | `{ round, at, base, prs, ciFix, ciBase, final, pending, session, sessionPid, auditSession, waitUntil, merging, run, reconciles, updates, checked, resolved, repair, opening }` | While running: the round and where the driver is, `at` one of `session`, `pr-audit`, `pr-fix`, `ci-fix`, `resolve`. What a resume needs: `base` the commit the round's worktree was cut from, `prs` `{ audit, fix }` the PRs opened so far (each null or `{ number, url }`), `ciFix` true once the fix PR's one CI-fix session is spent, `ciBase` the fix branch's commit when the CI-fix session started, kept until its push so a resumed CI fix measures its commits (the `audits/` guard, "made no commit") from it, and for the final audit-only session `final` true with `pending` the outcome it may replace (`budget` or `needs-human`). `session`, `sessionPid`, `auditSession`, `waitUntil`, `run`, `reconciles`, `updates`, `checked`, `resolved`, `repair` and `opening` are the next rows; `merging` is true once the PR is green and the driver is merging it (a Measure's merge step). Ending a loop deletes `step` and keeps the PRs recorded in it in `lastStep`; one that was being opened is only named by its branch in `reason` (`step.opening`). |
| `step.session` | string | *checked* as a string when present. The id of the headless session the driver is waiting on, read from `claude -p`'s stream-json `init` event and cleared between sessions. |
| `step.sessionPid` | integer | *checked* as an integer above 1 when present. The process group of that session, saved when it is spawned and cleared with `step.session`. Its leader is `skills/improve/session-guard.mjs`, which runs `claude` and kills the group when the driver is gone or a minute past the session limit. A `resume` or `abandon` that finds the driver dead kills a group still alive under this id, provided a process in it carries the session's name (`improve <loopId> r<n>`), so a reused pid is left alone. |
| `step.auditSession` | string | *checked* as a string when present. The id of the round's own audit session (the `/improve-round` session of `session` step), saved when that session reports its id and kept after it ends, so a resumed driver still has it. Never set by a CI-fix or resolve session and never overwritten by one; a resumed round that spawns a new round session replaces it (that session audits again), unless the killed session had already committed its record: then the new one is told to resume that audit, runs none, and the id stays. One that resumes after the session keeps it. The driver reads it to fill `session_id` of the round's evidence link (`round-<loopId>-<n>` package: loop id, round, evidence UUID of the round's audit record, `reused`, `final`, `session_id`). A round whose `round-<n>.json` says `reused` ran no audit: the driver clears it, and that round's link takes the producing audit's session from the earlier `rounds[]` entry instead (null when the record predates the loop). The run's own `parent_session` is not captured yet, so a resumed audit's link names the session that produced the record. Absent when the session reported no id. |
| `step.run` | string | The file name of the round's (or Measure's) run record in `audits/` after reconcile moved it to the next free `<date>-audit-N` because another run took its name. Every read of that record (the score, the `rounds[]` entry, a resume, the next round's previous record) uses it in place of the name in `round-<n>.json`. |
| `step.reconciles` | integer | Reconcile passes the PR in flight has had; at 5 the loop ends `failed` because the default branch keeps moving. |
| `step.updates` | integer | Times the driver merged the default branch into the PR in flight because GitHub reported it behind, counted before each merge and cleared once the PR merges; the loop ends `failed` instead of starting a sixth, because the default branch keeps moving. |
| `step.checked` | boolean | True once the post-merge check of the default branch's tip ran after an audits PR merged (and, when it was stale, its repair PR landed). A driver killed between the merge and the check runs it on resume. |
| `step.resolved` | boolean | True once the fix PR's one resolve session is spent; a second conflict on the same PR ends the loop `failed`. |
| `step.repair` | object | The post-merge repair PR's own step, `{ prs: { audit, fix } }` plus the `reconciles` (and `run`, when a reconcile moves the record) its landing writes. Set once the repair's reconcile commit exists on `improve/<loopId>/r<n>-reconcile` (`measure/<loopId>-reconcile` for a Measure); a resume that finds it ships that committed branch (looking its PR up when `prs.audit` is not yet recorded) instead of checking and reconciling again. The local branch is deleted once the repair PR has merged. A round ends only after its repair PR merged, and the next round's `step` replaces this one: the merged repair PR is then nowhere in the file, neither in `rounds` nor in `lastStep`. |
| `step.opening` | string | The branch whose PR the driver is opening, saved just before `gh pr create` (or the look-up before it) and dropped in the write that saves the PR in `prs`; in `step.repair` for the repair PR. While it is there GitHub may have a PR that this file has no number for. A `resume` looks that PR up by its branch. A loop that ends instead gets `; a PR from branch <branch> may have been opened without its number being saved: look for it on GitHub` at the end of its `reason`. A file an older driver wrote has none. |
| `step.waitUntil` | string | Only while the driver waits out the account's usage limit (a session stopped by it before writing its report): the ISO time it will replay the step, the limit's reset plus two minutes. Cleared when the wait ends, and by a driver that resumes the loop. |
| `lastStep` | object | Only on an ended loop whose step had a PR: `{ prs: { audit, fix } }` as `step.prs` had them, plus `repair: { prs }` when the step had a `repair`. A PR that landed can be here and in `rounds`. A PR that was still being opened is not here (`step.opening`). For readers: the board links the PRs of an ended loop from it, and neither `resume` nor the driver reads it. A repair PR is linked only while it has no `pulled`, so not once it merged. A file an older driver ended has no `lastStep`: when only its `reason` names a PR number, the board shows that text and links no PR from it. |
| `rounds` | array | *checked:* an array (empty before the first round ends). One entry per round, below. |
| `outcome` | string | Once done: `reached`, `provisional` (the target met on a read share under the loop's `target.readPct`), `needs-human`, `budget`, `stalled`, `failed` or `stopped`; a Measure ends `merged` (its audits PR squash-merged), `opened` (the PR left open because the repo does not allow auto-merge), `failed` or `stopped`. |
| `reason` | string | One line explaining `outcome`; a failed or stopped loop names its kept worktree here (how it goes: [Retention](#retention)), and the branch of a PR it may have opened without saving its number (`step.opening`). A usage limit the driver did not wait out reads `<where>: usage limit reached (<type>, resets <ISO time>): <the session's own message>`. |
| `conflicts` | string[] | Only when a PR ended conflicted: the conflicting files. |
| `pid` | integer | The driver's process id. |
| `pidStart` | string | *checked* as a string when present. When that process started, as `ps -o lstart` prints it (UTC), written with every new `pid`: what tells the driver from a later process with its number where there is no `pidStartId`. Absent when `ps` could not say, and from files an older driver wrote. |
| `pidStartId` | string | *checked* as a string when present. `linux:<boot id>:<start ticks>` of that process, from `/proc`, written with `pidStart`: the same identity, unmoved by a clock step. Absent on macOS, when `/proc` could not say, and from files an older driver wrote. |
| `beat` | ISO timestamp | *checked* as a string when present. Rewritten with every state write and at least every 60 s while the driver runs, including while it waits on a session or a check. The board calls a loop lost when it is older than 5 minutes; a file without one is aged from `startedAt`. |
| `stopCommand` | string | *checked* as a string when present. `node <absolute path of loop.mjs> abandon --loop <absolute loop dir>`, written at start in the host's paths, each shell-quoted when it needs it, so it runs as typed in any terminal; the board's Session hover shows it. |
| `launch` | string | The launch record's id (`$AM_HOME/launches/<id>.json`), when the run was started with `--launch`. |
| `allowAutoMerge` | boolean | Whether the repo allowed auto-merge when the preflight read it; a Measure with it off ends `opened`. |
| `startedAt`, `endedAt` | ISO timestamp | `endedAt` once done. |

A `rounds[]` entry is `{ n, run, score, grade, resolved, stillOpen, new, addressed, disputed, skipped, prs, session }` plus the optional `evidenceId` and `auditSession`: the round's audit record file name, its score and
grade for the dimension, the counts resolved against the previous record and open now, the session's finding outcomes, and the round's audits and fix
PRs, not its repair PR (`prs` `{ audit, fix }`, each null or `{ number, url, pulled }`; `pulled` is set once the PR is merged: true when the driver fast-forwarded the registered checkout's default branch, false when it left the checkout alone) and `session`, the id of the round's last session, which an ended box's Session button opens. The final audit-only session is one more entry, `n` the last fix round + 1 with `final: true`, its
fix fields `0` and `prs` holding only the audits PR. The loop's final score is the last entry's `score`.
`evidenceId` is the evidence UUID the audit record carries (absent for a record without one) and `auditSession` the id of this round's own audit session, when it ran one and the session reported its id; a round that reused a record has no `auditSession`. A later round that reuses that record links to this `auditSession`, the session that made it, and to null when the record predates the loop.

A Measure loop has one `rounds[]` entry, pushed once its audits PR has merged or been left open: `{ n: 1, run, dims, prs, session }`, with `run` the
audit record's file name, `dims` the loop's own `dims`, `prs` `{ audit }` alone, and `session` as above. `run` is `step.run` when the audits PR was
reconciled onto a moved default branch, else the name in `measure.json`. When `measure.json` names none, reconcile takes the one report the branch adds, and
`run` is absent only if nothing was reconciled. The entry has no score, grade or finding counts.

```json
{
  "schema": 1,
  "loopId": "20261204T090507-docs-1ddbded",
  "repo": "/Users/me/code/app",
  "dimension": "docs",
  "target": { "score": 100, "grade": "A", "source": "default", "readPct": 80 },
  "maxRounds": 3,
  "status": "round",
  "step": { "round": 1, "at": "session" },
  "rounds": [],
  "pid": 4242,
  "startedAt": "2026-12-04T09:05:07.000Z"
}
```

## round.json

Written by the round session as its last act, to `round-<n>.json`. A session that exits without a valid one fails the loop. The driver also holds it
against the run record and the branches before it pushes anything, and each of these fails the loop with nothing pushed: `stop: reached` while the
record's score for the dimension is below the target or its coverage-ledger read share is under `target.readPct` (or absent); `stop: provisional` while the
score is below the target or the read share is at or above `target.readPct`; a round with fix commits while the record has a graded Critical of the dimension that `findings`
does not list as `skipped` with `stop: needs-human`; fix commits that change anything under `audits/`.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version. |
| `round` | integer | *checked.* The round number, 1 or more. |
| `run` | string | *checked.* File name of the audit's run record in `audits/` (reused or newly made). |
| `reused` | boolean | *checked.* True when the round reused a record already on `main` and so has no audits branch. |
| `stop` | string \| null | *checked.* `reached`, `provisional` or `stalled` (decided at step 2, before any fix), `needs-human`, or null. The driver never overrides a `stop`; a `reached` or `provisional` the record's score and read share do not bear out fails the loop. |
| `findings` | array | *checked:* an array, empty when the session stopped at step 2. Each entry is `{ id, severity, outcome, note }`. |
| `findings[].id` | string | *checked.* The finding's id in the run record. |
| `findings[].severity` | string | *checked.* `Critical`, `Important` or `Minor`. A Critical is never fixed: its `outcome` is `skipped`, and a round that lists one has `stop: needs-human`. |
| `findings[].outcome` | string | *checked.* `addressed`, `disputed` or `skipped`. A non-empty list with no `addressed` entry has `stop: needs-human`; `reached` has no `addressed` entry, nor has `provisional`. |
| `findings[].note` | string | How it was fixed, why it is not a defect, or why it was skipped. |
| `choices` | string[] | *checked:* an array of strings. Lines for a reader, never parsed: the fix-choice log (one line per finding that had two reasonable fixes and which was taken), plus the lines the session's steps 2 and 4 add — decide's `failed` reason, `checks: the repo names no check command`, `docs-sync: <failure>`. |
| `checks` | object \| null | *checked.* Null when the round committed no fix (an audit-only round, a round that stopped at step 2, or one whose fixes changed nothing), else `{ command, result, tail }`. A `fail` ends the loop `failed` before any PR is opened. |
| `checks.command` | string | *checked.* The repo checks' command. |
| `checks.result` | string | *checked.* `pass` or `fail`. |
| `checks.tail` | string | *checked.* The end of a failing run's output; empty on a pass. |
| `prs` | object | *checked.* `{ audit, fix }`, each null (no audits branch; no fix commits) or `{ title, body }`; bodies follow the repo's PR template. |
| `prs.audit` | object \| null | *checked.* Null or `{ title, body }` with both strings. |
| `prs.fix` | object \| null | *checked.* Null or `{ title, body }` with both strings. |

```json
{
  "schema": 1,
  "round": 1,
  "run": "2026-12-04-audit-4.json",
  "reused": false,
  "stop": null,
  "findings": [
    { "id": "F-20261204T080000-abc1234-1", "severity": "Minor", "outcome": "addressed", "note": "reworded the stale paragraph" }
  ],
  "choices": ["F-20261204T080000-abc1234-1: reworded the doc instead of adding the test it promised"],
  "checks": { "command": "pnpm test", "result": "pass", "tail": "" },
  "prs": {
    "audit": { "title": "chore(audit): docs audit, round 1", "body": "## What's new\n\nn/a\n\n## Verification\n\nAudit run." },
    "fix": { "title": "fix(docs): round 1 findings", "body": "## What's new\n\nDocs match the code.\n\n## Verification\n\n`pnpm test` passes." }
  }
}
```

## measure.json

Written by a Measure session (`/improve measure`) after its audit, to `measure.json` in the loop directory, before it runs `loop.mjs measure`. That
command checks it first (`validateMeasure`, `readMeasure`): a missing or invalid file, or no `dims` in either the command or the file, is one stderr line and
exit 1, with no `loop.json` written and no driver started. The driver's Measure path reads the file again, and one that went missing or invalid since then
ends the loop `failed` with nothing pushed.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version. |
| `run` | string | *checked* when present: file name of the audit's run record in `audits/`. |
| `dims` | string[] | *checked* when present: the dimensions the record measured, non-empty; `loop.json`'s `dims` comes from it when the command named none. |
| `prs.audit` | object | *checked.* `{ title, body }` with both strings, never null; the title is `docs: add the <day> audit report`, the body follows the repo's PR template. |

```json
{
  "schema": 1,
  "run": "2026-12-04-audit-5.json",
  "dims": ["tests", "docs"],
  "prs": { "audit": { "title": "docs: add the 2026-12-04 audit report", "body": "## What's new\n\nn/a\n\n## Verification\n\nAudit run." } }
}
```

## ci-fix-r<n>.json

Written by the CI-fix session as its last act, to `ci-fix-r<n>.json` in the same directory, after it committed its fix on the round's fix branch. The driver
pushes only when the file is valid and `checks.result` is `pass`; a missing or invalid file, or a `fail`, ends the loop `failed` with nothing pushed. A
session that found nothing in the repo to fix commits nothing: with no new commit on the branch the driver ends the loop `failed`, `note` as the reason. A
CI-fix commit that changes anything under `audits/` also ends it `failed` with nothing pushed.

The session starts only once every GitHub Actions run with a red check has finished, because GitHub gives no log before that; `step.at` is already `ci-fix`
during that wait. A run still going after 45 minutes ends the loop `failed`: `<where>: run <id> still going after 45 min; PR left open`. The 45 minutes count
only the time the machine was awake.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version. |
| `round` | integer | *checked.* The round whose fix PR went red, 1 or more. |
| `checks` | object | *checked.* `{ command, result, tail }`, never null: the session always runs the repo's checks after its fix. |
| `checks.command` | string | *checked.* The repo checks' command. |
| `checks.result` | string | *checked.* `pass` or `fail`. |
| `checks.tail` | string | *checked.* The end of a failing run's output; empty on a pass. |
| `note` | string | *checked.* What the failing check's log showed and what was changed, or why nothing in the repo could fix it. |

```json
{
  "schema": 1,
  "round": 2,
  "checks": { "command": "pnpm test", "result": "pass", "tail": "" },
  "note": "ci / lint flagged an unused import in server/app.ts; removed it"
}
```

## resolve-r<n>.json

Written by the resolve session as its last act, to `resolve-r<n>.json` in the same directory, after it finished the merge of the default branch into the round's
fix branch. The session runs when that merge conflicts, or GitHub reports the fix PR conflicted, because another loop's fixes touched the same code; each fix
PR gets one. The driver pushes only when the file is valid, `checks.result` is `pass`, the merge is complete and nothing under `audits/` changed; it then waits
for checks as usual (a red check may still get the CI-fix session). The fields are those of `ci-fix-r<n>.json`; `note` says how the conflicts were resolved.

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version. |
| `round` | integer | *checked.* The round whose fix PR conflicted, 1 or more; the driver also fails the loop when it is not the round it asked about. |
| `checks` | object | *checked.* `{ command, result, tail }`, never null: the session always runs the repo's checks after resolving. |
| `checks.command` | string | *checked.* The repo checks' command. |
| `checks.result` | string | *checked.* `pass` or `fail`. |
| `checks.tail` | string | *checked.* The end of a failing run's output; empty on a pass. |
| `note` | string | *checked.* Which files conflicted and how each was resolved. |

```json
{
  "schema": 1,
  "round": 2,
  "checks": { "command": "pnpm test", "result": "pass", "tail": "" },
  "note": "server/app.ts: kept both loops' new imports; the docs loop's change to the same function was folded into the tests loop's version"
}
```

## Retention

`skills/improve/prune.mjs` removes ended runs from `AM_HOME`. A run is what the board draws as one: a launch record (`launches/<id>.json` and its `.lock`) with
the loop directory it pairs with, or a loop no record names. Both go together. A run is removed when all of these hold:

- it is not live, and its loop, if it has one, has an `outcome` (an unfinished loop can still be resumed, so `resume` or `abandon` it first);
- its last activity, the latest of the record's `updatedAt`, `startedAt`, `beat` and the loop's `endedAt`, `beat`, `startedAt`, is more than 30 days ago;
- it cannot be the winner of a box a kept run of the same repo also claims. The board gives each box to its newest run, dismissed or not, so removing that run
  would bring back a box the user had moved past. The board and the prune read a run's boxes by one rule, `boxClaim` in `skills/audit/launch-record.mjs`: its
  dimension (an Improve), its `dims` (a Measure) and, for every run, the repo box. A Measure whose dims are unknown claims every dimension that applies to the
  repo, which the prune cannot tell, so a dimension keeps the newest run that names it and every newer Measure of unknown dims. The board gives the repo box to
  the newest run when that is a typed audit and otherwise to the newest summary Measure (launched for the whole repo, of unknown dims, or naming several) that
  still wins a dimension, so the newest run stays, and each summary that may win one down to the first that certainly does. A run kept this way keeps the
  possible winners of its own boxes too; every other run goes.

A launch record or `loop.json` that cannot be read, or of another schema, is never touched, nor is a loop directory without a `loop.json`, with one exception. A
Measure makes its worktree (`wt-r1`) before its audit and its `loop.json` after it, so one that stopped in between leaves a directory that holds a worktree and
no `loop.json`. It is no run and no loop can resume it. The prune by hand removes it once nothing directly in it was written for `--days` days, whatever its worktree holds
(`git worktree remove --force`); a younger one may be a Measure still running and stays.

It runs in two ways:

- **Automatically**, when `loop.mjs start` or `loop.mjs measure` starts a loop. A run that still has a worktree (`wt-r*` in its loop directory) is kept, and
  one `prune: <id>: kept worktree: …` line on stderr names the first such run older than 30 days and counts the others. A failure prints one `prune: <message>`
  line on stderr and the loop starts anyway. A directory with a worktree and no `loop.json` is never removed here; once it is older than 30 days, one more line
  names it.
- **By hand**, `node skills/improve/loop.mjs prune [--days <N>] [--dry-run]`, over every repo. `--days` (1–3650, default 30) moves the window for that run.
  Worktrees go too, through `git worktree remove` without `--force`: one with modified or untracked files keeps its run, and the line says so. When the repo
  itself no longer exists, or the repo at that path no longer knows the worktree because it was deleted and cloned again, the worktree directory is deleted
  directly, uncommitted changes included: git can no longer say whether there are any. Each kept directory with a worktree and no readable `loop.json` gets a
  line with the command that removes it.

To remove one failed or stopped loop's worktree sooner, take its path from `reason` and run `git -C <repo> worktree remove <loop dir>/wt-r<n>` (add `--force`
to give up uncommitted changes), then delete the loop directory. The loop's local `improve/<loopId>/…` or `measure/<loopId>` branches stay in the repo
either way. When git answers `is not a working tree`, the repo was cloned again and those branches went with the old one: delete the loop directory only.

## Failure reasons of parallel runs

Each ends the loop `failed` with the PR left open (`<where>` is the round-and-PR prefix every `reason` starts with). Reconcile's own stderr line follows
`reconcile refused:`; any other non-zero exit reads `reconcile failed (exit <n>): <line>`.

- `<where>: reconcile refused: scope differs (<default scope> vs <landing scope>); PR left open`
- `<where>: reconcile refused: duplicate run id <id>; PR left open`
- `<where>: merging origin/<default> into <branch> conflicts outside audits/ (<files>); PR left open` (an audits branch holds only `audits/` files)
- `<where>: the default branch keeps moving (5 reconcile passes); PR left open`
- `<where>: the default branch keeps moving (5 branch updates); PR left open` (a PR still behind after them)
- `<where>: the audits branch changes files outside audits/ (<files>); nothing pushed, PR left open`
- `<where>: still conflicted after the resolve session (<files>); PR left open` (the second conflict on a fix PR)
- `<where>: no valid resolve-r<n>.json (<error>); nothing pushed, PR left open`
- `<where>: resolve-r<n>.json names round <m>; nothing pushed, PR left open`
- `<where>: the resolve session reports fail (<command>): <last line>; nothing pushed, PR left open`
- `<where>: the resolve session left the merge unfinished; nothing pushed, PR left open`
- `<where>: the resolve session changed audits/ (<files>); nothing pushed, PR left open`

The `no valid resolve-r<n>.json` reason goes on after `PR left open` with how the session ended: `; the session ended with an error: <text>`, or
`; the session's last line: <line>` (its first 300 characters), or nothing when the session left no text. The driver adds the same ending when a round or
CI-fix session leaves no valid report. A session stopped by the account's usage limit gets none of these: see `step.waitUntil` and `reason` above.

The post-merge repair (the driver's last-window check, `repairLastWindow` in `skills/improve/loop-steps.mjs`) fails differently, because its PR is already merged:

- `<where>: reconcile refused: <line>; the PR is already merged, nothing repaired` (reconcile-land exit 1, or the ledgers' scope differs)
- `<where>: reconcile failed (exit <n>): <line>; the PR is already merged, nothing repaired` (reconcile-land exit 2)
- `<where>: audits/coverage.json at <ref> is not JSON; the PR is already merged, nothing repaired`

<!-- docs-sync:
  sources:
    - skills/improve/loop-state.mjs
    - skills/improve/round.mjs
    - skills/improve/loop.mjs
    - skills/improve/loop-context.mjs
    - skills/improve/loop-steps.mjs
    - skills/improve/loop-round.mjs
    - skills/improve/loop-cli.mjs
  kind: subsystem
  verified: 117a3ee60fa68d65bc2a86bdd4c73a088e4b945f
-->
