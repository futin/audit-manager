# docs-sync into the plugin (PR 1 of 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The `/docs-sync` skill ships from this repo's plugin, byte-for-byte the skill that runs today except for the path it names itself by.

**Architecture:** A copy of the user-level skill directory into `skills/docs-sync/`, with only its self-path strings reworded to `$CLAUDE_SKILL_DIR`. The
repo's own test run, docs-sync plan, instructions and plugin manifests learn that a second skill exists. No behaviour changes anywhere.

**Tech Stack:** Node ESM, built-ins only (`node --test`); pnpm scripts; markdown.

**Spec:** `docs/superpowers/specs/2026-12-01-docs-one-truth-design.md` — this plan implements §4 and the *Move* line of §9. Read §3 too.

**This plan gives behaviour and exact test cases, never literal code.** Where it names a string, the string is exact; everything else is yours to write,
and you may contest a case by saying why. Sizes are soft: do not compress a rule away to keep a step short.

## Global Constraints

- Branch `feat/docs-sync-in-plugin` in its own worktree, cut from `origin/main`. Never commit on `main`. The spec and this plan live on
  `docs/improve-loop-spec`; if that branch is not merged yet, cut from it instead and say so in the PR.
- **A move, not a rewrite.** `skills/docs-sync/tools/provenance.mjs` and `provenance.test.mjs` differ from their sources only in the comment lines Task 1
  names. No assertion, no code line, no formatting changes (the file has its own style: single quotes, no semicolons — keep it).
- Everything under `skills/` is zero-dependency Node ESM: built-ins only, no import from the root `package.json`'s dependencies.
- Authored prose wraps at 160 columns; commit bodies at 72. Do not reflow text you did not otherwise change.
- The source is `~/.claude/skills/docs-sync/` (`~/.claude/skills` itself is a symlink into `~/claude-global/skills`). **Read it, never write it.**
  Deleting the old copy is a rollout step the user does (below), not part of this plan.
- **The spec must be approved before Task 2 step 2.** That step edits `docs/.docs-sync.yml`, whose header asks for edits through bootstrap only, after sign-off;
  the spec's approval is that sign-off. If the spec's status line (`:3`) still reads `draft`, stop and ask the user before the edit.
- Do not stamp any doc (`--stamp`) in this PR: docs-sync's rule is that a doc is stamped only after it was read against its sources.
- PR title is a Conventional Commit, `feat(docs-sync): ship the skill from the plugin`; the body is built from `.github/pull_request_template.md` and
  keeps `## What's new` and `## Verification`. Push and PR only when the user asks.

## Review Focus

1. **Symlinked invocation.** A skill directory may be reached through a symlink (`~/.claude/skills` is one; the plugin cache is a copy); a run through a
   symlinked `tools/` directory must print the report and exit by it. Pinned by the existing test
   `invoked through a symlink, the report still runs and a dead link still exits 1` (`provenance.test.mjs`, the test that follows the comment Task 1
   rewords) — it must still be in the file and pass.
2. **A stale self-path.** Any `~/.claude/skills/docs-sync` left in the shipped skill sends a model to a file that will not exist. Pinned by Task 1's new
   test.
3. **This repo's own checker run.** Five new markdown files under `skills/docs-sync/` must not turn this repo's report red (`unaccounted`). Pinned by
   Task 2's verification step.
4. **The test glob.** `pnpm test:skill` must actually execute the 90 moved tests, not silently match nothing. Pinned by Task 1 step 5's expected count.
5. **Identical report.** The moved checker prints exactly what the old one prints for this repo. Pinned by Task 3.

---

### Task 1: Move the skill and reword its self-path

**Files:**
- Create: `skills/docs-sync/SKILL.md`, `skills/docs-sync/references/authoring.md`, `skills/docs-sync/references/bootstrap.md`,
  `skills/docs-sync/references/migration.md`, `skills/docs-sync/references/subagent-brief.md`, `skills/docs-sync/tools/provenance.mjs`,
  `skills/docs-sync/tools/provenance.test.mjs` — each copied from the same relative path under `~/.claude/skills/docs-sync/`
- Modify: `package.json:17` (`test:skill`)
- Test: `skills/audit/test/skill-doc.test.mjs` (one new test)

