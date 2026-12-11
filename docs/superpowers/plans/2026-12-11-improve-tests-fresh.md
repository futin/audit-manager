# `/improve tests` measures fresh and runs the fix pass (PR 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This plan gives behaviour, wording to pin and exact test cases, never literal prose to paste** (user rule): write the skill text yourself and disagree
> with the plan where the code says otherwise.

**Goal:** Every `/improve tests` round, and every `/improve measure` that includes `tests`, grades tests coverage from a fresh `tests-sync measure --json`
at its base commit instead of the stamp; and a round runs PR 3's fix pass (unattended mode) on the open `tests-sync:` findings.

**Architecture:** Skill prose only, pinned by doc tests: `skills/improve-round/SKILL.md` steps 0–1, a `## tests` section in
`skills/improve/references/specialists.md`, and the Measure section of `skills/improve/SKILL.md`. `loop.mjs`, `decide.mjs`, `round.mjs` and `stop.mjs` do
not change (spec §3). `/audit` already accepts `--tests-coverage <file>` (#158).

**Tech Stack:** markdown skills; `node:test` doc tests in `skills/improve/test/skill-doc.test.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-07-tests-specialist-design.md` §5 and §9. Depends on PR 3 (`docs/superpowers/plans/2026-12-11-tests-sync-fix.md`)
being merged or this branch being stacked on it.

## Global Constraints

- Coverage file paths: a round writes `<loopDir>/coverage-r<n>.json`; a Measure writes `<AM_HOME>/improve/<loopId>/coverage.json`. Never inside the repo.
- Every measure runs in the foreground with Bash `timeout` 600000; no background command.
- Round clock: step 0 writes `date -u +%s` to `<loopDir>/session-r<n>.start` (overwrite) in every session, resumed ones too.
- Fix step constants: batch limit **3 files**; start no new file after **50 minutes** from the clock; session limit 90 min (`loop.mjs` `sessionMs`).
- Nothing in a round or a Measure stamps `.tests-sync/snapshot.json`.
- Exact `note` strings (spec §5.2): `suite red at base: <names>`, `batch limit`, `time budget`, `raised lines <a>→<b>%, branches <c>→<d>%; still below`,
  `needs a person: outside test files`, `needs a person: plan exclude`, `reverted: suite <name> red`, `product bug, see choices`.

## Review Focus

1. **`resume-audit` with a missing or other-commit `coverage-r<n>.json`** — the fix step re-measures at `<base>` before it starts, never uses a stale file. Task 1.
2. **`/improve measure` with no dimension words** (all dimensions) — counts as including `tests`. Task 3.
3. **A repo without `.tests-sync/plan.json`** — round and Measure behave exactly as today (reuse check runs, no measure, generic fixer). Tasks 1–3.
4. **A round whose fix step addressed nothing** — round.json `stop` `needs-human` (round.mjs already refuses otherwise; the section must say it). Task 2.
5. **The generic fixer and the tests pass touching the same test file** — the tests pass runs first; the guard runs over the combined diff. Task 2.

---

### Task 1: `improve-round` — clock, no reuse, measure before the audit

**Files:**
- Modify: `skills/improve-round/SKILL.md` (step 0, step 1, step 3's specialist paragraph only if it needs the coverage path)
- Test: `skills/improve/test/skill-doc.test.mjs`

Content (spec §5.1): step 0 gains the clock line. Step 1 gains a *tests with a plan* block before the reuse check: skip `--reusable`; measure whenever
`coverage-r<n>.json` is absent or does not parse to `{ schema: 1, commit, suites, files }` with `commit` = `<base>`; exit 1 → go on (the audit files
*suites failed*); exit 2 → end without round.json naming stderr's last line; killed at the timeout → end without round.json,
`tests-sync measure took over 10 min`; `git status --porcelain` not empty after it → end without round.json naming the paths; then run
`/audit deep tests --no-trace --tests-coverage <loopDir>/coverage-r<n>.json`; if the record's census reports `coverage file unusable`, end without round.json.
With `resume-audit`, still ensure the file exists at `<base>` (the fix step's baseline).

- [ ] **Step 1: Write failing doc tests:**
  - `step 0 writes the session clock` — step 0 contains `session-r<n>.start` and `date -u +%s`.
  - `step 1 measures fresh for tests with a plan` — step 1 contains `.tests-sync/plan.json`, `coverage-r<n>.json`, `measure --json`, `--tests-coverage`,
    `timeout` `600000`, `took over 10 min`, and says the `--reusable` check is skipped for that case.
  - `the round never stamps tests` — the whole file has no instruction to run `measure --stamp` (regex `/measure --stamp/` absent, or only in a "never" line).
- [ ] **Step 2:** `node --test skills/improve/test/skill-doc.test.mjs` — new tests FAIL.
- [ ] **Step 3:** Edit the skill.
- [ ] **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): tests rounds measure coverage fresh before the audit`.

### Task 2: `specialists.md` `## tests`

**Files:**
- Modify: `skills/improve/references/specialists.md`
- Test: `skills/improve/test/skill-doc.test.mjs`

Content: spec §5.2, under exactly `### Skill`, `### Fix step`, `### Guardrails`, `### Done check`. *Skill* points at `$CLAUDE_SKILL_DIR/../tests-sync/SKILL.md`
(its *Unattended* section) and `tools/tests-sync.mjs`; applies only with `.tests-sync/plan.json`. *Fix step*: red at base, worklist
`--numbers <loopDir>/coverage-r<n>.json --findings <file of the open tests-sync: keys> --limit 3`, the 50-minute cut-off from `session-r<n>.start`, the
per-file filter, judgment findings by the generic fixer plus the guides and filter steps 1, 2, 4; outcomes and the "goes on only when one finding is
addressed" rule. *Guardrails*: `guard --round`, never edit `plan.json`, never stamp (incl. CI-fix mode). *Done check*: all suites green under the plan's
commands, revert newest-first until green.

- [ ] **Step 1: Write failing doc tests:**
  - `specialists.md has a ## tests section with exactly the four headings` — same shape as the docs test; the section mentions `tests-sync`.
  - `the tests section pins its constants and notes` — contains `--limit 3` (or `3 files`), `50 minutes`, `session-r<n>.start`, `guard --round`, and every
    note string from Global Constraints.
- [ ] **Step 2:** FAIL. **Step 3:** write the section. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): a tests specialist runs the tests-sync fix pass each round`.

### Task 3: `/improve measure` measures fresh

**Files:**
- Modify: `skills/improve/SKILL.md` (*Measure* step 5, and the audits PR body line in step 7)
- Test: `skills/improve/test/skill-doc.test.mjs`

Content (spec §9 first bullet): when the Measure words name `tests` or no dimension at all, and the repo has `.tests-sync/plan.json`, run
`tests-sync.mjs measure --json <AM_HOME>/improve/<loopId>/coverage.json` in the worktree first (timeout 600000) and add `--tests-coverage <that file>` to
the `/audit` call. Exit 1 → still pass it. Exit 2, timeout, or a dirty tree → run `/audit` without it and add one line to the audits PR body:
`tests graded from the stamp: fresh measure <failed: reason>`.

- [ ] **Step 1: Write failing doc test** `measure measures tests fresh` — the Measure section contains `coverage.json`, `measure --json`,
  `--tests-coverage`, `600000`, and `graded from the stamp`.
- [ ] **Step 2:** FAIL. **Step 3:** edit. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(improve): a Measure that includes tests grades from a fresh measure`.

### Task 4: branch close

- [ ] `node --test 'skills/improve/test/*.test.mjs' 'skills/tests-sync/test/*.test.mjs'` — PASS. No full `pnpm test`.
- [ ] Open the PR: `feat(improve): tests rounds and Measures grade from fresh coverage`; template body; `## What's new` (rounds and Measures measure
  fresh; tests rounds write tests via the fix pass); `## Verification` (suites run; the proof is a live run, below).
- [ ] After merge, the user's proof (spec §7): `/improve measure tests` on audit-manager (expect the ~150 `unmeasured` rows gone), then `/improve tests max 3`
  here or on lookout after its bootstrap. Not run by the implementer: it spends real sessions and merges PRs.
