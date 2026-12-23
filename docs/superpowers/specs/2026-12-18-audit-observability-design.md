# Audit observability and next-run preview

Draft for review · 2026-12-18 · [Implementation plan](../plans/2026-12-18-audit-observability.md)

## 1. Decision and acceptance test

After one deep audit of a new repository, a reader can select any file in the audit scope and explain why it was picked, which lines were
returned to each auditor, which were repeated or missed, what the ledger kept, and what the next ordinary deep run would schedule.
The reader can check the prediction with a local command that runs **zero agents**. A second paid audit is never part of acceptance.

The first release, delivered as three PRs (section 8), includes capture, durable PostgreSQL history, planned versus actual, a file list and line explorer,
anomaly filters, the preview, and a separate planning-only check. The board answers two questions on two pages (decided 2026-12-22): **Coverage** shows what has
been read of the repo up to now, the last 10 deep audits added up, with no date to choose, as State does for the scores. **Run › Reads** explains one audit.
Comparing a chosen range of audits or the rounds of one improvement loop has no page: the per-run routes keep those selectors, and the board sends one only to
find the version of a file that matches the reader's own copy (section 6). One run is enough to find overlap within a run and predict reassignment. Observed
cross-run recurrence needs distinct runs. No claim of comprehension, dollar savings, or future agent behavior follows from seeing a line returned.

Today [reads.mjs](../../../skills/audit/reads.mjs) unions ranges per auditor. [record.mjs](../../../skills/audit/record.mjs) then merges shards,
applies a 50% threshold and updates current coverage. A file can be credited incidentally, retain an older entry, or be listed after a grep
non-hit. The run's page shows aggregates. These are different questions. Preserve the evidence that explains how one became the other.

**Keep unchanged** the grading and provisional rules, read threshold, sample and budget policy, audit prompts, improvement stop rules,
agents-dashboard workflow, report names and ledger contract. Existing CLI audits work with the board stopped.
Live streaming, forecasting several hypothetical rounds, retroactive reconstruction from aggregate reports, and cross-machine sync are later work.

## 2. Storage decision

Keep evidence in one PostgreSQL database run as a Compose service beside the board. This replaces the proposed permanent per-run reads JSON
files. Keep Git-tracked Markdown, run JSON and `audits/coverage.json` for report history, reconciliation and scheduling. Temporary checkpoint
files remain part of recovery. The scheduler never consults the observability database. Losing it loses local detail, never a grade or the
next assignment.

| Candidate | What it buys us | Cost in this workflow |
|---|---|---|
| SQLite | Embedded SQL, offline CLI writes, no daemon | One writer per project. Its file locks do not cross the Docker Desktop mount (below). |
| PostgreSQL | Central locking, shared history and concurrent writers | Requires service availability or an offline queue. |
| MongoDB | Flexible documents for heterogeneous traces | Still needs event splitting, indexes, retry reconciliation and cross-collection queries. |

The first draft chose one SQLite file per project, written by the host skill and read by the board in Docker, and made a real host/container
lock test the release condition. That test failed on Docker Desktop for Mac (virtiofs, 2026-12-21): a container reader took a lock while a
host write was in progress, and the host wrote under the container's exclusive lock. Mutual exclusion across the mount does not hold, so the
spec's named fallback applies: PostgreSQL, with the offline queue its row asks for. Revisit MongoDB if retaining heterogeneous documents
becomes the primary requirement. No ORM or generic multi-database framework. Keep SQL behind one ingester and one reader that share a
versioned schema.

**The writer is the server, fed by a file queue.** `skills/` stay zero-dependency Node ESM, and Node has no built-in PostgreSQL client, so the
host skill never opens the database. It stages each finished run as one evidence package in `AM_HOME/coverage/pending/` (section 3.3) and its
part ends there. The board's ingester, in the Nest server with the `pg` driver, is the only database writer: it applies each complete package
in one transaction and then removes it. The queue is what makes the service optional: audits run, finish and stage evidence with the board and
the database stopped, and the evidence appears once both are running. A directory rename is atomic on the host's filesystem, and a package is
read only after its manifest's digest matches, so no lock is ever shared across the mount.

### Runtime and reliability

Two parts of the bullets below are superseded by §5.2 to §5.5 of `2026-12-21-shared-db-foundation-design.md`: the coverage routes' own pool (**Readers**), and
how the schema is created and versioned (**Schema**). The rest of both bullets stands.

- **Service.** Compose adds a `db` service (PostgreSQL 17) with a named volume, a health check and no published port: only the server
  reaches it, by service name. The server reads `AM_PG_URL`; Compose sets it with a local password from `AM_PG_PASSWORD` (a fixed
  development default when unset). The server never waits on the database to boot: legacy routes never touch it, and the ingester and
  the coverage routes report it unavailable until it answers. With `AM_PG_URL` unset (the server run on the host without Compose) the
  ingester stays idle and the coverage routes answer `not-configured`; packages keep waiting in `pending/`.
- **Package home.** Resolve home like `registryFile`; the board's existing read-write `AM_HOME` mount carries the queue. Name a run's package
  directory `run-<evidenceId>`; the other kinds are in section 3.3. Its manifest carries the project key, SHA-256 of UTF-8
  `JSON.stringify([identityOf(repo),scope])`, never a path. Use the registry's canonical path and exact scope on the board to compute the same
  key. The checkout used to read files remains the actual worktree. Use owner-only permissions (0700 directories, 0600 files). Write into
  `pending/.staging-<random>/`, fsync, then rename to the final name. The ingester rejects links and non-regular entries, and ignores
  `.staging-*`.
- **Ingester.** Scan `pending/` at boot and every 5 s (file-system events do not cross the mount reliably), one package at a time, oldest
  first by the manifest's `stagedAt`, ties by directory name. Accept a package only when `manifest.json` names a known kind and package
  schema version and the SHA-256 and length of `facts.json` match it. A missing or unparseable manifest is treated as still arriving for
  10 minutes after the directory's modification time, then rejected `incomplete-package`. Apply the package in one transaction with bound
  parameters; identical facts are a no-op, conflicting facts roll back. After commit remove the directory; a crash between commit and
  removal is a no-op on the next scan. An `upgrade-…` package whose run is not ingested stays pending, untouched, until the run arrives;
  a `round-…` package is stored at once (section 3.4). A conflicting, damaged, incomplete or unknown-kind/version package moves to
  `coverage/rejected/<name>/` (`<name>-2`, `-3`, … when taken) with a `reason.json` (code and digests, no paths), is never deleted, and
  is listed by `evidence.mjs status` and on the board. A re-queued package's old `reason.json` is ignored and removed when it is applied.
