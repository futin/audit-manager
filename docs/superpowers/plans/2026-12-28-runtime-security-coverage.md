# Runtime and security read coverage — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deep audits read every file in the runtime and security scopes, so their read share can reach the 80% firm threshold.

**Architecture:** `runtime` and `security` leave `GREP_DIMENSIONS`, so the planner, ledger, evidence and board treat them like `architecture`. The census
narrows security's scope by rule. `buildEntries` keeps a valid review when a sampled file was not reached. The auditors' contract gets matching text.

**Tech Stack:** zero-dependency Node ESM under `skills/`, `node:test`; Nest and Jest for `server/`.

**Spec:** `docs/superpowers/specs/2026-12-28-runtime-security-coverage-design.md`

## Global Constraints

- **This plan states behaviour and exact test cases, not code.** This overrides the writing-plans default of assertions as code. Follow the style of the test
  file you extend. If a case here is wrong, say so and fix the case; do not bend the code to it.
- Scripts under `skills/` import built-ins only.
- Change only the `runtime` and `security` sections of `skills/audit/references/dimensions.md`. The *Severity rubric* and every other section stay byte for
  byte.
- Code and lasting docs never cite `docs/superpowers/`.
- Authored prose wraps at 160 columns; `dimensions.md` keeps its own narrower wrap. Never reflow untouched text. Commit bodies wrap at 72.
- `SKILL.md` stays at or under 57,000 characters without its frontmatter (`skill-doc.test.mjs`).
- Never edit or regenerate `skills/audit/test/fixture-observability/baseline.json`: it is frozen from an older revision on purpose. `observability.test.mjs`
  compares today's ledger, grades and dispatch files with it, for `architecture`, `bugs` and `security`. Task 1 exempts exactly two security values (see there),
  because the changed list already reorders lines in security's dispatch file; a difference anywhere else is a bug in this change.
- Commit by path, `git add` and `git commit` as separate commands. No push, no PR.
- Run only the suites a task names. CI runs everything.

## Review Focus

1. A repo with a frontend folder and no backend folder: security keeps every source file. (Task 2)
2. An unmatched, committed `client/.env`: security keeps it. (Task 2)
3. A folder whose name only starts like a frontend folder (`client-tools/` beside `client/`): not removed. (Task 2)
4. A sampled file whose prior `read` was made under another rubric, version or a quick tier: not kept, becomes `listed`. (Task 3)
5. A dimension whose shard never reported: its sampled files get no entry, as today. (Task 3)

## Files

| File | Change |
|---|---|
| `skills/audit/dimensions.mjs`, `plan-facts.mjs`, `server/src/rows/repo-state.ts` (comment) | Modify, Task 1 |
| `skills/audit/census.mjs` | Modify, Tasks 1 and 2 |
| `skills/audit/record.mjs` | Modify, Task 3 |
| `skills/audit/dispatch.mjs`, `references/dimensions.md`, `agents/auditor.md` | Modify, Task 4 |
| `skills/audit/test/fixture-observability/scenario.mjs`, `skills/audit/test/observability.test.mjs` | Modify, Task 1 |
| `skills/audit/SKILL.md` | Modify, Tasks 1, 2 and 4 |
| `docs/subsystems/{coverage-json,run-json}.md`, `skills/audit/references/scope-buckets.md`, `references/report.md` | Modify, Tasks 1, 3 and 4 |
| Tests named in each task | Modify |

---

### Task 1: Runtime and security stop being grep dimensions (D1)

**Files:** Modify `skills/audit/dimensions.mjs:10-11`, `skills/audit/census.mjs:1593-1594,1636-1649`, `skills/audit/plan-facts.mjs:36-42`,
`server/src/rows/repo-state.ts:98-106` (comment only), `skills/audit/SKILL.md:221-222`, `docs/subsystems/coverage-json.md:41,49-50,56-57,61`,
`docs/subsystems/run-json.md:67,71`, `skills/audit/references/scope-buckets.md:21-22,35`, `skills/audit/references/report.md:110`.
Also modify `skills/audit/test/fixture-observability/scenario.mjs` (the new helper).
Tests: `skills/audit/test/{census,scope,next-plan,plan-facts,evidence,record,observability}.test.mjs`, `test/server/{skill-bridge.test,rows.e2e.test}.ts`.

