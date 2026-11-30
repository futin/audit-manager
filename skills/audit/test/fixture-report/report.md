# Audit — claude-agents-dashboard — 2026-11-29

<!-- Trimmed from claude-agents-dashboard audits/2026-11-29-audit.md (commit f791402): four dimensions, one finding per kind, claims cut to their first
     sentence. run.json beside it is built by hand from this file; render-report.test.mjs checks that every finding line and table row below survives. -->

- **Tier:** deep, whole repo.
- **Dimensions run:** fe-be, runtime, docs, security · **skipped:** db (no datastore in scope)
- **Census:** 838 files, 189,949 LOC · TypeScript 112,525 LOC, Markdown 25,624, HTML 18,156
- **Prior report:** [2026-11-27-audit.md](2026-11-27-audit.md)

## Report card

| Dimension | Grade | C / I / M | Note |
|---|---|---|---|
| fe-be | C | 0 / 1 / 0 | Important: hook script files are served unredacted to tokenless peers. |
| db | — | — | no datastore in scope |
| runtime | B | 0 / 0 / 2 | an unpruned `frozen` map and a still-open full-corpus stat walk |
| docs | B | 0 / 0 / 2 | guide and deck excerpts drifted after #620 |
| security | A | 0 / 0 / 0 | audited and clean |

## Critical findings

None.

## Important findings

Important | fe-be | server/lib/management.ts:1099 | The server scrubs secrets from hook commands but sends the hook script file those commands point to unredacted. | readHooksConfig scrubs HookInfo.command (management.ts:350) but still resolves scriptPath (:353), and servablePathsOf adds that path to the servable set.

**Failure scenario:** a user hook script under `~/.claude/hooks/` holds a token; a LAN device with no `ANSWER_TOKEN` calls `GET /api/configs/file?path=<script>` and reads it.

**Verification:** skeptic UPHELD. The claim holds up in the code.

## Minor findings

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Minor (unverified) | runtime | `server/lib/compact-window.ts:52` | The `frozen` map, which pins each transcript's compact-window snapshot, is never pruned or capped. |
| Minor (unverified) | docs | `docs/guides/learning/hooks/guide/fail-open.md:70` | The guide gives `exit 0` counts that `grep -c 'exit 0' scripts/*-hook.sh` no longer returns |

## Still open from last audit

| Severity | Dimension | file:line | Claim | Status |
|---|---|---|---|---|
| Minor | runtime | `server/lib/scan-snapshot.ts:91` | Every /api/sessions poll (every 3 s per open tab) still runs a fresh listTranscripts. | re-checked |
| Minor | docs | `docs/guides/tutor/usage/usage-3-inspector.html:230` | The usage-3 deck still quotes code that has changed or moved, so 3 of its excerpts fail verify-deck | re-checked |

## Resolved since last audit

| Severity | Dimension | file:line | Claim |
|---|---|---|---|
| Important | tests | `server/api.ts:1167` | No test checks that `POST /api/spawn` refuses an untrusted caller. |
| Minor | fe-be+bugs | `client/src/hooks/useSessions.ts:46` | When a server scan fails, the Sessions board goes empty but still shows as connected. |

## Refuted

Important | security | server/api.ts:1983 | Routines let any client with write access run any bash command on the host. | serveRoutineCreate (api.ts:1983) calls refuseWrite, then refuseRoutineWrite.

**Refutation:** The code facts check out, but this is the documented design, not a bypass.

## Not covered

- **db** was skipped because there is no datastore in scope: census `db.deps`, `db.schemaPaths`, `db.sqlFiles` and `db.queryHits` are all empty.
- `inventory.skippedForSize`: 0 files excluded from content stats.