- **Readers.** The coverage routes use their own pool with `default_transaction_read_only=on` and a 2 s `statement_timeout`; a timeout or a
  full pool is a retryable 503 `busy`. Keep transcript parsing, hashing, planning and rendering on the host, outside any transaction.
- **Tests.** Jest runs the ingester and the readers against PGlite (PostgreSQL compiled to WebAssembly, in process) behind the same small
  query interface the `pg` pool implements, so CI needs no database service. The Compose smoke and the checkpoints use the real `db` service.
  Keep the SQL to what both accept; a statement PGlite cannot run is a test failure, not a reason for a second dialect.
- **Schema.** A `schema_version` table at 1. The ingester creates the schema on first use in one transaction, and only in an empty database.
  An unknown newer version, damage or a mismatch stops ingestion with an explicit diagnostic, leaves packages pending and makes readers
  answer `unsupported-schema`, the one typed code for a database the server cannot trust (there is no separate `corrupt` state). Never drop or recreate a user's
  tables on error. Keep history until explicit removal. Document backup and
  restore with `pg_dump` / `pg_restore` against the `db` service with the board stopped. Registry removal and loop pruning leave history alone.
  Copies of a repo on another machine and relocated paths have no linked local history by default. Display that fact.
- No raw transcripts, commands, tool result text, source, prompts, credentials or absolute file paths in the database or in any package.
  Session identifiers are local. No external analytics. The board keeps its read-only projects mount and existing agents-dashboard integration.

## 3. Capture and persistence

### 3.1 Plan

At census time, retain a sorted inventory of paths from the existing walk in private state until publication. Use the same exclusions.
Do not grow model-facing census excerpts. Distinguish files outside selected dimensions from skipped, deferred and missing files.
The denominator is the union of the measured scopes of the dimensions an auditor reads for, never the entire disk: a script dimension's files are not in it,
since no auditor is to read them. An incomplete walk means incomplete inventory.

At scope time, extend `computeScope` with an optional decision observer. Capture initial classification, cause, prior entry
(kind, version, run, tier, template), baseline availability, and final bucket after `pickReadSet`. Preserve the seven existing buckets.
Reasons include first review, listed below threshold, content change, docs freshness or budget, rubric or tier, changed dependency,
unknown baseline with an edge, sample, valid skip and budget deferral. Preserve the pre-budget reason for deferred paths.
Keep the original scope frozen on resume. Include exact line counts, content versions, raw byte SHA-256 for source matching, template hashes,
git mode, commit, dirty flag, scope path and budget configuration. Compare bytes again at finalization. A missing or changed version is uncertain.

Record actual dispatch file creation/reuse, census-only dimensions, missing dispatch and shard membership from `dispatch.mjs`.
The presence of a plan alone does not establish that an agent ran. Store the dispatch digest, path count and byte size, never its body.
Flag a reused dispatch inconsistent with the frozen plan. Track expected, dispatched and reporting shards separately.
The tests census-only case, empty shards and grep non-hits are never automatically missed reads.
For grep dimensions distinguish zero-cost non-hits from charged files. Show both full file lines and `fileCost` budget units (capped per file).
An assigned file is a review target, not a promise to read every line. No invented line-level assignment.

### 3.2 Evidence collected before merging

Tap `readSpans` before `unionSpans`. Leave ledger inputs unchanged. One tool result can contain several files or several output fragments.
Persist an ordered event per logical tool call, with zero or more file fragments. Use 1-based inclusive intervals. Deduplicate replayed transcript
blocks by agent and tool-use id, preserve distinct calls with equal ranges and repeated emitted fragments within a call. Keep unique tool-call
counts separate from line occurrences. Missing identifiers or conflicting replays produce diagnostics, never fabricated identifiers for joins.

| Evidence | Rule |
|---|---|
| Observed | Successful numbered Read. Clamp contiguous sequences to the request and file length. Never fill gaps. |
| Inferred | Supported shell output or mapped saved-output reads. Count recoverable lines per retrieval. Treat ambiguous truncation as unknown. |
| Search | Record attributable search separately. Grep matches and filtered output earn zero read coverage. |
| Failed or unknown | Count errors, missing results, unsupported commands, parse gaps, unavailable transcripts and version drift. Never guess ranges. |

Keep `checkpoint.mjs`'s existing spans for the ledger. Add resumable private evidence per attempt beside them, outside `spans/`.
Capture successful and interrupted auditors and skeptics when an id is available, including retries. Store role, dispatch key, attempt order,
accepted checkpoint flag, session reference when known, and `transcriptUsage` once per agent. A skeptic has no assigned file budget.
The accepted auditor determines assignment fulfillment. All observed attempts contribute to effort. Show failed attempts separately.
When a reply is entered manually or a shard has no trace, its evidence is unavailable. An unassigned incidental read never fills a missing
shard's evidence. Missing ids can only be reported as gaps. Exclude main-session activity, census tools, fix sessions and CI from auditor totals.

### 3.3 Durable publication and recovery

1. Before reading, clearing or resuming state, acquire an exclusive claim outside that directory keyed by its state path. Store the exact
   physical invocation path, random owner token and owning host session PID plus process start identity. Never use the short-lived CLI PID.
   Find the owner by walking `ps -o ppid=,lstart=,comm=` up from the CLI's parent to the first ancestor that outlives the Bash call (the host
   agent process); its `lstart` is the start identity. No such ancestor means unverifiable. A blocked takeover prints the claim's invocation
   path, owner PID and start time, and `node "$AUDIT/state-owner.mjs" release-claim --state <dir> --token <token>`, which the user runs only
   after confirming that session is gone.
   Live or unverifiable ownership blocks takeover. A verified dead owner allows atomic reclaim after rechecking the token.
   A path collision with a different physical checkout refuses reuse. Independent worktrees have independent claims. Guard transitions with
   a short `withFileLock` section, never the full audit. Owner-check every cleanup and release on normal exit or a deliberate pause.
   Also claim the real physical destination (resolved package directory plus `audits`) before choosing or reusing a report path.
   All publishers, including quick audits and resumes, hold this second claim through ledger finalization and preview capture.
   Use the same owner rules, always state first, destination second. Contention preserves checkpoints and postpones publication.
   Recheck that a resumed report slot still belongs to this run under the claim. Refuse an occupied or ambiguous slot, never overwrite.
   A root invocation choosing a package and a direct package invocation share that destination. Separate physical worktrees do not.
   Store a random UUID in private state once for each new deep audit. Copy it into optional `run.evidenceId` in run JSON.
   It links a portable report to machine-local evidence without depending on timestamp uniqueness, report suffix, worktree or branch.
   A resume reuses it. Older state without original evidence gets explicit gaps. Quick and imported runs remain aggregate-only.
