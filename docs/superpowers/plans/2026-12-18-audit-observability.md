# Audit Observability and Next-Run Preview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans
> to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Explain one deep audit from file assignment through individual line reads to the next scheduled work, with a no-agent verification command.

**Architecture:** The host audit skill records private observations, runs the existing scope planner against the saved ledger and stages
one evidence package in `AM_HOME/coverage/pending/`. The Nest server's ingester applies each package in one transaction to PostgreSQL in
Compose; its read-only routes aggregate indexed intervals for a React Coverage view.
Existing reports and scheduling continue to work independently of the database.

**Tech Stack:** Node ESM built-ins (skills), PostgreSQL 17 with `pg` (server) and PGlite (tests), NestJS, TypeScript, React 18/Vite, node:test, Jest, Testing
Library and Compose.

**Spec:** [Audit observability and next-run preview](../specs/2026-12-18-audit-observability-design.md)

## Global Constraints

- Skills remain zero-dependency Node ESM and never open the database: they stage packages and preview snapshots as files (spec 2, 3.3).
- The server's ingester is the only writer of the `evidence` schema. Coverage routes open no pool of their own: they take `Sql` from
  `DbService.sql('evidence')`, read in a read-only transaction with a local statement timeout, query `evidence.*`, and map `DbService.status('evidence')` to the
  503 codes. `pg` and `@electric-sql/pglite` (dev) go in the root `package.json`; nothing under `skills/` imports them.
- No raw transcripts, commands, tool result text, source, prompts, credentials or absolute file paths in the database or any package.
- No scheduler, grading, provisional, budget, agent prompt or stop-rule changes. No change to the agents-dashboard dependency.
- Keep project mounts read-only on the board. No permanent reads JSON and no additional model call. The `db` Compose service is the only
  new service, with no published port.
- Use 1-based inclusive intervals. A second paid audit is never part of acceptance.
- Run skill CLIs through `isMain(import.meta.url)` and `parseCli`. Use `gitSafe` for Git and `countLines` for line counts.
- Modify `skills/audit/test/cli.test.mjs` in each CLI task. Add `state-owner` (2), `attempt` (3), `evidence` (5) and `verify-preview` (6)
  to `SKILL_CLIS` as each lands. Require no-argument exit 2 with `usage:` on stderr. Run `node --test skills/audit/test/cli.test.mjs` each time.
- Tests always set a temporary `AM_HOME`; server tests use PGlite, never the `db` service. Isolate fixture checkouts, Claude transcript roots and scheduler
  state.
- One release, three PRs merged in order (Delivery map, spec 8). Each PR is complete and safe on `main` alone. PR A's preview and its
  independent check merge before any of PR C's UI work starts.

## Review Focus

1. A half-staged package or a server killed mid-ingest must never expose a partial run, and each run is ingested exactly once. Task 1.
2. A transcript replay after compaction and a genuinely repeated read must produce different counts. Task 3.
3. A duplicated run timestamp, renamed report or removed worktree must never attach another run's evidence. Tasks 5 and 7.
4. An unchanged forced-full first run must preview an ordinary delta, while input drift must invalidate verification. Tasks 4 and 6.
5. The same path at a new revision must never inherit line frequencies or source from an older version. Tasks 8 and 11.

---

## Delivery map and test conventions

The feature ships as **three PRs, merged in order**, each closed by its own checkpoint (spec 8). Task numbers stay as written; Checkpoint A,
Checkpoint B and the Design round are the tasks added between them.

| PR | Tasks | Ships | Visible on `main` after merge |
|---|---|---|---|
| A — capture and preview | 1–7, Checkpoint A | the `db` service and ingester, capture, staging, the next-plan preview, `verify-preview`, round links | the evidence database fills on each deep run once the board is up; the report gains only the optional evidence UUID |
| B — read-only API | 8–9, Checkpoint B | summaries, bands with readers, signals and the read-only `/coverage` contract | nothing in the board: no client calls the new routes yet |
| C — board | Design round, 9b, 10–12 | the redrawn boards, the current-coverage routes, the Coverage tab, Run › Reads and the reads tile | the Coverage tab, Run › Reads and the Run “reads” tile |

PR A carries this spec, this plan and the mock audit. PR B and PR C each branch from `main` after the previous PR merges. A PR that changes an
earlier PR's contract updates the spec and this plan in the same PR. History, preview and line detail share the captured decisions and identity, so
the order is fixed: no PR starts before its predecessor merges.
The most important milestone is **Task 6**. Stop and fix any disagreement there before building presentation code.

All paths are project-relative. Braces below enumerate exact sibling filenames. Run commands from the repo root in zsh.
For each red step confirm the named missing behavior, not a harness failure. Stage only the named changes at each commit.
Use existing `skills/audit/test/helpers.mjs` test seams. For app tests use the package's Jest script, which sets timezone and VM modules.
The test cases below form the implementation contract. No production data is needed.

### Task 1 — Stage evidence packages and ingest them into PostgreSQL

**Files:** Create `skills/audit/evidence-package.mjs` and `skills/audit/test/evidence-package.test.mjs` (host side);
`server/src/coverage/{sql,schema,ingest,ingest.module}.ts` and `test/server/coverage-ingest.test.ts` (server side);
and `test/coverage-ingest-smoke.mjs`. Keep `skills/audit/test/fixture-observability/{baseline.json,scenario.mjs}` (2645939). Modify `docker-compose.yml`
(the `db` service, its volume, `AM_PG_URL` / `AM_PG_PASSWORD`, and the storage comment), `package.json` (`pg`, `@types/pg`,
`@electric-sql/pglite`), `server/src/app.module.ts` and `skills/audit/evidence-schema.mjs`: it stays the one versioned table contract,
now generating PostgreSQL DDL, used by the host to validate a Batch before staging and by the server (loaded as `server/src/skill/skill.ts`
loads skill modules) to create tables and insert in order. Delete `skills/audit/evidence-db.mjs`, `skills/audit/test/evidence-db.test.mjs`
and `test/coverage-lock-smoke.mjs` from the first attempt, moving their digest and validation logic where it still applies.

- [x] Before Task 2 changes capture, freeze deterministic ledger, scores and dispatch bytes using the existing skill at the recorded
  pre-feature revision. Build the fixture in a temp checkout with fixed time, deterministic Git history, known transcripts and tool seams.
  Normalize only temporary path prefixes. Save the baseline and revision once. Share this scenario with Checkpoint A. Never regenerate expected
  outputs with the feature under test. Assert a second baseline execution is identical. (Done in 2645939; never regenerate it.)

**Interfaces:** Host: `projectKey(canonicalRepo,scope): string`, `stagePackage(home,{kind,name,projectKey,scope,facts}):
"staged"|"unchanged"`, `listPackages(home): {pending,rejected}`. Batch (the `facts` of a `run` package) has arrays named for spec 3.4's tables,
one runs row, no rounds until Task 7. Server: `Sql` (`query(text,params)`, `tx(fn)`) with `pg` and PGlite adapters, `ensureSchema(sql)`,
`ingestOne(sql,home,dir): "inserted"|"unchanged"|"rejected"|"incomplete"|"skipped"`, and `IngestService` polling every 5 s.

- [x] **Red, host.** `staged atomically` (a reader of `pending/` sees no directory or a complete one, never `.staging-*` content under a
  final name), `identical restage unchanged`, `conflicting restage refused` (same name, other digest), `manifest digest and length`,
  `owner-only permissions`, `reject links` in the home path, `malicious scope` (the key is a 64-hex digest; no scope text in a name or path),
  `no absolute paths in facts`. Run `node --test skills/audit/test/evidence-package.test.mjs`; confirm the missing module.
