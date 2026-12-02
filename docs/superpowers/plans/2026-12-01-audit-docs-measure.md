# `/audit` docs dimension reads docs-sync (PR 3 of 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this
> plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In a repo with a docs-sync plan, `/audit`'s docs dimension audits exactly the planned docs, and every planned doc that is not verified-current
is one script-filed Minor finding that no model writes, dedupes or re-words.

**Architecture:** docs-sync's checker gains one read-only snapshot function. The census loads it once and, when the repo has a plan, narrows its docs
section and docs scope to the planned docs and attaches each doc's sync state. A new script turns that into keyed findings (*file* mode) and writes them
and their priors' outcomes into `findings.json` after the orchestrator is done (*merge* mode); `reconcile.mjs` routes keyed priors to it instead of to an
auditor. The record gains an optional `key`, the renderer three labels. A repo without a plan file audits byte-for-byte as today.

**Tech Stack:** Node ESM, built-ins only; `node --test`; markdown.

**Spec:** `docs/superpowers/specs/2026-12-01-docs-one-truth-design.md` — this plan implements §6, §7, §8 and §9 (all lines but *Move* and *`as-is`*).
The spec's tables are the contract; this plan repeats a string only where a test asserts it.

**This plan gives behaviour and exact test cases, never literal code.** Where it names a string, the string is exact; everything else is yours to write,
and you may contest a case by saying why. Sizes are soft: do not compress a rule away to keep a step short. Names this plan fixes (`snapshot`,
`census-findings.mjs`, `fileFindings`, `mergeFindings`) are fixed only so tasks can refer to each other.

## Global Constraints

- **Prerequisite: PR 1 is merged** (`skills/docs-sync/tools/provenance.mjs` exists on the base). PR 2 is not a prerequisite; if it is merged, Task 9
  carries the cross-layout test. Check it before Task 1: if that file is absent on the base, stop and report — never copy the checker in here.
- Branch `feat/audit-docs-measure` in its own worktree, cut from `origin/main`. Never commit on `main`.
- Everything under `skills/` is zero-dependency Node ESM. `skills/audit/` files keep that folder's style (double quotes, semicolons); new CLIs there
  guard main with `isMain(import.meta.url)` and parse flags with `parseCli` (`skills/audit/cli.mjs`). `provenance.mjs` keeps its own style.
- **No plan file → nothing changes.** Census output, scope, routes, `findings.json`, record and report are what they are today, byte for byte where a
  test can compare bytes.
- `/audit` stays read-only on the audited repo: nothing in this plan stamps, edits or moves a doc.
- The board's modules (`runjson.mjs`, `grade.mjs`, `register.mjs`, `dimensions.mjs`) must not statically reach `census.mjs`
  (`skills/audit/test/module-graph.test.mjs`). `reconcile.mjs` and the new script may.
- `skills/audit/SKILL.md`'s census table is `census.mjs`'s output contract and `docs/subsystems/run-json.md` is the record's: a field is added to the doc
  first, then to the code (Tasks 2 and 7 order their steps that way).
- `skills/audit/references/dimensions.md` changes only as spec §7 says; its sha256 pin in `skills/audit/test/skill-doc.test.mjs:58` is updated in the
  same commit.
- No doc is stamped in this PR. Authored prose wraps at 160 columns; commit bodies at 72.
- PR title `feat(audit): docs dimension reads the docs-sync plan`; body from `.github/pull_request_template.md`. `## What's new` must say that the docs
  grade of a repo with unverified or stale planned docs drops because the measure became honest, with this repo's own before and after from Task 10.
  Push and PR only when the user asks.

## Review Focus

1. **A broken measure must never raise the score.** Plan unreadable, checker not loadable, census approximated, or the *file* step skipped: keyed priors
   stay open and graded. Tasks 5 and 6 (rows 2, and the missing-`census-findings.json` case).
2. **A plan-less repo must not notice this PR.** Task 2 (byte-identical section and scope over every existing fixture), Task 4 (empty output), Task 8
   (renderer fixture unchanged).
3. **Double counting.** An auditor finding on the same doc is never merged with a keyed one; an object the orchestrator wrongly wrote for a
   `census`-routed prior is replaced, not duplicated; a second merge is a no-op. Task 6.
4. **The skill is reached through a symlink.** The census must find its sibling checker from the plugin cache and through `~/.claude/skills`. Task 2's
   symlink case.
5. **Top-level `await` in `census.mjs`.** Every importer (`scope.mjs`, the tests, the CLI) must still load it, and the board must still not reach it.
   Task 2 step 6 (`pnpm test`, which runs the module-graph test and the app suite).

## Fixture N9 — used by Tasks 1, 2, 4

A git repo. Commit 1 (`B0`): `src/a.ts`, `src/b.ts`, `src/c.ts`. Commit 2: the nine markdown files and the plan. Commit 3: edits `src/b.ts` and `src/c.ts`.

| File | Plan | Stamp | State |
|---|---|---|---|
| `docs/overview.md` | `overview` | sources `src/a.ts`, verified `B0` | `current` |
| `docs/subsystems/stale.md` | `subsystem` | sources `src/b.ts`, `src/c.ts`, verified `B0` | `stale`, changed `src/b.ts`, `src/c.ts` |
| `docs/subsystems/unstamped.md` | `subsystem` | sources `src/b.ts`, no `verified` | `unstamped` |
| `docs/subsystems/lost.md` | `subsystem` | sources `src/a.ts`, verified `1234567890abcdef1234567890abcdef12345678` (names no object) | `baseline-missing` |
| `docs/workflows/nosrc.md` | `workflow` | verified `B0`, empty `sources` | `no-sources` |
| `README.md` | `readme` | sources `src/a.ts`, verified `B0`; body links `docs/gone.md` (missing file) on one line and `#no-such-heading` on a later line | `current`, two dead links |
| `CLAUDE.md` | `index` | none — committed with no stamp block | `untracked` |
| `records/old.md` | out-of-scope entry `records/` | none | — |
| `notes/stray.md` | not in the plan | none | `unaccounted` violation |