2. Keep `record.mjs --dry-run` free of permanent writes. The report and ledger follow today's order. On real finalization collect the actual
   before/after ledger delta and any divergence from dry-run statistics. Generate the preview as described in section 4. Save evidence even when preview fails.
   On ledger failure record the failure and no preview, retaining today's error status. Surface a visible warning for every missing stage.
3. Before replacing the ledger, atomically journal the input facts, prior ledger and dry-run statistics, intended ledger bytes and stage
   in private state. Resume by comparing on-disk bytes against the intended and prior digests (including absence). Matching intended bytes
   skip replacement. Matching prior bytes permit the original write. Other bytes mean conflict. Preserve both sides and withhold the preview.
   After replacement, freeze the preview or its failure in the journal before staging. After a crash in between, verify the original inputs
   before planning again. On drift record a gap. Never use a later checkout to reconstruct earlier observations.
4. Stage, never write. Assemble the sanitized facts, digest them sorted and excluding staging time, and stage them as `run-<evidenceId>`
   (section 2). Staging an identical package again is a no-op; the ingester rejects conflicting content for an existing UUID. Write the
   preview snapshot (section 4) beside the run's private state first, then copy it to `AM_HOME/coverage/previews/<evidenceId>.json` (0600)
   in the same step; it holds only the `next` phase plan facts and the planning fingerprints, never spans, so it is not a reads file.
   `node "$AUDIT/evidence.mjs" status [<evidenceId>]` lists pending and rejected packages from the files alone.
   `node "$AUDIT/evidence.mjs" abandon --state <dir> --token <t>` gives up publishing a run whose resume is refused (changed dispatch facts or attempts); it
   refuses otherwise, keeps an unwritten ledger in the recovery journal and settles the publication journal so cleanup can proceed. A rejected package is
   re-queued by moving it back to `pending/` after the cause is fixed; the ingester validates it again.
   Only an `upgrade-<evidenceId>-<attempt>` package with the same attempt digest may upgrade a failed ledger outcome, and the ingester
   never applies a downgrade.
   A failed ledger has a separate recovery journal in `AM_HOME/coverage/recovery/<evidenceId>/` (0700), retained after staging.
   Keep the prior and intended bytes, attempt and dispatch digests, frozen facts and destination identity. Verify the copy before cleanup.
   Print `node "$AUDIT/evidence.mjs" recover-ledger <evidenceId> --repo .`. On explicit recovery, reclaim the destination, validate the
   matching report, original checkout and digests, then apply step 3's byte comparison. Refuse conflict without destroying the journal.
   Retire the recovery journal only after confirmed ledger success and a staged upgrade package. A stale package cannot downgrade success.
   Evidence failure never invalidates a report or rolls back scheduling. On staging failure warn about the recovery gap, keep the state
   and skip normal cleanup. Mark that state for recovery only so the next audit cannot resume it as unfinished model work.
5. The board first resolves a registered row and its distinct reports using existing duplicate-id rules. Match project, scope, evidence UUID,
   run id and commit. Unmerged worktree evidence stays local until a matching report is visible. A renamed report still resolves.
   An improvement round reusing a previous audit references it without duplicating events. Capture loop id, round and parent session when known
   from the driver, including final audit-only rounds. The driver stages a `round-<loopId>-<n>` package; a link whose run is not ingested yet
   is stored and shown as a missing association until it is. Show missing associations explicitly. Use existing session link conventions.

### 3.4 Logical schema

Use PostgreSQL tables with foreign keys for child rows. `e` below is the evidence UUID, globally unique. Primary keys appear first in parentheses.
Use bounded integers for ordinals and line numbers. Missing facts are null. Store local paths relative to the audited root in POSIX form.

| Table | Key and payload |
|---|---|
| runs | (e), project_key, revision, run_id, scope, commit_sha, dirty, git_mode, captured_at, input_digest, ledger_digest, ledger_status, preview_status |
| runs (continued) | inventory_status, policy_version, parent_session, surface |
| runs (additional fields) | actual_inputs, next_inputs (planning fingerprints), observed_at (ingest time), attempt_digest |
| files | (e, file_id), path unique within e, version, byte_sha256, lines, inventory_state, version_state |
| decisions | (e, phase, dim, file_id), initial_reason, bucket, cause, baseline_state, grep_hit, budget_units |
| decisions (continued) | prior_kind, prior_run, prior_version, prior_tier, prior_tpl, resulting_kind, resulting_run |
| decisions (credit) | ledger_lines, expected_disposition, exception_code |
| dimensions | (e, phase, dim), mode, reason, template_hash, dispatch_state, target_lines, max_shards, sample_fraction, reserve_lines |
| dimensions (selection) | tests_override (true, false, null if unknown or unrelated), census_only (true, false, null if unknown) |
| shards | (e, phase, dim, k), dispatch_hash, dispatch_bytes, status |
| assignments | (e, phase, dim, k, file_id), position in shard |
| agents | (e, agent_id), role, dim, k, attempt, accepted, status, session_id, input_tokens, cache_read, cache_creation, output_tokens, peak_context, messages |
| events | (e, agent_id, tool_id), ordinal, tool_kind, outcome, timestamp when available |
| event_files | (e, agent_id, tool_id, file_id, kind), including empty, failed and search activity without ranges |
| spans | (e, agent_id, tool_id, fragment), file_id, lo, hi, confidence |
| issues | (e, ordinal), code, optional phase, dim, k, file_id, agent_id, count |
| rounds | (loop_id, n), e (no foreign key: a link may arrive before its run), reused, final, session_id |

At publication, compute `ledger_lines` from the merged accepted ledger spans before cleanup. Retain the expected disposition
(read, listed, retained, absent), exception and actual outcome for each file and dimension. A 100-line Read returning only lines 1 and 50
has two observed lines but 50 ledger lines under the existing parser. Explain this difference separately from an incorrect ledger write.