- [x] Implement `evidence-package.mjs` per spec 2 and 3.3 with built-ins only: `.staging-<random>`, fsync of files and directory, rename.
- [x] **Red, server.** Against PGlite and a temporary `AM_HOME`: `schema created once`, `newer schema refuses and leaves packages`,
  `atomic ingest` (a failure injected after child inserts leaves zero rows and the package pending), `identical package no-op`,
  `conflicting package rejected` (moved to `rejected/` with `reason.json`, nothing written), `incomplete-package` (no manifest and an
  unparseable one: untouched before 10 minutes, rejected after, with an injected clock), `rejected name taken` (second rejection goes to
  `<name>-2`), `unknown kind rejected`, `unknown package schema rejected`, `oldest first` (two packages staged out of name order, applied by
  `stagedAt`), `requeued package validated again` (moved back from `rejected/`, old `reason.json` removed on success), `upgrade before
  run` (stays pending until its run is applied), `digest mismatch rejected`, `link or non-regular entry rejected`, `.staging-*
  ignored`, `crash after commit` (package left in place, next scan unchanged and removes it), `unconfigured` (`AM_PG_URL` unset: idle,
  nothing touched), `database down` (scan retries, packages stay). Use strict column types, composite foreign keys, checks for phases,
  positive ordinals, lo ≤ hi and unique assignments within a shard, run columns `project_key`, `revision`, `actual_inputs`,
  `next_inputs`, `attempt_digest`, `observed_at`, and `event_files(e,agent_id,tool_id,file_id,kind)`.
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-ingest.test.ts`. Confirm missing ingester.
- [x] Implement `sql.ts`, `schema.ts`, `ingest.ts` and the module. One package at a time; bound parameters; one transaction per package.
  Register the module so it starts with the server without delaying boot. Re-run both red suites green, then `pnpm typecheck`.
- [x] Build `test/coverage-ingest-smoke.mjs`: a random temporary `AM_HOME` and a throwaway Compose project name (its own `db` volume),
  `docker compose up` of `db` and `server` only. From the host, stage a package with the real `stagePackage`; leave a second one
  half-staged (a `.staging-*` directory, then a final-named directory without manifest); kill the server container mid-ingest of a third
  (a package large enough to observe, or an injected delay through an env seam); restart. Assert by read-only `psql` in the `db` container:
  each complete run present exactly once with all child rows, the half-staged ones absent and still on disk, removed packages gone from
  the host's view, and an identical restage unchanged. Tear down the project and its volume. Never point Compose at the production home.
- [x] Run `node test/coverage-ingest-smoke.mjs` on the developer's Docker Desktop. Expect exactly-once ingest. Lack of Docker means pending
  platform verification; any partial or double run stops the plan.
- [x] Commit `feat(coverage): stage evidence packages and ingest them into PostgreSQL`.

### Task 2 — Capture inventory, selection reasons and dispatch

**Files:** Modify `skills/audit/{census,scope,dispatch}.mjs` and `skills/audit/SKILL.md`.
Create `skills/audit/{plan-facts,state-owner}.mjs` and `skills/audit/test/{plan-facts,state-owner}.test.mjs`.

**Interfaces:** Add optional `onInventory({paths,status})` to `runCensus` and `onDecision(row)` to `computeScope`.
`capturePlan(args): {scope,facts}` wraps production scope calculation. `facts` contains files, dimensions, decisions, shards,
assignments and actual_inputs. `saveDispatch(state,dispatchFacts)` records actual output separate from the plan.
`planningDigest(inputs): string` in plan-facts hashes the canonical spec 4 projection for both phases, including tier, forced full,
budget policy, baseline, templates and selection overrides. Normalize arrays only where order has no scheduling effect.

- [x] **Red.** Compare uninstrumented and instrumented scopes with fixed now. Assert identical selected paths, order and charges.
  Cover first run, full, missing/invalid ledger, docs freshness, stale template, listed, dirty baseline, dependency edges,
  six-shard trimming, zero-cost non-hits, empty and census-only dimensions and unchanged resume.
  A mismatched cached dispatch produces an issue. Confirm no new paths appear in the model-facing census or prompts.
- [x] Test an unreadable root, a readable sibling beside an unreadable subtree, and an empty successful walk. Inject read errors so
  the test holds for privileged users. Test equal fingerprints across new run labels and distinct digests per changed planning input.
- [x] Run `node --test skills/audit/test/{plan-facts,scope,dispatch,census}.test.mjs`. Confirm absent plan capture.
- [x] Test two live invocations, a crashed owner, a stale token, colliding state paths and independent worktrees.
  Run `node --test skills/audit/test/state-owner.test.mjs` and confirm the missing ownership check.
- [x] Modify `skills/audit/test/cli.test.mjs` per Global Constraints. Before manifest access call
  `state-owner.mjs claim --state <dir> --invoked-at <path>`. The CLI finds the owner itself per spec 3.3: walk `ps -o ppid=,lstart=,comm=`
  from its parent to the first ancestor that outlives the Bash call, `lstart` as start identity, no match meaning unverifiable.
  Inject the process table in tests. Add `release-claim --state <dir> --token <token>` and print it in the blocked-takeover message.
  Test an unverifiable owner blocking takeover and `release-claim` then allowing it.
  Resolve the physical path, capture process start identity and print the random token.
  Use `withFileLock` for atomic claim transitions. Require that token with `--state <dir> --token <token>` for cleanup and release.
  Verify ownership inside cleanup and hold the claim through deletion, then release. On pause release without deleting state.
  Race a contender between the final check and deletion. Refuse stale release after succession. Test distinct physical invocation
  paths that flatten to the same state key. Run `node --test skills/audit/test/{cli,state-owner}.test.mjs` and require both green.
- [x] Add destination claim and release to the same CLI using `--destination <resolved package>`. Guard step 6 before path selection
  through ledger and preview, including quick, interrupted and resumed runs. Race a root selecting a package against the direct package
  invocation. Assert no duplicate slot or lost ledger update, refusal for a resumed slot taken by another run and independent worktrees.
- [x] Implement optional `census.mjs --inventory-out <state/inventory.json>` and wire step 1. Surface inner walk failures privately
  as partial and root failures as unavailable. Keep public census output unchanged. Carry status through publication and suppress
  previews that rely on missing inventory. Store nullable `tests_override` and `census_only` in the dimensions rows for both phases.
  Write `testsOverride` into manifest.json at SKILL.md step 2: true when the user named `tests`, false when `tests` runs unnamed,
  absent when `tests` is not in the run or the manifest is legacy (null in SQL). It is not part of the four-field resume identity.
  Add a scope observer at the existing classification branches and join final buckets by path after budgeting. Save
  `$STATE/plan.json` and `$STATE/evidence-id.txt` once, alongside the scope. Guard against interrupted creation or stale identity on resume.
  Compute SHA-256 from the same raw bytes used for counts. Include census-only paths in inventory with unknown digest when unmeasured.
- [x] Record created/reused/missing dispatches in `$STATE/dispatch-facts.json` even when only some dimensions complete.
  Persist original list identity and dispatch byte digest at creation. Rehash the kept file on reuse and compare the saved list
  with the frozen plan. Preserve kept bytes. Test edited and unchanged siblings together and flag unverifiable legacy dispatches.
  Use `budget.mjs` exports for all limits and cost. No second bucket implementation.
- [x] Repeat the four suites. Expect prompt snapshots and existing scope assertions unchanged. Run
  `node --test skills/audit/test/{skill-doc,budget}.test.mjs` for CLI wording and policy invariants.
- [x] Commit `feat(audit): record planned files and dispatch decisions`.

### Task 3 — Preserve individual observations and attempts

**Files:** Modify `skills/audit/{reads,checkpoint}.mjs`, `skills/audit/SKILL.md`.
Create `skills/audit/attempt.mjs` and `skills/audit/test/attempt.test.mjs`.

**Interfaces:** `readSpans(jsonl,{...options,onEvent?,onIssue?})` keeps its Map return.
`captureAttempt({state,agentId,role,dispatchKey,attempt,accepted,repo,jsonl}): Attempt` produces agent, events, event_files,
spans and issues. `attempt.mjs --state <dir> --agent <id> --role <auditor|skeptic> --attempt <n> --repo <root> [--dim <dispatchKey>] [--accepted]`
resolves the transcript via `findTranscript`. A missing transcript records missing evidence. Never accept arbitrary transcript paths in the CLI.

- [x] **Red.** Feed numbered reads 1–100, 50–150, 1–100. Assert three events, 301 occurrences, legacy union 1–150.
  Replay a tool id across compaction and expect no new event. Test missing and conflicting ids, an id reused by another agent,
  and equal ranges with distinct ids. Assert issue codes, counts and unchanged ledger output. Test 1,2,9 as two observed bands.
  Include failed, truncated, unpaired, malformed,
  grep-only, empty-file, shell loop, saved output with two retrievals, multiple files in one call, manual fallback, skeptic and retry cases.
  Assert usage deduplicates message ids and no command, output, absolute path or sample secret survives in the serialized attempt.
- [x] Run `node --test skills/audit/test/{attempt,reads,checkpoint}.test.mjs`. Confirm events are missing.
- [x] Emit attributed fragments before union, splitting numbered gaps for evidence only. Keep the existing ledger parser's output
  byte-compatible. Track unsupported or ambiguous results as issues. Deduplicate only identical logical calls. Use `transcriptUsage`.
- [x] In successful deep checkpoints persist attempts atomically under `$STATE/attempts/` using validated agent ids.
  Add CLI calls for returned skeptics, usage-limited attempts and manual replies. Preserve the existing `agents.json` cost and
  `spans/` paths. If no id exists, reconcile expected dispatches with available evidence and mark the gap.
- [x] Repeat the three suites plus `node --test skills/audit/test/skill-doc.test.mjs`. Assert no second charge after resume.
- [x] Commit `feat(audit): preserve pre-merge read events and evidence gaps`.

### Task 4 — Generate the actual next deep plan

**Files:** Create `skills/audit/next-plan.mjs` and `skills/audit/test/next-plan.test.mjs`.
Modify `skills/audit/{plan-facts,scope}.mjs`.

**Interfaces:** `previewNext({repoRoot,scope,census,inventory,after,dimensionsMd,now}): Preview`,
`normalizePlan(scope,facts): NormalizedPlan`. Consume Task 2's `planningDigest`. Preview contains status, reasons, next_inputs,
dimensions, decisions, shards and assignments. Actual and next plans use the same normalized fields.

- [x] **Red.** Build a hand-checked clean repo with four independent 100-line files `a.ts`, `b.ts`, `c.ts` and `d.ts`,
  the bugs dimension, same date, no edges. Read 100, 50, 49 and 0 lines respectively, all dispatched and reporting.
  After the first full audit expect a and b read, c and d listed. Next ordinary delta backfills c and d, samples a
  (15% of 200 eligible lines, alphabetical tie), skips b and charges 300 lines. Assert exact sorted shard [a,c,d].
  Add table cases for unknown baseline, non-Git snapshot, grep non-hit, unsynced docs, excess budget, missing ledger,
  missing dimensions, changed content, changed HEAD, template mismatch and concurrent ledger replacement.
  A HEAD move whose commit touches only `audits/` keeps an equal fingerprint (spec 4 Git state); one touching a scoped path does not.
  Test a legacy manifest without the override field. Its effective forecast is unavailable even when the planner yields raw shards.
  Check a forced full actual plan cannot match a normal preview even when all other inputs match.
- [x] Run `node --test skills/audit/test/next-plan.test.mjs`. Expect missing preview.
- [x] Implement spec 4. Read back the committed ledger, compare its bytes to `serializeLedger(after)`, call `capturePlan` with
  `full:false` and `tier:"deep"`, phase next. Reuse Task 2's fingerprint. Apply the saved override to the no-test-infrastructure
  rule in both phases. Keep raw scheduler shards for comparison and exclude census-only rows from effective agent work.
- [x] Re-read the ledger fingerprint and checkout markers after planning. On drift discard predicted rows, keep status and reasons.
  Assert inputs were not mutated, no agent processes launched, no checkout writes and no state reuse.
- [x] Run `node --test skills/audit/test/{next-plan,scope,budget,record}.test.mjs`. Expect all green.
- [x] Commit `feat(audit): predict ordinary deep scheduling from the written ledger`.

### Task 5 — Bind the report and publish safely

**Files:** Modify `skills/audit/{runjson,run-schema,record}.mjs`, `skills/audit/SKILL.md`, `shared/types.ts`, `server/src/coverage/ingest.ts`
and `test/server/coverage-ingest.test.ts`. Create `skills/audit/evidence.mjs` and `skills/audit/test/evidence.test.mjs`.
Modify `docs/subsystems/run-json.md` and `skills/audit/test/contract-docs.test.mjs` in this task, before adding validation.

**Interfaces:** Optional `Run.evidenceId?: string`, `assembleBatch({state,repoRoot,scope,prior,entries,after,stats,ledgerStatus}): Batch`,
`publishEvidence(args): {status,evidenceId,warning?}` (stages the run package and the preview snapshot), `evidence.mjs status [<uuid>]`
and `evidence.mjs recover-ledger <uuid> --repo <dir>`.
Use Tasks 1–4. The board derives no paths from UUIDs.

- [x] **Red.** Exercise dry-run, successful report, skipped ledger, failed write, failed preview,
  board stopped (the package waits in `pending/`), conflicting UUID,
  resumed publication and a restage after a crash. Assert two same-second runs in separate states have different UUIDs. Check pre-feature run JSON
  modulo the optional UUID, unchanged report rendering, ledger bytes, grades, exit status, no evidence from quick/imported runs.
- [x] Add the optional checked `evidenceId` header to the run contract first. Update the sorted checked-header assertion and
  `CHECKED` invalid-value mutator. Test absent, valid and malformed UUIDs.
- [x] Run `node --test skills/audit/test/{evidence,runjson,record,run-schema,contract-docs}.test.mjs`. Confirm missing publication and validation.
- [x] Validate an optional canonical UUID in run schema and propagate through `buildRun` from private state. Require the report
  in `report-path.txt` to resolve to the matching sibling record before publication. Keep legacy runs readable.
- [x] Inject termination before and after ledger replacement and package staging. Test failed staging, checkout drift on retry,
  conflict with another ledger, matching recovery and attempts differing only in dispatch or transcript digest.
  Verify each refusal preserves the original and step 7 cannot erase the last durable copy.
- [x] Implement the private journal in spec 3.3 before real ledger replacement. Update resume and cleanup in SKILL.md steps 0, 6 and 7.
- [x] Keep a separate failed-ledger journal after staging per spec 3.3. Test failure with a valid old ledger, cleanup, process
  restart and explicit recovery under the destination claim. Assert staging alone never touches the ledger, conflicting bytes retain
  recovery inputs, and a delayed failure cannot downgrade a successful recovery.
  Guard restart using prior and intended digests, freeze facts before publication and suppress stale preview reconstruction.
  Persist and verify the attempt digest. Capture ledger failure even when returning the existing nonzero exit. Never publish from `--dry-run`.
- [x] Join decisions, actual dispatches, attempts and credited entries. Compare dry-run stats before overwriting. Preserve ledger numerator,
  expected disposition, exception and mismatch codes from original accepted spans. Test a 100-line file with numbered lines 1 and 50,
  expecting two observed lines and 50 ledger lines without a discrepancy. Deliberately alter the credited outcome to prove detection.
- [x] Per spec 3.1, re-hash each captured file's raw bytes and length at finalization against the scope-time values. Set `version_state`
  to `confirmed` or `uncertain` (changed or missing, with an issue code naming which). Red test: between scope and finalization edit one
  file and delete another of three; expect two `uncertain` rows with distinct codes and one `confirmed`. Tasks 8 and 11 consume this state.
- [x] Implement staging and recovery from spec 3.3 on Task 1's `stagePackage`. Write only sanitized facts and the project key; stage an
  `upgrade-<uuid>-<attempt>` package only after verifying the dispatch and attempt digest. Interruption after staging but before cleanup
  restages the same facts: `unchanged` while the package is still pending, `staged` once it was ingested, which the ingester then applies
  as an identical no-op. Test both, and that the database ends with one run. Write the preview snapshot to `coverage/previews/<uuid>.json` before the run
  package. Extend Task 1's server suite with
  the `upgrade` rules: applied only with the same attempt digest, increments `revision`, never downgrades. `evidence.mjs status` reads
  files only.
- [x] Repeat the red suites, `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-ingest.test.ts` and
  `node --test skills/audit/test/{render-report,reconcile-land,module-graph,skill-doc}.test.mjs`.
  Expect matching UUID after report renumbering and no new permanent files in the audited checkout.
- [x] Commit `feat(audit): publish completed audit evidence with resumable failure handling`.

### Task 6 — Verify the prediction with no agents

**Files:** Create `skills/audit/verify-preview.mjs` and `skills/audit/test/verify-preview.test.mjs`.
Modify `skills/audit/{scope,next-plan}.mjs` only for stable plan export and comparison.

**Interfaces:** `comparePlans(expected,actual): {status,diffs}`, status `match|mismatch|stale|unavailable`.
`node skills/audit/verify-preview.mjs <repo> --evidence <uuid> [--json]`. Exit 0/1/2 per spec 4.

- [x] **Red.** Run the audit scripts with a clean temporary git checkout, deterministic transcripts, an initially absent ledger,
  a committed README and several independent source files. Confirm a forced full first run followed by planning produces a delta.
  Alter one expected shard in the test preview snapshot and require exit 1 plus the path and both decisions. Edit a source, template,
  doc input or ledger and require exit 2. Compare the tree, ledger bytes, preview snapshot and original state before and after verification.
  Change just a tracked file's mtime. Read Git index bytes and mtime directly before and after without invoking status. Require no change.
  Run the exact installed-plugin command `node "$AUDIT/verify-preview.mjs" . --evidence <uuid>` from a separate checkout with a space
  in the absolute skill directory supplied as `AUDIT`. Keep the repo-relative spelling above for development only.
  After private state cleanup, verify true, false and unknown tests overrides using only saved dimension fields and fresh census data.
- [x] Run `node --test skills/audit/test/verify-preview.test.mjs`. Confirm the command is missing.
- [x] Set `GIT_OPTIONAL_LOCKS=0` before project or report resolution and inherit it in every child. Resolve the matching UUID
  and run a fresh census and the actual scope CLI with
  `AUDIT_KNIP_BIN` and `AUDIT_JSCPD_BIN` empty, no trusted mode, external measurements or model invocation. Use a disposable
  `mkdtemp` state outside the project. Suppress optional permanent capture in check mode. Clean up only that temporary directory.
- [x] Read the fresh scope and plan facts. Compare fingerprints first. Then compare every normalized bucket, reason, charge and
  ordered shard against the preview snapshot, including missing and extra files. Never open the database or call the board. Output compact counts and up to 20
  differing paths or all in JSON.
  Avoid calling `previewNext` in the check path. Assert zero agent spawns and no retained changes in private or project state.
- [x] Run `node --test skills/audit/test/{verify-preview,next-plan,evidence}.test.mjs`. Expect all green.
- [x] Commit `feat(audit): verify a saved preview with a fresh planning pass`.

### Task 7 — Link improvement rounds, reuse and sessions

**Files:** Modify `skills/improve/{loop-round,loop-context}.mjs`, `skills/audit/{evidence-package,evidence}.mjs`, `server/src/coverage/ingest.ts`,
`skills/audit/SKILL.md`
and `docs/subsystems/improve-json.md`.
Test `skills/improve/test/{loop-round,loop-steps}.test.mjs`, `skills/audit/test/evidence.test.mjs` and `test/server/coverage-ingest.test.ts`.

**Interfaces:** `linkRound({repo,scope,e,loopId,n,reused,final,sessionId}): void` stages a `round-<loopId>-<n>` package.
Use `run.evidenceId` already read from the selected audit commit and `loop.loopId`, never match by date.

- [x] **Red.** One deep report, reused in a later round, two round references, one evidence UUID and unchanged event count.
  Cover final audit-only round, killed/resumed driver, missing session, valid pre-feature report, board stopped, a link staged before its run is ingested,
  linked worktree
  removal and reconciliation that renames the audit file. No change to merge, stop, cleanup or score decisions.
- [x] Run `node --test skills/improve/test/{loop-round,loop-steps}.test.mjs skills/audit/test/evidence.test.mjs`. Expect missing links.
- [x] Load `linkRound` from the optional `../audit/evidence.mjs` with a guarded dynamic import only when a UUID exists.
  Test missing integration leaves driver operation intact. After `playRound` assembles the entry, stage the link; the ingester inserts
  it insert-or-identical and keeps it when its run is absent (spec 3.4 `rounds`).
  Use the canonical registered path from the driver and validate against the run. Read the validated `round.reused` boolean.
  Failures emit a warning and leave the round result untouched. Never assume a fix or CI session is the audit session.
- [x] Document optional `step.auditSession` first. Save the audit session id in the driver's onSession callback only for the round audit.
  Never overwrite it during CI, resolve or a resumed round without a new audit. Reuse keeps the earlier audit's own session.
  Test distinct audit, CI, resolve and reuse ids and missing ids. Assert the exact parent link or unknown. Preserve existing box behavior.
  Verify `--no-trace` captures coverage. Re-run the red suites plus
  `node --test skills/improve/test/loop.test.mjs skills/audit/test/module-graph.test.mjs` and
  `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-ingest.test.ts`.
- [x] Commit `feat(improve): associate local evidence with measured rounds`.

### Checkpoint A — Prove capture and the preview, then open PR A

**Files:** Create `skills/audit/test/observability.test.mjs`. Modify `README.md` (the `db` service and its ingest queue, privacy, recovery, machine-local history,
selection limits, supported tool evidence, preview assumptions, the verification command and troubleshooting), the
`docs/subsystems/{run-json,coverage-json,improve-json}.md` sections Tasks 1–7 change, and `CLAUDE.md`. Refresh their provenance stamps
using the repo workflow.

**Interfaces:** Tasks 1–7 end to end through unchanged `/audit deep` and `/improve` entry points. No API, no board, no manual evidence upload.

- [x] **Compatibility.** Run Task 1's frozen scenario through the full new path. Compare ledger, scores and dispatch bytes to the stored
  pre-feature outputs after normalizing only fixture path prefixes. Confirm a deliberate one-byte dispatch difference fails.
- [x] Add a separate missing-shard fixture that passes only when the published run records that shard as having no accepted transcript and
  the run as incomplete. Export its builder from `skills/audit/test/fixture-observability/scenario.mjs` as
  `buildMissingShardScenario(home: string): Promise<{ runId: string, evidenceId: string }>` (it stages the package), beside Task 1's frozen scenario, so Checkpoint B
  reuses it. Confirm no duplicate UUID or membership after interrupted publication and resume. Run
  `node --test skills/audit/test/observability.test.mjs`. Both fixtures must pass.
- [x] Re-run Task 1's ingest smoke and a `pg_dump` / `pg_restore` round trip of a test database. Exercise board stopped (packages wait,
  then ingest on start), worktree removed and report renamed.
- [x] In a fresh disposable project with the new skill installed, perform one authorized deep audit with the board stopped. Check one actual
  trace against the observations the database stores for that file (a read-only `psql` query after starting the board), then run the
  copied verification command.
  Record predicted and recomputed per-dimension counts, agreement, unchanged ledger checksum, unchanged report count and no second
  model session in PR A's `## Verification` section. Keep this project and its home for Task 12. Exercise another round only via
  fixtures. Record any missing live evidence honestly.
