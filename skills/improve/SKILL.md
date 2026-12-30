---
name: improve
description: >-
  Start the /improve loop: raise one dimension's audit score by repeated audit-fix-PR-merge rounds that run unattended in a detached driver. Use for /improve <dim> [to <target>] [max <N>] [read <pct>], "improve the tests grade", "get docs to A"; also /improve measure [deep] [serial] [full] [<dims>], an audit that ends in an audits-only PR. Starts the loop and reports where its state and log are; it does not wait for it.
---

# /improve — raise one dimension's grade, unattended

`/improve <dim>` starts `loop.mjs`, a driver that uses no model. Per round it audits the dimension, fixes the open findings, opens PRs, waits for CI and
merges, until the target is reached or a stop rule fires. This skill only starts it (or inspects it) and says where it lives. It never waits for the loop,
and never pushes, opens a PR or merges itself: the driver does every GitHub step.

## Invocation

| Typed | Meaning |
|---|---|
| `/improve tests` | Loop on `tests`, target 100, at most 3 fix rounds |
| `/improve docs to B` · `/improve docs to 85` | Target as a letter `A`–`E` (its band's lowest score from `BANDS`; `F` is 0, always reached, so rejected) or a score 1–100 |
| `/improve security max 2` | At most 2 fix rounds (allowed 1–5) |
| `/improve architecture read 70` | The firm read threshold, an integer 1–100 (default 80): a score whose read share is under it is provisional |
| "improve the tests grade", "get docs to A" | as above |

Loops (and Measures) on **disjoint dimensions** may run on one repo at the same time: start each by typing. Two that claim the same dimension refuse
(`<what> is running on this repo: one run per dimension (<dims>)`); relay that line. The driver reconciles each audits PR onto the moved default branch
before it merges it, and spends one resolve session on a fix PR whose code conflicts with another loop's.

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads; the driver is `$CLAUDE_SKILL_DIR/loop.mjs`. Substitute the real
absolute path, and run every command with the repo to improve (`git rev-parse --show-toplevel` of the current directory) as `--repo`.

## Start

Run, passing the user's request tokens after `--repo` untouched (`tests`, `docs to B`, `security max 2`; map the sentence forms to the same tokens):

```
node $CLAUDE_SKILL_DIR/loop.mjs start --repo <repo> <request tokens…> [--launch <launchId>]
```

`loop.mjs start` parses the request, runs the preflight (dimension known, GitHub remote, `gh` authenticated, auto-merge allowed, the repo has CI checks, no
other loop running for the repo, a run record on the default branch, the dimension applicable, the repo registered), then creates the loop directory and spawns
the loop detached. Act on its exit code:

| Exit | Meaning | You do |
|---|---|---|
| 0 | Loop started | Report the loop directory and the log path it printed, and that the loop runs detached: they can close this session. Say nothing is being waited on. |
| 1 | Refused (preflight or a bad request) | Relay its one-line message as printed; start nothing else. |
| 2 | Usage error: the command line itself was malformed (a missing `--repo`, an unknown flag) | Relay the `usage:` line it printed; start nothing else. Check the command you ran against the one above. |
| 3 | An unfinished loop with a dead pid for this repo and dimension | See below. |

## Under `--launch <id>`

When the command carries `--launch <launchId>` (the board's Run button types it; spec board-run §5.1, §7.5), pass `--launch <launchId>` through to
`loop.mjs start` unchanged, and **never ask**: `start` writes `refused` (with its line as the reason) or `started` (with the loop id) into the board's launch
record itself. Exit 3 (an unfinished loop) is then a refusal like exit 1: relay the `unfinished loop …` line as printed, do not offer Resume or Abandon, start
nothing. `start` also stops on a launch the board marked failed or dismissed ("the board marked this launch failed", "this launch was dismissed on the board");
relay that line. An id that names no launch record is ignored.

## An unfinished loop (exit 3)

`start` printed `unfinished loop <loopId> (round <n>, <at>): run "loop.mjs resume --loop <dir>" or "loop.mjs abandon --loop <dir>"` and started nothing.
Resume of a dead loop is asked interactively: use AskUserQuestion with two options, **Resume** (recommended) and **Abandon**, then run the chosen one with
`<dir>` taken from the message:

```
node $CLAUDE_SKILL_DIR/loop.mjs resume --loop <dir>
node $CLAUDE_SKILL_DIR/loop.mjs abandon --loop <dir>
```

`resume` continues from the recorded step and exits 1 when the loop is still running or already finished: relay that. `abandon` sets the outcome `stopped`.
Both first kill a session the dead driver left running. If a resumed loop is dead again at once, read the end of its log: `resume stopped: …` names a process
group the driver could not end, which the user has to look at. After `abandon`, offer to run `start` again. Report the loop directory and log the same way as
for a fresh start.

## Measure: `/improve measure [deep] [serial] [full] [<dims>] [--launch <launchId>]`

An audit that ends in an audits-only PR (spec board-run §5.1, §7.1): the words are `/audit`'s own (`deep`, `serial`, `full`, a comma-separated dimension list;
`full` without `deep` is refused). Unlike a loop, **you** run the audit, so it is the session the owner watches; the driver only lands the PR. Steps, in order:

1. **Desktop only:** the first turn ends with the short plan (the audit's words, the repo) and the session waits for the owner's go before step 2. A headless
   session goes straight on.
2. `node $CLAUDE_SKILL_DIR/loop.mjs measure-preflight --repo <repo> [--launch <launchId>] <the Measure words after `measure`>`. Exit 1 is a refusal (a bad word, a
   live run, no remote, no CI checks on the repo, an unknown or not-applicable dimension): relay its line, start nothing; under `--launch` it is already written
   into the launch record, and you never ask. On a pass it prints `launch <id>`: keep that id, the one you were given or, for a typed command, the one it made.
   It is `<launchId>` below. A launch the board marked failed or dismissed stops with its line.
3. `node $CLAUDE_SKILL_DIR/loop.mjs measure-id --repo <repo>` prints `loopId <id>` and `worktree <abs path>`; it writes nothing.
4. A fresh worktree at that path on `origin/<default>`: `git -C <repo> fetch origin <default>` then `git -C <repo> worktree add --detach <path> origin/<default>`.
   Install dependencies there as `/improve`'s round does (the lockfile's manager: `pnpm install --frozen-lockfile`, or `npm ci`; none without a lockfile).
5. **Tests fresh.** When the Measure words name `tests`, or name no dimension at all (no dimension words count as including `tests`), and the repo has
   `.tests-sync/plan.json`, first run in that worktree

       node "$CLAUDE_SKILL_DIR/../tests-sync/tools/tests-sync.mjs" measure --json <AM_HOME>/improve/<loopId>/coverage.json

   with Bash `timeout` 600000 (the file lives outside the repo; the measure stamps nothing). Wait for the command to exit; if the harness moves it to the
   background, wait for its completion notice, and check the exit code before reading the file. Exit 0 or 1 (a suite is red: the audit files it) → add
   `--tests-coverage <AM_HOME>/improve/<loopId>/coverage.json` to the `/audit` call below. Exit 2, still running at 600000 ms (kill it by its own pid), or
   a `git status --porcelain` that prints anything → run `/audit` without that flag and put one line in the audits PR body (step 7):
   `tests graded from the stamp: fresh measure <failed: reason>`. Without a plan, or with other dimensions only, there is no measure.

   Then, in that worktree, run `/audit <the Measure words> --trusted --trace <launchId>` (`--trace <launchId>` is `/audit`'s internal word: it beats the launch
   record instead of making a second one). Headless, pre-answer `/audit`'s monorepo workspace question as `improve-round` does: `all`, keep the root
   census; the trust question: yes; a checkout behind the remote: audit this commit anyway; resume a killed run, never a fresh one; no ledger
   seed; no backlog filing. Any other question: the answer that writes nothing outside `audits/`. `--trusted` goes on the freshness and
   census commands, as in `improve-round`'s table. If the audit writes no new run record, stop here and say why: `--trace` has already recorded the failure.
6. `git status --porcelain --untracked-files=all` must list paths under `audits/` only; then `git switch -C measure/<loopId>`, `git add audits/` and
   `git commit -m "docs: add the <day> audit report"`.
7. Write `<AM_HOME>/improve/<loopId>/measure.json` (`AM_HOME` defaults to `~/.audit-manager`): `{ "schema": 1, "run": "<the new run record's file name>",
   "dims": [<the dimensions that record measured>], "prs": { "audit": { "title": "docs: add the <day> audit report", "body": "<…>" } } }`, `<day>` being
   the record's date (`YYYY-MM-DD`). The body is `.github/pull_request_template.md` filled in (keep its `## What's new` and `## Verification` sections), or a
   short summary when the repo has none; add step 5's `tests graded from the stamp: …` line when the fresh measure failed. Step 8 validates the file and
   names it when it is wrong.
8. `node $CLAUDE_SKILL_DIR/loop.mjs measure --repo <repo> --loop-id <loopId> --launch <launchId> [<dims>]` writes `loop.json`, writes `loopId` into the
   launch record and spawns the driver detached. Report the loop directory and log it printed, and end the turn: never wait, push, open the PR or merge,
   the driver does all three (it squash-merges when the repo allows auto-merge, otherwise leaves the PR open for the owner). The driver reconciles the
   audits PR onto a moved default branch before merging it, so Measures started side by side (each on its own dimensions) land as one state.
   It creates the loop only once: when `<loopId>` already has a `loop.json` it exits 1 with one line (`is running (pid …)`, `is finished (<outcome>)`, the
   unfinished loop's `resume`/`abandon` commands, or the read error), writes nothing and spawns nothing. Relay that line and end the turn; never retry the
   step under a new loop id.

A Measure that ended `opened` leaves its PR to the owner. If that PR goes stale and is merged by hand, readers refold (correct scores, `changedSince` null).
To restore a stored state first, merge `origin/<default>` into the PR branch and run, from that checkout:

```
node "$CLAUDE_SKILL_DIR/../audit/reconcile-land.mjs" --repo . --record <its audits record> --default origin/<default> --landing HEAD^1
```

Use `--landing HEAD^1` after a finished merge commit, and `--landing HEAD` when the merge stopped on conflicts (no merge commit exists yet); then commit what
it staged.

## Status

When the user asks how it is going ("how is the loop doing"), run, and relay its lines (one per loop: id, status, round, outcome):

```
node $CLAUDE_SKILL_DIR/loop.mjs status --repo <repo>
```

Ended runs older than 30 days leave `AM_HOME` by themselves when a loop starts, except those that still have a worktree: a failed or stopped loop's worktree
stays until the user runs `node $CLAUDE_SKILL_DIR/loop.mjs prune [--days <N>] [--dry-run]`, which covers every repo and keeps any run whose worktree has
uncommitted changes, unless the repo was deleted or cloned again. It also removes, uncommitted changes included, the worktree of a Measure that stopped before
its loop started, once that is older than `<N>` days. Never run it unasked; offer `--dry-run` first. A younger one is removed by hand:
`docs/subsystems/improve-json.md`, "Retention", in the audit-manager repo.

## Rules

- Never wait, poll or sleep for the loop; report and end the turn.
- Never push, open a PR, merge, or edit `audits/` yourself.
- Never start `loop.mjs run` directly: only `start` and `resume` do, because they record the loop first.