Use phases `actual` and `next`. Keep multiple assignment rows so overlapping shard membership remains detectable.
Index files by (path, byte_sha256, e), decisions by (e, phase, dim, bucket), assignments by (e, file_id, phase),
spans by (e, file_id, lo, hi), agents by (e, dim, k), runs by (project_key, scope), and rounds by e. `revision` starts at 1 and an
applied upgrade increments it. Store intervals, never one database row per source line.
Persist only reason codes and safe structured values for diagnostics. The board supplies explanations.

## 4. Next-run preview and independent check

The preview is a **snapshot at audit completion**. Its question is “What would the next ordinary deep audit of these dimensions schedule
with this census, checkout, policy and newly written ledger?” It remains historical even after a merge, an edit or another audit.
It does not predict prompt size, actual reads, model cost, future fixes, or whether an improvement loop will choose to reuse a report.

- After successful final ledger write, read it back with `readLedger` and compare its digest with the intended serialized ledger.
  Use the original census, actual audited root, actual selected dimensions, matching rubric, `tier="deep"` and `full=false`,
  even after a forced full run. Use the same `computeScope`, dependency resolver, sampling order, `pickReadSet`, `buildShards` and
  decision observer. Never pass the original state directory to the scope CLI, which would return its cached plan.
- Recheck HEAD, dirty state, captured path inventory excluding generated audits, scoped file hashes, relevant template hashes and ledger
  digest around planning. Mark drift or unreadable inputs unavailable with a reason. Do not mix snapshots. Allow unchanged dirty trees and
  non-Git snapshots under actual baseline rules. Explain conservative dependency selection on unknown baselines.
  Mark missing dimensions individually. An absent ledger write never becomes a confident “everything skipped”.
  Store the tests override and census-only decision. Reapply the no-runner, zero-tests and no-override rule to the fresh census.
  Compare raw scheduler buckets and shards even for census-only dimensions. Suppress their effective assignments, auditor charges,
  missed reads and reassignment totals in both phases. If the original override is unknown, mark the effective forecast unavailable.
- Store each predicted bucket and shard, assignment reason and charged units. Derive the number of unique lines already seen in
  reassigned files and the count of new files. Reassigned lines are potential overlap only. Keep sample, backfill, dependent and deferred counts distinct.
  Show transitions such as “read 49/100 → listed → unread next run”, “read 50/100 → read → sampled” and “deferred → still deferred”.
  Every eligible file belongs to exactly one final bucket per dimension. Selected files must match the shard union.
- **Independent planning check** from the project's root, with the installed skill directory in `$AUDIT`, after one deep audit:

  `node "$AUDIT/verify-preview.mjs" . --evidence <uuid>`

  The board cannot know the host skill path, so the page shows this `$AUDIT` form with one line: “Set `AUDIT` to the installed audit
  skill directory.” The audit's final message prints the same command with the absolute skill path expanded. All three commands use this form.

  Resolve the matching report and its preview snapshot (`AM_HOME/coverage/previews/<evidenceId>.json`, section 3.3), so the check needs
  neither the board nor the database. Use a fresh temporary state directory and a fresh ordinary census with optional expensive
  runners disabled. Invoke the production `scope.mjs` entry point in that directory without `--full` for the saved dimensions. Never launch
  agents, write the audited project, alter persistent state, invoke project scripts or touch the original checkpoints. Clean up the temp directory.
  Set `GIT_OPTIONAL_LOCKS=0` before the first Git call and propagate it through census and scope so status cannot refresh the Git index.
  Compare a digest of planning inputs (scope lists and hits, docs freshness and budgets, versions, templates, baseline and budget policy,
  Git state, ledger, selected dimensions, tier, census-only flags and the requested `full` flag, always false for the preview).
  Git state means the HEAD tree of the scoped paths and the dirty flag, both excluding `audits/` as `computeScope` does. A HEAD move that
  touches only `audits/`, such as committing the new report, is not drift.
  Exclude volatile timestamps, generated audit artifacts, the new run id and output filenames. Keep prior ledger ordering inputs.
  A forced full comparison or other input drift, including unavailable required measurement inputs, yields **stale**.
  For matching inputs compare normalized mode, reasons, seven buckets, numbered shard membership/order and charged units by dimension.
  Print totals and the first 20 differing paths with expected and computed decisions. `--json` includes every difference.
  Exit 0 for agreement, 1 for mismatch, 2 for unavailable/stale/invalid inputs. Show the command on the page with a copy action.
- This check exercises persistence, fresh planning and comparison independently of the preview wrapper. It shares the scheduler, so it
  cannot establish that the policy is correct. Use hand-computed fixture expectations for that. A future real run can compare its initial
  plan with the prior preview when the same input digest matches. Never reclassify drift as a scheduler bug.

## 5. Counting rules and anomaly detection

Default to the selected run's accepted auditors, all dimensions, observed ranges only. Provide explicit toggles for inferred reads,
other attempts and verification. Show excluded groups and missing evidence next to totals. Show all-attempt usage separately.
Never label token usage per file or a percentage of tokens wasted. Token totals come from messages and include cache breakdown.
Report unavailable agent costs as partial. Compare against run cost only for identical agent sets.

For any filtered selection, group by `(path, byte_sha256)` within the project. Count each unchanged file version once in coverage
denominators. A changed file gets separate rows by version. Never line up different revisions by line number.
For comparisons anchored at a run, default to the anchor inventory and identical versions in earlier runs. Offer all versions explicitly.
If the anchor lacks evidence, keep the selected run and show included and missing counts. Display “Anchor comparison unavailable”
with no default denominator or forecast. Explicit all-versions mode may show partial earlier history. Apply this to loops and last N alike.
Treat old and new paths as separate entries even when bytes match. Do not infer a rename.
Unknown or drifting versions contribute only to separately labelled run-local effort. Exclude them from confirmed coverage, recurrence,
streaks and source overlays even when their initial digest matches a prior version. Display the excluded file count.

- L = sum of known in-scope file lengths. U = line count of the union of included ranges per version. T = sum of inclusive fragment lengths.
  Repeated occurrences R = T − U. Coverage = U/L. Repeat share = R/T. Render zero denominators as “—”. Exclude out-of-scope reads from
  both coverage operands and show their effort separately. Empty files can be touched with zero lines. Mark missing evidence as incomplete.
  With partial evidence show known counts as lower bounds, never a definitive zero or a definitive repeat percentage.
- Touch = a successful attributable read of a file, with an explicit empty-file case. Count distinct calls, distinct agents, distinct runs,
  total line occurrences, repeated occurrences and distinct lines seen more than once independently. A failed call is an attempt only.
  Unknown or unsupported calls without a path are counted at agent level. “No observed read” is a statement about evidence.