- [x] Run `node --test skills/audit/test/contract-docs.test.mjs skills/improve/test/contract-docs.test.mjs` and the impacted skill suites;
  CI runs the full gate.
- [x] Commit `test(audit): prove capture, publication and the planning-only check`. Open PR A from the PR template, titled
  `feat(audit): capture deep-audit read evidence and verify the next-run preview`.

### Task 8 — Compute trustworthy summaries, bands and signals

**Files:** Create `shared/coverage.ts`, `server/src/coverage/{metrics,signals}.ts`,
`test/server/coverage-metrics.test.ts`.

**Interfaces:** `bands(lines:number,spans:Span[]): Band[]` with `{lo,hi,occurrences,runs,readers}`, `readers` a list of
`{reader,occurrences}` keyed and ordered as spec 5 says, `strip(lines:number,bands:Band[],slices:number): Bucket[]` (spec 6.4; a
`Bucket` is one of the five frequency buckets or `unknown`),
`summarize(facts:SelectedFacts,filters:CoverageFilters): CoverageSummary`, `signals(facts:SelectedFacts): Signal[]`.
Define request types and the four response DTOs of spec 6 in `shared/coverage.ts`, without runtime imports from the skills.

- [x] **Red.** Encode the golden three-call example and the extra same-version ten lines from spec 5. Expect exact inclusive bands,
  T=301, U=150, R=151, then 311/150/161. A different digest gives a second version. Test overlapping fragments of one call,
  concurrent agents, cross-dimension reads, empty files, partial evidence and missing agent costs.
  Check T, A, D, B and U independently with a naive per-line oracle over seeded intervals. Use one agent reading 1–10 twice,
  a peer reading 6–15, another dimension reading 13–20 and a second run reading 1–2. Expect 40/30/25/22/20 and repeats 10/5/3/2.
  Test an uncertain read matching an earlier initial hash, an older version and outside-scope effort. Require separate local effort,
  no ambiguous cross-run joins or rename inference, and distinct anchor and all-version denominators.
