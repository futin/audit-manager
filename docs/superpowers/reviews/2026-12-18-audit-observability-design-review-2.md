## Verdict: REVISE

## What this proposes

Each deep audit would save its file assignments, individual read events and coverage decisions in a local SQLite database. A Coverage view
would show which lines each auditor received and where repeated reads occurred within or across runs. The audit would also save the schedule
that the updated ledger implies for the next ordinary run. A local command would check that schedule without invoking agents.

## How the existing system works, per this document

The census identifies candidate files, and the planner groups them into buckets and shards using prior coverage and a reading budget.
The checkpoint parser combines each auditor's intervals before the recorder merges the shards and applies the half-file threshold.
The ledger holds current credit, including some incidental reads, while the report shows totals. Neither retains the individual calls needed
to explain how often a line appeared.

## Critical

1. **Two state owners can overwrite the same report and ledger.** Spec lines 105–109 give exclusive access by state directory. A run invoked at
   a monorepo root that selects a package and a run invoked directly at that package use different state directories but the same physical
   audit destination (`skills/audit/SKILL.md:48–55,88–90,275–281`). Both can choose the same free report suffix before either writes
   (`skills/audit/SKILL.md:838–845`, `skills/audit/audits-write.mjs:61–66`). Both can also read one prior ledger and replace each other's changes
   (`skills/audit/record.mjs:175–186`, `skills/audit/audits-write.mjs:41–50`). The recovery comparison at spec lines 116–118 starts too late
   to prevent a live overwrite. Keep the early state claim and also serialize publication by resolved physical audit destination from report
   selection through ledger finalization, including resumed writes. Test both invocation forms together and keep independent worktrees separate.

## Important

1. **A recorded ledger failure can lose its recovery inputs.** Spec lines 115–126 allow explicit recovery, but a successful SQL commit of the
   failure ends journal retention. The only described retry consumes a pending package, which need not exist when SQL succeeded. Even a failed
   replacement can leave an older ledger in place, satisfying the current existence check before state deletion
   (`skills/audit/SKILL.md:875–881,970–980`). Specify how to retain and locate the prior and intended bytes and attempt digest until explicit
   ledger recovery, separately from SQL retry. Cover failure followed by successful publication, cleanup, restart and a later conflicting ledger.

2. **The verifier cannot recover the tests override from the specified tables.** Spec lines 179–181 require distinguishing an explicit request
   from the census-only decision, including an unknown override for old state. Lines 139–147 list fingerprints and dispatch status but no
   recoverable override. An ordinary tests dispatch with a runner can arise either way (`skills/audit/SKILL.md:256–267`), and the portable
   record lists the dimensions that ran (`skills/audit/runjson.mjs:114–120`). Store a nullable tests override and the effective census-only
   decision explicitly. Check that the independent verifier can read both after checkpoint cleanup, including the unknown case.

3. **A missing anchor leaves the history denominator undefined.** Spec lines 214 and 262–266 require anchor-version matching and default to
   the latest deep run even if it lacks evidence. A run report can identify measured dimensions and counts without carrying an inventory
   or byte hashes (`skills/audit/runjson.mjs:94–103,114–127`). If the anchor lacks local evidence and earlier reports have it, a last-N
   request cannot form the default version set. Define an unavailable anchor comparison with the included and missing run counts, and allow
   the existing explicit all-versions selection to show earlier evidence as partial. Test the same condition for a loop.

## Checks

Spec lines 234–236 yield 100 + 101 + 100 = 301 occurrences across 150 distinct lines, or 151 repeats. The second run raises the totals
to 311 occurrences and 161 repeats. The gap example at lines 156–158 agrees with the legacy enclosing interval and threshold
(`skills/audit/reads.mjs:19,45–57,492–498`, `skills/audit/record.mjs:61`). All links in the spec are local. The prose fits the 160-column
rule in `CLAUDE.md:15`, and the design handoff at lines 256–259 points to the repository mirror as required by `.claude/rules/design.md:13–16`.

## Rulings

Round 2 · GPT-6.3 Astra High. Line numbers refer to the round-two input. Reviewed the first-round rulings before applying changes.

| Id | Outcome | Verification and document change |
|---|---|---|
| 2-1 | FIX | SKILL.md:48–55, 275–281 and 838–845 distinguish invocation and report roots. Section 3.3 protects both, including resume. |
| 2-2 | FIX | SKILL.md:974–980 can accept an old ledger. Separate recovery survives SQL success and cleanup until verified repair. |
| 2-3 | FIX | The report carries selected dimensions only. Section 3.4 stores the original override and the effective census-only decision. |
| 2-4 | FIX | runjson.mjs:94–103 stores aggregates. Section 5 withholds anchor totals and permits explicit partial all-version history. |