- Build frequency bands by summing +1 at lo and −1 at hi+1, coalescing equal endpoints and including zero-frequency gaps.
  A band also ends where its set of readers changes, and carries those readers with each one's occurrences, so two readers taking
  adjacent ranges once each give two bands. A reader is a dimension, shard, role and attempt (`security · 1`, `security · 1 · retry 2`,
  `security · skeptic`); the same reader in two runs of a range is one reader, its occurrences summed, and the band's run count says how
  many runs. Readers are ordered by occurrences, highest first, then by label. File detail shows occurrences, readers and distinct run
  counts per band.
  Track counts per active run to avoid counting two calls as two runs. Sum unique numerators and denominators for any group of files
  (a filter, a dimension, the project). Never average percentages or add dimension percentages.
- Partition repeated occurrences without inferring temporal order across agents. Let A be the sum of unique lengths per agent per run,
  D the sum per dimension per run, B the sum per run, all at the same path/version. Then T−A is within-agent repetition,
  A−D between agents of one dimension, D−B across dimensions and B−U across runs. Treat verification as a separate role group.
  These add to R. Retries, sampling, dependency selection and verification are additional filter tags, not additive waste categories.

**Golden example.** Three calls to a 200-line file, 1–100, 50–150, 1–100. T=301, U=150, R=151. Lines 1–49 appear twice,
50–100 three times, 101–150 once and 151–200 zero times. Add a second run reading 1–10 of the same version. T=311, U=150,
R=161 and only 1–10 have two distinct runs. Change one byte and the second run is a separate version.

| Clickable signal | Predicate |
|---|---|
| Missing evidence | Expected shard has no accepted transcript evidence, failed parse, or unknown attempt. Show cause and affected files. |
| Assigned with no observed read | Charged nonempty target, complete trace, no successful observed or inferred range for the assigned auditor. |
| Overlap | Same (run, dimension, file) assigned to multiple shards, or actual same-version overlap between shard readers. Distinguish the two. |
| Repeated within agent | T−A positive. Sort by repeated occurrences descending, then path. |
| Outside assignment | Attributable file outside the reading auditor's shard. Explain skipped, deferred, other shard or outside scope. |
| Ledger discrepancy | Expected disposition differs from the saved entry, or final and dry-run stats differ. |
| Reassigned unchanged | Same version and dimension, previously read, picked again. Always show the scheduler cause and charge. |
| Stuck | Same path, version and dimension deferred twice in succession or classified unread twice in succession. |

Select the last N distinct deep reports up to and including the anchor, in existing report order. A loop uses measured round order through
the anchor, counting reused evidence once. Evaluate streaks before display filters. A missing report or evidence, unmeasured dimension,
absent file, uncertain version, changed bytes (including a later revert) or different outcome breaks the streak. Quick audits are outside
the deep window. Do not infer a missing run from a date gap.

**Current coverage** adds up the window: the 10 newest distinct deep reports that are not imported, reused evidence counted once. Two rules keep an audit of
only some dimensions from hiding the
others. A dimension's files are those its newest audit in the window decided on; an audit that did not cover the dimension says nothing about its files. A file
counts at the version of the newest audit in the window that measured it, for every dimension that lists it, so a file that changed after a dimension read it is
unread for that dimension until it is read again. The repo's files are the union of its dimensions' files, each counted once. A line is read when any audit of
the window returned it at that version: for the repo to any auditor, for a dimension to that dimension's own auditors. Only accepted auditors and observed
ranges count. A dimension no audit of the window covered is listed without numbers; `tests` is measured by a script and has no auditor reads. A file whose
version that newest audit could not confirm is in neither the totals nor the list, as in one audit's totals.

Each of its three signals counts files, at the version they count at. *Missing evidence*: a shard assigned the file in an audit of the window has no accepted
trace. *Reassigned unchanged*: an audit of the window picked the file again for the dimension although it had read that version. *Stuck*: the dimension's
newest audit ends a streak of two or more, taken over the audits that covered the dimension; an audit that did not cover it is passed over, one without
evidence between two of its audits breaks the streak. The dimension's newest audit is the one its files come from, so an audit without evidence that is newer
changes nothing. A file counts once per dimension and once for the repo.

When the window holds more evidence rows than the limit (section 6), take the newest audits that fit and say how many were left out; with not even the newest
fitting, answer `range-too-large`. Audits left out this way are not part of the window any more: the numbers are exact for the audits added up. An audit without
evidence is named, and one without evidence or with a lost shard makes the numerators lower bounds; the denominators come from the audits that have evidence.

**Worked example.** Audit 1 covers bugs and security over `a.ts` (100 lines) and `b.ts` (50): bugs reads `a.ts` 1–60, security `a.ts` 61–80. Current: 80 of 150
lines, bugs 60 of 150, security 20 of 150. `a.ts` then changes to 110 lines, and audit 2 covers security alone, over `a.ts` and `b.ts`, reading `a.ts` 1–10.
Current: 10 of 160 lines and 1 of 2 files opened; security 10 of 160, last audit 2; bugs 0 of 160, last audit 1. Had `a.ts` not changed: 80 of 150, security 30.

## 6. Board and API

Add Coverage beside State, Run and Trends in `RepoHeader`. The Run summary's “reads” tile opens Run › Reads on the same run.
**Mockups.** The approved design is four page boards: [Coverage](../../design/mockups/Coverage.dc.html) (read so far),
[RunReads](../../design/mockups/RunReads.dc.html) (one audit), [CoverageFile](../../design/mockups/CoverageFile.dc.html) (one file) and
[CoverageNext](../../design/mockups/CoverageNext.dc.html) (Next run), plus the Coverage tab on the State, Run and Trends boards and the reads tile's frames
under the [Run](../../design/mockups/Run.dc.html) board's page. Each state in items 1–8 is a frame with a stable id: a whole page where the page really differs,
otherwise a strip that draws only the part that changes, and `test/client/fixtures/coverage-frames/<id>.json` holds the answers that frame draws. The user
picked the layout on the design canvas on 2026-12-22, in two steps: “bars and cards” with the file and Next run pages, then Coverage as the current picture
without a date, with the page of one audit moved under Run. It replaces the sheet of sections picked on 2026-12-21. Every place this spec still overrides a
board is an `AO` row in [`00-mock-audit.md`](../../design/mockups/00-mock-audit.md). UI tasks cite those boards and PR C ends with `/ui-verify` against them,
frame by frame.

The following describes behavior and information requirements. Preserve keyboard access, responsive use and text equivalents for colors.

