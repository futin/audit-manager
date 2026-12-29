---
name: improve-round
description: >-
  One round of an /improve loop, run headless and unattended: audit one dimension, decide whether the target is reached or the loop stalled, fix the open findings on local branches, and write round.json; or, in ci-fix mode, fix a red check on the round's fix branch; or, in resolve mode, finish a conflicted merge of the default branch into the fix branch. Dispatched by `/improve`'s driver (loop.mjs) with a fixed prompt, not typed by a person.
---

# /improve-round — one round of the improve loop

`/improve <dim>` starts a driver, `loop.mjs`, that uses no model. For each round it makes a fresh worktree of the repo's default branch and starts one
headless session with this skill: you. You do the round's judgment work — audit, decide, fix — and leave it on local branches plus one JSON file. The driver
then pushes, opens the PRs, waits for CI, merges, and measures. Nobody reads this session's chat; the JSON file is your only output, and a session that ends
without a valid one fails the loop.

## Rules for the whole session

- **Unattended.** Ask nothing (no AskUserQuestion, no "shall I"). Where a skill you run would ask, answer it as this skill says (step 1's table for
  `/audit`, the specialist for its skill); never take a skill's own default, which assumes a person is there.
- **Never push, never open a PR, never merge**, and never call `gh` or anything else that writes to a remote. The only git writes are commits on the two
  local branches named below. The driver does every GitHub step.
- **Never edit, add or delete anything under `audits/`.** Only `/audit` writes there, and what it writes is committed unedited.
- **Never delete true content** — a doc, a section, a test, working code — so that a finding, or the lines it is counted against, disappears. Make the claim
  true instead. The one exception is the docs specialist's trim under docs-sync `references/trim.md`: it deletes only doc prose that restates code, never a
  contract, decision or operational fact, so it hides no finding (the content stays in the code).
- **Never write `.tests-sync/snapshot.json`** — not in a measure, not in step 4, not in CI-fix mode. A round measures into `<loopDir>`, never stamps.
- **Never amend or rebase a commit.** Every commit is a new one: a stamp records a commit, and the driver pushes fast-forward only.
- **Nothing left running.** Start no background shell command (`run_in_background`, `&`, `nohup`), and never end your turn while a command or an agent —
  `/audit`'s auditors included — is still running: a headless session ends with its turn, and whatever it started dies with it.