Plan: `docs-sync-plan: 1`, `layout: standard-1`, the seven docs, one out-of-scope entry with a `reason:`. Each of the six stamps declares the `kind` its
plan row gives, so the fixture raises no `kind-disagree` line. Build it once per test file: in
`skills/docs-sync/tools/provenance.test.mjs` with that file's helpers, and as `makeDocsSyncRepo()` exported from `skills/audit/test/helpers.mjs`
(returning the repo dir and `B0`).

---

### Task 1: `snapshot(repo)` in the checker

**Files:**
- Modify: `skills/docs-sync/tools/provenance.mjs` (new export beside `main`, `:518`)
- Test: `skills/docs-sync/tools/provenance.test.mjs` (append)

**Interfaces:**
- Produces: `export function snapshot(repo)` → `{ plan, docs, overlaps, violations }`, synchronous, read-only. `repo` is a git root.
  - `plan`: `null` when `docs/.docs-sync.yml` is absent, else `{ layout, docs: [{ path, kind? }], outOfScope: [path] }`.
  - `docs`: sorted by path; one per tracked doc — `{ path, kind?, state, verified?, sources, changed?, deadLinks: [{ line, target, reason }] }` with
    `kind`/`verified` from the stamp and present only when the stamp has them, `changed` only when `stale` — plus one
    `{ path, kind?, state: 'untracked', sources: [], deadLinks: [] }` per planned doc that `git ls-files` lists but for which `trackedDocs` returns
    nothing — no stamp of either shape (`kind` the plan entry's, when it has one).
  - `overlaps`: exactly what `overlapWarnings(trackedDocs, plan)` returns; `violations`: exactly `[...kindViolations, ...planDrift]` as `main` builds
    them (`planDrift` only with a plan).
  - Throws what `readPlan` throws on a malformed plan. Outside a git work tree: `{ plan: null, docs: [], overlaps: [], violations: [] }`, whatever is
    on disk.

**Test cases:**

| # | Fixture | Assert |
|---|---|---|
| 1 | N9 | `plan` deep-equals `{ layout: 'standard-1', docs: <the seven, path + kind, plan order>, outOfScope: ['records/'] }` |
| 2 | N9 | `docs.map(path)` is the seven planned paths in byte order; per doc the `state` of the table; `stale.md` has `changed` deep-equal `['src/b.ts', 'src/c.ts']` and `verified === B0`; `unstamped.md` has no `verified` key and `sources` `['src/b.ts']`; `lost.md` `verified` is the 40-char string; `nosrc.md` `sources` is `[]`; `README.md` `deadLinks` has two entries, targets `docs/gone.md` then `#no-such-heading`, reasons `no such file` and `no such heading in this doc`, lines the fixture's; `CLAUDE.md` deep-equals `{ path: 'CLAUDE.md', kind: 'index', state: 'untracked', sources: [], deadLinks: [] }`; only `stale.md` has a `changed` key |
| 3 | N9 | `violations` deep-equals `[...kindViolations(d, p), ...planDrift(repo, p, d)]` computed in the test, has exactly two lines, one starting `planned-untracked: CLAUDE.md`, one starting `unaccounted: notes/stray.md`; `overlaps` deep-equals `overlapWarnings(d, p)` and has exactly one line (the two subsystems sharing `src/b.ts`) |
| 4 | N9 plus a plan entry `docs/subsystems/wip.md` whose file is written but never `git add`ed | no `docs` entry for it; `violations` has a line starting `planned-untracked: docs/subsystems/wip.md` |
| 5 | N9 with the plan file removed and committed | `plan === null`; `docs` holds the six stamped docs (no `CLAUDE.md`), states unchanged |
| 6 | N9 with the plan's first line `docs-sync-plan: 9` | throws, message matches `docs-sync-plan must be 1` |
| 7 | N9 | `git status --porcelain` and `git write-tree` are equal before and after the call |
| 8 | a plain directory (no git) holding a stamped doc and a plan file | `{ plan: null, docs: [], overlaps: [], violations: [] }` |
| 9 | N9 through the CLI | stdout and exit code equal the ones captured before this task's change (the report did not move) |

- [ ] **Step 1:** Capture case 9's baseline: build N9, run the CLI, keep stdout + status in the test as the expectation (the header, six doc
  rows — `CLAUDE.md` carries no stamp, so it is not a row — then the `layout:`, `overlap:` and `links:` blocks; exit 1).
- [ ] **Step 2:** Write cases 1–8. Run `node --test skills/docs-sync/tools/provenance.test.mjs` — they FAIL (`snapshot` is not exported); case 9 and
  every older test pass.
- [ ] **Step 3:** Implement `snapshot`. Whether `main` is rebuilt on it is yours; its output may not change.
- [ ] **Step 4:** Run the file. Expected: all pass.
- [ ] **Step 5:** Commit — `feat(docs-sync): snapshot() returns the report as data`.

### Task 2: The census reads the plan

**Files:**
- Modify: `skills/audit/SKILL.md` — the census field table's `docs` row (`:130`) and the paragraph after the table, first
- Modify: `skills/audit/census.mjs` — module head (imports, `:19-26`), `buildDocs` (`:851`), `SCOPE_BUILDERS.docs` (`:1524`), `runCensus` (`:1585`)
- Modify: `skills/audit/test/helpers.mjs` (`makeDocsSyncRepo`)
- Test: `skills/audit/test/census.test.mjs`