**Interfaces:**
- Consumes: nothing.
- Produces: `skills/docs-sync/tools/provenance.mjs` with the exports it has today (`LAYOUT`, `KINDS`, `PLAN_PATH`, `trackedDocs`, `statusOf`,
  `readPlan`, `parsePlan`, `kindViolations`, `planDrift`, `overlapWarnings`, `checkLinks`, `main`, …) — the two later plans import from this path.

- [ ] **Step 1: Write the failing test** in `skills/audit/test/skill-doc.test.mjs`: `skills/docs-sync ships and names no path under ~/.claude/skills`.
  It asserts (a) `skills/docs-sync/SKILL.md` and `skills/docs-sync/tools/provenance.mjs` exist, and (b) no file under `skills/docs-sync/` (walk it,
  every file) contains the substring `.claude/skills/docs-sync`.

- [ ] **Step 2: Run it** — `node --test skills/audit/test/skill-doc.test.mjs`. Expected: the new test FAILS (directory missing); the others pass.

- [ ] **Step 3: Copy the seven files** with `cp -R` semantics (contents only, no symlink). Then reword exactly these lines and nothing else:

  | File | Line (in the source) | Today | Becomes |
  |---|---|---|---|
  | `SKILL.md` | 42, 121, 144, 199 | `node ~/.claude/skills/docs-sync/tools/provenance.mjs …` | `node "$CLAUDE_SKILL_DIR/tools/provenance.mjs" …` (arguments unchanged) |
  | `references/authoring.md` | 90 | same command form | same replacement |
  | `references/bootstrap.md` | 9 | `` `~/.claude/skills/docs-sync/tools/provenance.mjs` `` | `` `$CLAUDE_SKILL_DIR/tools/provenance.mjs` `` |
  | `tools/provenance.mjs` | 5, 6 (usage comments) | `node ~/.claude/skills/docs-sync/tools/provenance.mjs` | `node "$CLAUDE_SKILL_DIR/tools/provenance.mjs"` |
  | `tools/provenance.test.mjs` | 413–414 (a comment; its first sentence runs over both lines) | "SKILL.md tells everyone to run the script as ~/.claude/skills/docs-sync/tools/provenance.mjs, and ~/.claude/skills is a symlink into the repo that holds it." | line 413: "SKILL.md has the script run from the skill's own directory, which may be reached through a symlink (e.g. `~/.claude/skills`)."; line 414 loses its leading "holds it. " and is otherwise untouched — no rewrap |

  Add one sentence to `SKILL.md`, directly before its first reworded command: `$CLAUDE_SKILL_DIR` is this skill's base directory, handed to you when the
  skill loads — the wording `skills/audit/SKILL.md:116` uses for the same variable.

- [ ] **Step 4: Point the skill suite at the second folder.** `package.json` `test:skill` runs `node --test` over both globs:
  `'skills/audit/test/*.test.mjs'` and `'skills/docs-sync/tools/*.test.mjs'`, one `node --test` invocation.

- [ ] **Step 5: Run** `pnpm test:skill`. Expected: PASS, and the summary's `tests` count is exactly 90 higher than on the base commit (run it there
  first and note the number; the moved file holds 90 `test(` calls). A count that did not move means the glob matched nothing.

- [ ] **Step 6: Prove the move is pure.** `diff` each of the seven files against its source: the only differing lines are the ten of Step 3 plus the one
  added sentence. Paste the diff line counts into the commit body's verification note.

- [ ] **Step 7: Commit** — `feat(docs-sync): move the skill into the plugin`; body: copied from `~/.claude/skills/docs-sync`, path strings only.

### Task 2: Tell the repo it has a second skill

**Files:**
- Modify: `docs/.docs-sync.yml` (the `out-of-scope:` list)
- Modify: `CLAUDE.md:3-9`
- Modify: `README.md:3`, `README.md:28` (intro sentence, *Layout* list)
- Modify: `docs/overview.md:3-7` (the intro), the last *Architecture* bullet (`:45-46`)
- Modify: `.claude-plugin/plugin.json:3-4`, `.claude-plugin/marketplace.json:8`

**Interfaces:**
- Consumes: Task 1's `skills/docs-sync/`.
- Produces: nothing code reads.

- [ ] **Step 1: See it fail.** Run `node skills/docs-sync/tools/provenance.mjs --repo .`. Expected now: a `layout: 5 violation(s)` block of `unaccounted:`
  lines, one per markdown file under `skills/docs-sync/`, and exit 1.

