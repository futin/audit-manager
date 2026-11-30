# Audit — brickwright — 2026-10-31

Tier: **deep, scoped to changes** — every one of the 143 files changed since the previous audit (commit `7a3edfe`, 2026-10-24) read in full · Dimensions run: architecture, fe-be, db, tests, docs, bugs, security (all 7) · Dimensions skipped: none · Census: 1212 files; LOC by language — json 1,063,213 (almost all committed spike run records), ts 41,507, md 18,972, tsx 4,007, css 3,757 · 225 non-test source files, 142 test files, vitest · pnpm monorepo (`packages/*`, `apps/*`), audited as a whole · Prior report: [2026-10-24-audit.md](2026-10-24-audit.md).

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| architecture | C | 0 / 1 / 2 | The new recolour route skips the in-flight-job rule the web enforces |
| fe-be | C | 0 / 1 / 3 | Same recolour race; a failed My parts PUT is never resent |
| db | B | 0 / 0 / 2 | Job completion writes are separate from the version write |
| tests | D | 0 / 0 / 7 | All 13 prior gaps closed; seven new small gaps |
| docs | D | 0 / 0 / 7 | Three linked specs still claim a stale state |
| bugs | C | 0 / 0 / 4 | Inspected failed drafts expose recolour and a misleading download name |
| security | A | 0 / 0 / 0 | Prior DNS-rebinding finding fixed by the Host allowlist (#40); nothing new |

**Overall: D.** The worst grade is D, held by two dimensions (tests and docs), so no bump applies. A merged finding counts in every dimension that reported it: the recolour race counts in
architecture and fe-be.

Compared with 2026-10-24 (overall D, 0 / 6 / 35): 40 of 41 prior findings are resolved, 1 is still open.

## Critical findings

None.

## Important findings

Important | architecture+fe-be | apps/api/src/designs/designs.controller.ts:124 | The rule "a version must not appear under an in-flight edit" is enforced only in the web client. The API's `recolour` route stores a version without checking for a queued or running job. | apps/web/src/store/session.ts:140 refuses when `isBusy(state)` is true; the controller has no such check.

*Failure scenario:* the user has the app open on the phone and the desktop. They queue an edit of v3 on the desktop; the phone tab still shows v3 as idle and they pick a
replacement colour there. The recolour is stored as v4, the edit finishes as v5 with parent v3, and the recolour is gone with no error.

*Verification (UPHELD):* `recolour` (designs.controller.ts:124-158) goes straight to `saveNextVersion` with no job check.

## Minor findings

| Severity | Dimension | file:line | Claim | Verification |
|---|---|---|---|---|
| Minor | architecture | apps/viewer-min/server/run-notes.ts:63 | The lost-update fix covers only the viewer: the CLI's `scoreCommand` still read-modify-writes `spike/scores.json` unlocked | unverified |
| Minor | fe-be+bugs | apps/web/src/lib/inventory-saver.ts:97 | After a failed My parts PUT nothing resends the list, so every My parts build is refused until the user edits a quantity again | unverified |
| Minor | db+bugs | apps/api/src/jobs/worker.ts:309 | After `saveNextVersion` stores the version, `setTitleIfEmpty` and `finishDone` are separate writes; a crash between them leaves the job `failed` | unverified |
| Minor | docs | PLAN.md:379 | §11 says manuals render via headless GL or Puppeteer; §5 and §15 say the browser renders steps over `/scene` | unverified |

Minor | tests | apps/web/src/lib/manual-session.ts:328 | No test covers a print render where one page fails while the WebGL context is alive, nor the "already running" guard at :302 | unverified

## Still open from last audit

| Severity | Dimension | file:line | Claim | Status |
|---|---|---|---|---|
| Minor | docs | README.md:30 | Getting started still lists the `api` backend with `ANTHROPIC_API_KEY` setup, which conflicts with the CLAUDE.md hard rule (was README.md:25) | re-checked |

## Resolved since last audit

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Important | db+bugs | apps/api/src/jobs/worker.ts:283 | Saving a version takes two separate writes with no transaction and no rollback. |
| Important | security | apps/api/src/main.ts:75 | The API on 127.0.0.1:5200 doesn't check the Host header, so a DNS-rebinding page can reach it. |
| Minor | tests | apps/web/src/lib/api.ts:137 | The error path for a non-JSON or empty error body (the Vite 502 case) is never tested |

## Refuted

None. The only Critical/Important finding was upheld.

## Not covered

- No dimension was skipped. The census found signals for all seven.
- Scope: deep reading covered only the 143 files changed since `7a3edfe`, in shards. Run `/audit deep` for a full re-read.
- `inventory.skippedForSize`: 0.
