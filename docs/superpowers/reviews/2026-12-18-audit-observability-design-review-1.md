## Verdict: REVISE

## What this proposes

A deep audit would leave a local SQLite history of scheduling decisions, agent activity and ledger outcomes. The board would let a reader inspect one file,
compare repeated reads across runs of the same version and inspect the next ordinary assignment. A separate local command would reproduce that assignment
without hiring another auditor. The report would carry a UUID so a missing database could be explained without affecting the grade or future scheduling.

## How the existing system works, per this document

The census identifies candidate files. The planner classifies and budgets them, then the dispatch step prepares work for auditors. Checkpoints reduce each
auditor's transcript to merged ranges. The recorder combines those ranges by dimension and awards credit under a half-file threshold with exceptions.
The board shows totals, while the current ledger guides future audits and the detailed checkpoints normally disappear.

## Critical

1. **The read-only check can modify Git state.** Spec line 173 forbids project writes. The required production planner runs Git status and diff
   (`skills/audit/scope.mjs:153`, `skills/audit/scope.mjs:191–192`). These can refresh the index, and the shared runner disables hooks but leaves
   optional writes enabled (`skills/audit/git.mjs:7–8,36,95–97`). Require `GIT_OPTIONAL_LOCKS=0` for the whole check, including census and scope
   subprocesses. Test with stale index stat data and compare the actual index bytes before and after, without refreshing them through a test status call.

2. **Publication has an unrecoverable interruption window.** Spec lines 111–117 require a frozen retry but persist the package only on failure. A kill
   after ledger replacement and before SQLite commit cannot run that handler. On resume the recorder reads the newly written ledger as the prior ledger
   and overwrites the private statistics (`skills/audit/record.mjs:175–186`). That loses the actual delta and can change the input digest. Require an
   atomic private journal of the prior state, intended ledger digest and publication stage before replacement. Freeze the completed package before SQL,
   distinguish already-applied from conflicting ledger bytes on resume and preserve the package until commit or verified pending handoff. Test kills on
   both sides of replacement and commit. Keep evidence failure nonfatal and explicitly mark unrecoverable gaps if private staging fails.

3. **Several table rows exceed the repository's hard wrap limit.** Spec lines 32–34, 91–92, 94, 130, 133 and 218 exceed 160 columns, up to 275.
   `CLAUDE.md:15` applies the limit to authored docs. Shorten cells or move their details to wrapped paragraphs.

## Important

1. **Ledger credit and observed fragments can legitimately disagree.** Spec lines 91, 133 and 222 require a ledger discrepancy signal but omit how
   the original accepted ledger intervals or their computed union survive cleanup. A 100-line Read returning numbers 1 and 50 yields two observed
   lines. The current parser credits 1–50 (`skills/audit/reads.mjs:45–57,492–498`), reaching the threshold (`skills/audit/record.mjs:61`).
   The private inputs disappear after success (`skills/audit/SKILL.md:975–980`). Specify computing the signal from the original merged ledger inputs
   during publication and retaining the credited numerator, expected disposition and exception or mismatch code separately from the observed intervals.
   Test the gapped case and a genuine mismatch.

2. **The planning fingerprint does not specify the forced-full flag.** Spec lines 174–182 and 250 compare a later actual run to an ordinary preview.
   With the same ledger, checkout, dimensions and policy, a forced run puts the entire scope into unread before budgeting, bypassing normal classification
   (`skills/audit/scope.mjs:219–223,267–270`). Include the actual `full` flag in the fingerprint, always false for the preview, or explicitly exclude
   forced runs from comparison. Test a forced run with otherwise identical inputs.

3. **Census-only scheduling is ambiguous.** Spec lines 156–166 and 177 require shard equality and individual treatment of census-only cases.
   Without a test runner or tests, the skill can grade tests without an auditor (`skills/audit/SKILL.md:266–273`). The census can still put source files
   in the tests scope (`skills/audit/census.mjs:1656–1665`), the planner can budget them (`skills/audit/scope.mjs:263–270`), and the dispatcher skips
   the filed dimension (`skills/audit/dispatch.mjs:284–286`). Specify how preview and verifier retain the same census-only decision, distinguish raw
   planner shards from actual expected assignments and exclude those assignments from agent charges, missed reads and reassignment totals.

4. **No rule prevents an uncertain read joining the wrong version.** Spec lines 73, 132, 191–194 and 245–247 key joins and source by hash. If a
   file changes during the run, its initial hash is known but the read's version is uncertain. Checkpoints count lines against the then-current working
   tree (`skills/audit/checkpoint.mjs:63–73`), while the ledger skips changed versions (`skills/audit/record.mjs:58–59`). Define uncertain spans
   as run-local effort excluded from confirmed same-version coverage, recurrence and source overlays. Test a changed file whose initial hash also
   appears in a prior run.

