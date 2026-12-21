## Verdict: REVISE

## What this proposes

A deep audit would save the scheduler’s decisions and each agent’s read history in a local database. The board would connect a report to those facts,
show which lines each auditor saw, and explain which files the next deep run would pick. A separate command would rerun planning in temporary state
to check that prediction without launching another agent.

## How the existing system works, per this document

The host skill takes a census and freezes the scope so a resumed audit can continue its original assignments. It extracts read ranges from agent
transcripts and merges them for the current coverage ledger. The board finds reports through the local registry, and improvement rounds can reuse
an earlier report. The ledger, reports and grades remain usable independently of the proposed evidence store.

## Critical findings

All plan line numbers below refer to `docs/superpowers/plans/2026-12-18-audit-observability.md`. Spec lines refer to the linked design.

1. **Plan 82, 91–94 — An incomplete inventory can appear complete.** The proposed `onInventory(paths)` only receives paths. In a non-Git directory,
   `skills/audit/census.mjs:381–388` silently skips unreadable subtrees. The outer error handler at `skills/audit/census.mjs:1743–1751` never sees
   that failure. Even an empty directory and an unreadable root produce the same result. Spec 66 requires incomplete inventory to stay visible.
   Surface a private walk status alongside paths, preserve the public census and test readable and unreadable siblings plus a complete empty walk.
   Carry the status through publication and prevent a confident preview when required inputs cannot be checked (spec 159–161).

2. **Plan 162, 313–314, 328 — The run contract update breaks its own release test.** Task 5 validates `evidenceId`, while Task 12 first edits the
   contract and only runs its test. `docs/subsystems/run-json.md:9–13` requires checked fields to be documented first.
   `skills/audit/test/contract-docs.test.mjs:58–60` fixes the entire checked header list, and lines 67–76 and 97–108 exercise invalid values.
   Document the optional checked UUID and update the header list and invalid-value case in Task 5 before validation. Test valid, absent and malformed
   IDs there. Keep the final contract rerun in Task 12.

3. **Plan 188–193 — The planning-only command can write to the audited project.** `skills/audit/scope.mjs:189–192` calls Git status.
   `skills/audit/git.mjs:7–8,95–97` describes its index refresh and passes through the caller’s environment. A disposable output directory does
   nothing to prevent an index write. Spec 173 requires a read-only check. Set `GIT_OPTIONAL_LOCKS=0` for the whole verification pass, including
   child commands, and test with a tracked file whose timestamp changed but whose bytes did not. Compare index bytes and metadata around the check
   without using a refreshing Git command to take the snapshots.

## Important findings

1. **Plan 95–96 — The reused dispatch comparison lacks an independent input.** `skills/audit/dispatch.mjs:216–235` derives the expected list from
   the frozen scope and returns only a filename for an existing dispatch. Comparing that generated list with the plan cannot detect edited bytes.
   Save the original list identity and dispatch digest at creation, check both on reuse, and mark an unverifiable legacy dispatch as a gap.
   Exercise an edited kept file alongside an intact shard, retaining the behavior in `skills/audit/test/dispatch.test.mjs:332–344` (spec 75–77).

2. **Plan 113, 118 — Conflicting replays and missing call IDs have no acceptance criteria.** The current result map overwrites a previous result
   for the same ID and ignores missing IDs (`skills/audit/reads.mjs:424–430,467–472`). Spec 85–87 requires diagnostics. Test an identical replay
   across a compaction boundary, a conflict, a missing ID, the same ID under a second agent and identical ranges under distinct IDs.
   Assert issue codes, counts and unchanged ledger output.

3. **Plan 131, 142, 191 — The first planning fingerprint has no producer at the point it is needed.** Task 2 promises `actual_inputs` at line 84,
   while Task 4 introduces `planningDigest` and normalization. Task 6 consumes fresh plan facts for comparison. Move the shared input projection
   and hash to Task 2, or defer both actual and next hashes to Task 4 and explicitly wire the scope CLI there. Test equal hashes for unchanged
   inputs with different run labels, then change one planning input at a time (spec 174–177).

4. **Plan 158–170 — Recovery tests omit the last durable copy and the failed-ledger transition.** Spec 111–117 requires retry with frozen facts
   and preservation of original state if staging fails. `skills/audit/SKILL.md:107–110,978–980` currently directs a repeat ledger write on resume
   and deletion of run state after checks. Explicitly guard cleanup on failed staging. Test failed staging, changed checkout before retry, successful
   recovery with identical attempts and refusal after changing only dispatch or attempt data. Assert original evidence survives each refusal.