**Layout.** Two pages, each with its own hash and the same two sub-views under its header, so back navigation works. Coverage stacks read so far, by dimension,
next deep audit and the files list. Run › Reads, under the Run tab with a “‹ Run” chip, stacks summary, plan versus actual and the files list. Opening a file
puts the one-file view in place of everything below the header; “‹ Files” returns to the list with its filters, sort, loaded pages and scroll position. “See the
plan ›” on Coverage and “What it planned next ›” on Reads put Next run there, and `/next` is requested only then. A file or a plan opened from Coverage has
Coverage's header and no date; opened from Reads it keeps that audit's date and filters, and its counts are that audit's.

**Two read numbers.** A read number on Coverage or Reads is *observed* (lines a transcript shows were returned to an auditor) unless it is labelled
ledger credit. The State card's read share and the Run report card's ledger stay *ledger credit*: files the 50% rule credits. Never print
one under the other's label. Reads shows ledger credit in two places, both labelled: the plan cards' “ledger credit” beside “observed”,
and the files list's credit column. The reads tile's tooltip says which of the two it is.

1. **Coverage, the current picture.** The header names the project and scope: no run, date, range, loop or version control. *Read so far* prints the share of
   all lines read, with lines and files opened as counts, files never opened, and which audits are added up (“the last 10 deep audits together, 1 Dec to 17
   Dec”; one: “one deep audit, 17 Dec”). A pill says how many of them have evidence, green when all do; beside an amber one, “2 missing ›” opens a line naming
   each by day and time, linked to its Run page, a pending or rejected one followed by “· waiting” or “· rejected”. With lower bounds numerators read “≥ N” and
   files never opened become “files with no read known”. A line of text says that a file changed after it was read counts as unread again, and before it, when
   audits were left out for size, how many (“6 older audits hold too much evidence to add as well.”). *By dimension* lists each dimension's share, lines, files
   opened and last audit: least read first, equal shares by name, then an uncovered dimension (“Not part of the last N deep audits.”, one: “Not part of the only
   deep audit.”, N being the audits the first line names), then `tests` (“Counted by a script, not read by an auditor.”). Picking a dimension filters the files
   list and its chips' counts, and leaves the numbers above it. *Next deep audit* is one line from the saved plan of the newest audit with evidence, or the
   reason there is none. When a newer audit has no evidence the line ends with “· planned by the audit of <day>”.
2. **Run › Reads header.** Project, run chip with ‹ › and commit. Runs offered: deep reports that are not imported, one missing local evidence
   included. Never silently substitute another run. Explicit quick or imported links show “Summary only” and the report link. Filters for dimension, shard/agent
   and confidence; “+ retries” and “+ verification” are the contract's `attempts` and `verification` and stand in for a role filter.
3. **Reads summary.** Evidence completeness first, touched/in-scope files, unique/eligible lines, repeats/total occurrences, assigned without reads,
   usage and anomalies. Selecting a metric explains its denominator and opens the corresponding rows:
   each metric is a button that opens one line under its bar naming the denominator and what it leaves out, and sets the files list to
   match (touched and unique lines: lowest coverage first; repeats: most repeats first; assigned without reads: that signal). Usage opens
   no rows. The repeats bar is drawn in section 5's first three parts (within an agent, between agents of a dimension, across
   dimensions), each named with its count in text.
   With incomplete evidence the banner turns amber (“Evidence incomplete. 12 of 14 expected shards have accepted transcripts. Counts below
   are lower bounds.”) and its “2 missing ›” link sets the files list to the missing-evidence signal. Numerators then read “≥ N”, repeats
   show a count and no percentage, and assigned without reads counts only targets whose shard has a complete trace, reading “14 of 296
   targets with a trace”.
4. **Reads plan versus actual.** Per dimension and shard show assigned files and charge, dispatched bytes, trace state, unique lines, repeats,
   incidental lines, missed targets, token breakdown and parent Session link when available. Expand to files. Show ledger credit alongside
   observed reads. Never compare a capped budget to uncapped coverage as if they were interchangeable.
   One card per dimension, its shards as chips with their trace state. The plan line reads “N files · U units in K shards”. Its bar is
   picked against deferred units, picked ÷ (picked + deferred), and “—” when both are zero; never units against a budget ceiling, which
   a packed shard always nearly fills.
   A shard chip expands that shard's row inside the card: assigned files and charge, dispatched bytes, trace state, unique lines,
   repeats, incidental lines, missed targets, tokens (input, cache read, cache write, output), other attempts, and its agent's Session
   link when known. The card's own “Session ›” opens the run's parent session. Selecting a card sets the header's dimension filter,
   which filters the files list.
5. **Files.** One searchable, sortable flat list; no tree in this release (a path search covers a folder). On Reads the columns are file, a strip of
   its line bands, lines, coverage, calls, repeat count, plan (dimension · shard), actual credit and next decision, all signals are chips and the largest repeat
   count comes first. On Coverage they are file, strip, lines, read, never read (“no read” with lower bounds), audits that read it and next decision, least read
   first, with chips for missing evidence, stuck and reassigned unchanged. A signal chip adds that signal's reason as a last column, in place of the strip. The
   strip is 40 equal slices of the file (one per line under 40 lines), each showing the bucket most of its
   lines fall in, ties to the lower count. Unknown lines (below) are a bucket of their own, drawn plain, that wins a tie.
   Several dimensions can decide on one file. Without a picked dimension, plan and next decision show the entry that gives the file to a shard, else the first
   by dimension name, then “+N” for the others, all named in its tooltip; credit is that of the dimension plan shows, “–” when the ledger has no entry.
   The list loads 100 rows; “Show 100 more” appends the next page under a “100 of 530” count, reads “Show 30 more” when fewer remain and
   goes when the list is complete. Preserve back navigation.
   A file opens whole: every line in order, the read count beside its line number and the line tinted by frequency bucket
   (0, 1, 2–3, 4–9, 10+), never-read lines hatched so they read apart from the 0 colour alone. The viewer fills the rest of the viewport
   and scrolls on its own, the file's toolbar fixed above it. Line numbers and counts stay put while the code column scrolls sideways as
   one block; a long line is never cut. A rail beside it draws the whole file's buckets with the visible window marked; clicking it
   scrolls there. Each pixel row of the rail takes the never-read bucket when any of its lines is unread, else its highest bucket, so a
   short gap in a long file stays visible; a row is unknown only when all its lines are. Jump to the previous or next unread line and
   the next re-read line; the unread jumps skip unknown lines.
   Hovering a line shows a one-line tooltip: the count, then each reader with its own count when above one (“read 4× · security · 1 ×3,
   fe-be · 1”), at most three readers then “+n”, and “· N audits” (“· 1 audit”) when opened from Coverage; no popover. A line's repeats are always
   its count less one, so the tooltip does not restate them. Lines are selected in three ways: dragging over line numbers, clicking one and
   Shift-clicking another, or typing a line or a range (“500”, “500-620”) into the toolbar's “Go to line”, which also scrolls there. A selection lists its
   individual events below the file: agent, role, lines, confidence, run and assigned reason, audit by audit from the oldest, each agent's calls in order;
   “Clear selection” closes the list.
   Distinguish missing evidence, zero and inferred coverage. A never-read line is hatched and reads “never read”. When a shard assigned
   this file has no accepted trace, or an audit of the window has no evidence, a notice above the file names it and every line with no read
   is *unknown*: “?” for the count, no hatch and no tint, because unread is not known. Unknown is never drawn or counted as never-read,
   in the viewer, the rail or the strip. A line whose reads are all inferred (only with `confidence=both`) shows `~N×` and “inferred” in
   its tooltip. The five tints are theme tokens defined for every board theme, the count text at 4.5:1 or better on every cell, the
   hatched one included.
