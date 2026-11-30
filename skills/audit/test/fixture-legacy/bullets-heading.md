# Audit — claude-agents-dashboard — 2026-08-27

- **Tier:** quick
- **Dimensions run:** architecture, fe-be, tests, docs, bugs, security (6)
- **Dimensions skipped:** db (1)
- **Census topline:** 270 files, 73,046 LOC. Top languages: ts 23,306 · md 22,927 · json 10,277 · html 7,342 · tsx 4,166.
- **Prior report:** first audit.

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| architecture | B | 0 / 0 / 1 | Both Important findings refuted on verification |
| fe-be | A | 0 / 0 / 0 | Ran and found nothing at this tier |
| db | — | — | Skipped: `deps`, `schemaPaths`, `sqlFiles`, `queryHits` all empty — no database in this repo |
| tests | F | 0 / 6 / 2 | Six handler-layer coverage gaps upheld |
| docs | F | 0 / 0 / 14 | Fourteen dead links, all in generated learning guides |
| bugs | C | 0 / 2 / 0 | Includes the shared `serveStatic` finding |
| security | C | 0 / 1 / 0 | The shared `serveStatic` finding |

**Overall: F.** No bump applied — `tests` and `docs` are tied at the worst grade, and the
bump requires exactly one dimension to hold it.

Read that F as "two dimensions need work", not "the codebase is broken": every Critical slot
is empty and the two F grades come from many small findings rather than severe ones.

## Critical findings

None.

## Important findings

### Important | security+bugs | server/index.ts:83 | `serveStatic`'s traversal guard is a bare string prefix, so a sibling directory whose name merely starts with `dist` escapes confinement | `clientDist` has no trailing separator, so `path.join(clientDist, '../dist-secret/x')` resolves into `client/dist-secret/x`, which `.startsWith(clientDist)` accepts

Found independently by both the `security` and `bugs` auditors and merged.

**Failure scenario.** `serveStatic` passes raw `req.url` into a `clean` that only strips leading slashes, then
`path.join(clientDist, clean)` collapses the `..` segments. A leftover `client/dist-old` would be served to any unauthenticated GET.

**Verification note (UPHELD).** Verified with node that the join yields the escaping path and that `.startsWith` returns true.

### Important | tests | server/api.ts:613 | `serveRemoteAnswerToggle` has zero handler-level coverage of its 403/409 gating or `released` count | grep for the name across `test/*.ts` returns no matches

**Failure scenario.** A regression in the toggle's gating or its `released` count would ship undetected.

**Verification note (UPHELD).** The name appears only in `server/api.ts` and `server/index.ts`; no test reaches it directly.

## Minor findings

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Minor | architecture | server/lib/chat.ts:69-83 | `REMOTE_MESSAGE_RE` hardcodes the exact prose `messages.ts:61` `composeReason` generates, duplicated rather than imported |
| Minor | tests | server/lib/config.ts:181 | `isDockerContainer` has no coverage though it silently flips the `SKIP_PROC_SCAN` default inside containers |
| Minor | docs | docs/guides/learning/hooks/README.md:201 | `../../../server/lib/pending.ts` resolves to `docs/server/...` |

## Still open from last audit

None.

## Refuted

Two findings were refuted on verification and are excluded from the grades.

**Important | architecture | server/api.ts:1-1153 | God file: 1152 LOC carrying 9+ distinct responsibilities**
REFUTED — `api.ts` is a thin HTTP route-handler layer, not a file where the responsibilities
are implemented. Each of its ~30 exported functions is 12-90 lines and delegates to a `lib/*` module.

**Important | tests | server/lib/config.ts:137 | `toBool` has zero test coverage anywhere**
REFUTED — the grep proved only that no test *names* `toBool`; `test/scan.test.ts:91-101` reaches it through `loadConfig`.

No malformed auditor lines: all 26 finding lines parsed.

## Not covered

What this run did not look at.

- **db — skipped entirely.** Census reason: `deps`, `schemaPaths`, `sqlFiles` and `queryHits` were all empty.
- **No test suite was executed.** Coverage claims come from reading files.