**Interfaces:**
- Produces: `GREP_DIMENSIONS = ["db"]`; `census.scope.runtime` and `census.scope.security` are `{ files }` with no `hits` key; `budgetPolicy()` returns an extra
  `grepDimensions: GREP_DIMENSIONS`.
- Produces: in `scenario.mjs`, `export function withoutSecurityContract(outputs)`: a copy of `outputs` without `dispatch["dispatch-security.md"]`, and with
  every `tpl` value of a `security` ledger entry replaced by `<security-tpl>` in the ledger text. The rest of the text is unchanged byte for byte.

- [ ] **Step 1: Write or change the tests.**
  - `census.test.mjs:1722`: `GREP_DIMENSIONS` is `["db"]`; rename the test ("the grep-rule three" is gone).
  - `census.test.mjs` "deep scope per dimension on one layout": `s.runtime.hits` and `s.security.hits` are `undefined`; `s.runtime.files` holds `server/a.ts`,
    `server/b.ts` and `prisma/schema.prisma`. `s.db.hits` is unchanged.
  - `scope.test.mjs:630`: the existing case moves to `db`: `a.ts` with a `listed` entry is in sample or skipped, and becomes `unread` once its content holds a
    query the census finds (``const q = `SELECT x FROM y`;``).
  - `scope.test.mjs`, new, for `runtime` and for `security`: two files of 5 and 7 lines with no keyword, both with a `listed` entry at the current version. Both
    are `unread`, both are in `shards`, `hits` is empty, and nothing is in `sample` or `skipped`.
  - `scope.test.mjs`, new, for `security`: 10 unmatched files of 4,000 lines, no entries. Nine are `unread` and one is `deferred`.
  - `next-plan.test.mjs:210` and `plan-facts.test.mjs:211`: move the grep example to `db`, with the same line counts and the same expected units; the hit file's
    content becomes a query line. Add to the second one: an unmatched `security` file of 5 lines has `grep_hit` null and `budget_units` 5.
  - `evidence.test.mjs:410`: `grep_non_hit` moves to `db`. Add: an unmatched `security` file listed below threshold gets `below_threshold`.
  - `record.test.mjs:42`: the non-hit example moves to `db`. Add: a `changed` security file that was not read gets no entry.
  - `plan-facts.test.mjs:363`, beside `dependentsPolicy`: a policy with another `grepDimensions` list changes the planning digest, and
    `budgetPolicy().grepDimensions` equals `GREP_DIMENSIONS`. A changed digest is what makes a preview saved under the old rule read as stale, so no second test
    is needed for that.
  - Compatibility: `observability.test.mjs` compares `withoutSecurityContract` of both sides at :52 and in the interrupted-publication test. The list of
    dispatch file names is still compared in full. Add to "compatibility check bites": after `withoutSecurityContract`, a changed byte in `dispatch-bugs.md`, a
    changed `kind` of a security ledger entry and a changed `tpl` of a `bugs` entry are each still reported; a changed security `tpl` is not.
  - `skill-bridge.test.ts:36`: `['db']`. `rows.e2e.test.ts:537,541`: both grep rows use `db`. Add two rows: `security`, `{ inScope: 160, neverCovered: 7,
    readShare: 0.35 }` → 104, and `runtime`, `{ inScope: 150, neverCovered: 9, readShare: 0.28 }` → 108.
- [ ] **Step 2: Run them and see the changed and new cases fail.**
  `node --test --import ./skills/audit/test/tmp-cleanup.mjs skills/audit/test/{scope,next-plan,plan-facts,evidence,record,census,observability}.test.mjs`
- [ ] **Step 3: Implement.** Change the list; remove `hits` from the two scope builders; remove `RUNTIME_TOKENS` with its comment and the content reads that
  used it; add the policy field; write `withoutSecurityContract`. Say in the `dimensions.mjs` comment why only `db` is left: for the other two an unmatched file
  counted as reviewed but never as read, so their share could not reach the firm threshold.