5. **Plan 181, 278, 332 — The copied command has no installed-skill contract.** The only explicit invocation uses `skills/audit/verify-preview.mjs`,
   relative to this repository. A fresh audited project has the plugin installed separately (`README.md:25–26`). Keep that spelling for development
   and require the API and clipboard to return `node "$AUDIT/verify-preview.mjs" . --evidence <uuid>` per spec 167–169. Test exact text and run it
   from a separate checkout with a space in the installed path.

6. **Plan 199–213 — Task 7 leaves the import boundary unresolved.** A direct static import of either new evidence module from the driver fails
   `skills/audit/test/module-graph.test.mjs:79–80,94–103`. The plan runs this test at line 171 before that edge exists. Specify a narrow allowed
   module and update the allowlist if using a static import, or explicitly load the optional integration lazily. Rerun the graph test in Task 7.

7. **Plan 205–212 — The parent-session test cannot catch a swapped session.** The driver records the last session and clears the transient step ID
   (`skills/improve/loop-context.mjs:114–125`). CI can run another session (`skills/improve/loop-steps.mjs:203`) before measurement reads that
   value (`skills/improve/loop-round.mjs:172–195`). Preserve the known audit session before later sessions and test different audit, CI and reuse
   IDs, including a resumed round. Assert the exact link or an explicit unknown when unavailable (spec 120–121).

8. **Plan 225–232 — The repetition equation cannot validate the partition.** All intermediate counts cancel even if A, D and B are wrong.
   Specify that the naive oracle independently checks each component. For one version, use 1–10 twice by one agent, 6–15 by a peer,
   13–20 by another dimension and 1–2 on a second run. T/A/D/B/U are **40/30/25/22/20**, giving distinct components **10/5/3/2**.
   Also assert unknown versions stay separate, anchor and all-version denominators differ, and outside-scope effort stays separate (spec 191–209).

9. **Plan 240–247, 261–262 — The typed SQLite worker and its test need prerequisites.** The project targets strict CommonJS
   (`tsconfig.json:3–11`) with Node 20 declarations (`package.json:48`), which lack `node:sqlite`. Specify a typed lazy adapter or compatible
   declarations. The red-suite rerun precedes the server build. Use an injected reader for source Jest runs and run the compiled-worker smoke
   after a fresh server build. Check a clean checkout and confirm unsupported runtimes still boot the ordinary board (spec 43–44).

10. **Plan 249–257 — History selection lacks a source for missing loop membership.** A loop selection cannot depend solely on evidence rows when
    linking failed or a pre-feature audit has no UUID. Spec 121, 232–234 and 260 requires missing associations and missing runs to remain visible.
    Define how the driver’s round records join visible reports before the evidence query. The board exposes `listLoops` in
    `server/src/skill/skill.ts:58–66` and the driver stores report names in `skills/improve/loop-round.mjs:182–195`. Test two loops with different
    reports, one reused UUID, one missing link and an unrelated scope. Pin the included and missing IDs, available loops and distinct counts.

11. **Plan 270–285, 302–306 — Several required board behaviors have no implementation or test step.** Spec 234–249 calls for agent filtering,
    searchable and sorted files, a minimap, explicit gutter bands, range selection and a file picker fallback. The plan makes the fallback optional.
    Add those interactions and tests, including a browser without folder selection, exact “Open local folder” copy and the five frequency bands.
    Include the affected header mocks or register the overrides in the same commit under `.claude/rules/design.md:13–16`.
    `client/src/components/RepoHeader.tsx:32–42` is shared by the existing boards, including `docs/design/mockups/Run.dc.html:208`.

12. **Plan 318–326 — The release fixture does not establish a frozen pre-feature dispatch baseline.** Spec 278–279 asks for the same fixture’s
    pre-feature ledger, scores and dispatch. The existing dispatch resume test generates its reference in the same execution
    (`skills/audit/test/dispatch.test.mjs:332–344`). Capture deterministic expected outputs from the original version before Task 2, normalize
    only volatile fixture paths and compare all three in Task 12. Treat the negative fixture as a passing diagnostic check. An expected missing
    signal already implemented in Task 8 does not demonstrate a failing pre-implementation test.

## Minor finding

Plan 3 exceeds the repository’s 160-column prose convention (`CLAUDE.md:15`). Wrap the agent instructions across two lines.

## Coverage and checks

