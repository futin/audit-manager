# Improve Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/improve <dim> [to <target>] [max <N>]` — a zero-model Node driver (`loop.mjs`) that runs one headless `improve-round` session per round,
pushes and squash-merges each round's audits PR and fix PR, measures by `/audit` run records, and stops on reached / needs-human / budget / stalled /
failed / stopped.

**Architecture:** Pure, separately tested modules under `skills/improve/` (request parsing, run-record comparison, the step-2 decision, round and loop
state, stop rules, PR-state classification, preflight) and one driver that composes them through an injectable runner for every `git`, `gh`, install and
`claude` call. Two plugin skills: `improve` (parse, preflight, start the driver detached) and `improve-round` (one round's judgment work, headless). One
small `/audit` change maps a linked worktree to its main checkout's identity.

**Tech Stack:** Node ESM, built-ins only (`node:test`, `node:child_process`, `node:fs`), `git`, `gh`, `claude -p`.

**Spec:** `docs/superpowers/specs/2026-12-04-improve-loop-design.md` (sections cited as §n below; executors read both).

**This plan specifies behaviour, signatures and exact test cases — never literal function bodies.** (Overrides the writing-plans template's code
blocks, per the user's global rule: handed code gets transcribed verbatim, so a plan bug becomes a branch bug.) Disagree with a case by saying why in the
task's commit body. Length targets are soft.

## Global Constraints

- `skills/improve/` is zero-dependency Node ESM, built-ins only; it may import `../audit/` modules (`grade.mjs`, `dimensions.mjs`, `run-schema.mjs`,
  `report-name.mjs`, `cli.mjs`, `git.mjs`); nothing under `skills/audit/` imports from `skills/improve/` (§3).
- Every CLI guards its main with `isMain(import.meta.url)` and parses flags with `parseCli` from `skills/audit/cli.mjs` (CLAUDE.md).
- The score formula lives only in `grade.mjs`; targets come from `BANDS` (`A` 90, `B` 75, `C` 60, `D` 45, `E` 30; `F` rejected) (§3, §4).
- Defaults: target 100, `maxRounds` 3, allowed 1–5 (§4).
- `loop.json` and `round.json` are `schema` 1; a reader refuses any other schema (§6).
- Headless sessions never push, open a PR or merge; the driver does all GitHub work (§3, §11.1).
- The driver never enables GitHub auto-merge; it merges with `gh pr merge --squash` once **every** check, `tests-sync / check` included, is green (§5).
- PR bodies follow `.github/pull_request_template.md`, keeping `## What's new` (filled for `feat`/`fix`/`perf`) and `## Verification` (CLAUDE.md).
- Prose wraps at 160 columns; commit bodies at 72; commits end with the `Co-Authored-By` trailer.
- Tests never touch the network or spawn a real session: every `gh`/`claude`/install call goes through an injected runner (§9).

## Review Focus

1. **A run record whose `dimensions[dim]` is absent or has no numeric `score`** (the dimension ran but measured nothing) →
   `decide` must not read it as score 0 and must not stop `reached`; it reports `failed: no score for <dim>`. Test in Task 4.
2. **Two records of the same day** (`2026-12-04-audit-4.json` vs `-audit-10.json`) → newest is by `(date, n)` numerically, not by string sort. Test in
   Task 3.
3. **`loop.json` half-written when the driver is killed** → writes go to a temp file then `rename`, and a reader that cannot parse it refuses with one
   line instead of throwing. Test in Task 5.
4. **`gh pr view` reporting `mergeStateStatus` `UNKNOWN` right after a push** (GitHub still computing) → classified `pending`, never `conflicted`. Test in
   Task 7.
5. **A resumed loop whose recorded PR was merged by the user by hand** → treated as merged, not re-pushed. Test in Task 9.

---

### Task 1: Worktree identity in `/audit`

**Files:**
- Create: `skills/audit/identity.mjs`, `skills/audit/test/identity.test.mjs`
- Modify: `skills/audit/runjson.mjs` (the `repo:` field where the run object is built, ~line 102), `skills/audit/register.mjs` (`main`, where `target`
  is resolved, ~lines 141–148), `skills/audit/SKILL.md` (the `--trusted` sentence, ~lines 110–112), `docs/subsystems/run-json.md` (the `repo` row, line 20),
  `docs/subsystems/audit-skill.md` (the registry bullet, line 188)
- Test: `skills/audit/test/identity.test.mjs`, `skills/audit/test/register.test.mjs`, `skills/audit/test/runjson.test.mjs`

**Interfaces:**
- Produces: `identityOf(p: string): string` — the realpath of `p`, except that a path inside a linked worktree maps to the main checkout's top level
  joined with `p`'s path relative to the worktree's top level. Linked = `git rev-parse --path-format=absolute --git-dir` and `--git-common-dir`, each
  through `fs.realpathSync`, differ **and** the common dir's parent holds a work tree (a bare repo's worktree stays unchanged). Every git call goes
  through `gitSafe` (`skills/audit/git.mjs`). Any git failure → the realpath unchanged.

- [ ] **Step 1: Write the failing tests** in `identity.test.mjs`, fixtures built with `makeTmpRepo({ git: true })` plus `git worktree add`:
  - linked worktree top level → main checkout top level;
  - `<worktree>/packages/a` → `<main>/packages/a`;
  - plain checkout top level → itself; a sub-directory of a plain checkout → itself (the `../.git` relative-path trap, §8);
  - non-git directory → itself; a non-existent path → `path.resolve(p)` (no throw);
  - a submodule's top level → itself (git dir equals common dir);
  - a worktree of a bare repo (`git init --bare` + `git worktree add`) → the worktree path itself.
  In `register.test.mjs`: `main(["--repo", <linked worktree>])` upserts the main checkout's path, so a second call from the main checkout leaves one entry.
  In `runjson.test.mjs`: a manifest whose `repo` is a linked worktree writes run.json `repo` = the main checkout, while the output file lands in the
  worktree's `audits/` (the `--out` path is untouched).
- [ ] **Step 2:** `node --test skills/audit/test/identity.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement `identityOf`; use it for run.json `repo` in `runjson.mjs` and for `target` in `register.mjs` `main` (after the existing
  realpath; `--remove` maps the same way). `changedSinceOf(run.repo, …)` keeps working because it diffs commits the main checkout shares (§8).
- [ ] **Step 4:** SKILL.md: after "or it is already in `~/.audit-manager/registry.json`", add that a linked worktree of a registered checkout counts as
  registered. `run-json.md` `repo` row: "The main checkout of the censused path (`identity.mjs`): a linked worktree maps to its main checkout, keeping
  the sub-path; otherwise the censused path. The report title uses its basename." `audit-skill.md` line 188: "upserts the audited folder (by realpath"
  becomes by identity — the realpath, or for a linked worktree its main checkout's path (`identity.mjs`).
- [ ] **Step 5:** `pnpm run test:skill` → PASS (contract-docs and skill-doc tests included).
- [ ] **Step 6: Commit** `feat(audit): record a linked worktree under its main checkout`.

### Task 2: docs-sync base-commit stamp, per doc

**Files:**
- Modify: `skills/docs-sync/SKILL.md` (the "on a docs-only branch" bullet, ~lines 268–272)

- [ ] **Step 1:** Reword the bullet per §8: a doc none of whose sources the branch changes may be stamped at the base commit (HEAD before the first
  commit), whatever else the branch changes, because the code read for it is the code at the base; a doc whose sources the branch changes takes one of
  the two other options. Keep "commit prose and stamps together" for that case.
- [ ] **Step 2:** `node --test skills/docs-sync/tools/*.test.mjs` → PASS (no doc test pins that sentence; if one does, update its expectation).
- [ ] **Step 3: Commit** `docs(docs-sync): allow the base-commit stamp per doc`.

### Task 3: Request parsing and run records

**Files:**
- Create: `skills/improve/request.mjs`, `skills/improve/records.mjs`, `skills/improve/test/request.test.mjs`, `skills/improve/test/records.test.mjs`

**Interfaces:**
- Produces (request.mjs): `parseRequest(tokens: string[]): { dimension, target: { score, grade, source: "typed"|"default" }, maxRounds } | { error: string }`.
  Grammar: `<dim> [to <target>] [max <N>]`, either order after the dimension.
- Produces (records.mjs):
  - `listRunRecords(auditsDir: string): { file: string, run: object }[]` — every `*.json` whose name `parseReportName` accepts and that parses,
    newest first by `(date, n)`; unreadable files skipped.
  - `compareRecords(prev: object, next: object, dim: string): { resolved: string[], stillOpen: string[], new: string[] }` — ids; only findings whose
    `dimensions` include `dim`.
  - `dimScore(run: object, dim: string): number | null` — `run.dimensions[dim].score` when numeric, else null.

- [ ] **Step 1: Write the failing tests.**
  - `parseRequest`: `["tests"]` → tests, `{score:100, grade:"A", source:"default"}`, 3; `["docs","to","B"]` → 75 / `B` / typed; `["docs","to","85"]` → 85
    / `B`; `["docs","to","a"]` → 90 / `A`; `["security","max","2"]` → maxRounds 2; `["docs","max","2","to","C"]` → 60, 2. Errors (each message names
    the allowed forms): target `F`, `G`, `0`, `101`, `7.5`; max `0`, `6`; unknown dimension `perf`; a stray token `["docs","fast"]`; empty input.
  - `listRunRecords`: files `2026-12-04-audit-4.json`, `2026-12-04-audit-10.json`, `2026-12-03-audit.json`, `notes.json`, a broken JSON → order
    `-audit-10`, `-audit-4`, `2026-12-03-audit`; the other two skipped. Missing dir → `[]`.
  - `compareRecords` (dim `docs`): prior `F1` graded and absent in next → resolved; prior `F2` graded, next `status: "resolved"` → resolved; `F3`
    `still-open` in both → stillOpen; `F4` graded prior, `carried-not-run` next → stillOpen (not resolved, §5 step 2); `F5` only in next, `new` → new;
    `F6` `refuted` in next → in no list; `F7` with `dimensions: ["bugs"]` → in no list.
  - `dimScore`: numeric → it; `dimensions.docs` missing or `score: null` → null.
- [ ] **Step 2:** `node --test 'skills/improve/test/*.test.mjs'` → FAIL.
- [ ] **Step 3:** Implement both modules. Grade of a score via `letterOf` from `grade.mjs`; dimension names from `DIMENSIONS`; graded/open statuses
  from `run-schema.mjs` (`GRADED_STATUSES`, `PRIOR_OPEN_STATUSES`), never hard-coded.
- [ ] **Step 4:** `node --test 'skills/improve/test/*.test.mjs'` → PASS. (Every later "FAIL"/"PASS" in `skills/improve/` runs this glob form: a
  bare directory argument is not a test pattern on Node 22.)
- [ ] **Step 5: Commit** `feat(improve): parse /improve requests and compare run records`.

### Task 4: The round's step-2 decision (`decide.mjs` CLI)

**Files:**
- Create: `skills/improve/decide.mjs`, `skills/improve/test/decide.test.mjs`

**Interfaces:**
- Consumes: `listRunRecords`, `compareRecords`, `dimScore` (Task 3).
- Produces: `decide({ repoDir, dim, target, prevRunFile, final, reused = false }): { run: string, reused: boolean, score, grade,
  stop: null|"reached"|"stalled"|"failed", reason?: string, open: { id, severity, file, line, claim, key? }[] }` and CLI
  `node decide.mjs --repo <dir> --dim <d> --target <n> [--prev <file>] [--final] [--reused]` printing that JSON (exit 0; exit 2 on bad flags with a
  usage line). `run` is the newest record's file name (`listRunRecords`); `reused` echoes `--reused`, which the session passes when step 1 reused a
  record instead of auditing.
- Produces: `reusableRecord({ repoDir, dim }): string | null` — the newest record's file name when it is `tier: "deep"`, measured `dim`
  (`dimScore` non-null), its `commit` is an ancestor of HEAD, and `git diff --name-only <commit>..HEAD` lists nothing outside `audits/`; else null.
  CLI: `node decide.mjs --repo <dir> --dim <d> --reusable` prints `{ "run": <file> | null }` — the session's first call, before step 1.

- [ ] **Step 1: Write the failing tests** (fixture repo with an `audits/` dir and real commits):
  - score ≥ target → `stop: "reached"`, `open: []`.
  - prev given, next resolved nothing of prev's `dim` findings, score equal → `stalled`; score lower and nothing resolved → `stalled`; score lower and one
    resolved → `stop: null` (§5: a round that resolved something continues); nothing resolved and score higher (prev 80, next 85) → `stop: null`
    (spec stall rule: resolved nothing **and** the score did not rise).
  - no `--prev` (round 1) → never `stalled`.
  - `--final` → `stalled` is never returned (the driver ignores it anyway, §5; the script does not emit it).
  - Review Focus 1: `dimensions.docs.score` null → `stop: "failed"`, `reason: "no score for docs"`; `dimensions.docs` absent → same.
    (`round.json` cannot carry `failed`; Task 8 Step 3 says what the session writes instead, and Task 9 ends the loop.)
  - `open` lists graded findings of `dim` (`new`, `still-open`, `carried-unchanged`), Criticals included, each with `key` when present
    (`docs-sync:<path>`); a `carried-not-run` finding is not listed.
  - `run` and `reused`: two records `-audit-3` and `-audit-4` → `run` is `…-audit-4.json`; without `--reused` → `reused: false`, with it → `true`.
  - `--reusable` CLI prints `{"run":"…-audit-4.json"}` in the reusable fixture and `{"run":null}` after a source commit.
  - `reusableRecord`: deep + measured + only `audits/` changed since → its name; one source file changed → null; quick tier → null; commit not an
    ancestor (an orphaned sha) → null; no records → null.
- [ ] **Step 2:** FAIL. **Step 3:** implement (git through `gitSafe`). **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): add the round's deterministic decide step`.

### Task 5: Round and loop state

**Files:**
- Create: `docs/subsystems/improve-json.md` (written first, spec §6), `skills/improve/round.mjs`, `skills/improve/loop-state.mjs`,
  `skills/improve/test/round.test.mjs`, `skills/improve/test/loop-state.test.mjs`, `skills/improve/test/contract-docs.test.mjs`

**Interfaces:**
- Produces (round.mjs): `validateRound(obj): string[]` (empty = valid) and `readRound(file): { round } | { error }`. `round.json` contract (§5 step 5,
  written as the session's last act): `schema` 1; `round` (int ≥ 1); `run` (record file name); `reused` (bool); `stop` (null | `reached` | `stalled` |
  `needs-human`); `findings[]` `{ id, severity, outcome: "addressed"|"disputed"|"skipped", note }`; `choices[]` (strings, the fix-choice log); `checks`
  `{ command, result: "pass"|"fail", tail }` (null in an audit-only round); `prs` `{ audit: {title, body} | null, fix: {title, body} | null }`.
- Produces (loop-state.mjs): `loopDir(amHome, loopId)`, `newLoopId(date: Date, dim, sha) → "<YYYYMMDDTHHMMSS>-<dim>-<sha7>"`,
  `writeLoop(dir, loop)` (atomic: temp file in the same dir + `rename`), `readLoop(dir): { loop } | { error }`, `validateLoop(loop): string[]`,
  `isRunning(loop, { kill = process.kill }): boolean` (no `outcome` and pid alive by signal 0), `findLoops(amHome, repo, dim?): { dir, loop }[]` newest
  first; without `dim`, every loop of the repo. `loop.json` fields exactly as §6, plus `conflicts` (string[]) when a PR ended conflicted.
- `amHome(env)`: reuse `registryFile`'s resolution from `skills/audit/register.mjs` (its directory), not a second copy.

- [ ] **Step 1: Write the failing tests.**
  - `validateRound`: a full valid example → `[]`; each of `schema` 2, `round` 0, `stop: "budget"`, an outcome `fixed`, `checks.result: "ok"`, missing
    `prs` → one error naming the field. Consistency (§5 step 3, the stop table): a `findings[]` entry with `severity: "Critical"` and `stop` not
    `needs-human` → error; a non-empty `findings[]` that is all `disputed`/`skipped` with `stop` not `needs-human` → error; `stop: "reached"` with any
    `addressed` finding → error (reached is decided at step 2, before any fix).
  - `newLoopId(new Date("2026-12-04T09:05:07Z"), "docs", "1ddbded9…")` → `20261204T090507-docs-1ddbded` (UTC).
  - `contract-docs.test.mjs` (pattern of `skills/audit/test/contract-docs.test.mjs`): `improve-json.md`'s `*checked*` marks are exactly the fields
    `validateLoop` / `validateRound` reject on, and its JSON example parses and validates.
  - `validateLoop` accepts `improve-json.md`'s example (read from the doc, not copied) and rejects the absence of each
    checked field: `schema`, `loopId`, `dimension`, `status`, `target.score`, `rounds` (non-array too); `schema` 2 → refused.
  - Review Focus 3: `readLoop` on a truncated file → `{ error }` with a one-line message; `writeLoop` leaves no temp file behind, and over
    an existing `loop.json` the file's inode changes (`fs.statSync(...).ino`) — a replace by `rename`, not an in-place write.
  - `isRunning`: outcome set → false; no outcome + live pid → true; no outcome + `kill` throwing `ESRCH` → false.
  - `findLoops` over 2 repos × 2 dimensions (4 loops, distinct `startedAt`): `(repoA, "docs")` → only repoA's docs loop; `(repoA)` → repoA's two,
    newest first; repoB's never appear.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): add round.json and loop.json state`.

### Task 6: Stop rules

**Files:**
- Create: `skills/improve/stop.mjs`, `skills/improve/test/stop.test.mjs`

**Interfaces:**
- Produces: `afterRound({ round: RoundJson, n, maxRounds, fixCommits: number, final: boolean, priorOutcome?: string }):
  { outcome: "reached"|"needs-human"|"budget"|"stalled"|null, needsFinalAudit: boolean }` — `null` means next round. Failures (`failed`, `stopped`) are
  the driver's, not this function's.

- [ ] **Step 1: Write the failing tests**, one per §5 table row, in table order (`maxRounds` 3 throughout; `n` 1 unless stated):
  - `stop: "reached"` → `reached`, no final audit.
  - `stop: "needs-human"`, fix commits > 0 → outcome pending `needs-human`, `needsFinalAudit: true`; with 0 fix commits → `needs-human`, no final audit.
  - `n` 3, no stop, commits > 0 → `budget` pending, `needsFinalAudit: true`; `n` 2, same → `null`.
  - `n` 3, `stop: "needs-human"`, commits > 0 → `needs-human` (not `budget`), `needsFinalAudit: true`.
  - `n` 3, no stop, `fixCommits === 0` → `stalled` (not `budget`), no final audit.
  - `stop: "stalled"` → `stalled`; no stop and `fixCommits === 0` → `stalled`.
  - otherwise → `null`.
  - Final session (`final: true`, `priorOutcome: "budget"`): `stop: "reached"` → `reached`; `stop: "stalled"` → `budget` stands; same with
    `priorOutcome: "needs-human"` → `needs-human` stands (§5, review 2-1).
  - Precedence: `stop: "reached"` on the last round beats `budget`.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): add the loop's stop rules`.

### Task 7: GitHub states and preflight

**Files:**
- Create: `skills/improve/github.mjs`, `skills/improve/preflight.mjs`, `skills/improve/test/github.test.mjs`, `skills/improve/test/preflight.test.mjs`

**Interfaces:**
- Produces (github.mjs): `classifyPr(view): "merged"|"closed"|"conflicted"|"behind"|"pending"|"green"|"red"` from
  `gh pr view <n> --json state,mergeStateStatus,statusCheckRollup` output; `failingChecks(view): { name, link }[]`; `repoSlug(runner, dir): string|null`.
  A runner is `(cmd: string, args: string[], opts) => { status, stdout, stderr }`.
- Produces (preflight.mjs): `preflight({ repoDir, dim, amHome, runner }): string | null` — the first refusal's one-line message, or null.

- [ ] **Step 1: Write the failing tests.**
  - `classifyPr`: `state: MERGED` → merged; `CLOSED` → closed; `mergeStateStatus: DIRTY` → conflicted; `BEHIND` → behind; Review Focus 4: `UNKNOWN` →
    pending. Per check, in this order: not completed (a check run whose `status` is not `COMPLETED`, so its `conclusion` is empty; a status context
    whose `state` is `PENDING`, `EXPECTED`, `WAITING` or `REQUESTED`) → pending; completed `SUCCESS`/`SKIPPED`/`NEUTRAL` → green; any other completed
    conclusion or state (`FAILURE`, `CANCELLED`, `TIMED_OUT`, `ERROR`, …) → red. Cases: one check `IN_PROGRESS` with empty conclusion, rest green →
    pending (incl. `tests-sync / check`); all green → green; `tests-sync / check` failing with the three `ci / …` green → red.
    Precedence: merged/closed > conflicted > behind > red > pending > green. Empty `statusCheckRollup` (checks not yet registered after a push) →
    pending, never green. `BLOCKED`/`CLEAN`/`UNSTABLE`/`HAS_HOOKS` → classified by the checks alone (a `BLOCKED` with all green is `green`; the merge
    call then reports any refusal). A completed `ACTION_REQUIRED`, `STARTUP_FAILURE` or `STALE` → red.
  - `preflight`, one test per §4 condition in this order, each asserting its message names what to fix: unknown dimension; no GitHub remote; `gh auth
    status` non-zero; `allow_auto_merge` false; a running loop for the same repo, any
    dimension (`findLoops(amHome, repo)` + `isRunning`; a running loop on another repo does not refuse — spec §4: two loops on one repo collide on
    `audits/coverage.json`); no run record in `audits/`; newest record's
    `state.dims[dim].status === "not-applicable"`; repo not in the registry (`identityOf(repoDir)` compared with registry paths). All met → null.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): classify PR states and add the preflight`.

### Task 8: The round skill and specialists

**Files:**
- Create: `skills/improve-round/SKILL.md`, `skills/improve/references/specialists.md`, `skills/improve/test/skill-doc.test.mjs`
- Modify: `skills/improve/round.mjs` (add `validateCiFix`), `skills/improve/test/round.test.mjs`

**Interfaces:**
- Consumes: `decide.mjs` CLI (Task 4), `round.json` contract (Task 5).
- Produces: the prompt contract the driver sends: `/improve-round <dim> round <n> of <N> target <score> loop <loopDir> [prev <runFile>] [final]
  [resume-audit <runFile>]`, and for the CI-fix session `/improve-round <dim> ci-fix round <n> loop <loopDir> log <logFile>`.
- Produces: the CI-fix output `ci-fix-r<n>.json` in the loop dir: `{ schema: 1, round, checks: { command, result, tail }, note }`, validated by
  `validateCiFix(obj): string[]` added to `round.mjs` (Task 5's module).

- [ ] **Step 1: Write the failing tests.** In `round.test.mjs`, `validateCiFix`: a valid example → `[]`; missing `checks`, `schema` 2,
  `checks.result: "ok"` → one error each. The doc test (`skill-doc.test.mjs`, pattern of `skills/audit/test/skill-doc.test.mjs`): `improve-round/SKILL.md` names
  `decide.mjs`, `round.json`, every `round.json` field of Task 5, the three `stop` values, `--trusted`, "never push", `references/dimensions.md` as
  `skipped: needs a spec`, and `skipped: needs a person` for a Critical,
  the `stop: "failed"` handling (`stop: null` and the reason in `choices`),
  and a `ci-fix` section naming `ci-fix-r<n>.json`; `specialists.md` has a `## docs` section with exactly the four headings
  *Skill*, *Fix step*, *Guardrails*, *Done check*.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Write `improve-round/SKILL.md`** (wording is the builder's, §10), following §5 steps 1–5 exactly: unattended, no questions; step 1 via
  `/audit deep <dim>` with `--trusted` unless `decide`'s `reusableRecord` (or `resume-audit`) names a record; commit `audits/` on
  `improve/<loopId>/r<n>-audit` without editing; step 2 = run `decide.mjs` and obey its `stop` — on
  `stop: "failed"` write `round.json` with `stop: null`, `findings: []`, no fix branch, and decide's `reason` as the one `choices` entry, then end
  (the driver re-checks the record with `dimScore` and ends `failed`); step 3 fix rules (addressed / disputed / skipped,
  Critical never fixed, two-forms rule, no deleting true content, never touch `audits/`), fixes left uncommitted; step 4 stamps only for `docs` with a
  docs-sync plan (§5 step 4, §8); commit fixes on `improve/<loopId>/r<n>-fix`; run the repo's checks (`pnpm test` here) and record `checks`; step 5
  write `round.json` last. `final` → steps 1, 2 and 5 only. `ci-fix` mode (spec §5): on the round's fix branch, read the failing check's log file,
  fix only what it shows (never `audits/`), commit, run the checks, write `ci-fix-r<n>.json` last. Never push, open a PR, merge, or run
  anything in the background. Frontmatter description says it is dispatched by `/improve`'s driver, not typed.
- [ ] **Step 4: Write `specialists.md`** `## docs` per §7 (Skill: docs-sync; Fix step: maintenance pass over non-current planned docs before the
  findings, at the base commit; Guardrails: docs-sync's hard guardrails, stamping only per §5 step 4; Done check: the docs-sync checker reports no hard
  failure).
- [ ] **Step 5:** PASS. **Step 6: Commit** `feat(improve): add the improve-round skill and the docs specialist`.

### Task 9: The driver (`loop.mjs`)

**Files:**
- Create: `skills/improve/loop.mjs`, `skills/improve/test/loop.test.mjs`

**Interfaces:**
- Consumes: everything above.
- Produces CLI: `node loop.mjs start --repo <dir> <request tokens…>` (parse + preflight; on refusal print the message, exit 1; else create the loop dir
  and `loop.json`, spawn `loop.mjs run --loop <dir>` detached with `nohup`-equivalent `spawn(..., { detached: true, stdio })` + `unref`, print the loop
  dir and log path, exit 0); `node loop.mjs run --loop <dir>` (the driver; resumes when `loop.json` has a `step`); `node loop.mjs status --repo <dir>`
  (one line per loop: id, status, round, outcome). `start` on a repo+dimension whose newest loop has no `outcome` and a dead pid prints
  `unfinished loop <loopId> (round <n>, <at>): run "loop.mjs resume --loop <dir>" or "loop.mjs abandon --loop <dir>"` and exits 3, starting nothing.
  `node loop.mjs resume --loop <dir>` spawns `run` detached, as `start` does (refused, exit 1, when the loop is running or finished);
  `node loop.mjs abandon --loop <dir>` sets `outcome: "stopped"`, `reason: "abandoned; worktree kept at <path>"`, `endedAt`, and touches no branch
  or PR.
- Produces: `runLoop({ dir, runner, spawnSession, install, now, sleep }): Promise<loop>` — every side effect injected; the CLI wires the real ones.

- [ ] **Step 1: Write the failing tests** with a scripted runner (a queue of `{ match, result }` for `git`/`gh`) and a fake `spawnSession` that writes
  a given `round.json` and makes given commits in the worktree:
  - one round, `stop: "reached"` at step 2 → no fix PR, outcome `reached`, `rounds[0].final` absent.
  - round 1 fixes merged, round 2 `stop: "reached"` → 2 audits PRs (round 2's reused when `reused: true` → no audits PR), outcome `reached`.
  - `max 1`: round 1 fixes merged → final audit-only session (`final` in its prompt), `rounds[1].final === true`, outcome `budget`; same with the final
    session reporting `reached` → `reached`.
  - fix PR: behind → local `git merge origin/main` + push (assert no `gh pr update-branch` call), then green → `gh pr merge --squash`; red → one CI-fix
    session, then green → merged; red twice → `failed`, PR left open; behind then red → the CI-fix session runs on the updated head.
  - audits PR red → `failed`, no CI-fix session. Conflicted → `failed`, `conflicts` filled. Closed → `stopped`. `gh pr merge` refused → `failed`.
  - install failure → `failed` before any session; session exits with no or invalid `round.json` → `failed`; `checks.result: "fail"` → `failed`.
  - CI-fix session exits with no or invalid `ci-fix-r<n>.json`, or `checks.result: "fail"` → `failed`, nothing pushed; valid and `pass` → the
    driver pushes the new commit and waits again.
  - Review Focus 5 / resume: `loop.json` at `step: { round: 1, at: "pr-fix" }` with the recorded PR `MERGED` on GitHub → no push, measuring continues;
    `at: "session"` with a committed local audits branch → worktree's uncommitted changes discarded, session respawned with `resume-audit <runFile>`;
    `at: "session"` without that commit → respawned without `resume-audit` (step 1); `at: "pr-audit"` with the PR open → no new push or PR, waiting
    resumes on the recorded number; `at: "ci-fix"` → the CI-fix session respawns once (the one allowed), then a red ends `failed`.
  - CLI: `start` with a dead unfinished loop → exit 3 and the message above; `resume` on a running loop → exit 1; `abandon` → `outcome: "stopped"`.
  - a round whose `round.json` names a record with no score for the dimension → `failed`, `reason` contains `no score for docs`.
  - after a PR merges, its round branch is deleted on the remote when GitHub kept it (`git push origin --delete` seen once; not when already gone).
  - local update merge conflicts (`git merge origin/main` non-zero) → `failed`, PR left open, `conflicts` filled.
  - a `gh` call failing once then succeeding → continues (one retry); failing twice → `failed` with that step in `reason`.
  - a session or check wait past its timeout (fake `now` advanced past it) → `failed`, `reason` names the timeout.
  - every phase change rewrites `loop.json` (count writes ≥ the phases seen); `outcome` and `reason` set and `endedAt` stamped at the end; worktree
    removed on a finished loop, kept and named in `reason` on `failed`/`stopped`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: Implement.** Worktree per round: `git fetch origin`, `git worktree add --detach <loopDir>/wt-r<n> origin/<default>` (default branch from
  `gh repo view --json defaultBranchRef`). Install per §5: `pnpm install --frozen-lockfile` for `pnpm-lock.yaml`, `npm ci` for `package-lock.json`,
  nothing without a lockfile. Session spawn (real wiring): `claude -p "<prompt>" --output-format stream-json --verbose --permission-mode auto -n
  "improve <loopId> r<n>"` in the worktree, stdout/stderr to `logs/r<n>.jsonl` / `.err`, following backlog-manager's dispatch line (§10). Every
  `git`/`gh` call retried once on non-zero before `failed`. Poll interval and timeouts are the builder's (§10); pass `sleep` in so tests do not wait.
  PR bodies from `round.json` `prs`. CI-fix log: `gh run view <runId> --log-failed` for the failing check (run id from its `link`) into
  `logs/r<n>-ci.log`, passed as `log`. After each merge, delete the round branch on the remote if it still exists.
- [ ] **Step 4:** PASS. **Step 5: Commit** `feat(improve): add the loop driver`.

### Task 10: The `improve` skill

**Files:**
- Create: `skills/improve/SKILL.md`
- Modify: `skills/improve/test/skill-doc.test.mjs`

- [ ] **Step 1: Extend the doc test:** `improve/SKILL.md` documents the invocation table of §4 verbatim (`/improve tests`, `to B` · `to 85`,
  `max 2`), names `loop.mjs start` and `status`, says it does not wait for the loop, and that resume of a dead loop is asked interactively.
- [ ] **Step 2:** FAIL. **Step 3:** write the skill: parse via `loop.mjs start` (it prints refusals), report the loop dir and log; on an existing
  unfinished loop with a dead pid, ask (AskUserQuestion) resume or abandon; `status` on request. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): add the /improve skill`.

### Task 11: Wiring, module graph and docs

**Files:**
- Modify: `package.json` (`test:skill`), `.tests-sync/plan.json` (`skill` suite command), `.claude-plugin/plugin.json` (version `0.4.0`),
  `.claude-plugin/marketplace.json` (its plugin `description` names `/improve`; it has no version field), `docs/.docs-sync.yml` (two `docs:` entries;
  `out-of-scope` for `skills/improve/SKILL.md`, `skills/improve-round/SKILL.md`, `skills/improve/references/`),
  `skills/audit/test/module-graph.test.mjs`, `docs/overview.md`, `README.md`, `CLAUDE.md`
- Create: `docs/subsystems/improve-skill.md`

- [ ] **Step 1: Failing test** in `module-graph.test.mjs`: no file under `skills/audit/` imports from `skills/improve/`; `skills/improve/*.mjs` import
  only built-ins, siblings and `../audit/{grade,dimensions,run-schema,report-name,cli,git,identity,register}.mjs`.
- [ ] **Step 2:** run it — it passes or fails depending on Tasks 3–9; fix any stray import, then PASS.
- [ ] **Step 3:** `test:skill` and the tests-sync `skill` suite both gain `'skills/improve/test/*.test.mjs'` (changed together, CLAUDE.md).
- [ ] **Step 4: Docs.** (`improve-json.md` already exists from Task 5.) `improve-skill.md`: mechanism, interfaces, invariants (one-way dependency, never edits
  `audits/`, never merges red, Critical never fixed unattended). Overview map, README "what the plugin holds", CLAUDE.md (`skills/improve/` in the
  zero-dep rule and the test line). Do **not** stamp: this branch changes the docs' sources, so the stamps are set after the squash merge (docs-sync,
  *stamp after the merge*). Add `improve-skill.md` to the audit `contract-docs.test.mjs` list if that test enumerates contract docs.
- [ ] **Step 5:** `pnpm test` → PASS; `node skills/docs-sync/tools/provenance.mjs --repo .` → no dead link, no plan drift (stale / unstamped allowed).
- [ ] **Step 6: Commit** `feat(improve): wire the improve skills into the plugin and docs`.

### Task 12: Verify

- [ ] **Step 1:** `pnpm typecheck && pnpm build && pnpm test` → all green.
- [ ] **Step 2:** Fresh-session read of `improve-round/SKILL.md` (§9): dispatch one subagent with only that file and §5 of the spec; it reports any step
  it could not execute from the text alone; fix the SKILL.md.
- [ ] **Step 3:** `node skills/improve/loop.mjs start --repo . docs to F` → refusal naming the allowed forms; `… start --repo <empty tmp dir> docs` → the
  no-GitHub-remote refusal. No loop is actually run on this branch.
- [ ] **Step 4:** The live acceptance `/improve tests max 1` (§9) pushes and merges, so it runs only after this branch is merged and the user releases
  it; record it as a held follow-up, together with the post-merge docs stamp PR.