- [ ] **Step 4: Update the docs listed above.** Where they name the three dimensions as grep dimensions, they name `db`. Report and run-json wording about
  "listed grep non-hits" stays true for `db`; say so. `SKILL.md` §1: `hits` exists for the grep dimension `db`.
- [ ] **Step 5: Run Step 2's command, plus** `skill-doc` and `contract-docs`, **and** `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules
  pnpm exec jest --runTestsByPath test/server/skill-bridge.test.ts test/server/rows.e2e.test.ts`. All pass.
- [ ] **Step 6: Commit** `feat(audit): runtime and security read their whole scope`.

### Task 2: Security scope and browser keywords (D2)

**Files:** Modify `skills/audit/census.mjs:173-174` (constants), `:220-227` (`GREP_NEEDLES`), `:1645-1649` (security builder); `skills/audit/SKILL.md:197` (the
`grepHits` key list) and `:221-222` (one sentence with the security rule). Line numbers in `SKILL.md` are the ones before Task 1. Tests:
`skills/audit/test/census.test.mjs`.

**Interfaces:**
- Consumes: Task 1's `{ files }` shape.
- Produces: `security.grepHits` keys, in this order: the six existing ones, then `innerHTML`, `insertAdjacentHTML`, `postMessage`, `localStorage`,
  `sessionStorage`, `document.cookie`.
- Produces: `export function securityScope(census, source, manifestOf)` in `census.mjs`, returning the sorted file list. `source` is the list of source files.
  `manifestOf(rel)` returns `{ exists: boolean, json: object | null }` for a repo-relative `package.json` path. The security builder takes `exists` from
  `ctx.files` and `json` from the existing `readManifest(repoPath, relPath)` (`census.mjs:268`), which is null for text that is unreadable, too large or not
  JSON.

- [ ] **Step 1: Write the tests.**
  - "deep scope per dimension on one layout": `s.security.files` is `[".env", "db/migrations/001.sql", "lib/d.ts", "server/a.ts", "server/b.ts"]`
    (`client/c.tsx` is gone). The package-run test below it changes the same way.
  - One layout with `server/s.ts`, `client/plain.ts`, `client/sink.ts` (contains `localStorage.setItem("t", v)`), `client/.env`, `client-tools/t.ts`,
    `shared/x.ts`, `scripts/y.ts`: every file is in `security.files` except `client/plain.ts`.
  - The same layout without `server/s.ts`: `client/plain.ts` is in.
  - A folder that is both: `app/package.json` depends on `react` and `express`, next to `server/`; `app/plain.ts` is in.
  - A full-stack folder: `web/package.json` depends on `react` and `next`, next to `server/`; `web/plain.ts` is in. A second frontend folder `ui/` in the same
    repo, with only `react`, still loses `ui/plain.ts`. One case per other framework name in the spec: `nuxt`, `@remix-run/node`, `@sveltejs/kit`, `astro`.
  - `next` only as a word in the `description` of `web/package.json`: `web/plain.ts` is out. The check reads dependency names, not text.
  - `web/package.json` that is not valid JSON: the census does not fail and `web/plain.ts` is in.
  - Nearest manifest: `web/` without a `package.json` under a root `package.json` that lists `next`, next to `server/`: `web/plain.ts` is in. `web/package.json`
    with only `react` under that same root: `web/plain.ts` is out, because the folder's own manifest is the nearest.
  - Name-only `app/` (no manifest of its own, no framework in the root one), next to `server/`: `app/plain.ts` is in. With an `app/package.json` that lists
    only `react`: `app/plain.ts` is out. A name-only `client/` in the same repo still loses `client/plain.ts`.
  - Boundary failed: `runCensus` has no seam that makes `boundary` throw, so call `securityScope` directly with a census that has no `boundary`: it returns
    every source file, and does not throw.
  - `securityScope` called directly with `manifestOf` returning `{ exists: true, json: null }` for `web/package.json`: `web/plain.ts` is in.
  - Keywords: one file per new keyword, each found under its own key with the right count. A file that holds only `dangerouslySetInnerHTML` is not under
    `innerHTML`.
- [ ] **Step 2: Run** `node --test --import ./skills/audit/test/tmp-cleanup.mjs skills/audit/test/census.test.mjs`; the new cases fail.
- [ ] **Step 3: Implement.** Match folders by `<dir>/` prefix. Follow the two exceptions in spec D2. Read framework names from the `dependencies` and
  `devDependencies` keys of the nearest manifest (the folder's own, else the audited root's); `@remix-run/` matches as a prefix, the others match the exact
  name. A folder is "named `app`" by its last path segment (`apps/app` too); its own manifest lists a frontend framework when a key of its `dependencies` or
  `devDependencies` matches the existing `FE_DEP_RE`. A manifest that exists with `json` null keeps the folder. The comment on the rule says what is removed and
  why, and that `boundary` is not changed because `fe-be` uses it.
- [ ] **Step 4: Run** `census`, `scope`, `skill-doc`, `census-skip-runners`, `observability`, `evidence`, `next-plan`, `plan-facts` and `record`; all pass.
- [ ] **Step 5: Commit** `feat(audit): security leaves out frontend files no keyword matches`.

### Task 3: A skipped sample keeps its review (D6)

**Files:** Modify `skills/audit/record.mjs:43-46` (doc comment), `:66-73`; `docs/subsystems/coverage-json.md:59-60`. Tests:
`skills/audit/test/{record,evidence}.test.mjs`.

**Interfaces:** `buildEntries` keeps its signature.

- [ ] **Step 1: Write the tests in `record.test.mjs`.** All with a dispatched file read below the threshold unless said otherwise.
  - `sample`, prior `read` valid (same `v` and `tpl`, tier `deep`, older date): no entry is produced. Through `applyRun` the old entry and its date are still
    there. Run it for `architecture` and `security` in one scope, with different prior dates.
  - `sample`, prior `read` with another `v`, another `tpl`, or tier `quick` on a deep run: `listed`, one assertion each.
  - `sample`, prior `listed`, dimension `db`, non-hit: `listed`.
  - `sample`, no prior: `listed` (the existing tests at :36 and :42 already say so and must stay green).
  - `dependents`, prior `read` valid: `listed`.
  - `sample` read to the threshold: `read` with the new date, although a valid prior exists.
  - `sample` in a shard that did not report: no entry.
- [ ] **Step 2: Evidence.** In `evidence.test.mjs`, a sampled file with a kept prior gets `exception_code` `prior_read_kept`, and the join counts its ledger row
  as retained, not as a mismatch. This may pass at once; then keep it as a guard and leave `evidence-batch.mjs` alone.
- [ ] **Step 3: Run both files; the first case fails.** Implement: the existing `unread` exception also covers `sample`. Update the comment and
  `coverage-json.md`: *unread* and *sample* files with a still-valid `read` keep that review.
- [ ] **Step 4: Run** `record`, `evidence`, `scope` and `next-plan`; all pass.
- [ ] **Step 5: Commit** `fix(audit): a sampled file nobody reached keeps its review`.

### Task 4: The auditors' contract and the dispatch text (D3, D4, D5)

**Files:** Modify `skills/audit/references/dimensions.md:713-779` (`runtime`) and `:813-873` (`security`), `skills/audit/dispatch.mjs:16,21`,
`skills/audit/references/report.md:41`, `skills/audit/SKILL.md:236` (applicability) and `:492-494` (grep rule), `agents/auditor.md:15-16,33-35`. Tests:
`skills/audit/test/{dispatch,skill-doc,state}.test.mjs`.

**Interfaces:** Consumes Task 1's list and Task 2's keys. Produces no code interface.

- [ ] **Step 1: Write the tests.**
  - `dispatch.test.mjs`: `EXCERPT_FIELDS.runtime` holds `boundary.feDirs` and `boundary.beDirs`, and a runtime dispatch prints a frontend folder's name.
    `EXCERPT_FIELDS.security` is `["security", "boundary.feDirs", "boundary.beDirs", "meta.entryPoints"]`.
  - `state.test.mjs`, beside :432: a quick run that skips `runtime` with `not checked: runtime in a frontend-only repo needs a deep run` leaves a measured
    runtime entry (score 71, tier `deep`) as it was. It passes at once, because the prefix rule exists; keep it as a guard.
  - `skill-doc.test.mjs`: `SKILL.md` §2 holds that reason word for word.
  - `skill-doc.test.mjs`, text guards: every `GREP_NEEDLES` key is named in `dimensions.md`'s `security` section and in `SKILL.md` §1 (read the keys from a
    census of a small fixture, not from a copied list); `SKILL.md` §3 and `agents/auditor.md` never name `runtime` or `security` in a sentence that holds "grep
    dimension".
- [ ] **Step 2: Run the three files; every new case fails except the `state` guard.**
- [ ] **Step 3: Write the contract text** from spec D4, in the file's own style and wrap.
  - `runtime`: Role, the five new bullets, the border to `bugs` and `fe-be` as the last paragraph of *What to look for*, the census field, the deep rule.
  - `security`: the three new checks, the new keys, the deep rule. The quick rule reads "every path listed anywhere in `security.grepHits`" and stays as it is.
  - Only the auditor of an unsharded dispatch or of `Shard 1 of <m>` greps the frontend folders, and nobody does when `boundary.feDirs` or `boundary.beDirs` is
    empty or absent. Name the variants the old deep rule named (`subprocess`, `os.system(`, other `exec` variants, `Function(`, SQL built by template string) as
    patterns to look for inside the files on the list, and frontend sinks (`outerHTML`, `document.write`, `srcdoc`) for the folder grep.
- [ ] **Step 4: Applicability in `SKILL.md` §2:** `boundary.beDirs` non-empty, or `db` applicable, or, on the deep tier only, `boundary.feDirs` non-empty. A
  quick run that skips it while `boundary.feDirs` is non-empty records `not checked: runtime in a frontend-only repo needs a deep run` in `skippedDims`, word
  for word. `references/report.md:41` names this second use of the prefix beside the dependency check.
- [ ] **Step 5: Check the hashes.** Compare `templateHash` for every dimension at `git merge-base origin/main HEAD` and now: exactly `runtime` and `security`
  differ. Report the output; this is a one-time check, not a stored test, because a stored hash would fail on every later contract edit.
- [ ] **Step 6: Run** `dispatch`, `skill-doc`, `state`, `observability` and `contract-docs`; all pass.
- [ ] **Step 7: Commit** `feat(audit): runtime covers the browser, security names browser sinks`.

### Task 5: Sweep and planner check on lookout

**Files:** none expected, apart from leftovers the sweep finds.

- [ ] **Step 1: Sweep.** `grep -rnE "grep dimension|non-hit|RUNTIME_TOKENS|\`db\`, \`runtime\`"` over `skills agents docs/subsystems docs/workflows server
  client shared README.md CLAUDE.md`. Every hit is about `db` alone, or is the dependents list, the fixed report order or the tests. Fix the rest.
- [ ] **Step 2: Planner check, read-only.** Run the census and the deep planner on `/Users/andrejajevtic/Documents/custom-projects/lookout` with all state
  written to the session scratchpad. Expect: `runtime` 159 files and `security` 90 (small drift is fine if lookout moved); for both, no file without a `read`
  entry in `sample` or `skipped`; `deferred` empty. `git -C <lookout> status --short` is the same before and after.
- [ ] **Step 3: Run the affected suites once more**, in parallel groups: `budget census contract-docs dispatch evidence module-graph next-plan plan-facts
  observability record scope skill-doc state`, plus the two Jest files of Task 1.
- [ ] **Step 4: Commit** any leftovers as `docs(audit): name db as the only grep dimension`.

No UI changes, so there is no `/ui-verify` task. The by-hand audit of lookout (spec, Acceptance 2) spends real tokens and stays with the user.
