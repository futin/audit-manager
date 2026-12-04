---
name: improve
description: >-
  Start the /improve loop: raise one dimension's audit score by repeated audit-fix-PR-merge rounds that run unattended in a detached driver. Use for /improve <dim> [to <target>] [max <N>], "improve the tests grade", "get docs to A". Starts the loop and reports where its state and log are; it does not wait for it.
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
| "improve the tests grade", "get docs to A" | as above |

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads; the driver is `$CLAUDE_SKILL_DIR/loop.mjs`. Substitute the real
absolute path, and run every command with the repo to improve (`git rev-parse --show-toplevel` of the current directory) as `--repo`.

## Start

Run, passing the user's request tokens after `--repo` untouched (`tests`, `docs to B`, `security max 2`; map the sentence forms to the same tokens):

```
node $CLAUDE_SKILL_DIR/loop.mjs start --repo <repo> <request tokens…> [--launch <launchId>]
```

`loop.mjs start` parses the request, runs the preflight (dimension known, GitHub remote, `gh` authenticated, auto-merge allowed, no other loop running for the
repo, a run record on the default branch, the dimension applicable, the repo registered), then creates the loop directory and spawns the loop detached. Act on
its exit code:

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

`resume` continues from the recorded step and exits 1 when the loop is still running or already finished: relay that. `abandon` sets the outcome `stopped`;
after it, offer to run `start` again. Report the loop directory and log the same way as for a fresh start.

## Status

When the user asks how it is going ("how is the loop doing"), run, and relay its lines (one per loop: id, status, round, outcome):

```
node $CLAUDE_SKILL_DIR/loop.mjs status --repo <repo>
```

## Rules

- Never wait, poll or sleep for the loop; report and end the turn.
- Never push, open a PR, merge, or edit `audits/` yourself.
- Never start `loop.mjs run` directly: only `start` and `resume` do, because they record the loop first.
