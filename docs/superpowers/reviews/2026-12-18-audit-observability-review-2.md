## Verdict: REVISE

This recheck covers the changed passages in the supplied diff only. Plan references use post-change lines in
`docs/superpowers/plans/2026-12-18-audit-observability.md`. Spec references use `docs/superpowers/specs/2026-12-18-audit-observability-design.md`.

## Critical

1. **Plan 87, 103–106 — The new state owner CLI breaks the skill suite.** `CLAUDE.md:10–14` requires the shared entry guard and flag parser.
   `skills/audit/test/cli.test.mjs:18–21,88–90` compares a fixed list of CLIs with every guarded audit script. Adding the guarded
   `state-owner.mjs` as written leaves that list short. The test runs in the skill suite (`package.json:17`), outside Task 2's named checks.
   Add `skills/audit/test/cli.test.mjs` to Task 2, register `state-owner` in `SKILL_CLIS` and run the test with the owner suite. Its symlink
   case also requires exit 2 and usage text with no arguments (lines 93–109). Register each subsequent new CLI in its introducing task.

## Important

1. **Plan 104–106 — The claim interface and cleanup order leave a race.** The only named commands are claim and release, and the step 7
   instruction says to wire it before cleanup. Releasing there lets a second audit acquire the same path before the first deletes it
   (`skills/audit/SKILL.md:978–980`). Also, `--state` alone cannot distinguish paths such as `/a/b-c` and `/a-b/c`. The user can name a target
   outside the current directory, and the state key flattens slashes to hyphens (`skills/audit/SKILL.md:44,50–55`). Spec 105–109 requires
   the physical invocation path and a token check. Specify how the claim receives that path and returns a token to the caller. Verify the
   caller's token before deletion, keep the claim through cleanup, then release it. Pause should release while retaining state. Test a contender
   arriving between the final check and deletion, then verify that a stale release cannot affect the successor.

## Minor

1. **Plan 161, 165–166 — Add the unknown override case.** The two described cases distinguish an explicit tests override from no override.
   Older manifests record dimensions without how they were selected (`skills/audit/SKILL.md:76–81,92–94`). Add a third fixture with that
   field absent and assert an unavailable effective forecast under spec 179–181. This protects the distinction already required by Task 4's
   reference to section 4.

## Coverage of the changes

| Spec section or release case | Tasks and post-change lines |
|---|---|
| 1, one-run acceptance and compatibility | 1 and 12, lines 56–59 and 375–380, freeze and compare ledger, scores and dispatch. |
| 2, storage and runtime | 1, 9 and 12, lines 52–59, 303–304, 313 and 379–383, cover fixtures, lazy loading, compiled worker and release checks. |
| 3.1, inventory, scheduling and dispatch | 2 and 4, lines 89–115 and 161–166, cover walk failures, fingerprints, retained lists and census-only work. |
| 3.2, events | 3, lines 132–135, covers missing, conflicting, repeated and agent-scoped IDs. |
| 3.3, publication, recovery and links | 2, 5, 7 and 9, lines 102–106, 185–201, 245–253 and 298–307. See ownership findings above. |
| 3.4, schema and credit | 5 and 7, lines 185–198 and 245–251, cover UUID validation, retained credit and session links. |
| 4, prediction and independent check | 2, 4, 6, 9 and 10, lines 92–100, 152–166, 218–225, 299 and 334, cover drift, Git index and copied command. |
| 5, metrics and signals | 8 and 9, lines 268–278 and 298–300, cover independent partitions, exclusions, streak breaks and retry filters. |
| 6, board and read-only API | 9–11, lines 285–313, 322–341 and 357–363, cover selection, filters, source fallback and navigation. |
| 7, first audit with missed, repeated and sampled work | 1 and 12, lines 56–59 and 375–380. |
| 7, agreement, tampered prediction, stale input and no writes | 6 and 12, lines 215–225 and 377. |
| 7, histories, resumed work and frozen outputs | 1, 5, 7–9 and 12, lines 56–59, 190–198, 249–253, 268–278, 298–300 and 375–380. |
| 7, failure modes, worktree removal, rename, Docker and restore | 1, 5, 7, 9 and 12, lines 52–54, 190–201, 242–253, 295–313 and 379–383. |

No changed spec topic lacks a task. The unchanged Review Focus text is outside this diff. Changed test locations cover storage, replay,
identity, planning and version isolation. The separate design handoff at lines 322–324 and 341 agrees with spec 257–260 and the repository
mirror rule in `.claude/rules/design.md:13–16`.

## Other checks

Expanded the path groups, checked existing files and symbols, and checked proposed creations for collisions. The changed interfaces have
producers before use, including Task 2's fingerprint, Task 1's baseline and Task 7's link helper. No new external prerequisite was named.
The checked-header test is now updated alongside the contract. The dynamic import respects the static boundary in
`skills/audit/test/module-graph.test.mjs:79–103`.

The partition fixture gives 40/30/25/22/20 and differences 10/5/3/2. The two observed lines and 50 ledger lines agree with
`skills/audit/reads.mjs:45–57,490–498` and spec 156–158. The changed availability strings, source picker label, frequency bands and installed
command match spec 188, 264–266 and 274–276. This was a document review. No implementation, benchmark or live audit was run.

## Rulings

Round 2 · GPT-6.3 Astra High. Line numbers refer to the round-two input. Reviewed the first-round rulings before applying changes.

| Id | Outcome | Verification and document change |
|---|---|---|
| 2-1 | FIX | cli.test.mjs:18–21,88–109 requires exact membership and no-argument usage. Task 2 and the shared CLI rule cover all four additions. |
| 2-2 | FIX | SKILL.md:44–55 and 978–980 show a flattened key and deletion. Task 2 binds path and token through deletion and tests competing claims. |
| 2-3 | FIX | SKILL.md:76–81 omits the override. Tasks 4 and 6 now verify the unknown legacy case before and after cleanup. |
