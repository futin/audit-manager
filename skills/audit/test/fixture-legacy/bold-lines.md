# Audit — ixray — 2026-11-27

**Tier:** deep
**Dimensions run:** architecture, fe-be, db, runtime, tests, docs, bugs, security
**Dimensions skipped:** none
**Census topline:** 385 files, 80,499 LOC — ts 50,988 · md 17,208 · tsx 6,044 · css 1,819 · html 1,424. 123 test files against 167 source files (vitest). Git work tree, so churn data is real.
**Scope:** whole pnpm workspace (`packages/core`, `apps/api`, `apps/web`, docs, Docker), audited at `e209ca0`.
**Prior report:** [audits/2026-11-17-audit.md](2026-11-17-audit.md) — same scope, same tier.

---

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| architecture | **F** | 0 / 3 / 12 | score 21. rec-engine claim settlement runs before Step F reshapes winners; 6 Minors are still open |
| fe-be | **D** | 0 / 0 / 8 | score 8. no Important. Minors are contract drift; 1 Minor is still open |
| db | **D** | 0 / 3 / 2 | score 11. all three Importants are scale costs at 2–6M ops |
| runtime | **D** | 0 / 3 / 3 | score 12. the same three Importants block the event loop |
| tests | **F** | 0 / 2 / 25 | score 31. no request-side test of any web mutation |
| docs | **F** | 0 / 0 / 22 | score 22. all Minor: learning-guide citations and pass lists drifted |
| bugs | **F** | 0 / 5 / 18 | score 33. two rec-engine Importants plus the shared ingest and /slowops stalls |
| security | **B** | 0 / 0 / 1 | score 1. audited: one Minor (shape sort lookup has no own-property check) |

**Overall: F** — no bump applied. The bump needs exactly one dimension at the worst grade; 4 dimensions (architecture, tests, docs, bugs) hold F.

Counts include still-open prior findings at their restored severity, and a merged finding counts in every dimension it lists.

## Critical findings

None.

## Important findings

### apps/api/src/db/queries/shapes.ts:139

Important | runtime | apps/api/src/db/queries/shapes.ts:139 | The Top query shapes cache key includes the sort column and direction, although the value is the complete, unpaged shape list. Every column-header click is therefore a cold full aggregation over all ops in scope | key = `shapes|…|${orderCol}|${orderDir}|…`. aggregateShapes (:146-148) materializes every shape, so the list could be sorted in JS.

**Also reported by:** db `apps/api/src/db/queries/shapes.ts:139` (still open from last audit); architecture `apps/api/src/db/queries/shapes.ts:139` (Important). Merged as one finding; it counts toward architecture, db, runtime.

**Failure scenario:** Clicking through the six sortable Top-shapes headers in both directions creates up to twelve cache rows holding the same unpaged list. Each cold miss reruns the `loadShapeRows` GROUP BY.

**Verification:** UPHELD — the key carries orderCol/orderDir, but aggregateShapes builds the full unpaged list and getShapes only filters and slices it in JS.

### packages/core/src/recommendations.ts:1101

Important | architecture | packages/core/src/recommendations.ts:1101 | Step F′ (`resettleClaims`) still counts an E′-1 winner as the claimant when it is only in the list. Step F-1 lowers a winner to `medium`, and from then on that winner claims nothing in the manifest. | :1092 builds `claimants` from `r.confidence === 'high'` recs only.

**Failure scenario:** E′-1 retypes a loser around a high winner; F-1 later demotes the winner to medium. F′ still finds the winner in `present` and the loser is never restored.

**Verification:** UPHELD — claimants (:1092) holds only high recs, yet :1101 keeps the original claimant whenever present.has(retyped.claimant).

## Minor findings

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Minor (unverified) | architecture | `apps/api/Dockerfile:24` | The runtime image copies the build stage's whole pnpm store, which holds api's and core's devDependencies |
| Minor | architecture+db | `apps/api/src/db/queries/analysisCache.ts:106` | The 150-row per-cluster cap still evicts only by `last_hit_at`, so cheap rows push out very expensive ones such as `recs\|all` (about 56 s cold) |

## Still open from last audit

| Severity | Dimension | file:line | Claim | Status |
|---|---|---|---|---|
| Minor | architecture+db | `apps/api/src/db/queries/analysisCache.ts:106` | The 150-row per-cluster cap still evicts only by `last_hit_at`, so cheap rows push out very expensive ones such as `recs\|all` (about 56 s cold) | re-checked |

## Resolved since last audit

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Critical | runtime | `apps/api/src/routes/reports.ts:79` | POST /upload holds every parsed op in the heap, and nothing caps the decompressed size |

## Refuted

None. All 9 Important findings were upheld, and no auditor line was malformed.

## Not covered

- No dimension was skipped, and no auditor returned its 15-line cap, so 0 prior findings were carried `not re-checked`.
- `inventory.skippedForSize` = 0: no file was excluded from content stats.
- This run did not execute `pnpm -r build`, `pnpm -r test` or the docs provenance checker; the audit stayed read-only.