6. **Source.** Line numbers, counts and tints work from the database alone. The code column comes from the server's `/file/source` (read-only contract below):
   the server takes the repository from the registered row, the commit from the report of the run that holds the version (in a range that may be an older run
   than the anchor) and the relative path from the evidence database's file record, never from a client string, and reads the blob with `git cat-file blob
   <commit>:<path>` on the read-only project mount. It runs git through the skill's `gitSafe` (fsmonitor, hooks, signatures and the repo's own filter drivers
   off, `GIT_NO_LAZY_FETCH=1`); `cat-file` never recurses into submodules and never reads the working tree. It returns the bytes only when their raw SHA-256
   matches the stored version (the evidence tables hold no byte length; a version without a confirmed digest is a `mismatch`), up to 2 MiB of UTF-8 text, with
   `Cache-Control: no-store`; otherwise a typed state: `not-mounted`, `commit-missing`, `mismatch`, `too-large` or `binary`. Nothing is written, cached or
   persisted. The client renders plain text, virtualizes long files and discards bytes on navigation; a source line above the file names the commit and path.
   When the server returns no source, keep counts and tints and offer “Choose the repo folder” with a file picker fallback: read only the selected relative
   file in the browser, compare its raw SHA-256 before rendering, no upload, no persisted handle; when the picked bytes match another stored version of that
   path, offer to open that version. That fallback needs a secure context: outside one (the plain-HTTP tailnet URL) show “Source preview needs localhost or
   HTTPS” instead of the picker. Line numbers and counts still work.
7. **Next run.** From Coverage the saved plan of the newest audit with evidence, without a comparison; from Reads that of the audit on the page, independent of
   its filters. Show assumptions, comparison
   status if available,
   seven totals, sharded charge, overlap, per-file transition and verification command. A prominent warning explains unavailable previews.
   The verification CLI is read-only and shows its result in the terminal. The board compares actual later plans only if stored inputs match.
   An unavailable preview keeps the assumptions and the command and puts one warning with the stored reason in place of the totals and
   transitions; no zeros. Comparison status is a pill beside the assumptions, on a plan opened from Reads, drawn only when a later deep run's actual plan has
   the same
   input digest: “Matches the run of <day>” or “Differs from the run of <day> · N files”. When several later runs match, the earliest is
   compared. The transitions line also counts the picked files that have no earlier ledger entry in their dimension.
   A number called “files” counts each file once: the files the plan would read (`files` on the next-run answer and on the preview), those with no earlier
   ledger entry, those given to two shards. The seven totals and the picked sum count a file once per dimension, and the page says so.
8. **States.** Items for one audit are Reads'; Coverage's follow. A 503 (`busy`, `unavailable`, `not-configured`) takes the place of everything below the header
   with its message and Retry, as the
   board's API-down notice does; a 503 wins over every state below. A run whose package is still in `pending/` shows “Evidence for this
   run is waiting to be ingested.” with Retry; a rejected one shows one red notice, “This run's evidence was rejected (<code>). Reports,
   grades and scheduling are unaffected.”, and no Retry. An unsupported schema shows one red notice, “The evidence database has an
   unsupported schema (<code>). Reports, grades and scheduling are unaffected.”, and no Retry. An ingested run answers normally even when a
   later package naming it is pending or rejected; the summary then carries that package's state and the header shows one line under it
   (“An evidence update for this run is waiting to be ingested.” or “An evidence update for this run was rejected (<code>).”). One audit
   over the row limit says so and links its report. On Coverage: with no deep audit “No deep audits yet”, and nothing is requested; when no audit of the window
   has evidence, “No local read history”, or “Evidence is waiting to be ingested.” with Retry when a package is pending, or the red rejected notice when one was
   rejected and none is pending (“The evidence was rejected (<code>). Reports, grades and scheduling are unaffected.”, the newest rejected audit's code); a 503
   and
   the red unsupported-schema notice as above; and “The newest audit holds too much evidence to read at once.” when not even that one fits.

### Read-only contract

Use `GET /api/rows/:id/coverage/:runId` with suffixes below. Resolve row and run from existing records. No client strings become paths or SQL.
Range selects `last=1..50` or `loop=<id>` exclusively. Optional `dim`, `agent` (single run), `confidence=observed|both`,
`attempts=0|1`, `verification=0|1` (both default 0), `versions=anchor|all`. Attempts adds all auditor retries. Verification adds skeptics.
A positive 1-based `shard` requires `dim` and selects that shard's eligible auditor attempts. Unassigned skeptics stay outside shard totals.
Reject conflicting single-agent and shard selectors. Bind all values. Explicitly whitelist sort and signal codes.

| Suffix | Result |
|---|---|
| none | Status, included and missing run ids, version counts, totals, signal counts, shard rows, available loops, preview summary and verification command |
| `/files` | Bounded page of files with counts, strip (item 5), decision, credit and next reason. Query by path substring, signal, sort and offset. |
| `/file` | Every band of the selected path/version with its readers (§5), the file's evidence state, and ledger history. Page events by intersecting range with `lo` and `hi`. Exclude source and raw tool data. |
| `/file/source` | The selected version's bytes as `text/plain`, or a typed state (item 6). Takes the file's version key only; never a path. |
| `/next` | Anchor assumptions, decision totals, the count of picked files with no earlier ledger entry, the comparison with a later run when one matches (item 7: its run id, match or differ, differing file count), filtered page of current → next transitions, shard and cause. |

Current coverage has its own routes, declared before `:runId`, since no run is selected: `GET /api/rows/:id/coverage/current` answers `CoverageCurrent` (section
5, no parameters), and `/current/files`, `/current/file` and `/current/file/source` answer the same types as their per-run namesakes over the window.
`/current/files` takes `dim`, `signal` (the three of item 5), `q`, `sort`, `offset` and `limit`; its rows' `runs` counts the audits that read the file and its
signals count files. `/current/file` takes the version key, `lo`, `hi` and the page, and shows every auditor's reads whatever dimension the list is on. A row
without a deep report answers 200 `missing`. Coverage asks `/next` for the answer's `newestRunId`. The row limit, gate, deadline and 503 codes are those below.
The board shows a single run through the per-run routes. One lookup asks wider: when the reader's own copy of a file differs from the audited version, `/files`
is asked for the path with `versions=all&last=10` (or `last=<fit>` when ten do not fit), and once more with `signal=outside_assignment`, since a version no
dimension was given is only listed there. `loop` stays in the contract for other readers.

Return 400 on invalid filters, 404 on unknown row/run/file, 200 with typed missing, partial, pending, rejected, `unsupported-schema` or
`range-too-large` states for known runs (stale is a state of the preview, not of the coverage),
503 typed `busy`, `unavailable` or `not-configured` with retry guidance when the database is slow, down or not set up. A known run whose
evidence package is waiting or rejected answers 200 typed `pending` or `rejected` (with its code). No data loss hidden as an empty success.
At most two coverage reads run at once and eight wait, each with a deadline; past that the answer is `busy`. A read holds all its evidence rows in memory, so
a request whose selected runs hold more than 200,000 of them loads none and answers 200 `range-too-large` with the rows counted, the limit, the number of
runs selected and how many of the newest fit. An unknown file is still 404. The limit applies to every route that loads evidence rows, to a single run and to `versions=all`.
A file version is named on the wire by `<evidenceId>:<fileId>`, resolved in the database among the row's own reports. `/next` takes the optional filters
`dim`, `shard` (with `dim`) and `bucket` for its transitions: one of the seven buckets, or `picked` for the five the next audit reads. The range and
history filters do not apply to it. A missing run is listed with its run id,
round and report file name, each null when it is unknown or not a valid name.
Default page size 100, max 250. Sort deterministically with path/version tie-breaks. Cancel stale client requests.
The page limit covers files, events and ledger history. A version's bands come whole (at most twice its fragments plus one), because the
tints, the rail and the jumps need the whole file.
The existing row, state, run and trends endpoints never open the evidence database. The Run view's reads tile makes its own summary
request after the page has painted, only for a run that carries `evidenceId`. The tile's value is that run's unique observed lines of its
eligible lines (section 5's U/L, default filters), “≥ N%” with incomplete evidence. It shows “–” until the request answers, and “–” with
“No local read history on this machine” when the evidence is missing, “–” with “Evidence waiting to be ingested” while its package is
pending, and “–” with “Evidence rejected” when it was rejected. A single-run summary with default filters may be memoized in memory,
keyed by the evidence UUID, at most 32 entries with the least recently used dropped first, never on disk. The ingester runs in the same
process and evicts a UUID's entry whenever it applies a run, upgrade or round package naming it, so a memo hit needs no query. A missing, busy or failed answer
is never memoized.
Execute expensive aggregation and source reads off the API event loop. Keep statements short and release clients.
Measure a seeded 30-run history (1,000 files, 10,000 spans per run) and a 100,000-line file. Target warm summary under 2 s and
first file-detail page (`/file`) under 500 ms on the developer machine, for one run, for the largest range within the row limit and for current coverage; the
30-run range itself
is refused quickly. (Changed 2026-12-22: unlimited, 30 such runs took about 15 s and up to 2 GB, and two at once crashed the server. The limit is about
four runs of that size; precomputed totals per run, issue #281, would lift it.) Record hardware, p95 over 20 reads, storage and peak memory before release.

## 7. Release evidence

- One clean, previously unaudited Git fixture, one deep run. Check a missed path, a repeated range and a sampled or skipped path against
  captured results. If a real agent produced no such case, exercise it with the deterministic transcript fixture. Never manufacture live results.
- Run the planning-only check. Expect exact agreement for every eligible dimension, no new report, no new agent, unchanged ledger and source.
  Use a deliberately altered expected shard in a test preview snapshot to prove the check can fail. Edit an input in a fixture and expect stale.
- Run synthetic histories for repeated, modified, deferred, reused, missing and resumed work. Verify the golden example, series and version splits.
  Compare frozen outputs of the pre-feature ledger, scores and dispatch for the same fixture. The optional evidence UUID is the only report addition.
- Exercise board stopped, database unavailable, not configured, mismatched and newer schema, worktree removed, report renamed, and a real
  host/Compose run: the host stages packages (including a half-staged one) while the Compose ingester runs, and the server is killed
  mid-ingest. No partial run can appear complete, and each run is ingested exactly once. Back up and restore a test database.
- [Implementation and verification sequence](../plans/2026-12-18-audit-observability.md).

## 8. Delivery

One release, three PRs merged in order. Each is complete on `main` alone, and none exposes half a feature.

| PR | Ships | Must prove (section 7) |
|---|---|---|
| A — capture and preview | sections 2–4: storage, capture, publication and recovery, the next-plan preview and the planning-only check, round links | the clean fixture and one real deep run; exact agreement of the check and its failing and stale cases; frozen pre-feature outputs; board stopped, worktree removed, report renamed; half-staged packages, a killed ingest and exactly-once ingestion through host/Compose, backup and restore |
| B — read-only API | section 5 and section 6's read-only contract, both without current coverage | synthetic histories, the golden example, series and version splits through the API; database unavailable, not configured, busy, mismatched and newer schema, pending and rejected runs; section 6's performance budget |
| C — board | current coverage (section 5) with its routes, and section 6's views, after the design round redraws the Coverage boards | section 5's worked example through the API and the performance budget for current coverage; the board on PR A's real run; `/ui-verify` of every state frame with its fixture, in daylight and, for the frames drawn dark, in the dark theme |

The acceptance test in section 1 is met when PR C merges. A PR that changes an earlier PR's contract updates this spec in the same PR.