- [x] **Red, readers and strip.** Readers `security · 1` and `fe-be · 1` reading 1–50 and 51–100 once each give two bands of one
  occurrence, each naming its one reader. `security · 1` reading 1–10 twice and `fe-be · 1` reading 5–15 once give 1–4 (2: security ×2),
  5–10 (3: security ×2 then fe-be ×1) and 11–15 (1: fe-be ×1). One reader taking 1–10 and 11–20 once each stays one band.
  The same reader in two runs is one reader with summed occurrences and a run count of 2; an auditor's retry and a skeptic of the same
  dimension are separate readers. The golden file's `strip` at 40 slices is the 2–3 bucket for slices 1–20, 1 for 21–30 and 0 for
  31–40, counting from 1: slice i of an L-line file covers lines ⌊(i−1)·L/40⌋+1 to ⌊i·L/40⌋. A 10-line file has 10 slices and an empty
  file none. A slice of two unread and two once-read lines is 0 (ties to the lower count). With the file's evidence missing its zero
  bands are `unknown`: a slice of two unknown and two once-read lines is `unknown`, and no slice is 0. `summarize` returns the four
  repeat parts of spec 5 by name, and under partial evidence marks every numerator a lower bound and returns no repeat share.
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-metrics.test.ts`. Expect missing aggregates.
- [x] Implement grouped interval sweeps with active per-run counters and no array proportional to source length.
  Filter role, confidence, dimension and version before aggregating. Apply the same grouping to filtered and project totals; there
  are no folder rows (spec 6.4).
  Keep tool counts distinct from fragments and incomplete coverage from zero. Include usage once per agent.
- [x] Add positive and negative tests per signal in spec 5. A grep non-hit, unreported shard, incidentally covered deferred path
  and census-only dimension are distinct cases. Test missing evidence, missing dimension, changed-then-reverted bytes and reused rounds
  before version filtering. Follow spec 5's streak order. Include a file assigned twice but read once.
- [x] Implement signal predicates and stable reason codes. Repeat the Jest command and `pnpm typecheck`. Expect green.
- [x] Commit `feat(coverage): calculate line frequencies and explain repeated work`.

### Task 9 — Serve coverage without slowing the existing board

**Files:** Create `server/src/coverage/{reader,queries,coverage.service,coverage.worker,source}.ts`,
`test/server/{coverage-reader.test,coverage.e2e.test,coverage-source.test}.ts`. Modify `server/src/rows/{rows.controller,rows.service,rows.module}.ts`
and `shared/run-box.ts` for optional `LoopRec.rounds[].run`.
Use `test/fixtures.ts` to boot a real API against a temporary home.

**Interfaces:** `RowsService.coverageContext(id,runId): CoverageContext` resolves registered path, scope, anchor and eligible distinct records.
`CoverageService.query(context,kind,filters)` returns the typed summary/files/file/next DTO from Task 8.
Queries take `Sql` from `DbService.sql('evidence')` (PGlite in Jest), run inside a read-only transaction with a local statement timeout and name `evidence.*`.
When it returns null, `DbService.status('evidence')` decides: `not-configured` and `unavailable` are 503 codes, `unsupported-schema` answers 200 typed (spec 6). A bounded worker runs
aggregation and source reads off the event loop; run compiled worker JS beside the compiled service, with the pure aggregator callable in Jest. Integration
smoke uses the built worker.
`readSource(repoRoot,commit,relPath,expected:{sha256:string}): SourceResult` reads one blob for spec 6.5's `/file/source`.

- [x] **Red.** Seed through Task 1's real ingester. Test all four endpoints, scoped identity, UUID mismatch, a same-id duplicate,
  new clone, old/imported run, partial range, stale preview, absent file, unsupported schema, statement timeout (503 `busy`), database
  down (503 `unavailable`), `AM_PG_URL` unset (503 `not-configured`), and a run whose package is pending or rejected (200 typed, spec 6).
  Include a path containing spaces, Unicode and `#`. Reject bad version keys, invalid ranges, mutually exclusive selectors,
  unknown sort and traversal attempts. Assert no source bytes or SQL diagnostics in any response but `/file/source`.
  Exercise all four attempts/verification combinations with retries and skeptics. Test shard selection, missing dimension and agent conflicts.
  Assert the exact installed-plugin verification command from Task 6. Use two loops, unrelated scopes, a reused UUID, a legacy report
  and a missing association. Pin available loops, distinct included ids and missing counts.
  For both last N and a loop with a missing anchor verify “Anchor comparison unavailable”, no default denominator or forecast,
  and partial earlier history only on explicit all-version selection.