**Interfaces:**
- Consumes: `snapshot(repo)` (Task 1).
- Produces:
  - `runCensus(repoPath, { docsSync } = {})` — still synchronous. `docsSync` is a test seam: omitted → the checker loaded at module load; `null` → as if
    that load had failed; a function → called instead of `snapshot` with the git root.
  - census `docs` section, three shapes:
    - no plan file at `<git root>/docs/.docs-sync.yml`, or not a git work tree → `{ docs }` exactly as today;
    - plan file present, checker unusable → today's `{ docs }` plus `planError` (one line: `docs-sync checker could not be loaded` for a failed load,
      otherwise the first line of the thrown error's message); no `plan` key;
    - usable → `{ docs, plan }` with `plan = { path: "docs/.docs-sync.yml", layout, planned, outOfScope, violations }` and `docs` = one entry per plan doc
      that is inside the audited directory and in the census's file list, sorted by path: today's `path`, `links`, `deadLinks`, `staleAgainst` plus
      `sync: { kind?, state, verified?, sources, changed? }` and `syncDeadLinks` (the snapshot entry's `deadLinks`). `planned` = that list's length,
      `outOfScope` = the plan's out-of-scope entry count, `violations` = the snapshot's, verbatim.
  - census `scope.docs.files` = the paths of `docs.docs` when `docs.plan` is set; today's rule otherwise.

**Behaviour notes:**
- Load the checker once at module load: a top-level `await import("../docs-sync/tools/provenance.mjs")` in `try`/`catch`. No caller of `runCensus`
  changes.
- The plan is the repository's. Resolve the git root and the audited directory's prefix inside it (`git rev-parse --show-toplevel`, `--show-prefix`);
  take the snapshot at the root; keep the plan docs whose path starts with the prefix; strip the prefix from `path`. `sync.sources` and `sync.changed`
  stay git-root-relative (they are git pathspecs) — the SKILL.md table says so.
- A planned doc is listed even when it is not an `isDocFile` path (`CLAUDE.md`). `loc.docs` is not touched: still every `isDocFile` file.
- The section must not throw for any plan-related reason; a throw would make `errors.docs`, which reads as "the measurement broke" downstream.
- How the checker's git calls share the docs section's git time budget is yours to decide; say what you chose in the commit body.
- Fixtures live in tmp dirs, as the file's existing ones do: a census run on any directory inside this checkout would see this repo's own plan.

**Test cases** (`makeDocsSyncRepo()` unless noted):

| # | Fixture | Assert |
|---|---|---|
| 1 | N9 | `docs.plan` deep-equals `{ path: "docs/.docs-sync.yml", layout: "standard-1", planned: 7, outOfScope: 1, violations: <the two lines of Task 1 case 3> }` |
| 2 | N9 | `docs.docs.map(path)` is the seven planned paths; each has `links`, `deadLinks`, `staleAgainst`; `sync.state` per the table; `stale.md` `sync` deep-equals `{ kind: "subsystem", state: "stale", verified: B0, sources: ["src/b.ts","src/c.ts"], changed: ["src/b.ts","src/c.ts"] }`; `README.md` `syncDeadLinks` has the two entries; `CLAUDE.md` `sync` deep-equals `{ kind: "index", state: "untracked", sources: [] }`; no entry for `records/old.md` or `notes/stray.md` |
| 3 | N9 | `scope.docs.files` deep-equals `docs.docs.map(path)` |
| 4 | N9, then the same tree with the plan file deleted (uncommitted delete is enough) | `loc.docs` equal in both; the second run's `docs` has no `plan` and no `planError` key and lists `README.md`, the five `docs/**` files (not `CLAUDE.md`, `records/`, `notes/`) |
| 5 | the fixtures the file already uses: `makeTmpRepo()` and `makeTmpRepo({ git: true })` | `JSON.stringify` of `docs` and of `scope.docs` equals the value recorded before this task (regression pin: record them in step 1) |
| 6 | N9 with `docs-sync-plan: 9` | no throw; no `docs.plan`; `docs.planError === "plan: docs-sync-plan must be 1 (got 9)"`; `docs.docs` and `scope.docs` deep-equal the plan-less run's; no `errors.docs` |
| 7 | N9, `runCensus(dir, { docsSync: null })` | `docs.planError === "docs-sync checker could not be loaded"`; rest as case 6 |
| 8 | N9 with `docs/subsystems/stale.md` deleted from the working tree (still in the index), real checker | `docs.planError` is set (non-empty string); no `docs.plan`; no throw |
| 9 | a plan-less git repo, `runCensus(dir, { docsSync: null })` | output deep-equals `runCensus(dir)` apart from `generatedAt`; no `planError` |
| 10 | N9 | `runCensus(dir)` returns an object, not a Promise (`typeof result.then === "undefined"`); cases 6–9 assert the same on their own results |
| 11 | package: root plan listing `README.md` (current), `apps/web/README.md` (unstamped), `apps/web/docs/guide.md` (stale, changed `apps/web/src/x.ts`) — any valid kinds; the `kind-mismatch` lines they cause are beside the point; `apps/api/` holds only code; census on `apps/web` | `docs.docs.map(path)` is `["README.md", "docs/guide.md"]`; their `sync.state` are `unstamped` and `stale` — the same states the root run gives `apps/web/README.md` and `apps/web/docs/guide.md`; `sync.changed` is `["apps/web/src/x.ts"]`; `docs.plan.planned === 2`; `docs.plan.outOfScope` equals the root run's; `scope.docs.files` equals the two paths |
| 12 | case 11's repo, census on `apps/api` | `docs.plan` set with `planned === 0`; `docs.docs` and `scope.docs.files` are `[]` |
| 13 | N9; a symlink to `skills/audit` in a tmp dir; run `census.mjs` through the symlink as a CLI | exit 0; parsed stdout has `docs.plan.planned === 7` |

- [ ] **Step 1:** Record case 5's baselines (run the current census over each existing fixture, keep `docs` and `scope.docs` as the expected values).
- [ ] **Step 2:** `SKILL.md`: the `docs` row names `plan` (`path`, `layout`, `planned`, `outOfScope`, `violations[]`), `planError`, and per entry
  `sync` and `syncDeadLinks`, each marked "only with a docs-sync plan"; one sentence that with a plan `docs[]` and the docs scope are the plan's docs,
  that `sync.sources` / `sync.changed` are git-root-relative, and that `loc.docs` is unaffected.
- [ ] **Step 3:** Add `makeDocsSyncRepo()`; write cases 1–13. Run `node --test skills/audit/test/census.test.mjs` — 1–4, 6–8, 11–13 FAIL; 5, 9, 10
  pass.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run the file. Expected: all pass.
- [ ] **Step 6:** `pnpm test`. Expected: PASS — the module-graph test and the app suite included (Review Focus 5).
- [ ] **Step 7:** Commit — `feat(audit): census reads the docs-sync plan`.

### Task 3: A non-current doc is always re-read

**Files:**
- Modify: `skills/audit/scope.mjs` — the delta-mode loop in `computeScope` (`:266-285`)
- Test: `skills/audit/test/scope.test.mjs`

**Interfaces:**
- Consumes: census `docs.docs[].sync.state` (Task 2).
- Produces: no new name. In delta mode, for dimension `docs`, a file whose census entry has a `sync` whose `state` is not `current` goes to *changed*
  before the ledger is consulted. Full mode and the quick tier are untouched (they have no such choice to make).

**Test cases** (built the way the file's existing delta-mode tests build a ledger with a valid entry for a file):

| # | Fixture | Assert |
|---|---|---|
| 1 | two planned docs, `a.md` `sync.state: "stale"` and `b.md` `"current"`, both with a valid ledger entry for `docs` at their present content version | `dims.docs.changed` contains `a.md` and not `b.md`; `b.md` is in `sample` or `skipped` |
| 2 | the same, each state of `unstamped`, `untracked`, `baseline-missing`, `no-sources` for `a.md` | `a.md` in `changed` each time |
| 3 | the same two docs with no `sync` key (plan-less census) | neither is in `changed` |

- [ ] **Step 1:** Write the tests; run — 1 and 2 FAIL, 3 passes.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Run `node --test skills/audit/test/scope.test.mjs`. Expected: all pass.
- [ ] **Step 4:** Commit — `feat(audit): a planned doc that is not current is always in the changed bucket`.

### Task 4: The findings script — *file* mode

**Files:**
- Create: `skills/audit/census-findings.mjs`
- Test: `skills/audit/test/census-findings.test.mjs` (create)

**Interfaces:**
- Consumes: census `docs` (Task 2); `scope.json`'s `scopePath`.
- Produces:
  - `export function fileFindings({ census, scopePath })` → `{ findings, notCovered }`, pure.
  - CLI `node census-findings.mjs file --state <dir>` — reads `<dir>/census.json` and `<dir>/scope.json`, writes `<dir>/census-findings.json` (two-space
    JSON, trailing newline), exit 0; exit 2 with a usage line on a bad command line.
  - A finding: `{ key, severity: "Minor", file, line, claim, evidence }`, `key` = `docs-sync:<file>`; ordered by `file`.

**Behaviour:** spec §6.3's table, first matching row per doc of `docs.docs`, one entry per doc that is not (`current` and without `syncDeadLinks`).
Details the table leaves open, fixed here:

- `<sources>` and the changed paths are joined with `, `; changed lists the first five, then ` (+k more)`.
- `<sha7>` is the first seven characters of `sync.verified`.
- The dead-link part lists the first three as `<target> (<reason>)` joined with `; `; `<n>` is the total. On a non-current doc it is appended to the
  evidence after `; `.
- Without `docs.plan`, `findings` is `[]`.
- `notCovered`, in order: with `docs.plan`, `docs scope follows docs/.docs-sync.yml: <planned> planned, <outOfScope> out-of-scope entries`; with
  `docs.planError`, `docs-sync plan unusable — docs audited without it: <planError>`; neither → nothing. Then one
  `docs layout (info, not graded): <line>` per `docs.plan.violations` line, the first ten, then — when there are more —
  one bullet `docs layout (info, not graded): (+k more)`.
- A `planned-untracked:` line is dropped (before the cap is counted) when the doc it names has an `untracked` finding. The line names a git-root path;
  a finding's `file` is relative to the audited directory: the line's path is `file` when `scopePath` is `"."`, else `<scopePath>/<file>`.

**Test cases** (hand-built census objects unless noted; `B0` any 40-hex string beginning `abc1234`):

| # | Input | Assert (exact) |
|---|---|---|
| 1 | `unstamped`, sources `src/b.ts`, `src/c.ts`, at `docs/a.md` | one entry: key `docs-sync:docs/a.md`, file `docs/a.md`, line 1, claim `never verified against the code it describes`, evidence `docs-sync: unstamped; sources: src/b.ts, src/c.ts` |
| 2 | `untracked` | line 1, claim `planned but carries no docs-sync stamp`, evidence `docs-sync: untracked` |
| 3 | `baseline-missing`, verified `B0` | claim `its verified baseline abc1234 is not an ancestor of HEAD`, evidence `docs-sync: baseline-missing` |
| 4 | `no-sources` | claim `tracked but declares no sources`, evidence `docs-sync: no-sources` |
| 5 | `stale`, verified `B0`, changed two paths | claim `not verified since abc1234; its sources changed`, evidence `docs-sync: stale; changed: src/b.ts, src/c.ts` |
| 6 | `stale`, seven changed paths `s1.ts`…`s7.ts` | evidence `docs-sync: stale; changed: s1.ts, s2.ts, s3.ts, s4.ts, s5.ts (+2 more)` |
| 7 | `current`, `syncDeadLinks` of two: line 9 `docs/gone.md` / `no such file`, then line 12 `#x` / `no such heading in this doc` | line 9, claim `has dead links or anchors`, evidence `docs-sync: 2 dead: docs/gone.md (no such file); #x (no such heading in this doc)` |
| 8 | `current`, four dead links | evidence starts `docs-sync: 4 dead: ` and lists exactly three |
| 9 | `stale` + one dead link | one entry, line 1, evidence `docs-sync: stale; changed: src/b.ts; 1 dead: docs/gone.md (no such file)` |
| 10 | `current`, no dead links | `findings` is `[]` |
| 11 | plan with three violation lines (`unaccounted: …`, `kind-mismatch: …`, `planned-missing: …`), every doc `current` | `findings` `[]`; `notCovered` is the scope bullet then three bullets, each `docs layout (info, not graded): ` + the line verbatim |
| 12 | twelve violation lines | `notCovered` has 12 entries: the scope bullet, ten layout bullets (the first ten lines, in order), then `docs layout (info, not graded): (+2 more)` |
| 13 | violations `planned-untracked: CLAUDE.md is planned…` and `planned-untracked: docs/wip.md is planned…`; `docs.docs` has `CLAUDE.md` `untracked`, nothing for `docs/wip.md` | one layout bullet, for `docs/wip.md`; the finding for `CLAUDE.md` present |
| 14 | case 13 with `scopePath: "apps/web"` and the lines naming `apps/web/CLAUDE.md` and `apps/web/docs/wip.md` | same result |
| 15 | `docs.planError: "plan: docs-sync-plan must be 1 (got 9)"`, no `docs.plan` | `findings` `[]`; `notCovered` deep-equals `["docs-sync plan unusable — docs audited without it: plan: docs-sync-plan must be 1 (got 9)"]` |
| 16 | plan-less census (`docs: { docs: [...] }`) | `{ findings: [], notCovered: [] }`; the CLI on a state dir holding that census and a `scope.json` exits 0 and writes `census-findings.json` with `findings` `[]` and `notCovered` `[]` |
| 17 | census with no `docs` key and `errors.docs` | `{ findings: [], notCovered: [] }`, no throw |
| 18 | N9 end to end: `runCensus`, write `census.json` and a `scope.json` with `scopePath: "."` to a tmp state dir, run the CLI | exit 0; the file's `findings.map(key)` deep-equals the six keys `docs-sync:CLAUDE.md`, `docs-sync:README.md`, `docs-sync:docs/subsystems/lost.md`, `docs-sync:docs/subsystems/stale.md`, `docs-sync:docs/subsystems/unstamped.md`, `docs-sync:docs/workflows/nosrc.md`; the `README.md` entry's `line` is the line of the `docs/gone.md` link; `notCovered` deep-equals `["docs scope follows docs/.docs-sync.yml: 7 planned, 1 out-of-scope entries", "docs layout (info, not graded): unaccounted: notes/stray.md is neither planned nor covered by an out-of-scope entry"]` |
| 19 | CLI with no command, with an unknown command, with no `--state` | exit 2, usage on stderr |

- [ ] **Step 1:** Write the tests. Run `node --test skills/audit/test/census-findings.test.mjs` — FAIL (no module).
- [ ] **Step 2:** Implement `fileFindings` and the `file` command.
- [ ] **Step 3:** Run. Expected: all pass.
- [ ] **Step 4:** Commit — `feat(audit): census-findings.mjs files one keyed Minor per unverified planned doc`.

### Task 5: Reconcile routes keyed and left-scope priors

**Files:**
- Modify: `skills/audit/reconcile.mjs` — the header comment, `routePriors` (`:36`), `main` (`:76`)
- Test: `skills/audit/test/reconcile.test.mjs`

**Interfaces:**
- Consumes: census `docs.plan`, `docs.docs[].path` (Task 2); `isDocFile` from `./census.mjs` (already exported, `:725`).
- Produces:
  - `routePriors({ priorRun, scope, full, census })` — `census` optional; without it today's behaviour exactly.
  - Two routes, decided before every existing rule, entry shape as today (`{ id, route, dim: "docs", firstSeen? }`):
    - `census` — every open prior that has a `key`, whatever ran, whatever its files' buckets, also under `full`;
    - `left-scope` — when `scope.dims.docs` exists and `census.docs.plan` is set: an open prior with no `key`, whose `dimensions` is exactly `["docs"]`,
      whose `file` passes `isDocFile`, and whose `file` is not a `docs.docs` path.
  - `main` reads `<state>/census.json` when it exists and passes it.

**Test cases** (the file's `finding`, `scopeOf`, `dimOf` helpers; a keyed prior is a `finding(...)` plus `key: "docs-sync:docs/a.md"`):

| # | Input | Assert |
|---|---|---|
| 1 | keyed prior citing `docs/a.md`, which is in `docs` *changed* | route `census`, dim `docs` — not `auditor` |
| 2 | keyed prior, `scope.dims` without `docs` | route `census` — not `carried-not-run` |
| 3 | keyed prior, `full: true` | route `census` |
| 4 | keyed prior, quick-tier scope (`shards: null`, no buckets) | route `census` |
| 5 | keyed prior with status `resolved` | not routed |
| 6 | unkeyed `["docs"]` prior on `docs/superpowers/specs/x.md`; plan set; `docs.docs` lists only `docs/overview.md`; docs runs | route `left-scope` |
| 7 | case 6 on `docs/DESIGN.md` | route `left-scope` |
| 8 | case 6 on `docs/overview.md` (a planned doc) | the route the same call gives without the `census` argument |
| 9 | case 6 with `dimensions: ["docs","bugs"]` | not `left-scope` — today's route |
| 10 | unkeyed `["docs"]` prior on `skills/audit/census.mjs` | not `left-scope` — today's route |
| 11 | case 6 with no `docs.plan` in the census | the route the same call gives without the `census` argument — not `left-scope` |
| 12 | case 6, `scope.dims` without `docs` | `carried-not-run` |
| 13 | case 6 with a quick-tier scope | `left-scope` |
| 14 | every existing test of the file | passes unedited |
| 15 | CLI: state dir with `scope.json`, `census.json` (plan set) and a prior run holding one keyed and one case-6 prior | `priors-routed.json` has routes `census` and `left-scope`, each with its `firstSeen` |

- [ ] **Step 1:** Write cases 1–13 and 15; run — the new ones FAIL except 5, 8–12 (today's behaviour, pinned).
- [ ] **Step 2:** Implement; update the header comment's route list.
- [ ] **Step 3:** Run `node --test skills/audit/test/reconcile.test.mjs skills/audit/test/module-graph.test.mjs`. Expected: all pass.
- [ ] **Step 4:** Commit — `feat(audit): reconcile routes keyed priors to the census script and retires out-of-plan docs priors`.

### Task 6: The findings script — *merge* mode

**Files:**
- Modify: `skills/audit/census-findings.mjs`
- Test: `skills/audit/test/census-findings.test.mjs`

**Interfaces:**
- Consumes: `fileFindings` (Task 4); routes `census`, `left-scope` (Task 5).
- Produces:
  - `export function mergeFindings({ findings, filed, census, scope, routed, priorRun })` → the new `findings.json` array. `filed` is the parsed
    `census-findings.json` or `null`.
  - CLI `node census-findings.mjs merge --state <dir> [--prior <run.json>]` — reads `findings.json`, `census-findings.json` (may be missing),
    `census.json`, `scope.json`, `priors-routed.json` from `<dir>`; rewrites `findings.json` only when the resulting array is not deep-equal to the parsed one.

**Behaviour:**

- **Ownership.** The script owns every object that has a `key` and every object whose `priorId` is routed `census` or `left-scope`. It first drops all
  owned objects from the array it read, then adds its own. Every other object is passed through untouched and in its order.
- **Entries.** `filed.findings` when the file exists. When it is missing and `scope.dims.docs` exists, the entries are computed in memory with
  `fileFindings` (a skipped *file* step must not read as "every doc verified" — Review Focus 1; this plan's call). When it is missing and docs did
  not run: none.
- **A filed entry** becomes `{ dimensions: ["docs"], severity: "Minor", file, line, claim, evidence, failureScenario: "", verification:
  "census-verified", cited: [{ path: file }], status, key }` — `status: "still-open"` plus `priorId` when an open `census`-routed prior has the same
  key and rows 1–2 below do not apply to it, else `status: "new"`.
- **Each `census`-routed prior**, first matching row (spec §6.4). A prior outcome copies the prior's `dimensions`, `severity`, `file`, `line`, `claim`,
  `evidence`, `failureScenario`, `key` and its `cited` paths (`[{ path }]`, no versions), and adds `priorId`:

  | # | When | Written |
  |---|---|---|
  | 1 | `scope.dims.docs` is absent | `status: "carried-not-run"`, `reason: "dimension not run"`, `verification: "not re-checked"` |
  | 2 | `census.docs` is absent, or `census.errors.docs` is set, or `census.scope` is absent (step 0's approximated census), or `census.docs.planError` is set | `status: "carried-unchanged"`, `verification: "not re-checked — docs-sync unavailable"` |
  | 3 | an entry with the prior's key exists | the filed entry above (`still-open`, this run's claim and evidence, `priorId`) — no separate prior object |
  | 4 | `census.docs.plan` is set | `status: "resolved"`; `verification`: `docs-sync: verified current` when the key's doc is a `docs.docs` path; else `docs-sync: doc missing` when `docs.plan.violations` has a line starting `planned-missing: <git-root path of the doc> `; else `docs-sync: no longer planned` |
  | 5 | otherwise (the docs section ran, no plan file) | `status: "resolved"`, `verification: "docs-sync plan removed"` |

  A second open prior with a key already taken by row 3 is written `resolved`, `verification: "docs-sync: duplicate of <the first prior's id>"`.
- **Each `left-scope`-routed prior:** its copied fields, `status: "resolved"`, `verification: "left docs scope (docs-sync plan)"`, `priorId`.
- **Placement.** Step 4's rank rule: an added object goes after the last passed-through object that does not rank after it (severity, then the first
  dimension's place in the fixed dimension order); added objects of equal rank are ordered by `file`, then `priorId`.
- **No-op — the one write rule.** When the resulting array is deep-equal to the parsed one, the file is not written at all (the orchestrator's bytes
  stay). Otherwise it is written as two-space JSON with a trailing newline; a second run then finds nothing to change and leaves those bytes alone.
- Known, accepted: a keyed prior whose doc is still planned and on disk but was removed from git's index resolves as `no longer planned` — the census
  cannot see such a doc (spec §6.2, last bullet).

**Test cases** (a hand-built census counts as script-made only with a `scope` key — give it `scope: {}` unless the case says otherwise):

| # | Input | Assert |
|---|---|---|
| 1 | orchestrator array: one `Important` `bugs` finding, one `Minor` `security` finding; two filed entries (`docs/a.md`, `docs/b.md`); no priors | result order: bugs, `docs/a.md`, `docs/b.md`, security; both added have `verification: "census-verified"`, `status: "new"`, their `key`, `dimensions: ["docs"]`, `cited: [{ path }]`, `failureScenario: ""`, no `priorId` |
| 2 | case 1's result fed back in with the same inputs (CLI, twice) | `findings.json` bytes identical after the second run |
| 3 | orchestrator array holds an unkeyed `Minor` docs finding at `docs/a.md:2`; filed entry at `docs/a.md:1` | both present, neither changed |
| 4 | keyed open prior `F-1` (key `docs-sync:docs/a.md`, old claim "never verified…") routed `census`; filed entry with that key and a `stale` claim | one object for the key: `status: "still-open"`, `priorId: "F-1"`, the filed claim and evidence; built into a run by `runjson.mjs` (routed entry `firstSeen: "2026-11-01"`), the finding's `id` is `F-1` and its `firstSeen` `2026-11-01` |
| 5 | case 4, and the orchestrator array wrongly contains an object with `priorId: "F-1"` | that object is gone; exactly one object has `priorId: "F-1"` |
| 6 | keyed prior `F-1` routed `census`; plan set; `docs.docs` lists its doc as `current`; no entry | `resolved`, `docs-sync: verified current`; the prior's claim kept |
| 7 | as 6, doc not in `docs.docs`, no violation naming it | `resolved`, `docs-sync: no longer planned` |
| 8 | as 7, with violation `planned-missing: docs/a.md is planned but missing on disk`; and again with `scopePath: "apps/web"` and the line naming `apps/web/docs/a.md` | `resolved`, `docs-sync: doc missing` (both) |
| 9 | keyed prior, `scope.dims` without `docs`, no `census-findings.json` on disk (CLI) | `carried-not-run`, `reason: "dimension not run"`; then `runjson.mjs` over that state exits 0 (build the rest of the state with `runjson.test.mjs`'s `stateFixture` pattern) |
| 10 | keyed prior, docs runs, `census.docs.planError` set | `carried-unchanged`, `verification: "not re-checked — docs-sync unavailable"`, `priorId` kept |
| 11 | keyed prior, docs runs, census without `scope` (approximated) but with a `docs: { docs: [] }` section | row 2, as case 10 — never `docs-sync plan removed` |
| 12 | keyed prior, docs runs, `census.errors.docs` set and no `docs` key | row 2 |
| 13 | keyed prior, docs runs, script-made census with no `docs.plan` and no `planError` | `resolved`, `docs-sync plan removed` |
| 14 | keyed prior, docs runs with a plan, N9-style census where the doc is `unstamped`, **no** `census-findings.json` on disk | `still-open` (entries were recomputed) — not `resolved` |
| 15 | `left-scope`-routed prior `F-9` on `docs/DESIGN.md` | `resolved`, `verification: "left docs scope (docs-sync plan)"`, `priorId: "F-9"`, prior's severity and claim |
| 16 | orchestrator array of three objects, no filed entry, no `census` / `left-scope` route (CLI, `findings.json` hand-formatted on one line) | file bytes unchanged |
| 17 | two open priors with the same key, one filed entry | first (routed order) is the `still-open` entry; the second is `resolved` with `docs-sync: duplicate of <first id>` |
| 18 | eight filed entries, nothing else, `loc.docs` 5892, docs the only dimension: merge, then `grade.mjs --state` | `grades.json` docs score 42, grade `E`; the same state with the eight as `resolved` priors (row 4) → 100, `A` |

- [ ] **Step 1:** Write the tests; run — FAIL.
- [ ] **Step 2:** Implement `mergeFindings` and the `merge` command.
- [ ] **Step 3:** Run `node --test skills/audit/test/census-findings.test.mjs`. Expected: all pass.
- [ ] **Step 4:** Commit — `feat(audit): census-findings.mjs merges keyed findings and their priors into findings.json`.

### Task 7: The record carries `key`

**Files:**
- Modify: `docs/subsystems/run-json.md` — the `## findings` table (`:68`), first
- Modify: `skills/audit/runjson.mjs` — `runFinding` (`:95`)
- Test: `skills/audit/test/runjson.test.mjs`; `skills/audit/test/contract-docs.test.mjs` must stay green

**Interfaces:**
- Produces: a run.json finding has `key` (string) exactly when its `findings.json` object had one. `validateRun` does not look at it.

- [ ] **Step 1:** `run-json.md`: a `key` row — optional string, present only on findings filed by the census script, stable across runs for the same
  doc (`docs-sync:<doc path>`), not checked by `validateRun` (mark it the way the table marks `fix`). In the same doc
  the `status` row's `carried-unchanged` clause and the *Report placement* paragraph (lines 81 and 87–89 on the base) gain one clause: a keyed
  `carried-unchanged` finding is one the census could not re-check this run, and its Status cell is its `verification` text.
- [ ] **Step 2:** Tests: (a) a `findings.json` object with `key: "docs-sync:docs/a.md"` → the built run's finding has that `key`; (b) one without →
  the built finding has no own `key` property; (c) `validateRun` returns no error for a run whose finding has `key: 42` (ignored, not validated).
  Run — (a) FAILS.
- [ ] **Step 3:** Implement the passthrough.
- [ ] **Step 4:** Run `node --test skills/audit/test/runjson.test.mjs skills/audit/test/contract-docs.test.mjs`. Expected: all pass.
- [ ] **Step 5:** Commit — `feat(audit): run.json findings carry an optional key`.

### Task 8: The report shows it

**Files:**
- Modify: `skills/audit/render-report.mjs` — `stillOpenStatus` (`:116`), the Minor row (`:136`), the Resolved rows (`:140`)
- Test: `skills/audit/test/render-report.test.mjs`

**Test cases** (the file's `fixture()` run, mutated):

| # | Input | Assert |
|---|---|---|
| 1 | a `new` Minor with `key` on `docs/a.md` and a `new` Minor without on `docs/b.md` | the row citing `docs/a.md` starts `\| Minor (census-verified) \|`, the row citing `docs/b.md` `\| Minor (unverified) \|` — found by file, not by position |
| 2 | a `resolved` finding with verification `left docs scope (docs-sync plan)`, one with `docs-sync plan removed`, one with `docs-sync: verified current`, one with a skeptic's reason | claim cells: `<claim> — left docs scope (docs-sync plan)`, `<claim> — docs-sync plan removed`, and the last two exactly `<claim>` |
| 3 | a `carried-unchanged` finding with `key` and verification `not re-checked — docs-sync unavailable`; one without `key` | Status cells `not re-checked — docs-sync unavailable` and `not re-checked — file unchanged` |
| 4 | the unmutated fixture | output equals the output recorded before this task (record it in step 1) |

- [ ] **Step 1:** Record case 4's baseline; write the tests; run — 1–3 FAIL, 4 passes.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Run `node --test skills/audit/test/render-report.test.mjs`. Expected: all pass.
- [ ] **Step 4:** Commit — `feat(audit): report labels census-verified Minors and docs-sync outcomes`.

### Task 9: The skill's prose, the auditors' contract, the reference docs

**Files:**
- Modify: `skills/audit/SKILL.md` — step 2's `docs` row (`:168`), step 3 (`:257`), step 3b's route table (`:459-466`), step 4 *Write `findings.json`*
  (`:614-635`), step 6 (report-extras `notCovered` `:720`, the Minor-table prose at `:770`, *Not covered* `:784`)
- Modify: `skills/audit/references/dimensions.md` — `## docs` (`:474`): *What to look for*, *Census fields you receive*, *Sampling*
- Modify: `skills/audit/test/skill-doc.test.mjs` — the script list (`:21-28`), the renderer-strings test (`:53-56`), the sha256 pin (`:58-61`)
- Modify: `docs/subsystems/audit-skill.md`, `docs/overview.md`
- Test (only if PR 2 is merged — `LAYOUTS` exported by `provenance.mjs`): `skills/audit/test/census-findings.test.mjs`

**The rules the prose must carry** (wording yours; spec §6.5 and §7 are the source):

- [ ] **Step 1: Tests first** in `skill-doc.test.mjs`: add `census-findings.mjs` and `census-findings.json` to the existing script-and-state-file
  list; SKILL.md contains each of `Minor (census-verified)`, `not re-checked — docs-sync unavailable`,
  `left docs scope (docs-sync plan)`, `docs-sync plan removed`, `no planned docs in`, and the route rows `` | `census` | `` and `` | `left-scope` | `` inside
  step 3b — the text from the `### 3b. Prior report` heading to the next `### ` heading, sliced by index (the file's `section()` helper splits on
  `## ` only). Run — FAIL.
- [ ] **Step 2: SKILL.md.**
  - Step 2, `docs` row: applicable when `docs.docs` is non-empty; when `docs.plan` is set and `docs.docs` is empty, skip with the reason
    `no planned docs in <scope>` (`<scope>` the audited path, `.` at the repo top).
  - Step 3, before the fan-out, when `docs` is among the dimensions that run: `node "$CLAUDE_SKILL_DIR/census-findings.mjs" file --state "$STATE"`. Its
    output is never appended to `findings-raw.md` and never shown to an auditor or skeptic.
  - Step 3b: two rows — `census` (a prior with a `key`; nobody is handed it; the merge step settles it) and `left-scope` (a docs-only prior on a doc
    file the plan does not list; nobody; the merge step writes it `resolved`).
  - Step 4, after *Write `findings.json`* and before step 5, on **every** run:
    `node "$CLAUDE_SKILL_DIR/census-findings.mjs" merge --state "$STATE" --prior <the same prior as reconcile>` (no `--prior` on a first audit). The
    orchestrator never writes, dedupes or re-words a finding that has a `key`, nor any `census` or `left-scope` prior; "every id in
    `priors-routed.json` appears exactly once" holds after the merge, not before it. The field table gains `key` (script-filed findings only — never
    set it by hand).
  - Step 6: copy `census-findings.json`'s `notCovered` strings verbatim into `report-extras.json`'s `notCovered` (when the file exists); the
    Minor-table prose says a keyed row reads `Minor (census-verified)`; name the two Resolved suffixes and the keyed carried Status.
- [ ] **Step 3: `dimensions.md` `## docs`** — exactly spec §7's four rules: the census fields (`docs.plan`, `sync`, `syncDeadLinks`, only with a plan);
  *Staleness* with a plan (`sync.state` `stale` → read the doc and `git diff <verified>..HEAD -- <changed>`, report each claim the diff made false at
  its doc line; without a plan the `staleAgainst` rule as written); *Dead links* does not apply with a plan; a new bullet — never report a doc's sync
  state itself; *Sampling* with a plan (quick: entries not `current` or with dead links; deep: every entry). Nothing else in the file changes. Update
  the sha256 pin to the new file's hash.
- [ ] **Step 4: Reference docs.** `docs/subsystems/audit-skill.md`: the pipeline gains the *file* step before the fan-out and the *merge* step before
  grading, the two routes, the census's plan-aware docs section. `docs/overview.md`: the audit skill imports one function from the docs-sync skill
  beside it. No stamps are touched.
- [ ] **Step 5 (PR 2 merged only):** the test `an as-is plan yields the same per-doc findings as standard-1` — N9 built twice, once as is, once with
  one further commit that sets `layout: as-is` and removes every `kind` from plan and stamps (so each stamp's baseline stays an ancestor);
  `fileFindings(...).findings` deep-equal. If PR 2 is not merged, skip, and say in the PR body that PR 2 carries it.
- [ ] **Step 6:** `pnpm test`. Expected: PASS.
- [ ] **Step 7: Naive read.** Dispatch one fresh subagent with only the paths of `skills/audit/SKILL.md` and `skills/audit/references/dimensions.md`
  and these questions; it must answer all four from the text alone:
  1. Docs runs in a repo with a plan. Which two commands do you run for docs findings, and when? (*file* before the fan-out; *merge* after
     `findings.json`, before grading.)
  2. A prior finding is routed `census`. What do you do with it? (Nothing — the merge step writes it.)
  3. An auditor reports "docs/a.md is unstamped". Is that a valid finding? (No — sync state is filed by the script.)
  4. The repo has no `docs/.docs-sync.yml`. What is different from before? (Nothing but the merge command, which changes nothing.)
  Fix the prose for any wrong answer and ask again once.
- [ ] **Step 8:** Commit — `docs(audit): SKILL.md and the docs auditor's contract follow the docs-sync measure`.

### Task 10: Live run and hand-over

- [ ] **Step 1:** `pnpm test` on the final commit; record the totals.
- [ ] **Step 2: One live `/audit deep docs` on this repo**, following the branch's own `skills/audit/SKILL.md` with `CLAUDE_SKILL_DIR` set to the
  worktree's `skills/audit` (the installed plugin is the old skill) and `AM_HOME` set to a fresh temp directory, so the user's registry is not written.
  Run `node skills/docs-sync/tools/provenance.mjs --repo .` first and count `k`: the planned docs it reports in any state but `current` or names in a
  `planned-untracked:` line, plus the `current` ones with a dead link. At `9a3d6e0` all eight are stamped, so `k` is what later commits made stale:
  PR 1 (it edits `package.json`, a source of `CLAUDE.md`, and stamps nothing) and this branch. With `k` 0 the run still proves the scope and the
  *Not covered* line, and Task 4 case 18 and Task 6 case 18 cover the findings.
  Expected, all of: `k` findings with verification `census-verified`, each with a `docs-sync:` key, one per such doc; the Coverage row for docs
  shows 8 files in scope; no finding outside *Resolved since last audit* cites a path under `docs/superpowers/` or `docs/PLAN.md`; *Not covered* holds
  `docs scope follows docs/.docs-sync.yml: 8 planned, <m> out-of-scope entries`; the docs score is what `round(1000 / (10 + k / (loc.docs / 10000)))`
  gives for the run's own `loc.docs`, less any auditor finding.
- [ ] **Step 3:** Do **not** commit the run's output. Paste the report's report-card row for docs, its docs findings and its *Not covered* list into the
  PR's `## Verification`, beside the *before*: the docs row of the newest report already committed under `audits/` on the base (today
  `audits/2026-12-01-audit-4.md`). Those two rows are the before and after `## What's new` quotes. Then restore `audits/` to the
  branch's state (`git checkout -- audits/` and remove only the files this run created). Recording a fifth audit is the user's call after the merge.
- [ ] **Step 4:** PR body from the template; `## What's new` as the Global Constraints say.

---

## Rollout — after the merge, the user's

`pnpm run plugin:sync`, restart, then a real `/audit deep docs` here: Trends will show the docs grade move to about what Task 10's run gave — a drop
when planned docs are stale or unverified. One `/docs-sync` read-and-stamp pass over the non-current planned docs takes it back up.