5. **Overlapping audits can share or erase a capture.** Spec lines 36, 72 and 105–107 rely on one private UUID per audit. The state directory derives
   from the invoked path, and the manifest determines resume or cleanup (`skills/audit/SKILL.md:48–55,68–74`). Two live invocations at that path can
   both match the manifest or one can erase the other's inputs. The SQL writer lock comes later. Specify one active owner per private state, how a
   dead owner is resumed, and how simultaneous independent worktrees remain isolated. Test same-path contention before any checkpoint or deletion.

6. **The role filters cannot express all advertised selections.** Spec lines 186–187, 234 and 255–256 give verification and additional attempts
   separate toggles, but only three role combinations. Accepted auditors plus verification while excluding failed auditor attempts has no distinct
   encoding. The API also lacks the stated shard filter. Specify independent flags or all four combinations, plus the dimension and shard selector
   and how it treats multiple attempts. Test a retry and a skeptic on the same file.

7. **The historical sequence is undefined for the streak signal.** Spec lines 193, 224 and 232–234 leave open whether filtering out a version, a
   missing report or an unmeasured dimension makes two older records consecutive. A changed version between two identical hashes can disappear under
   the anchor filter. Define the window relative to the anchor and test gaps against the original ordered distinct reports before version filtering.
   Specify whether a run that did not measure the dimension breaks the streak and collapse reused rounds once.

8. **There is no anchor when the project has no deep report.** Spec lines 228, 232–233 and 254 require a run route with a newest deep default.
   The shared header allows no run id (`client/src/components/RepoHeader.tsx:5–9`) and row history can include quick or imported records
   (`server/src/rows/rows.service.ts:78–91`). Specify the empty state and exact copy when there is no eligible run, and the aggregate-only state
   when entering directly from a quick report. Avoid requesting a fabricated run id.

9. **The rename label lacks a source.** Spec lines 132, 191–194 require showing renames separately and forbid inferred mappings. Two inventories
   with one disappearing path and one added path of identical content also fit a deletion and a copy. The scheduler records both sides of a rename
   as a flat set (`skills/audit/scope.mjs:153–163`). Define old and new paths as separate entries and reserve a rename label for an explicit
   recorded association, or omit the label when that association is unavailable.

## Minor

- Spec lines 228–230 name the existing design workflow but the navigation change also affects the current mocks at
  `docs/design/mockups/State.dc.html:179`, `docs/design/mockups/Run.dc.html:208` and `docs/design/mockups/Trends.dc.html:191`.
  Name those boards in the design handoff alongside Coverage so the shared header, renders and audit rows stay synchronized under
  `.claude/rules/design.md:13–16`.

## Checks

Spec lines 211–213 recompute correctly. The first three inclusive lengths are 100, 101 and 100. Their union has 150 lines and the repeat count
is 151. Adding ten previously covered lines gives 311 occurrences and 161 repeats, with two distinct runs on lines 1–10 only. The bucket names,
grep non-hit cost and per-file cap agree with `skills/audit/budget.mjs:1–10,36–38`. All document links are local. No external URL appears in the spec.

## Rulings

Round 1 · GPT-6.3 Astra High. References above use the pre-edit working copies. Both paraphrases match the intended behavior.

| Id | Outcome | Verification and document change |
|---|---|---|
| 1-1 | FIX | Reproduced index refresh in a disposable repo. Section 4 propagates GIT_OPTIONAL_LOCKS=0 before Git access. |
| 1-2 | FIX | record.mjs:175–186 reads prior state before replacement. Section 3.3 journals both digests before writing and freezes facts before SQL. |
| 1-3 | FIX | CLAUDE.md:15 sets 160 columns. Shortened oversized cells and split long field lists. |
| 1-4 | FIX | Confirmed reads.mjs reports 50 ledger lines for numbers 1 and 50. Section 3.4 separates credit and expected outcome from observations. |
| 1-5 | FIX | scope.mjs:219–223 distinguishes requested full. The fingerprint now includes this decision. |
| 1-6 | FIX | dispatch.mjs:284–286 skips census-filed tests. Section 4 separates raw planner output from effective assignments. |
| 1-7 | FIX | record.mjs:59 rejects changed versions. Section 5 excludes ambiguous observations from historical matching and overlays. |
| 1-8 | FIX | SKILL.md:48–74 shares resumable state by path. Section 3.3 requires an owner claim before reuse or cleanup. |
| 1-9 | FIX | Section 6 defines independent attempt and verification switches, shard scope and conflicting filters. |
| 1-10 | FIX | state.mjs:124–130 supplies distinct order. Section 5 fixes windows and streak interruptions before filtering. |
| 1-11 | FIX | RepoHeader.tsx:8 permits absent ids. Section 6 defines empty, aggregate-only and missing-local states. |
| 1-12 | FIX | scope.mjs:153–163 flattens rename pairs. Section 5 treats paths separately. |
| 1-13 | FIX | State, Run and Trends share navigation. Section 6 reserves all four boards for the user's Claude artifact pass. |