- [x] **Red, what the board draws.** `/files` returns file rows only, each with its 40-slice strip. `/file` returns every band of
  the version with its readers and the file's evidence state in one response, also when there are more bands than the page size, while
  its events and ledger history page. Summary shard rows carry dispatched bytes, incidental lines, the token breakdown, other attempts
  and the agent's session; the summary carries the run's parent session. A second single-run summary with default filters runs no
  query; after the ingester applies an upgrade or a round package for that UUID the next one does; a filtered or multi-run summary is never
  memoized, nor is a missing, busy or failed answer; a 33rd entry drops the least recently used.
  `/next` returns the count of picked files with no earlier ledger entry. With no later deep run, or none whose actual input digest
  equals the preview's, it returns no comparison; with one that matches and plans the same, a match naming that run; with one whose
  plan differs in two files, a differ with the count 2; with two later matching runs, the earlier.
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-reader.test.ts test/server/coverage.e2e.test.ts`.
  Expect missing routes and reader.
- [x] Inject the pure aggregator for source Jest. Test an unreachable or unconfigured database leaves ordinary board startup and unrelated
  routes intact.
- [x] Use existing `find` and `records` rules. Join `skill.launch.listLoops` by registered repository, round report filename and scope
  to distinct visible records before querying observations. Combine with persisted round links after pruning. Report unmatched or conflicting
  associations as gaps. Validate enums and pagination before SQL. Deduplicate reused audits by UUID. Pass verified report identities only.
  Compare a later actual plan only on matching fingerprints. Restrict results to the registered scope and selected report ids.
- [x] Implement bound range queries using the spec indexes, exact version key joins and stable ties. Include all assignment/inventory
  rows even with zero spans. Return every band of a version in one response; page events and ledger history. Release the pool client
  before expensive aggregation.
  Cap at two active workers and eight pending jobs, return retryable busy on overflow. Cancel abandoned jobs and close on shutdown.
- [x] **Red, source.** In `coverage-source.test.ts`, against fixture Git repos: a matching blob returns its bytes as `text/plain` with
  `Cache-Control: no-store`; edited bytes at the same commit path return `mismatch`; an unknown commit `commit-missing`; a row outside
  the mounted root `not-mounted`; over 2 MiB `too-large`; invalid UTF-8 or a NUL byte `binary`. The route takes a version key only: a
  `path`, `..` or absolute segment in the query is rejected 400 and never reaches git. A repo whose local config sets `core.fsmonitor`,
  a hook, a filter driver and a promisor remote runs none of them (marker files stay absent), and the working tree is never read.
- [x] Implement `readSource` over `gitSafe` from `skills/audit/git.mjs`, loaded the way `server/src/skill/skill.ts` loads skill modules,
  so the fixed `-c` overrides, filter neutralising and `GIT_NO_LAZY_FETCH=1` stay in one place. Run it in the coverage worker (it is
  synchronous): `cat-file blob <commit>:<path>`, a 2 MiB `maxBuffer`, then SHA-256 (the evidence tables hold no byte length).
- [x] Add Nest routes and map statuses per spec 6. Re-run red tests, `pnpm run test:app --runInBand --runTestsByPath test/server/rows.e2e.test.ts`
  and `pnpm run build:server`. Smoke-test the freshly compiled worker against seeded data. Verify legacy endpoints never query the database.
- [x] Commit `feat(board): expose scoped read-only coverage queries`.

### Checkpoint B — Prove the read-only API, then open PR B

**Files:** Create `test/coverage-benchmark.mjs` and `test/server/coverage-release.e2e.test.ts`. Modify `README.md` (version mismatch, the
API's unavailable answers, troubleshooting) and refresh its provenance stamp.

**Interfaces:** PR A's capture, unchanged, under Tasks 8–9's queries; the missing-shard database comes from Checkpoint A's
`buildMissingShardScenario`. No client change.

- [x] Require the built worker and API to show golden bands with their readers, a missed assignment, a correctly classified sample and a
  matching verification, and the missing-shard fixture's ingested run to answer with the missing-evidence signal. Run `pnpm run build:server`
  and `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-release.e2e.test.ts`.
- [x] Implement the seeded benchmark at the scale in spec 6. Run `pnpm build` then `node test/coverage-benchmark.mjs`.
  Collect 20 warm samples, p95, memory, OS, CPU, Node and PostgreSQL versions, row counts, database size and `EXPLAIN` plans, against the
  real `db` service in a throwaway Compose project.
  Resolve missing indexes or unbounded loads before repeating. Re-run Task 1's ingest smoke with the API reading during an ingest.
- [x] Exercise database unavailable, not configured, busy, mismatched and newer schema, and pending and rejected runs through the API. Run `pnpm typecheck` and
  the impacted
  server suites; CI runs the full gate.
- [x] Commit `test(coverage): prove the read-only coverage API at scale`. Open PR B from the PR template, titled
  `feat(server): serve deep-audit coverage evidence read-only`.

### Design round — Redraw Coverage as page boards (first commit of PR C)

Runs after PR B merges, so the boards draw the contract `main` serves. Follow `.claude/rules/design.md`: edit the canvas page
`Audit board — current` in place; layout options may sit beside the boards while the round is open, then the pick is folded in and the extras
deleted. Today's Coverage board is a sheet of sections that fixes the look; this round turns it into pages that `/ui-verify` can match.

**Files:** On the canvas, replace the Coverage board with `Coverage`, `CoverageFile` and `CoverageNext`, and update Run's reads tile. In the
repo: `docs/design/mockups/{Coverage,CoverageFile,CoverageNext,Run}.dc.html`, their renders (`node docs/design/render-mocks.mjs`),
`00-mock-audit.md`, spec 6's Mockups paragraph and the Mockup lines of Tasks 10–11. Create `test/client/fixtures/coverage-frames/<frame id>.json`,
one per frame: the API responses that frame draws, typed by `shared/coverage.ts` (Task 9), and `test/design/coverage-frames.test.ts`.

- [x] Each board is a whole page in the shared shell (side rail, crumb, repo header, tabs). Every state below is its own frame, drawn statically
  in the board's initial state (no control has to be clicked to reach it), so `render-mocks.mjs` puts every frame into `html/`. Each frame has a
  stable `id` (`coverage-incomplete`, `file-unknown`, `next-unavailable`, …) and draws exactly the numbers of its fixture file. The list
  below is the minimum; the authority is every state named in spec 6 items 1–7 and in Task 10's and Task 11's Red steps:
  - `Coverage`: complete and incomplete evidence (banner, `≥` numerators, “2 missing ›”); one run, and a range with the evidence pill green
    and amber; the header's typed N and the Loop menu, enabled and disabled; the repeats bar in four parts and in three; plan cards with a
    shard row expanded; the default files list with paging, and the assigned-without-reads filter with its reason column; “No deep audits
    yet”, “Summary only” and “No local read history”; a 503 with Retry; pending with Retry, rejected, an update pending or rejected (header line), unsupported
    schema; “Anchor comparison
    unavailable”.
  - `CoverageFile`: read, never-read, unknown (under its notice) and all-inferred lines; the tooltip with readers and with a fold; the rail;
    a selected range with its events list; source shown, each typed no-source state and the secure-context notice; the fixed toolbar, the
    code column scrolling sideways, `--line` defined.
  - `CoverageNext`: available, unavailable with its reason, and each of Task 9's comparison cases.
  - `Run`: no tile, “–”, a percentage, “≥ N%”, “No local read history on this machine”, “Evidence waiting to be ingested” and “Evidence
    rejected”.
  - Also: each metric's open denominator line, a plan card's “—”, the tooltip's “· 2 runs”, “never read” and `~2×` forms, an uncertain
    revision with no source, the other-version offer, and the version tag.
- [x] In `coverage-frames.test.ts`, red first: every frame id in the view → board → frame table exists in its rendered `html/*.html` and has a
  fixture file that parses as its `shared/coverage.ts` type.
- [x] Take every colour from theme tokens. Draw each board's frames in daylight, and add a dark-theme copy of the frames that carry tints or
  status colour (`coverage-incomplete`, the line frames, the reads tile); count text is 4.5:1 or better in both.
- [x] Shrink the `AO` rows to the differences that stay true after the redraw (the sample-data row, any deliberate difference). A state still
  undrawn is a defect of this task, never a new `AO` row.
- [x] Write the view → board → frame → fixture → theme table into Task 12's `/ui-verify` step, one row per frame.
- [x] **Stop for the user's pick** of the layout (and any options drawn beside the boards). Fold the pick in, delete the extras, and record
  the pick's date in spec 6's Mockups paragraph. Task 10 starts only after the pick.
- [x] After the user's note that too many frames looked alike (2026-12-22): keep whole pages only where the page differs, draw every other state as a strip.
- [x] After the user's note that Coverage must show the current picture, as State does, and not a dated run (2026-12-22): Coverage loses every date, range and
  loop control, the page of one audit moves to a new board, `RunReads`, and the frames of ranges and loops go. The lists above name the first round's frames;
  Task 12's table is the current one.
- [x] Commit `docs(design): redraw Coverage as page boards for every state` with boards, renders, fixtures, the test and `AO` rows together.

Done check: every state named in spec 6 items 1–8 and in Task 10's and Task 11's Red steps has a frame, a fixture and a table row.

### Task 9b — Serve current coverage

**Files:** Modify `server/src/coverage/{selection,reader,queries,aggregator,metrics,signals,files,file,coverage.service,coverage.worker,filters}.ts` as needed
and
`server/src/rows/{rows.controller,rows.service}.ts`. Test `test/server/{coverage-current.test,coverage-current.e2e.test}.ts`. The types are already in
`shared/coverage.ts` (`CoverageCurrent` and its parts); correct them there, with spec 6 and the fixtures, if the code shows one to be wrong.

**Interfaces:** `GET /api/rows/:id/coverage/current` with `/files`, `/file` and `/file/source` (spec 6 Read-only contract), counted by spec 5's Current
coverage. The per-run routes and their answers do not change.

- [x] **Red, counting.** Spec 5's worked example, both endings, for repo, bugs and security: lines, unique lines, files in scope, files opened, last audit.
  Also: a file the dimension's newest audit no longer lists is gone, though an older audit read it; a file two dimensions list counts once in the repo's totals;
  the same line read in two audits counts once; retries, skeptics and inferred ranges count nothing; a file with an unconfirmed version is in no total
  and not in the list; a dimension outside the window has `runId` null and zeros; `tests` is `censusOnly`; dimensions come least read first, two equal shares by
  name, then an uncovered one, then `tests`; two reports of one evidence UUID count as one audit; an eleventh distinct audit is not read.
- [x] **Red, signals.** By spec 5's three definitions, each with a file that counts and one that does not. Reassigned unchanged: picked again at the version it
  had read, in an older audit of the window; the same after its bytes changed does not count. Stuck: deferred by the dimension's last two audits with an audit
  of
  other dimensions between them; deferred twice and then read does not count, nor does a streak with a missing audit in it. Missing evidence: a file of a lost
  shard; its neighbour in another shard does not count. A file with one signal in two dimensions counts once for the repo and once in each.
- [x] **Red, evidence.** One of three audits missing, pending and rejected in turn: it is in `runs.missing` with its state, the totals are lower bounds and
  status is `partial`. A lost shard in an included audit does the same with an empty `runs.missing`, and its files are the missing-evidence count. No audit with
  evidence: `totals` null and status `pending` when any package waits, else `rejected`, else `missing`. The newest audit without evidence: `newestRunId` and
  `preview` are the newest one's that has it.
- [x] **Red, limit.** With a limit of three audits' rows and five audits: the newest three are counted and `leftOut` is 2. With the newest alone over it: status
  `range-too-large`, `fit` 0, `totals` null. The rows are never loaded before they are counted.
- [x] **Red, lists and one file.** `/current/files` by default lists the repo's files least read first; `dim` gives that dimension's files with its own
  auditors' reads; each signal's `total` equals its count in the summary, for the repo and for each dimension; paging, search and tie-breaks as on the per-run
  route. `/current/file` of a version read in two audits gives bands with 2 distinct runs and both audits' events. An unknown key is 404, and so is an unknown
  row and the key of a report outside the window. `/current/file/source`: a version only an older audit of the window holds returns that audit's blob; a path in
  the query is 400.
- [x] **Red, routes.** `current` is never read as a run id. An unknown parameter or signal is 400. A row with no deep report answers 200 with status `missing`
  and no runs. The three 503 codes and `unsupported-schema` answer as on the per-run routes, and the requests pass the same gate.
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/server/coverage-current.test.ts test/server/coverage-current.e2e.test.ts`. Confirm the routes are
  missing.
- [x] Implement on the existing readers, worker and gate; share the counting code with the per-run routes rather than copy it. Repeat the tests with the other
  `coverage-*` server suites and `pnpm typecheck`.
- [x] Measure Checkpoint B's seeded history as it did: the summary for the largest window within the row limit, p95 over 20 reads, target under 2 s. Record it.
- [x] Commit `feat(server): serve what has been read up to now`.

### Task 10 — Deliver Coverage, Run › Reads and the preview

**Files:** Modify `client/src/{App.tsx,lib/route.ts,components/RepoHeader.tsx}` and
`client/src/views/Run/{RunView,RunTiles,RunHeader}.tsx` (the reads tile is a `StatTile` in `RunTiles`; the header's run chip is
`RunHeader`'s picker slot: ‹, the unexported `RunPicker`, ›. Give the slot two inputs, the runs it offers and steps between and the
href a pick or a step leads to: Run keeps every run and its own route, Reads passes deep runs that are not imported and the Reads
route. Of its `RunDetail` the slot reads only the open run's id, day, imported flag, tier and commit; narrow its input to those).
Create `client/src/hooks/useCoverage.ts`, `client/src/views/Coverage/{CoverageView,ReadsView,PlanCards,NextPlan,FileList}.tsx`,
`client/src/views/Coverage/Coverage.css`. Test `test/client/{route.test.ts,coverage-view.test.tsx,reads-view.test.tsx,run-view.test.tsx}`.

**Mockups:** the Design round's boards: [Coverage](../../design/mockups/Coverage.dc.html) (render `html/Coverage.html`) for read so far and its states,
[RunReads](../../design/mockups/RunReads.dc.html) for one audit and its states, [CoverageNext](../../design/mockups/CoverageNext.dc.html) for Next run;
[State](../../design/mockups/State.dc.html), [Run](../../design/mockups/Run.dc.html) and [Trends](../../design/mockups/Trends.dc.html) for the Coverage tab, and
Run for the “reads” tile's frames. Where a board and the spec differ the spec wins: read the remaining `AO` rows in
[`00-mock-audit.md`](../../design/mockups/00-mock-audit.md) first. Every state a Red step below names has its own frame on these boards, except two of Reads
that show Coverage's notice word for word:
a 503 and an unsupported schema are checked on Coverage's frames, and Reads' tests serve those fixtures' bodies on the per-run route. Tests take
a frame's answers from `loadFrame(<frame id>)` in `test/client/fixtures/coverage-frames.ts`, and Reads' runs from `frameRuns`.

**Interfaces:** `#/r/<row>/coverage`, `…/coverage/next` and `…/coverage/file?v=<version key>&line=…&lo=…&hi=…`, the list's `dim`, `signal`, `sort` and path
search in the query. `#/r/<row>/run/<run>/reads`, `…/reads/next` and `…/reads/file?v=…`, with the header filters too (`dim`, `shard` or `agent`, `confidence`,
`attempts`, `verification`). `useCoverage(kind,rowId,runId|null,filters)` implements abortable GETs via `getJson`, null meaning the `/current` routes. The views
consume the existing row navigation and the Task 8 and 9b DTOs. Hash round trips preserve filters.

- [x] **Red, Coverage.** The page shows no date picker, range, loop or version control, and requests `/current` and its first files page only. Frame by frame:
  the share, counts and window line; one audit; “2 missing ›” opens the line that names and links both, “· waiting” after the pending one; “≥” and “files with
  no read known” with lower bounds; the line for audits left out; dimensions in the answer's order, `tests` and an uncovered one with their sentences. Picking a
  dimension sets the list's filter and the chips' counts and leaves the numbers above; picking it again clears it. The stuck list shows its reason in place of
  the strip. The next-audit line, its tail when a newer audit has no evidence, and its no-plan reason; “See the plan ›” requests `/next` for `newestRunId` and
  shows no comparison pill. “No deep audits yet” makes no request. Every other
  state of spec 6 item 8, with Retry only where the spec gives one.
- [x] **Red, Reads.** The Run page's tile opens Reads on that report, and “‹ Run” returns to it. A run without evidence stays selected. Verify keyboard
  activation, default observed-only totals, incomplete evidence count, click-to-filter, back navigation, session link, preview and copy command
  with spec 4's `$AUDIT` setup line.
  Simulate delayed A after B and ensure B stays visible. Simulate 503 then Retry.
  Test “Summary only” for quick/imported runs and “No local read history”.
  Check exact Task 6 clipboard text, agent selection, independent attempts and verification toggles, path search and stable sorting.
- [x] **Red, every drawn state of Reads.** Incomplete evidence: the amber banner reads “Evidence incomplete. 12 of 14 expected
  shards have accepted transcripts. Counts below are lower bounds.”, its “2 missing ›” sets the missing-evidence signal, numerators
  read “≥ N”, repeats show a count with no percentage, and assigned without reads reads “14 of 296 targets with a trace”. Each metric
  button opens its denominator line and sets the list: touched and unique lines sort coverage ascending, repeats sort repeats
  descending, assigned without reads sets that signal, usage changes nothing. The repeats bar names its three
  parts with counts. A plan card reads “N files · U units in K shards” with picked against deferred and “—” when both are
  zero; selecting it sets the header's dimension filter; a shard chip expands its row with every spec 6 item 4 field; the card's Session
  link is the parent session and the row's the agent's. The default files list has the spec 6 item 5 columns and
  the reason column only under a signal; “Show 100 more” appends and the count reads “200 of 530”; with 30 left it reads “Show 30
  more”, and it goes when the list is complete. Opening a
  file and “‹ Files” restore the list's filters, sort, loaded pages and scroll position; `/next` is not requested before “What it
  planned next ›”. An unavailable preview shows its reason and the command and no totals. Next run shows “Matches the run of <day>”,
  “Differs from the run of <day> · 2 files” or no pill, one for each of Task 9's cases, and the count of files with no earlier ledger
  entry. A 503 takes the place of everything below the header with its message and Retry, also over a pending run. A pending run shows
  “Evidence for this run is waiting to be ingested.” with Retry; a rejected run and an unsupported schema show spec 6 item 8's red notices
  with the typed code and no Retry; `reads-too-large` shows its sentence and “Open its report ›”, no totals and no Retry; an ingested run with a pending or
  rejected update shows its header line.
- [x] **Red, reads tile.** In `run-view.test.tsx`: no tile without `evidenceId`. With it the Run page renders before the summary
  answers and the tile reads “–”; then it shows the percentage (“≥ 61%” with incomplete evidence), the repeat share in its tooltip
  (none with incomplete evidence), and links to Reads on this run. A typed missing answer leaves “–” with “No local read history on
  this machine”; a typed `pending` answer “–” with “Evidence waiting to be ingested”, a typed `rejected` one “–” with “Evidence rejected”.
  The tooltip names the number as observed lines, not the State card's read share (spec 6 Two read numbers).
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/client/route.test.ts test/client/coverage-view.test.tsx test/client/reads-view.test.tsx
  test/client/run-view.test.tsx`. Confirm Coverage and Reads navigation missing.
- [x] Add routes and session links with the existing URL construction, theme and repo header. Render availability before totals.
  Load only the summary and first page at entry.
- [x] Implement agent, dimension, attempts, verification and confidence filters, searchable sorted files in a flat paged table,
  accessible signals, shard drill-down and next-plan transitions. A preview ignores the filters. Show unavailable reasons.
- [x] Repeat tests and `pnpm typecheck`. Check accessible narrow and desktop behavior. Compare each state with its frame on the
  Coverage, RunReads and CoverageNext boards.
- [x] Commit `feat(board): add Coverage, Run › Reads and the next-run preview`.

### Task 11 — Show one file whole with its read counts and verified source

**Files:** Create `client/src/views/Coverage/{LineExplorer.tsx,local-source.ts}` and
`test/client/{coverage-lines.test.tsx,local-source.test.ts,coverage-theme.test.ts}`. Modify
`client/src/views/Coverage/{CoverageView.tsx,Coverage.css}` and `shared/theme.css`.

**Mockup:** every frame of [CoverageFile](../../design/mockups/CoverageFile.dc.html) (render `html/CoverageFile.html`), and its remaining
`AO` rows in `00-mock-audit.md`. Tests take a frame's answers from `loadFrame(<frame id>)` in `test/client/fixtures/coverage-frames.ts`.

**Interfaces:** `LineExplorer` receives a versioned file key, selected interval and history page, and loads the code from Task 9's or
9b's `/file/source` by that key. It is one component under two headers, Coverage's and Reads'.
`matchSource(file:File,expected:{sha256:string,lines:number}): Promise<SourceResult>` is the fallback.

- [x] **Red.** Verify per-line counts and bucket tints at boundaries 49/50, 100/101 and 150/151 of the golden example, hatched
  never-read lines, missing evidence, inferred styling and exact overlap history. The hover tooltip follows spec 6 item 5: “read 4× ·
  security · 1 ×3, fe-be · 1”, a fourth reader folded into “+1”, “· 2 audits” and “· 1 audit” when opened from Coverage and no such tail from Reads, “never
  read” on a hatched
  line, and no repeats tail. A file with a shard missing its trace, or opened from Coverage while an audit of the window has no evidence, shows the notice and
  “?” counts with no
  hatch and no tint; an all-inferred line shows `~2×`.
  Source from the server renders as plain text (an `<script>` line stays text); each typed state from spec 6 item 6
  keeps counts and tints and shows its message; navigating away mid-request drops the late response.
- [x] Run `pnpm run test:app --runInBand --runTestsByPath test/client/coverage-lines.test.tsx test/client/local-source.test.ts`.
  Confirm no line explorer.
- [x] Test the rail (click scrolls to that line), jump to previous/next unread and next re-read, range selection by dragging over line
  numbers, by a click and a Shift-click, and by “Go to line” (“500” scrolls there and selects that line, “500-620” selects the range, “620-500” is read
  as the same range, a line past the end goes to the last line, anything else changes nothing), and the events list a selection opens below the file.
  An uncertain revision gets no source even if a picked file matches the digest.
  A rail row covering lines read 4× and one unread line is never-read; one covering once-read and 4× lines is the 4–9 bucket; one
  covering unknown and once-read lines is the once-read bucket; only an all-unknown row is unknown. The unread jumps skip unknown lines.
- [x] **Red, tints.** In `coverage-theme.test.ts`, read `shared/theme.css`: each of the five board themes defines the five frequency
  tokens and a count-text token for each, and each count text is 4.5:1 or better against its cell, the hatched one included.
  Run `pnpm run test:app --runInBand --runTestsByPath test/client/coverage-theme.test.ts`. Expect the tokens missing.
- [x] Implement the whole-file view with virtualized rows (viewport plus overscan), the rail, jumps, keyboard navigation and labels.
  The viewer fills the viewport under the file's fixed toolbar; the code column scrolls sideways as one block and no line is cut.
  Take every tint from the new theme tokens; no fixed colour in `Coverage.css`.
  Fetch overlapping events on selection only. Preserve the active line in the hash.
- [x] Implement the fallback only for a typed no-source state: “Choose the repo folder” with validated relative segments, file picker
  fallback, browser SHA-256 over original bytes and spec 6 item 6 limits. Discard mismatches and stale asynchronous results. When the picked
  bytes match another stored version of that path, offer to open that version. Outside a secure context show spec 6 item 6's “Source preview
  needs localhost or HTTPS” and no picker. Test the three cases. No upload, HTML injection or persistent handle.
- [x] Repeat Jest, `pnpm typecheck` and `pnpm run build:client`. Expect correct counts and tints with or without source.
- [x] Commit `feat(board): show one file whole with its read counts and verified source`.

### Task 12 — Prove the board and document it

**Files:** Modify `README.md` (the Coverage tab, Run › Reads, their sub-views and the source fallback) and refresh its provenance stamp.

**Interfaces:** PR A's capture, PR B's API unchanged and Task 9b's routes, under Tasks 10–11's board. No manual evidence upload.

- [ ] Start the board on Checkpoint A's project and home; never run a new paid audit for this. Open that run's Reads, and Coverage: check one actual
  trace against line detail, and confirm the preview and its copied verification command match the counts in PR A's `## Verification`
  section. If that home is lost, record the gap in PR C's `## Verification` and leave this item open.
- [x] Run `pnpm typecheck`, `pnpm run build:client` and the impacted client suites; CI runs the full gate.
- [x] Commit `docs(board): document the Coverage view`.
- [x] **Last: `/ui-verify`** against the Design round's view → board → frame → fixture → theme table: one scenario per frame, serving that
  frame's fixture file, in daylight, and in the dark theme for the frames drawn dark. Fix each defect before the final review, then open
  PR C from the PR template, titled
  `feat(board): add the Coverage view for deep-audit reads`.

  Fixtures are `test/client/fixtures/coverage-frames/<frame>.json`; the midnight copy of a frame has the id `<frame>-dark` and the same fixture.
  A frame drawn as a strip is compared with that part of the live page; the rest of the page is compared once, on the whole-page frames.

  | View | Board | Frame | Fixture | Theme |
  |---|---|---|---|---|
  | coverage | Coverage | `coverage-now` | `coverage-now.json` | daylight, midnight |
  | coverage | Coverage | `coverage-one-audit` | `coverage-one-audit.json` | daylight |
  | coverage | Coverage | `coverage-missing-runs` | `coverage-missing-runs.json` | daylight, midnight |
  | coverage | Coverage | `coverage-newest-rejected` | `coverage-newest-rejected.json` | daylight |
  | coverage | Coverage | `coverage-left-out` | `coverage-left-out.json` | daylight |
  | coverage | Coverage | `coverage-dimension` | `coverage-dimension.json` | daylight |
  | coverage | Coverage | `coverage-dimension-gaps` | `coverage-dimension-gaps.json` | daylight |
  | coverage | Coverage | `coverage-one-audit-gaps` | `coverage-one-audit-gaps.json` | daylight |
  | coverage | Coverage | `coverage-no-plan` | `coverage-no-plan.json` | daylight |
  | coverage | Coverage | `coverage-files-search` | `coverage-files-search.json` | daylight |
  | coverage | Coverage | `coverage-files-stuck` | `coverage-files-stuck.json` | daylight |
  | coverage | Coverage | `coverage-files-reassigned` | `coverage-files-reassigned.json` | daylight |
  | coverage | Coverage | `coverage-files-unknown` | `coverage-files-unknown.json` | daylight |
  | coverage | Coverage | `coverage-no-audits` | `coverage-no-audits.json` | daylight |
  | coverage | Coverage | `coverage-no-history` | `coverage-no-history.json` | daylight |
  | coverage | Coverage | `coverage-pending` | `coverage-pending.json` | daylight |
  | coverage | Coverage | `coverage-rejected` | `coverage-rejected.json` | daylight, midnight |
  | coverage | Coverage | `coverage-503-busy` | `coverage-503-busy.json` | daylight |
  | coverage | Coverage | `coverage-503-unavailable` | `coverage-503-unavailable.json` | daylight |
  | coverage | Coverage | `coverage-503-not-configured` | `coverage-503-not-configured.json` | daylight |
  | coverage | Coverage | `coverage-unsupported-schema` | `coverage-unsupported-schema.json` | daylight |
  | coverage | Coverage | `coverage-too-large` | `coverage-too-large.json` | daylight |
  | reads | RunReads | `reads-complete` | `reads-complete.json` | daylight |
  | reads | RunReads | `reads-incomplete` | `reads-incomplete.json` | daylight, midnight |
  | reads | RunReads | `reads-update-pending` | `reads-update-pending.json` | daylight |
  | reads | RunReads | `reads-update-rejected` | `reads-update-rejected.json` | daylight, midnight |
  | reads | RunReads | `reads-metric-touched` | `reads-metric-touched.json` | daylight |
  | reads | RunReads | `reads-metric-unique` | `reads-metric-unique.json` | daylight |
  | reads | RunReads | `reads-metric-assigned` | `reads-metric-assigned.json` | daylight |
  | reads | RunReads | `reads-metric-usage` | `reads-metric-usage.json` | daylight |
  | reads | RunReads | `reads-dimension` | `reads-dimension.json` | daylight |
  | reads | RunReads | `reads-plan-cards` | `reads-plan-cards.json` | daylight |
  | reads | RunReads | `reads-assigned-no-read` | `reads-assigned-no-read.json` | daylight |
  | reads | RunReads | `reads-files-reassigned` | `reads-files-reassigned.json` | daylight |
  | reads | RunReads | `reads-missing-evidence` | `reads-missing-evidence.json` | daylight |
  | reads | RunReads | `reads-files-paged` | `reads-files-paged.json` | daylight |
  | reads | RunReads | `reads-summary-only` | `reads-summary-only.json` | daylight |
  | reads | RunReads | `reads-no-history` | `reads-no-history.json` | daylight |
  | reads | RunReads | `reads-pending` | `reads-pending.json` | daylight |
  | reads | RunReads | `reads-rejected` | `reads-rejected.json` | daylight, midnight |
  | reads | RunReads | `reads-too-large` | `reads-too-large.json` | daylight |
  | file | CoverageFile | `file-selection` | `file-selection.json` | daylight, midnight |
  | file | CoverageFile | `file-read` | `file-read.json` | daylight |
  | file | CoverageFile | `file-one-audit` | `file-one-audit.json` | daylight |
  | file | CoverageFile | `file-tooltip-never` | `file-tooltip-never.json` | daylight |
  | file | CoverageFile | `file-tooltip-readers` | `file-tooltip-readers.json` | daylight |
  | file | CoverageFile | `file-inferred` | `file-inferred.json` | daylight, midnight |
  | file | CoverageFile | `file-unknown-shard` | `file-unknown-shard.json` | daylight, midnight |
  | file | CoverageFile | `file-unknown-run` | `file-unknown-run.json` | daylight |
  | file | CoverageFile | `file-scrolled` | `file-scrolled.json` | daylight |
  | file | CoverageFile | `file-not-mounted` | `file-not-mounted.json` | daylight |
  | file | CoverageFile | `file-commit-missing` | `file-commit-missing.json` | daylight |
  | file | CoverageFile | `file-mismatch` | `file-mismatch.json` | daylight |
  | file | CoverageFile | `file-too-large` | `file-too-large.json` | daylight |
  | file | CoverageFile | `file-binary` | `file-binary.json` | daylight |
  | file | CoverageFile | `file-insecure` | `file-insecure.json` | daylight |
  | file | CoverageFile | `file-other-version` | `file-other-version.json` | daylight |
  | file | CoverageFile | `file-picked-mismatch` | `file-picked-mismatch.json` | daylight |
  | file | CoverageFile | `file-uncertain` | `file-uncertain.json` | daylight |
  | next | CoverageNext | `next-available` | `next-available.json` | daylight |
  | next | CoverageNext | `next-unavailable` | `next-unavailable.json` | daylight, midnight |
  | next | CoverageNext | `next-match` | `next-match.json` | daylight |
  | next | CoverageNext | `next-differs` | `next-differs.json` | daylight, midnight |
  | run | Run | `run-reads-none` | `run-reads-none.json` | daylight |
  | run | Run | `run-reads-loading` | `run-reads-loading.json` | daylight |
  | run | Run | `run-reads-complete` | `run-reads-complete.json` | daylight, midnight |
  | run | Run | `run-reads-incomplete` | `run-reads-incomplete.json` | daylight, midnight |
  | run | Run | `run-reads-missing` | `run-reads-missing.json` | daylight |
  | run | Run | `run-reads-pending` | `run-reads-pending.json` | daylight |
  | run | Run | `run-reads-rejected` | `run-reads-rejected.json` | daylight, midnight |

## Release gate

Each PR has its own gate; the release is done when PR C merges.

- **PR A:** the Docker concurrency result, the compatibility comparison, both fixtures, and one real deep audit with matching planning-only verification.
- **PR B:** the scripted end-to-end API test, measured performance with query plans, and the Docker smoke re-run.
- **PR C:** the board check on a real run, and `/ui-verify` of every frame on Coverage, RunReads, CoverageFile, CoverageNext and Run plus the shared
  navigation against `docs/design/mockups/`, each with its own fixture, in daylight and, for the frames drawn dark, in the dark theme.
  No state is checked against words alone.
A green replay proves the stored schedule matches the unchanged planner inputs.
The explicit four-file expectation and independent interval oracle establish the separate policy and arithmetic checks.
If evidence is insufficient, expose the gap and leave that acceptance item open.