| Spec section or release case | Assigned tasks and gaps |
|---|---|
| 1, acceptance and invariants | 2–6, 8–12. The frozen compatibility comparison needs the baseline above. |
| 2, storage, runtime and reliability | 1, 5, 9, 12. Host/Compose interruption and closed backup/restore have explicit gates. |
| 3.1, plan and dispatch | 2, 4. Incomplete walks and retained dispatch verification need the checks above. |
| 3.2, events and attempts | 3, 5, 8. Conflicting and unidentified calls lack explicit tests. |
| 3.3, publication and recovery | 1, 5, 7, 9. Missing staging, session and loop fixtures are listed above. |
| 3.4, logical schema | 1, 5, 7, 9. Tables and foreign keys precede consumers. |
| 4, prediction and independent check | 2, 4–6, 9–10, 12. Fingerprint order, read-only Git and clipboard command need resolution. |
| 5, metrics and signals | 8–11. Task 8 line 233 covers all eight signal predicates. Partition and version assertions need strengthening. |
| 6, board and read-only API | 8–12. The missing interactions, loop selection and worker prerequisites are listed above. |
| 7 lines 274–275, first run, missed, repeated and sampled | 4, 12, including the deterministic fallback. |
| 7 lines 276–277, agreement, tampered shard and stale input | 6, 12. Add the index check above. |
| 7 lines 278–279, histories and unchanged outputs | 2, 5, 7–9, 11–12. No task freezes the original dispatch for the same fixture. |
| 7 lines 280–281, offline board, failures, worktree, rename, Docker and restore | 1, 5, 7, 9, 12. |

Review Focus 1–5 map to Tasks 1, 3, 5/7/9, 4/6 and 8/11 respectively. Each has a test location. The fixture gaps above affect replay,
identity and version isolation. The golden totals of 301/150/151 and 311/150/161 agree with spec 211–213. The four-file case at plan 134–137
agrees with the threshold and listed rules in `skills/audit/record.mjs:61–68`, alphabetical tie break in `skills/audit/scope.mjs:47–49` and
sample and packing rules in `skills/audit/budget.mjs:15–33,74–79`.

Expanded the path groups and checked existing files, proposed creations, test commands and named exports. The new view test at plan 269 is a
creation. Files modified after earlier creation are ordered correctly. No separate migration or prerequisite plan was named. This review used
the current source and existing test contracts. The proposed implementation, Docker smoke, benchmark and live audit have not been run.

## Rulings

Round 1 · GPT-6.3 Astra High. References above use the pre-edit working copies. Both paraphrases match the intended behavior.

| Id | Outcome | Verification and document change |
|---|---|---|
| 1-1 | FIX | census.mjs:381–388 swallows subtree errors. Task 2 adds inventory status and three distinct walk fixtures. |
| 1-2 | FIX | run-json.md:13 and contract-docs.test.mjs:58–76 require coordinated documentation and checks. Task 5 now orders them explicitly. |
| 1-3 | FIX | Reproduced the optional Git write. Task 6 disables it throughout and compares the index directly. |
| 1-4 | FIX | dispatch.mjs:230 retains files by name. Task 2 tests saved digest and list identity against edited and unchanged siblings. |
| 1-5 | FIX | reads.mjs:424–430 keys results by id. Task 3 separates missing, conflicting, repeated and cross-agent ids. |
| 1-6 | FIX | Task 2 now owns planningDigest. Tasks 4 and 6 use the same normalized planning inputs. |
| 1-7 | FIX | SKILL.md:107–110 and 978–980 govern restart and deletion. Task 5 guards recovery and tests kills, staging failure and conflicts. |
| 1-8 | FIX | README.md:25–26 installs the plugin separately. Tasks 6, 9 and 10 pin the installed command and paths with spaces. |
| 1-9 | FIX | module-graph.test.mjs:79–103 restricts static imports. Task 7 loads the optional integration lazily and reruns the graph suite. |
| 1-10 | FIX | loop-context.mjs:118–125 overwrites lastSession. Task 7 persists auditSession separately and tests CI, resume and reuse. |
| 1-11 | FIX | Recalculated 40/30/25/22/20. Task 8 tests each component independently and adds version and scope separation. |
| 1-12 | FIX | Installed @types/node 20.19.43 lacks sqlite.d.ts. Task 9 uses typed lazy loading and tests the compiled worker after a build. |
| 1-13 | FIX | skill.ts exposes listLoops. Task 9 joins driver membership before filtering and adds a two-loop fixture and typed round filenames. |
| 1-14 | FIX | Tasks 10–11 cover controls and fallback behavior. The user reserved mocks and layout for Claude, including the shared header. |
| 1-15 | FIX | Existing dispatch tests create expectations at runtime. Task 1 freezes a fixture before instrumentation and Task 12 consumes it. |
| 1-16 | FIX | Wrapped the plan introduction under the 160-column rule in CLAUDE.md:15. |