- **The JSON file is written last** (step 5, or the CI-fix or resolve mode's last step), then validated. When a step below says *end without round.json*,
  write no file and end with one line saying why: the driver reads a missing file as `failed`.

## Invocation

The driver sends one of three prompts:

```
/improve-round <dim> round <n> of <N> target <score> read <pct> loop <loopDir> [prev <runFile>] [final] [resume-audit <runFile>]
/improve-round <dim> ci-fix round <n> loop <loopDir> log <logFile>
/improve-round <dim> resolve round <n> loop <loopDir>
```

| Token | Meaning |
|---|---|
| `<dim>` | The one dimension this loop improves (`docs`, `tests`, `security`, …). Only its findings are yours. |
| `round <n> of <N>` | This round's number and the loop's fix-round budget. |
| `target <score>` | The score (1–100) that ends the loop `reached`. |
| `read <pct>` | The firm read-share threshold, in whole percent (default 80 when absent): a score met on a coverage-ledger read share under it is provisional, so the loop ends `provisional`, not `reached`. |
| `loop <loopDir>` | The loop's state directory (absolute). Its basename is the `<loopId>`. |
| `prev <runFile>` | The previous round's run-record file name, for step 2's stalled check. Absent in round 1. |
| `final` | The audit-only session after the last fix round: run steps 0, 1, 2 and 5 only — no fix, no stamp, no fix branch. |
| `resume-audit <runFile>` | A killed round resumed: its audit is already committed on its audits branch as `audits/<runFile>`. Skip step 1. |
| `ci-fix … log <logFile>` | A different job: see [CI-fix mode](#ci-fix-mode). Do none of steps 0–5. |
| `resolve round <n> loop <loopDir>` | A different job: see [Resolve mode](#resolve-mode). Do none of steps 0–5. |

The round's two local branches are `improve/<loopId>/r<n>-audit` (step 1's audit files) and `improve/<loopId>/r<n>-fix` (step 3's fixes). The round's report
is `<loopDir>/round-<n>.json`.

`$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the skill loads — substitute the real absolute path. The scripts live beside it:
`$CLAUDE_SKILL_DIR/../improve/decide.mjs`, `$CLAUDE_SKILL_DIR/../improve/round.mjs`, `$CLAUDE_SKILL_DIR/../improve/references/specialists.md`.

Shell state does not carry over between commands: write every value you note below (the worktree path, the base commit) literally into later commands.

## 0. Start

1. The worktree is `git rev-parse --show-toplevel`, called `<worktree>` below; run every command from it. Its dependencies are already installed.
2. `git status --porcelain` must print nothing. If it prints anything, end without round.json: the driver hands over a clean tree.
3. The **base commit**, called `<base>` below:
   - normally `git rev-parse HEAD` — the driver started you detached at the newest default-branch commit;
   - with `resume-audit <runFile>`: `git switch improve/<loopId>/r<n>-audit`, check that `audits/<runFile>` exists (if not, end without round.json), and
     take `git rev-parse HEAD~1`, the commit that branch was cut from.
4. Write the session clock, in every session (a resumed one too), overwriting: `date -u +%s > <loopDir>/session-r<n>.start`.
   The fix step's time budget counts from it.
5. Read the repo's `CLAUDE.md` (or `AGENTS.md`) for two things: the command that runs its checks, and any file it says changes only with a spec.

## 1. Audit

Skipped with `resume-audit`: that round's audit is the committed one (`run` = `<runFile>`, `reused` false, the audits branch exists). The coverage measure for a
resumed round moves to step 3.

**Tests with a plan.** When `<dim>` is `tests` and the repo has `.tests-sync/plan.json`, the `--reusable` check below is skipped (a reused record carries a
stale or unmeasured coverage section) and the audit gets fresh numbers instead. Ensure `<loopDir>/coverage-r<n>.json` is a measure of `<base>`: when the
file is absent, or does not parse to `{ schema: 1, commit, suites, files }` with `commit` equal to `<base>`, run

    node "$CLAUDE_SKILL_DIR/../tests-sync/tools/tests-sync.mjs" measure --json <loopDir>/coverage-r<n>.json

with Bash `timeout` 600000. Wait for the command to exit; if the harness moves it to the background, wait for its completion notice, and check the exit
code before reading the file. Then:

- exit 1 (a suite is red) → go on: the audit files it as *suites failed*;
- exit 2 → end without round.json, naming the last line of stderr;
- still running at 600000 ms → kill it by its own pid and end without round.json, naming `tests-sync measure took over 10 min`;
- `git status --porcelain` prints anything after it → end without round.json, naming those paths (a measure writes nothing in the repo).

Then run the audit with the coverage file: `/audit deep tests --no-trace --tests-coverage <loopDir>/coverage-r<n>.json`, answering its questions by the table
below, then go on to the *Then* steps below the table: only `audits/` changed, the `switch -C …-audit` branch, the commit. When the record's census reports
`coverage file unusable`, end without round.json. Without `.tests-sync/plan.json` (and for every other `<dim>`) the
reuse check and the audit below are unchanged.

Otherwise first ask whether the newest record already on the default branch can be reused:

    node "$CLAUDE_SKILL_DIR/../improve/decide.mjs" --repo <worktree> --dim <dim> --reusable

It prints `{"run": <file name>}` or `{"run": null}`. A file name means that record is a deep run that measured `<dim>` and nothing outside `audits/` has
changed since its commit: reuse it (`reused` true, no audits branch, no audits PR) and go to step 2. If the script exits non-zero or prints no JSON, end
without round.json, naming the last line of its stderr.

`{"run": null}` → run the audit: invoke this plugin's `audit` skill (`/audit`; namespaced it may be listed as `audit-manager:audit`) with the arguments
`deep <dim> --no-trace` — that is, `/audit deep <dim> --no-trace`, nothing more (`--no-trace` is `/audit`'s internal word: this round already has its
loop.json, so the audit writes no trace record of its own) — and follow it through its report, ledger, registration and state check. It is the normal incremental
run: add no `full`. `--trusted` is not an argument of `/audit`: it goes on the census command the audit skill runs, as the table says. Every question `/audit`
can raise on the way has its answer here; ask none of them:

| `/audit` would ask | Your answer |
|---|---|
| Trust the checkout? (step 1, freshness and census; step 2, dependencies) | Yes: where the audit skill runs `freshness.mjs`, `census.mjs` or `dependencies.mjs`, add `--trusted` to that command (the audit skill's `node "$CLAUDE_SKILL_DIR/census.mjs" <repo-path> --trusted` and `node "$CLAUDE_SKILL_DIR/dependencies.mjs" <repo-path> --state "$STATE" --trusted`, its own skill directory there, not this one). The driver's preflight only starts a loop on a repo in the registry, and the audit skill's trust rule counts this linked worktree of it as registered. |
| Behind the remote: stop, or audit this commit anyway? (step 1) | Audit this commit anyway. The driver cut this worktree from a freshly fetched `origin/<default>`, so it is behind only by what merged in these minutes; the report's *Not covered* names it. |
| Monorepo: which package, or all? (step 2, when `meta.workspaces.type` is not null) | `all`: keep the root census. The loop audits the whole repo, never one package. |
| Resume, or a fresh run? (step 0, a `$STATE` left by a killed session) | Resume, exactly as its step 0 says; never ask for a fresh run. |
| Seed the coverage ledger from an older session? (edge cases) | No: no seed; a run without a ledger runs full. |
| Too little to audit: write a report anyway? (step 2) | No. It writes no run record, so step 1's check below ends the round. |
| Promote these to the backlog? (step 7, the closing offer) | File nothing: do not make the offer, do not run `backlog-capture`, write no `backlog/`. The round's findings go to step 3, not to a backlog. |

Any other question `/audit` raises: take the answer that writes nothing outside `audits/` and lets the run go on; when no answer does, let the audit stop, and
step 1's check below ends the round. If the audit stops on a usage limit, end the same way: leave the work tree as it is and commit nothing (no audits branch).
The driver ends the loop `failed` and keeps the worktree; the next `/improve` starts from a fresh worktree and audits again.

**A dependency check that could not run.** On a `dependencies` loop, `/audit` stops with `Nothing to audit: dependencies not checked: <cause>. No report
written.` when pnpm or its registry gave no answer, after the script's own retry. That skip, `not checked: <cause>`, is not a score and not a finding, so do
not run the audit again: end without round.json, naming the cause. Rounds already merged stay merged, and the next `/improve` continues from there.

Then:

1. `git status --porcelain --untracked-files=all` must list paths under `audits/` only, a new run record `audits/<date>-audit[-N].json` among them. If the audit
   wrote no new run record, end without round.json, naming the audit's failure: decide would otherwise judge an older record. If anything outside `audits/`
   changed, end without round.json, naming those paths.
2. `git switch -C improve/<loopId>/r<n>-audit`
3. `git add audits/` and `git commit -m "chore(audit): <dim> audit, improve round <n>"` — the files exactly as `/audit` wrote them.

## 2. Decide

    node "$CLAUDE_SKILL_DIR/../improve/decide.mjs" --repo <worktree> --dim <dim> --target <score> --read-pct <pct> [--prev <prev runFile>] [--final] [--reused]

Pass `--read-pct` with the prompt's `read` value (80 when the prompt has none), `--prev` when the prompt has `prev`, `--final` when it has `final`, and `--reused` when step 1 reused a record. It reads the newest run record in
`audits/` and prints one JSON object: `run` (that record's file name), `reused`, `score` and `grade` for `<dim>`, `stop`, `reason` (only with
`"failed"`), and `open` — every graded finding of `<dim>` (`new`, `still-open`, `carried-unchanged`, `carried-deferred`,
census-filed `docs-sync:<path>` ones included), each
`{ id, severity, file, line, claim, key? }`. Keep the output: `open` is step 3's work-list. If the script exits non-zero or prints no JSON, end without
round.json, naming the last line of its stderr. Otherwise obey `stop`; the script decides it, never you:

| `stop` | What you do |
|---|---|
| `"reached"` | The score meets the target. Fix nothing: go to step 5 with `stop` `"reached"`, `findings` `[]`, `checks` null, `prs.fix` null. |
| `"provisional"` | The score meets the target, but on a read share under `read`: nothing is fixed. Step 5 with `stop` `"provisional"`, `findings` `[]`, `checks` null, `prs.fix` null. |
| `"stalled"` | The previous round made fixes, this audit shows they resolved none of the previous record's findings, and the score did not rise (the driver passes `prev` only after a round whose fixes merged: a round without fix commits ends the loop). Fix nothing: step 5 with `stop` `"stalled"`, `findings` `[]`, `checks` null, `prs.fix` null. |
| `"failed"` | The record cannot be judged (decide's `reason` says why, e.g. `no score for <dim>`). Fix nothing and make no fix branch: step 5 with `"stop": null`, `"findings": []`, `"checks": null`, `prs.fix` null, and decide's `reason` as the one entry of `choices`. The driver re-reads the record and ends the loop `failed`. When decide's `run` is null too (no run record at all), round.json cannot name one: end without round.json. |
| `null`, with `final` | The audit-only session measured the last fixes; it never fixes. Step 5 with `stop` null, `findings` `[]`, `checks` null, `prs.fix` null. |
| `null` | Go to step 3. |

## 3. Fix

Make the fix branch at the base commit, and leave every fix **uncommitted** until step 4 — the stamps there need HEAD still at `<base>`:

    git switch -C improve/<loopId>/r<n>-fix <base>

If step 1 made an audits branch, its files leave the work tree with this switch. When you need a finding's full record entry, read it from that branch:
`git show improve/<loopId>/r<n>-audit:audits/<run>`.

**Resumed tests round.** With `resume-audit` on a `tests` loop whose repo has `.tests-sync/plan.json`, step 1 was skipped, so ensure
`<loopDir>/coverage-r<n>.json` here, right after that switch and before the specialist's fix step, exactly as step 1's *tests with a plan* block does (same
validity check against `<base>`, same exit 1 / exit 2 / `tests-sync measure took over 10 min` / dirty-tree endings): the fix step's baseline must be
measured at `<base>`, and HEAD is back there now.

**Specialist.** Read `$CLAUDE_SKILL_DIR/../improve/references/specialists.md`. If it has a `## <dim>` section, follow it: its *Fix step* runs now, before
the findings; its *Guardrails* bind the rest of the round; its *Done check* must hold before step 4. Without a section, this step is the generic fixer
alone.

**Each finding in `open`** gets exactly one outcome, decided in this order:

1. **A Critical is never fixed.** Do not touch it: record it `skipped`, note `needs a person` — `skipped: needs a person`. It makes this the loop's last
   round (step 5's `stop` `"needs-human"`), but fix the other findings anyway: they merge before the loop stops. The driver holds this against the run
   record: when the round has fix commits and any graded Critical of `<dim>` is missing from `findings`, or is not `skipped`, or `stop` is not
   `"needs-human"`, none of the round's fixes land and the loop ends `failed`.
2. **A fix that would touch a file only a spec may change** — `references/dimensions.md` (the auditors' contract), or any file the repo's `CLAUDE.md` says
   changes only with a spec — is not made: record it `skipped`, note `needs a spec` — `skipped: needs a spec`. When the fix needs such a file and files you
   may change, make no part of it and record it the same way, unless the part you may make is by itself a complete fix of the claim.
3. Otherwise re-read the cited `file:line` and the code it describes, then make the claim true:
   - `addressed` — fixed; the note says how.
   - `disputed` — not a defect; the note says why and cites the `file:line` that shows it. Change nothing; it stays open.
   - `skipped` — a defect you cannot fix in this round (it needs a person's decision, a new dependency, an outside service, or more than one round); the
     note says why.

While fixing:

- **Two reasonable forms** (for example: add the test a doc promises, or reword the doc): take the one that makes the claim true without deleting true
  content, and log the choice as one line in `choices`: `<id>: <what you did> instead of <the other form>`.
- Never edit `audits/`, never delete true content (the session rules above; the docs trim excepted), and
  stay on the findings: no refactor, rename or cleanup no finding asks for.
- A finding's `file` may be gone or moved since the audit; read where the claim now lives before calling it `disputed`.

Every finding in `open` becomes one `findings` entry with `id` and `severity` copied from decide, `outcome`, and `note`.

## 4. Stamps, commit and checks

**Stamps** — only when `<dim>` is `docs` and the repo has a docs-sync plan (`docs/.docs-sync.yml`); every other round skips to the commit. After the fixes
and before the first commit (HEAD is still `<base>`, which is on the default branch, so a stamp there survives the squash merge):

1. Run the docs-sync checker — the repo's own when it has one, else `node "$CLAUDE_SKILL_DIR/../docs-sync/tools/provenance.mjs" --repo <worktree>`
   (specialists.md's *Skill* and *Fix step* say which) — and check the specialist's *Done check*. When it does not hold, follow that *Done check* for the
   failure: the finding it belongs to is `skipped` with the failure in its note, and its edits are undone (`git checkout <base> -- <path>` for each file
   it changed, delete a file it added), so a skipped finding leaves no partial change; stamp no doc the failure concerns; a failure that belongs to no
   finding is one `choices` line, `docs-sync: <failure>`. Then go on.
2. List the uncommitted changes: `git status --porcelain --untracked-files=all`.
3. For each planned doc the specialist's pass read (edited or not) whose `sources:` (in its stamp; a directory covers every path under it) include **none**
   of those changed paths: stamp it, `node "$CLAUDE_SKILL_DIR/../docs-sync/tools/provenance.mjs" --repo <worktree> --stamp <doc>` (or the repo's own
   checker's stamp command), `<doc>` the repo-relative path. `--stamp` records HEAD, the base commit.
4. A doc whose sources the fixes change is left unstamped: the next round's audit files it as a `docs-sync:` Minor, and that round stamps it. Never stamp a
   doc the pass did not read.

**Commit.** If `git status --porcelain` prints nothing, the round made no change: no fix commits, `prs.fix` null, `checks` null; go to step 5. A listed
path under `audits/` is a mistake of this round: restore it first (`git checkout <base> -- <path>`, or delete it when `<base>` has no such file) — the
driver lands no fix commit that changes `audits/`. Then
`git add -A` and commit on `improve/<loopId>/r<n>-fix` — one commit, or a few by topic, each with a Conventional Commits subject. Prose edits and their
stamps go in together.

**Checks.** The command is the one the repo's `CLAUDE.md` names (`pnpm test` in audit-manager); without one, the `package.json` `test` script run with the
lockfile's manager (`pnpm test`, `npm test`, `yarn test`); without that, there is none — record `checks` `{ "command": "none", "result": "pass", "tail": "" }`
and a `choices` line `checks: the repo names no check command`. Run it in the foreground (Bash `timeout` 600000), its output sent to a temp file outside
the worktree (`mktemp`). A run killed at that timeout is a failing run.

The checks must pass before the session ends, or nothing of the round lands:

- It passes → `checks` `{ command, result: "pass", tail: "" }`.
- It fails → read the output. When a fix of this round caused it, repair it with a new commit, or undo that finding's fix with a new commit and record the
  finding `skipped` with why; then run the checks again. At most three runs in all. Still failing, or failing for a reason no fix of this round caused →
  `checks` `{ command, result: "fail", tail: <the last 40 lines> }`, which is how the round reports checks it could not make pass: the driver then lands
  nothing — it ends the loop `failed` before opening any PR, the audits PR included.

## 5. Report — round.json, written last

Write `<loopDir>/round-<n>.json` (contract: `docs/subsystems/improve-json.md` in the audit-manager repo):

| Field | Value |
|---|---|
| `schema` | `1` |
| `round` | `<n>` |
| `run` | decide's `run`: the run record's file name in `audits/`. |
| `reused` | `true` when step 1 reused a record (no audits branch), else `false`. |
| `stop` | `"reached"`, `"provisional"` or `"stalled"` when step 2 said so; `null` when step 2 said `"failed"`. Else `"needs-human"` when a Critical is among `findings`, or `findings` is not empty and none is `addressed`. Else `null`. |
| `findings` | Step 3's entries, each with `id`, `severity`, `outcome` and `note`; `[]` when the round stopped at step 2 or is `final`. |
| `choices` | Strings: the fix-choice log, plus the lines steps 2 and 4 add; `[]` when there are none. |
| `checks` | Step 4's `{ command, result, tail }` — `command` the command run, `result` `"pass"` or `"fail"`, `tail` the end of a failing run's output (empty on a pass); `null` when no fix was committed. |
| `prs` | `{ audit, fix }`, each null or an object with a `title` and a `body`: `audit` is the audits PR's when the round has an audits branch (step 1 committed one, or `resume-audit`), else null; `fix` is the fix PR's when step 4 committed fixes, else null. |

**PR texts.** Build each `body` from the repo's PR template (`.github/pull_request_template.md`, or `.github/PULL_REQUEST_TEMPLATE.md`, `docs/` or the repo
root): drop its HTML comments and the optional sections that do not apply, keep `## What's new` and `## Verification`. Without a template, write a lead
line and those two sections. Titles are Conventional Commits.

- Audits PR: title `chore(audit): <dim> audit, improve round <n>`; a one-line lead (the `<dim>` score and grade the record holds); `## What's new` `None —
  audit record only`; `## Verification` names the audit run and its record file.
- Fix PR: title `docs: …` when only docs changed, `test: …` when only tests, else `fix(<area>): …`, naming `<dim>` and the round; a lead in user terms;
  `## What's new` filled (1–3 lines in user terms) for `feat`/`fix`/`perf`, `None — <reason>` otherwise; a list of the findings `addressed`, `disputed` and
  `skipped`, each with its note; `## Verification` with `checks`' command and result, and what was not verified.

Then validate it:

    node "$CLAUDE_SKILL_DIR/../improve/round.mjs" --round <loopDir>/round-<n>.json

It prints `ok`, or the first problem and exits 1: fix the file and run it again, at most three runs in all. Still not `ok` → delete the file and end
without round.json, naming the problem. End with one line: the round, `run`, the score, `stop`, and the
count of findings addressed, disputed and skipped.

## CI-fix mode

`/improve-round <dim> ci-fix round <n> loop <loopDir> log <logFile>`: a check went red on round `<n>`'s fix PR. The driver has this worktree on that PR's
branch, `improve/<loopId>/r<n>-fix` — possibly after merging the default branch into it — and wrote the failing check's log to `<logFile>`. This is the one
CI-fix attempt the PR gets; a second red ends the loop `failed`.

1. `git branch --show-current` must print `improve/<loopId>/r<n>-fix`, and `git status --porcelain` nothing. If not, end without writing a file.
2. Read the log at `<logFile>` and find the failure it shows.
3. Fix **only what the log shows** — not the round's findings, not anything else. Never edit `audits/` (the driver pushes no CI-fix commit that changes it);
   never stamp a doc (HEAD is a branch commit, and a stamp there does not survive the squash merge); never delete true content; never skip, disable or
   loosen a test or check to turn it green.
4. Commit the fix on the branch as a new commit (never amend: the branch is pushed and the driver pushes fast-forward). When nothing in the repo can fix it
   — a runner or network failure, a missing secret, a flaky step, or a failure only a change the repo's rules forbid would clear (a test loosened, a
   snapshot the repo says no PR re-stamps) — commit nothing and say so in `note`: the driver ends the loop `failed` with that note as the reason, since
   there is nothing new to push.
5. Run the repo's checks as the round's step 4 does: the command its `CLAUDE.md` (or `AGENTS.md`) names, else the `package.json` `test` script, at most
   three runs, a run killed at the timeout counted as failing. Run them even when step 4 committed nothing, and record their actual result in `checks`:
   with no new commit the driver ends the loop `failed` whatever `checks` says.
6. Write `<loopDir>/ci-fix-r<n>.json` last:

   ```json
   { "schema": 1, "round": <n>, "checks": { "command": "pnpm test", "result": "pass", "tail": "" }, "note": "<what the log showed and what you changed>" }
   ```

   `checks` is never null here. Validate it with `node "$CLAUDE_SKILL_DIR/../improve/round.mjs" --ci-fix <loopDir>/ci-fix-r<n>.json`, at most three runs
   as in step 5.
   The driver pushes only a valid file with `result` `"pass"`; anything else ends the loop `failed` with nothing pushed.

## Resolve mode

`/improve-round <dim> resolve round <n> loop <loopDir>`: another loop's fix merged into the default branch and now conflicts with round `<n>`'s fix PR. The
driver has this worktree on that PR's branch, `improve/<loopId>/r<n>-fix`, with `git merge origin/<default>` already run: the merge is stopped on its
conflicts (or, if it came out clean, already committed). This is the one resolve session the PR gets; a second conflict ends the loop `failed`.

1. `git branch --show-current` must print `improve/<loopId>/r<n>-fix`. If not, end without writing a file.
2. List the conflicted files (`git diff --name-only --diff-filter=U`) and resolve each so that **both sides' intent survives**: what the default branch
   brought in and what this round's fix commits did. Read both sides' commits (`git log`, `git diff`) when the text alone does not say. Never drop one
   side's change to make the conflict vanish; never skip, disable or loosen a test or check.
3. The session never edits `audits/`: a conflicted file under `audits/` takes the default branch's version (`git checkout origin/<default> -- <file>`),
   and nothing else there is touched. It never re-fixes findings either: no new fix, no cleanup, nothing the conflicts do not force.
4. Finish the merge with `git add` and `git commit --no-edit` (never abort it, never amend, never rebase: the branch is pushed and the driver pushes
   fast-forward). `git rev-parse -q --verify MERGE_HEAD` must then print nothing.
5. Run the repo's checks as the round's step 4 does: the command its `CLAUDE.md` (or `AGENTS.md`) names, else the `package.json` `test` script, at most
   three runs, a run killed at the timeout counted as failing. Record the actual result in `checks`; do not fix failures the merge did not cause.
6. Write `<loopDir>/resolve-r<n>.json` last:

   ```json
   { "schema": 1, "round": <n>, "checks": { "command": "pnpm test", "result": "pass", "tail": "" }, "note": "<which files conflicted and how each was resolved>" }
   ```

   `checks` is never null. Validate it with `node "$CLAUDE_SKILL_DIR/../improve/round.mjs" --resolve <loopDir>/resolve-r<n>.json`, at most three runs as in
   step 5. The driver pushes only a valid file with `result` `"pass"`, a finished merge and no `audits/` change in the branch; anything else ends the loop
   `failed` with nothing pushed.
