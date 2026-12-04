# Improve loop — design

Date: 2026-12-04 · Status: approved (autopilot run, 2026-12-04) · Size: project · Supersedes the parked `2026-12-01-improve-loop-design.md` draft (never committed; its
sections on intent, anti-goals and the record are carried over where they still hold).

## 1. Intent

On 2026-12-04 the `docs` dimension went from D 52 to A 100 by hand, in three rounds: audit on `main` → fix the findings in PRs → merge → audit again
(PRs #100–#107). Every step was mechanical except the fixes themselves, and the session spent most of its turns waiting for CI and merges. `/improve`
turns that cycle into one command: name a dimension, and it runs rounds unattended until the dimension reaches its target, runs out of rounds, stops
making progress, or meets something only a person should decide. The board's Run button (its own spec, next) starts the same thing.

### Goals

- `/improve <dimension> [to <target>] [max <N>]` runs the loop on the repo's default branch, unattended from the first command to the last merge.
- The only judge of progress is `/audit` itself: two run records compared by script. The fixer never grades its own work.
- Every round lands on `main` before the next one measures, so docs-sync stamps and the coverage ledger stay valid under squash merges.
- Every dimension can be improved. A dimension with a specialist (today `docs`, over docs-sync) gets its craft on top of the generic fixer.
- GitHub work (push, PR, auto-merge, branch updates, waiting) costs no model tokens.
- A loop killed mid-flight resumes from its state file without repeating a finished audit or a merged PR.

### Non-goals

- The board Run button, a live loop view, or any board change. This spec leaves a state file for the board to read; the button is the next spec.
- Several dimensions in one loop, or a workspace-scoped audit (`/audit`'s `scope` other than `.`).
- Repos without auto-merge: the loop refuses to start (§4). A repo whose rules require a human review is not detected up front: its first merge is
  refused and the loop ends `failed` (§5).
- Triage: the loop never dismisses, refutes or re-grades a finding.
- Changing the score formula, `references/dimensions.md`, or what `/audit` reports.

### Anti-goals — failure even if it works

- **The loop games the grade.** It edits or hand-writes anything under `audits/`, or deletes true content (a doc, a section, a test) so a finding or its
  LOC denominator disappears instead of making the claim true.
- **The fixer marks its own homework.** "Better" or "reached" is decided on anything but `/audit` run records.
- **A doc is stamped that nobody read against its sources**, to make a checker or a score look good (docs-sync's first guardrail).
- **A Critical finding is fixed and merged with no person looking.** CI is the only check on an unattended merge; that is acceptable for Minors and for
  Importants, which already passed `/audit`'s skeptic, and not for a Critical.
- **Unbounded spend.** More than `N` fix rounds, or more than `N + 1` audits, in one loop.
- **`/audit` learns about `/improve`.** The dependency runs one way (one worktree-identity exception, §8).

## 2. Approaches

| | Approach | Trade-off | |
|---|---|---|---|
| A | **One session runs every round** (the 12-01 draft's pick). | Smallest build. But three rounds already forced a context compaction on 2026-12-04, and every CI wait is a turn that replays the whole context. | dropped |
| B | **A Node driver spawns a fresh headless session per stage** (audit, fix, docs), like backlog-manager's `orchestrate.mjs`. | Fresh context per stage and free waits, but the largest build: a stage protocol and the most headless plumbing. | dropped |
| C | **One round per headless session, a small driver repeats it.** A `improve-round` skill does one round's judgment work; `loop.mjs` spawns it, does all GitHub work, measures and applies the stop rules. | Fresh context per round at about A's size: the round skill is the 2026-12-04 procedure written down, the driver is one file of stop rules and `gh` calls. Needs a headless setup, which backlog-manager's Jira Run already solves the same way. | **picked by the user** |

Picked by the user in conversation (2026-12-04): approach C; **auto-merge each round** (not one branch with one PR at the end — under squash that orphans
every stamp and audit made on the branch); **any dimension**, generic fixer plus a specialist where one exists; **Minor and Important fixed unattended,
a Critical stops the loop**; defaults **N = 3 fix rounds, target 100**.

## 3. Constraints

- `skills/improve/` follows the repo's `skills/` rules (`CLAUDE.md`): zero-dependency Node ESM, built-ins only, mains guarded by `isMain`, flags parsed by
  `parseCli`, both from `skills/audit/cli.mjs`. It may import `../audit/` modules (`grade.mjs`, `dimensions.mjs`, `run-schema.mjs`, `cli.mjs`); nothing
  under `skills/audit/` imports from `skills/improve/`. `git` and `gh` are run as child processes, as `/audit`'s scripts already run `git`.
- The score formula lives only in `grade.mjs`; targets and "what it takes" are computed through its exports (`BANDS`, `scoreOf`, `dimensionPenalty`).
- The repo squash-merges. A stamp or audit made on a branch commit is orphaned by the squash; a docs-only change may stamp at its base commit, which is
  already on `main` (docs-sync, *A stamp set on a branch does not survive a squash merge*).
- `main` is PR-only with required checks and up-to-date branches (release-kit `main-pr-only`, `docs/workflows/ci.md` §Enforced). PR titles are
  Conventional Commits; a `feat`/`fix`/`perf` body needs a non-empty `## What's new`; bodies follow `.github/pull_request_template.md`.
- `audits/**` is outside every dimension's scope, so an audits-only PR never changes what the next audit measures.
- Headless sessions run under `claude -p … --permission-mode auto` (backlog-manager's choice and reasoning, its `references/rationale.md` §4). A headless
  session commits only to local branches; it never pushes, opens a PR or merges. The driver does those.

## 4. Invocation

| Typed | Meaning |
|---|---|
| `/improve tests` | Loop on `tests`, target 100, at most 3 fix rounds |
| `/improve docs to B` · `/improve docs to 85` | Target as a letter `A`–`E` (its band's lowest score from `BANDS`; `F` is 0, always reached, so rejected) or a score 1–100 |
| `/improve security max 2` | At most 2 fix rounds (allowed 1–5) |
| "improve the tests grade", "get docs to A" | as above |

The `improve` skill parses the request, runs the preflight below, starts `loop.mjs` detached (it outlives the typing session), and says where its log and
state are. It does not wait for the loop. The board's Run button will start `loop.mjs` the same way.

**Preflight — refuse before spending anything** when: the dimension is not one of `DIMENSIONS`; the repo has no GitHub remote, `gh` is not authenticated, or the
repo does not allow auto-merge (`gh api repos/<owner>/<repo>` `allow_auto_merge`); another loop for the same repo is running (state file, §6); the default
branch has no run record for any dimension (no audit has ever run: run `/audit` first); the newest run record's `state` lists the dimension `not-applicable`
(nothing for an auditor to read, so no score to raise); the repo is not in the registry (`register.mjs`). Each refusal is one line naming what to fix.

## 5. The loop

```
loop.mjs (driver, no model)                                improve-round (headless session, one per round)
─────────────────────────────                              ───────────────────────────────────────────────
fetch; fresh worktree at origin/<default>      ──spawn──▶  1 audit    /audit deep <dim> on HEAD (= main)  → commit audits/ on branch A
                                                           2 decide   read the new run record: reached? stalled?  → stop here if so
                                                           3 fix      every open Minor/Important of <dim>, uncommitted
                                                           4 stamps   docs only: stamp at base; then commit everything on branch B
                                                           5 report   round.json: findings addressed/disputed/skipped, PR texts
push A → PR → all checks green → squash-merge  ◀──exit──
push B → PR → all checks green → squash-merge (update when behind; one CI-fix session on red)
measure: read the merged run record; apply stop rules; next round or finish
```

**Round, session side.** The session starts in the driver's worktree, detached at the newest `origin/<default>` commit. Before spawning it the driver
installs dependencies from the lockfile it finds (`pnpm install --frozen-lockfile` for `pnpm-lock.yaml`, `npm ci` for `package-lock.json`, nothing
without a lockfile); a failed install ends the loop `failed`.

1. *Audit.* `/audit deep <dim>`, unchanged: the normal incremental run, with `--trusted` for the census: the loop only runs on a registered repo (§4),
   and §8 extends the audit skill's trust rule to a linked worktree of a registered checkout. Skipped when the newest run record on `main`
   already covers this dimension at this commit, meaning: it is a deep run that measured this dimension, and `git diff --name-only <its commit>..HEAD`
   lists nothing outside `audits/` (the previous round's audits PR changes only `audits/`; a fresh audit the user just ran also qualifies). A record whose
   commit is not an ancestor of HEAD (the diff fails) is not reused. run.json records no dirty-tree flag, so a record made from a dirty tree is not told
   apart; only records already on `main` are candidates. The round
   then reuses that record and has no audits branch. *(Author's call.)* Otherwise its `audits/` files are committed on branch
   `improve/<loopId>/r<n>-audit`, unedited.
2. *Decide.* From that run record, this dimension only, before any fix, and in this order. The score has reached the target: write `round.json` with
   `stop: reached`, and make no fixes. The previous round made fixes and this audit shows it resolved none of the previous record's findings (matched by
   id, below) and the score did not rise: `stop: stalled`, no fixes. The driver passes in the previous round's run-record file name for that check. So
   both audit-based stops are judged by the audit that measures the round before, ahead of any new fix. *(Author's call: the session, not the driver,
   applies them, so no fix PR is opened only to be thrown away.)* A prior finding that is `carried-not-run` in the new record (its dimension's auditor
   did not run) counts as not resolved. Otherwise list every graded finding of the dimension (`new`, `still-open`,
   `carried-unchanged`, including census-filed ones like `docs-sync:<path>`).
3. *Fix.* On branch `improve/<loopId>/r<n>-fix` from the same commit, left **uncommitted** until step 4 has stamped. For each listed finding: re-read the cited
   lines and the code they describe, then make the claim true. Each finding ends `addressed` (how), `disputed` (why it is not a defect, with the lines that show
   it; it stays open) or `skipped` (why not now). A **Critical** is never fixed: it is recorded `skipped: needs a person` and makes this the last round. A
   finding whose fix would touch a file only a spec may change (`references/dimensions.md`) is `skipped: needs a spec`. When a fix has two reasonable forms
   (2026-12-04: add the test the doc promises, or reword the doc), take the one that makes the claim true without deleting true content, and log the choice in
   `round.json`. The specialist for the dimension, if any, runs here too (§7). The repo's own checks must pass before the session ends (`pnpm test` here;
   whatever the repo's `CLAUDE.md` names elsewhere).
4. *Stamps.* Only for `docs`, as part of its specialist (§7), and only when the repo has a docs-sync plan; every other dimension skips to the commit. After the
   fixes and before the first commit, the docs-sync checker runs. HEAD is still the base commit (on `main`, so it survives the squash), and `provenance.mjs
   --stamp` records HEAD, so no docs-sync change is needed. A planned doc that is not `current` and whose sources the uncommitted fixes do **not** change is
   read against its diff and stamped there. A doc whose sources the fixes change is left stale: the next round's audit files it as a `docs-sync:` Minor, and
   that round's stamp step clears it. Then fixes and stamps go in as the branch's commit(s). This is what the 2026-12-04 run did with two PRs in a row; inside
   one branch the rule gives the same result one round later. A doc staled by the last fix round stays stale: the final audit-only session does not fix or
   stamp, so the loop ends below 100 with that `docs-sync:` Minor open, and the next `/improve docs` or `/docs-sync` clears it. *(Author's call: ordering
   instead of a new `--at <commit>` flag or a second worktree; §8 rewords docs-sync's rule to match.)*
5. *Report.* `round.json` in the loop's state directory: the audit's run-record file name, per-finding outcomes, the fix-choice log, the two PR titles and
   bodies (from the repo's template, keeping `## What's new`, filled for `feat`/`fix`/`perf`, and `## Verification`), `checks` (the repo
   checks' command, `pass` or `fail`, and the tail of a failing run's output), `stop` when the session decided one — `reached` or `stalled` (step 2), or
   `needs-human` (a Critical is open, or every listed finding ended `disputed` or `skipped`) — and nothing else.

**Round, driver side.** For branch A, then branch B (when it has commits): push, open the PR from `round.json`'s text, and wait for **every** check on the PR,
the non-required `tests-sync / check` included (`CLAUDE.md`: read it before merging). When all are green the driver merges it itself (`gh pr merge --squash`);
it does not turn on GitHub auto-merge, which would merge past a red `tests-sync / check`. Preflight still requires `allow_auto_merge`, as the repo's own
statement that unattended merges are fine. While waiting it updates the PR branch whenever GitHub reports it behind, always locally: fetch, merge
`origin/<default>` into the branch in the round's worktree, push. It never uses GitHub's update button, so the worktree always holds the PR's head and a CI-fix
commit pushes as a fast-forward; a conflict in that merge ends the loop `failed`, like a conflicted PR. A red check on the audits PR ends the loop `failed`: its
files are never edited, so there is nothing to fix. On the fix PR a failing check, required or not, gets **one** CI-fix session (headless, on that branch,
handed the failing check's log); it commits, the driver pushes, and a second red ends the loop `failed` with the PR left open. A PR GitHub reports as conflicted
(`dirty`, e.g. the user ran `/audit` mid-loop and `audits/coverage.json` collides) ends the loop `failed` with the PR left open and the conflicting files named
in `loop.json`; no resolve session in this slice *(author's call)*. A PR closed by someone else ends the loop `stopped`. Any other failure ends the loop
`failed` with the step and the error in `reason`: a `git`/`gh` call that still fails after one retry, a merge GitHub refuses (a required review, `main` moved
under a strict check), a check or session past its timeout, or a session whose `round.json` `checks` is `fail`.

**Measure.** The loop's progress is read from run records only. After round `n`'s PRs merge, round `n + 1`'s audit is the measurement of round `n`'s
fixes. When the loop is about to end `budget` or `needs-human` after a round whose fixes merged, the driver spawns one last session that audits only (steps
1–2 and 5), so those fixes are measured: at most `N + 1` audits. A loop that ends `reached` or `stalled` already ends on an audit; `failed` and
`stopped` end without one.

**Stop rules,** in this order. `reached` and the score/resolved half of `stalled` come from the session's step 2 (`round.json` `stop`); a `stop` there is
final and the driver never overrides it, since step 2 runs before any fix and so before a Critical or a disputed finding of that round can exist. The driver
applies the rest after the round's PRs settle. From the final audit-only session only `reached` is taken: when it shows the target met, `reached`
replaces `budget` or `needs-human`; a `stalled` it writes is ignored and `budget` or `needs-human` stands:

| Condition | Outcome |
|---|---|
| the newest audit's score for the dimension ≥ target | `reached` |
| `round.json` `stop` is `needs-human` (a Critical is open, or every listed finding is `disputed` or `skipped`) | `needs-human` |
| `N` fix rounds are done and the final audit has run | `budget` |
| the round resolved no prior finding and the score did not rise (or the fix branch had no commits) | `stalled` |
| a PR stayed red after one CI fix, a session exited without a valid `round.json`, or any other failure listed under *driver side* | `failed` |
| otherwise | next round |

`resolved` is matched by finding id between two run records, never by position. New findings that come from the audit reading further (its rotating
sample) do not by themselves stall the loop: a round that resolved something continues even if the score fell.

## 6. State and record

- **Live state** — `$AM_HOME/improve/<loopId>/` (`AM_HOME` resolved as `register.mjs` resolves the registry, default `~/.audit-manager`):
  `loop.json` (rewritten atomically at every phase change), `round-<n>.json`, and `logs/` (each headless session's stream-json and stderr). `loopId` =
  `<YYYYMMDDTHHMMSS>-<dim>-<7-char start commit>`. A loop is *running* while its `loop.json` has no `outcome` and its recorded driver pid is alive.
- **`loop.json`** — `schema` 1; `loopId`; `repo` (the main checkout's absolute path — the registry identity); `dimension`; `target` `{ score, grade, source }`
  (`typed` or `default`); `maxRounds`; `status` (`round` · `merging` · `measuring` · `done`); `step` while running (`{ round, at }`, `at` one of `session`,
  `pr-audit`, `pr-fix`, `ci-fix`); `rounds[]` (`{ n, run, score, grade, resolved, stillOpen, new, addressed, disputed, skipped, prs }`); the final audit-only
  session is one more entry, `n` = the last fix round + 1 with `final: true`, its fix fields `0` and `prs` holding only the audits PR, with its own
  `round-<n>.json` and branch `improve/<loopId>/r<n>-audit`; the loop's final score is the last entry's `score`. `outcome` (one of `reached`, `needs-human`,
  `budget`, `stalled`, `failed`, `stopped`) and a one-line `reason` once done; `pid`; `startedAt`, `endedAt`. `validateLoop` checks `schema`, `loopId`,
  `dimension`, `status`, `target.score` and that `rounds` is an array; a reader refuses any other `schema`. The contract doc is written first, then the code.
- **Nothing is committed for the loop itself.** Its audits and fixes are already on `main`, each with its PR; a committed loop record would need one
  more PR per loop for no reader. The board reads `$AM_HOME` (it already reads the registry from there).
- **Resume.** `improve` on a repo and dimension whose newest `loop.json` has no `outcome` and a dead pid: ask (interactive) or, unattended, resume. The
  driver re-reads GitHub for each recorded PR (merged, open, closed) and continues from the recorded step; a finished audit is never re-run, because its
  run record is on `main`, on a pushed branch, or committed on the round's local audits branch. A loop killed at `at: session` resumes in the round's
  kept worktree: uncommitted changes and any fix branch are discarded (the fixes were never measured or pushed), and the round's session is spawned
  again. When the local audits branch has its commit, the session is handed that run record and starts at step 2; without it, at step 1.
- **Cleanup.** Each round's worktree is removed after its PRs merge; the round branches are deleted by the merge (or by the driver when GitHub keeps
  them). A failed or stopped loop keeps its worktree and names it in the reason.

## 7. Specialists

`skills/improve/references/specialists.md`, one `## <dimension>` section per specialist, same headings each: *Skill*, *Fix step* (what it adds to step 3),
*Guardrails*, *Done check*. The round skill reads the section for its dimension, if there is one; without one, step 3 is the generic fixer alone.

- **`docs` — over docs-sync** (shipped in this plugin). Fix step: a docs-sync maintenance pass over planned docs that are not `current`, before the findings;
  nothing is changed yet at that point, so every non-current doc is in scope, then §5 step 4 stamps. Guardrails: all of docs-sync's hard guardrails, unchanged;
  stamping only as §5 step 4 says. Done check: the docs-sync checker reports no hard failure.
- **Other dimensions** start without one. `tests` is the natural next specialist (over `/tests-sync`) once `/audit` reads the tests-sync stamp —
  roadmap item 3; this spec adds no second specialist.

## 8. Changes outside `skills/improve/`

- **Worktree identity in `/audit`.** Every round audits from a linked worktree. Today that records the worktree's path as `repo` in run.json and would register
  a second board row (on 2026-12-04 it was fixed up by hand). Only the **identity** changes: run.json's `repo` and the path `register.mjs` upserts resolve a
  path inside a linked worktree to its main checkout (`git rev-parse --git-common-dir`). The manifest's `repo` stays the censused path, so census, scope,
  checkpoint, the report and `audits/` writes all stay in the worktree and nothing is written into the main checkout. `docs/subsystems/run-json.md`'s `repo` row
  changes meaning to "the main checkout of the censused path". A path is in a linked worktree when `git rev-parse --path-format=absolute --git-dir` and
  `--git-common-dir`, each resolved through `fs.realpathSync`, differ (without both made absolute, a sub-directory of a plain checkout prints one absolute and
  one relative path and would look linked); the identity is the main checkout's top level plus the censused path relative to the worktree's top level, so a
  scoped run keeps its sub-path. A submodule (git dir equals common dir), a worktree of a bare repo (no main checkout), a plain checkout and a non-git directory
  are unchanged. The other readers of run.json `repo` were checked: `runjson.mjs`'s `changedSinceOf` diffs commits, which the main checkout shares; the report
  title (`render-report.mjs`) takes its basename, now the repo's name instead of the worktree's. The same rule widens `skills/audit/SKILL.md`'s trust sentence:
  a linked worktree of a checkout in the registry counts as registered, so `--trusted` needs no question. These are the places `/audit` changes, and they are
  about worktrees, not loops.
- **docs-sync's base-commit stamp, per doc.** `skills/docs-sync/SKILL.md` allows a stamp at the base commit only on a docs-only branch. It is reworded
  per doc: a doc none of whose sources the branch changes may be stamped at the base commit, whatever else the branch changes, because the code read for
  it is the code at the base. `provenance.mjs` itself is unchanged.
- **Docs.** New `docs/subsystems/improve-skill.md` (mechanism, interfaces, invariants) and `docs/subsystems/improve-json.md` (the `loop.json` contract), both
  added to `docs/.docs-sync.yml`, with `out-of-scope` entries for `skills/improve/SKILL.md`, `skills/improve-round/SKILL.md` (or wherever §10's split puts them)
  and `skills/improve/references/`, as the plan lists every other skill's files; approving this spec signs off that plan edit. `docs/overview.md`'s map,
  `README.md` (what the plugin holds) and `CLAUDE.md` (the `skills/` rule names `skills/improve/`; the test line) follow.
- **Wiring.** `package.json` `test:skill` runs `skills/improve/test/*.test.mjs`, and the tests-sync plan's `skill` suite mirrors it (`CLAUDE.md`);
  `.claude-plugin/plugin.json` and `marketplace.json` name the new skills, version bumped.

## 9. Testing

`node --test` suites under `skills/improve/test/`, fixture repos through `skills/audit/test/helpers.mjs`; every `gh` and `claude` call goes through an
injectable runner, so no test touches the network or spawns a session. Cases, as behaviour (the builder may disagree with a case by saying why):

- **Target.** `B` → 75, `85` → 85, `a` → 90 (case-insensitive), none → 100; `F`, `G`, `0`, `101`, `7.5` → an error naming the allowed forms. `max` 1–5,
  default 3; `0` and `6` rejected.
- **Preflight.** One refusal per condition in §4, each with its one-line message; all conditions met → starts.
- **Stop rules.** Each row of §5's table, in order; reached wins over budget on the last round; a final audit-only session that writes `stalled` after
  a `needs-human` round leaves `needs-human`; a round with no fix commits stalls; score down with one
  finding resolved continues; `needs-human` when every open finding is disputed or skipped.
- **Resolved.** Matched by id across two run records: a prior id absent or `resolved` in the new record → resolved; graded in both → still open; only in
  the new → new; graded in the old and `carried-not-run` in the new → not resolved; `refuted` counts nowhere.
- **Merge waiting.** Behind → branch updated by a local merge and push (never GitHub-side), then waits again; behind, then red → the CI-fix commit lands
  on the updated head; every check green, `tests-sync / check` included → the driver merges; `tests-sync / check`
  pending → keeps waiting; `tests-sync / check` red with the required ones green → one CI-fix session, like any red; closed → `stopped`; conflicted → `failed`;
  red audits PR → `failed`; red fix PR → one CI-fix session, then `failed` on a second red; merge refused → `failed`. Driven by a scripted runner returning
  those GitHub states.
- **Decide and reuse.** Target reached → `stop: reached`, no fix branch; previous round resolved nothing and score flat → `stop: stalled`; a deep record
  whose commit differs from HEAD only under `audits/` is reused, one differing anywhere else is not, and a quick record never is.
- **State.** `loop.json` writes are atomic; `validateLoop` accepts the contract doc's example and rejects each checked field's absence; resume continues from
  each `step` without repeating a merged PR; a kill at `session` with a committed audits branch restarts at step 2 and discards uncommitted fixes; a live pid
  blocks a second loop on the same repo.
- **Worktree identity.** A path in a linked worktree registers and records the main checkout in run.json `repo`, while the manifest's `repo` and every
  write stay in the worktree; a plain repo, a sub-directory of a plain repo and a non-git directory are unchanged.

The prose is checked the way `/audit`'s was: a fresh-session read of `improve-round`'s `SKILL.md` (can it run a round from the text alone?), then one
live loop on this repo as acceptance — `/improve tests max 1` (tests is the dimension below target): its PRs, its `loop.json` and the next audit are the
evidence.

## 10. Left to the builder

- The split of `skills/improve/` into scripts and skills (`improve` and `improve-round` as two plugin skills is the expected shape), and each CLI's flags.
- The exact headless command (model, `-n` names, settings file), following backlog-manager's dispatch line.
- The wording of both `SKILL.md`s, the PR texts, and the final chat summary of `/improve`.
- Polling interval and timeouts for merge waits (2026-12-04: CI took 2–5 minutes per PR).

## 11. Calls made without the user — check these

Decided by the user: approach C; auto-merge every round; any dimension with an optional specialist; Minor + Important unattended, Critical stops; N = 3,
target 100. Everything below is the author's proposal:

1. Headless sessions never push or merge; the driver does all GitHub work (backlog-manager's split).
2. One fix branch per round, with the stamp rule of §5 step 4, instead of a separate code PR then docs PR inside a round; a doc staled by the round's own
   code change is cleared by the next round.
3. A round that is the last (`N`) is followed by an audit-only session, so the loop always ends on a measured score (`N + 1` audits at most).
4. A Critical in the dimension stops the loop after that round's other fixes merge, not before them.
5. One CI-fix attempt per red PR, then `failed`.
6. No committed loop record; state lives in `$AM_HOME/improve/` only.
7. `/audit` and `register.mjs` map a linked worktree to its main checkout (§8).
8. Two new reference docs added to the docs-sync plan under this spec's approval.
9. No new specialist in this slice; `docs` is the only one.
10. The session's step 2 judges `reached` and `stalled` before fixing, against the previous round's run record (builder check, 2026-12-04).
11. Audit reuse = a deep run of this dimension whose commit differs from HEAD only under `audits/`.
12. Stamps are set while HEAD is still the base commit: fixes stay uncommitted until step 4, so docs-sync needs no `--at` flag.
13. The driver waits for every check, `tests-sync / check` included, and merges itself; GitHub auto-merge stays off.
14. Round audits pass `--trusted`; preflight requires the repo to be registered.
15. A conflicted PR ends the loop `failed`; no resolve session yet.
16. Worktree identity changes run.json's `repo` and the registry path only; the manifest's `repo` stays the worktree.