- [ ] **Step 2: Plan file.** Add two `out-of-scope:` entries, placed after the `skills/audit/test/` entry, in the file's existing form:
  `skills/docs-sync/SKILL.md` — reason `the skill's own instructions, not a reference doc`; `skills/docs-sync/references/` — reason
  `the skill's reference prose, read by the skill at run time`. Nothing else in the file changes.

- [ ] **Step 3: Re-run the checker.** Expected: `docs-sync — 8 doc(s) tracked, plan: docs/.docs-sync.yml (standard-1)`, the eight doc rows Step 1 printed, no
  `layout:` block, no dead-link block, exit 0. On a base at or after `9a3d6e0` the docs are stamped: a row reads `current`, or `stale` when this
  branch changed one of its sources. Neither is a failure, and nothing is stamped in this PR.

- [ ] **Step 4: `CLAUDE.md`.** Three rules widen; keep each a single bullet:
  - line 3: the zero-dependency rule names `skills/audit/` **and** `skills/docs-sync/`.
  - line 5: the skill suite is `node --test` over `skills/audit/test/*.test.mjs` and `skills/docs-sync/tools/*.test.mjs`.
  - lines 7–9: `skills/docs-sync/tools/provenance.mjs` is the exception to both halves of the CLI rule — it keeps its own entry guard (which compares
    real paths, as `isMain` does) and its own hand-rolled flag parsing — named beside `register.mjs` and `import-legacy.mjs`.

- [ ] **Step 5: `README.md` and `docs/overview.md`.** Each says, where it introduces the plugin, that the plugin holds two skills: `/audit`, and
  `/docs-sync` (keeps reference docs in line with the code by each doc's provenance stamp, against `docs/.docs-sync.yml`). README's *Layout* list gains
  a `skills/docs-sync/` line (`SKILL.md`, `references/`, `tools/provenance.mjs` and its test). The overview's "The plugin ships only the skill" bullet
  becomes "…only the skills". Do not add a subsystem doc for docs-sync and do not touch the stamps at the bottom of either file.

- [ ] **Step 6: Manifests.** Both descriptions name both skills (one line, e.g. the audit phrase, then `and docs-sync (/docs-sync) for reference
  docs`). `plugin.json` `version`: `0.2.0` → `0.3.0`.

- [ ] **Step 7: Run** `pnpm test`. Expected: PASS, the app suite's `test/bin/plugin-sync.test.ts` included.

- [ ] **Step 8: Commit** — `feat(docs-sync): register the skill in the repo's docs, plan and manifests`. The body states that the edit to
  `docs/.docs-sync.yml` was signed off by the approved spec (`2026-12-01-docs-one-truth-design.md` §4): the file's header asks for edits through
  bootstrap only.

### Task 3: Same report as before

**Files:** none changed.

- [ ] **Step 1:** Run the old and the new checker on this worktree and compare:
  `node ~/.claude/skills/docs-sync/tools/provenance.mjs --repo .` and `node skills/docs-sync/tools/provenance.mjs --repo .`. Expected: identical stdout,
  both exit 0. (Both read only.) If the old copy is already gone, compare against the output in Task 2 step 3 instead and say so.

- [ ] **Step 2:** `pnpm test` once more on the final commit; record the totals for the PR's `## Verification`.

- [ ] **Step 3:** Write the PR body from the template. `## What's new`: the plugin now ships `/docs-sync`; nothing about the skill's behaviour changed.
  `## Verification`: test totals, the pure-move diff, the identical report.

---

## Rollout — after the merge, each step the user's

Not tasks. Do none of them unattended; ask first.

1. `pnpm run plugin:sync`, then restart Claude Code.
2. Run the plugin's `/docs-sync` once on this repo; compare its report with the old copy's.
3. ixray: a small PR that rewords the four lines that run the checker by its old path (`.claude/CLAUDE.md:32`, `:67`, `docs/overview.md:131`, `:151`)
   to "run `/docs-sync`". The checker has no fixed file path any more (the plugin cache is keyed by version).
4. Delete the old copy. `~/.claude/skills` is a symlink into `~/claude-global/skills`, so this is a commit in the `claude-global` repo that removes
   `skills/docs-sync/`; while both exist, two skills answer to one name.
5. The same on the other machine.
