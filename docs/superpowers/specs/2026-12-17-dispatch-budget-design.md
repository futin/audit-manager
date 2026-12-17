# Dispatch budget for deep audits — Design

Status: draft, 2026-12-17. Follows `2026-12-17-auditor-agent-design.md` (shipped in #220).

## Why

The first deep run with the batched `audit-manager:auditor` agent (#223, audit-manager at 821b0e0) cut auditor input from 27.0M to 16.1M with no
compaction, but two things still miss the target:

1. **Shards are bigger than the auditor's budget.** `scope.mjs` `buildShards` packs about 500 KB of source per shard (at most 6). The auditor's
   reading budget is about 6,000 lines (`agents/auditor.md` rule 7). Test files are dense, so the five test shards each held about 8,500 lines, the
   auditors read past their budget, and peak context reached 206k against the 150k target.
2. **A delta run dispatches nearly everything.** A file lands in `changed` when its ledger entry is not valid (`ledger.mjs` `isValid`: same content
   version `v`, same rubric hash `tpl`, tier at least as deep). Three different situations all end up in that one bucket:
   - the content changed since its last read;
   - the file was never read (no entry, or only a `listed` entry);
   - the content is the same but the rubric hash differs.
   In #223, architecture had 168 of 168 files `changed`, and only 67 had never been covered. The 2026-12-10 entries carry `tpl` `127df684`. Today's
   `dimensions.md` hashes architecture to `9e364583`, and so does the repo's own `dimensions.md` at 7a420f5, the commit the 12-10 run audited. So the
   12-10 hash came from an older installed copy of the skill. A rubric edit or a plugin update throws away the whole ledger, and the next run reads
   everything at once.

The 2026-12-17 analysis of 20 deep audits found that full read coverage is not reachable on a big repo in one run (backlog-manager: ~53k of 280k
source lines seen). The user chose a **fixed cost ceiling per dimension**: one deep run never reads more than a set number of lines per dimension, and
coverage catches up over several runs.

## Goals

- Every ledger shard fits the auditor's reading budget, measured in lines.
- One deep run reads at most a fixed number of lines per dimension (the ceiling), whatever the churn, rubric change or ledger age.
- Within the ceiling, what matters most is read first: changed content, then its dependents, then never-read files, then files whose last read was
  under another rubric or a shallower tier, then the rotating sample.
- Files that did not fit are named, counted and reported as deferred, and come first next time by the same priority rule. Nothing is carried as
  covered that was not read.
- A rubric change or plugin update stops invalidating the whole ledger at once. Its re-reads spread over several runs.

## Non-goals

- Scoring. The score stays findings over whole-repo LOC (an upper bound, per the analysis); a coverage-aware score needs its own spec.
- Recall depth. The four Important findings Codex found in #222 and #223 missed were in files the auditors read, so they are a judgement problem,
  not a dispatch one. That gets its own spec.
- A run-wide budget shared across dimensions (approach B below).
- The quick tier, and deep dimensions dispatched by directory (`census unavailable`). Both keep their current sizing.
- The stale installed copy of the plugin that produced the 12-10 hash. This design makes that harmless; finding why the installed copy lagged is
  separate.

## Anti-goals

- A run that reports a file as covered when no auditor read it.
- A file that is never read because something always outranks it (starvation).
- A resume that sees different shards than the dispatch files were built from.

## Approaches

- **A. Per-dimension line budget in `scope.mjs` (picked).** Shards are sized by lines, with a fixed ceiling per dimension. Files are picked by a
  priority order, and what does not fit is reported as deferred. The rubric hash no longer invalidates coverage; it only lowers a file's priority.
  Fixes both causes from #223. Resume, shard files and the ledger format keep their meaning.
- **B. One line budget for the whole run, split across dimensions by need.** Tighter total cost, but it needs a cross-dimension allocator and
  touches how resume and `serial` reason about shards. More moving parts for a gain nobody has measured yet.
- **C. Only retune constants** (`SHARD_TARGET_BYTES` to ~300 KB). One line, but bytes are still not lines (tests are dense), and a rubric change
  still dispatches everything.

The user picked A.

## Design

### D1. Constants

In `skills/audit/scope.mjs`:

- `SHARD_TARGET_LINES = 6000`. It matches the auditor's ~6,000-line reading budget (`agents/auditor.md` rule 7). It replaces `SHARD_TARGET_BYTES`
  for ledger shards. The directory-shard rule in SKILL.md §3 (*Deep tier, by directory*) keeps its ~500 KB wording, because it has no ledger.
- `MAX_SHARDS = 6`, unchanged. The ceiling per dimension is `MAX_SHARDS × SHARD_TARGET_LINES` = 36,000 lines. That is today's shard maximum, so no
  run dispatches more agents than now.
- `SAMPLE_FRACTION = 0.15`, unchanged in meaning, now counted in lines instead of bytes.

A file's lines are `scope.json` `lines[rel]`. `scope.mjs` already computes it with `countLines`.

### D2. Buckets

A deep delta dimension sorts each in-scope file into exactly one bucket. The first rule that matches wins:

| Bucket | Rule | Dispatch tag |
|---|---|---|
| `changed` | a docs-sync planned doc that is not `current` or is over budget (as today); or the entry is a `read` whose `v` differs from the file's current version | `[changed]` |
| `dependents` | the entry is valid, and something the file imports, tests or documents changed since that entry's run (as today) | `[dependents]` |
| `unread` | no entry, or a `listed` entry (dispatched before, never read), at any version | `[backfill]` |
| `stale` | a `read` entry at the current `v` whose `tpl` differs from this run's, or whose tier is shallower than this run's | `[backfill]` |
| `sample` | valid and unaffected, and picked by the rotating sample (D3) | `[sample]` |
| `skipped` | valid and unaffected, and not sampled | (not dispatched) |

The unknown-baseline rule stays as it is. A valid entry whose run's change set cannot be known goes to `dependents` if it has edges into the repo
and to the sample pool if not. Today's code puts the first case in `changed` (`scope.mjs` `computeScope`, the `baseline === null` branch).

`isValid` keeps its meaning: same `v`, same `tpl`, tier deep enough. It still decides `skipped`. Only the *priority* of a `tpl` or tier mismatch
changes: it moves from `changed` to `stale`.

### D3. Picking under the ceiling

Per dimension, files go into the read set in this order until the next file would push the total past the ceiling:

1. `changed`
2. `dependents`
3. `unread`
4. `stale`
5. `sample`: candidates are the `skipped` pool in `sampleOrder`, oldest coverage first. Files are taken until their lines reach `SAMPLE_FRACTION` of
   the pool's total lines, as today.

Inside buckets 1–4, the order is oldest coverage date first (no date sorts first), then path. The date is the ledger entry's own `date` for this
dimension (`coverage.json` `entries[rel][dim].date`). `read` and `listed` entries both carry one, so only a file with no entry has no date.
Files that are deferred keep their bucket and their
old date, so next run they are first in line within their bucket. That is the starvation guard. There is no persisted queue.

When the next file in order does not fit, it and every later file in that bucket and in lower buckets go to `deferred`. Picking does not skip ahead
to smaller files: priority is strict, so a later file never displaces an earlier one. Exception: a single file over `SHARD_TARGET_LINES` is taken
when it is first in line and the dimension's read set is still empty, so a huge file can never block its dimension forever. It gets a shard of its
own, and the auditor reads it in windows as `agents/auditor.md` already says.

A `sample` file that does not fit is simply not sampled. It goes back to `skipped`, not `deferred`, because it has valid coverage.

`deferred` is a seventh bucket in `scope.json`, listed per dimension and sorted. Deferred files are not dispatched, get no new ledger entry, and keep
their old entry, so they are never counted as covered.

**Grep dimensions** (`db`, `runtime`, `security`, as today): the ceiling counts the lines of grep-hit files only. Non-hit files cost nothing to
dispatch, because the auditor skims them by grep. They are never deferred and still ride in shard 1.
For a grep dimension, every line count in D4's invariants, the tests and the acceptance check counts hit files only.

**Docs** gets no exemption: an unsynced doc in `changed` that does not fit is deferred like any other file. Docs scopes are small enough that
this is not expected to happen.

**Quick tier** is unchanged. It has no buckets (`shards` null, `inScope` only), so none of this applies to it.

**`full`** (requested, or any full reason) ignores the ledger's history. Every in-scope file goes to `unread`. The ceiling still holds, so a full
run on a big repo defers what does not fit and says so (D6). My call: the user chose a fixed ceiling, and a `full` that silently ran uncapped would
bring back the 206k shards. A user who wants everything runs `full` several times. Each later run is delta and picks up the deferred files first.

### D4. Shards

`buildShards` packs the read set into at most `MAX_SHARDS` shards. Each holds at most `SHARD_TARGET_LINES` lines, except the one-big-file shard (D3).
Shards stay path-sorted and contiguous where possible, because related files in one shard save the auditor cross-reads. How to pack is the
builder's call, as long as these invariants hold:

- every read-set file lands in exactly one shard;
- no shard is over `SHARD_TARGET_LINES` unless it holds a single file;
- there are at most `MAX_SHARDS` shards;
- the output is deterministic for the same inputs, so a resume that recomputes scope gets the same shards.

If packing cannot meet those invariants for the picked set (fragmentation), the picker gives back files from the end of its order, into `deferred`,
until it can. It gives them back in strict reverse priority, even when a larger lower-priority file is what fragments the packing; my call, to keep
the priority rule simple to state and test. Packing never drops a file silently.

### D5. Prior findings

`reconcile.mjs` routes on buckets. Its `auditor` route (a cited file in `changed`, `dependents` or `sample` of a dimension that runs) now also
counts `unread` and `stale`, since both are dispatched.

A finding with any cited file dispatched in a dimension that runs stays `auditor`, as today, even if its other cited files are deferred.

New route **`carried-deferred`**: none of the cited files is dispatched in a dimension of the finding that runs, and at least one cited file is
`deferred` there. The finding is carried still open and graded, and its note reads `not re-checked — over this run's read budget`. It counts toward
the grade because it most likely still holds; dropping it would raise the score for not looking. It takes precedence over `recheck` and
`carried-unchanged` for that finding, and `census`, `left-scope` and `carried-not-run` keep their precedence. The builder places it in reconcile's
existing order and pins it with a test.

### D6. Reporting

- `scope.json` per dimension gains `unread`, `stale` and `deferred` lists. `changed` narrows to D2's meaning.
- Run record (`docs/subsystems/run-json.md`): `dimensions[dim].buckets` gains `unread`, `stale` and `deferred` counts. `changed` narrows to D2's
  meaning, and older records keep the old meaning (document it in the field's row). `shared/types.ts` gains the optional fields. The board shows no
  buckets today, so there is no board change.
- Report Mode header (`render-report.mjs`): when any delta dimension deferred files, add `; <n> deferred to a later run (read budget)` after the
  dispatched count, with `<n>` summed over file × dimension pairs like the other counts.
- `render-report.mjs` Coverage section: one line per dimension that deferred files, with the count and the oldest deferred coverage date.

**Other readers of the buckets need no change.** `/improve` reads only `buckets.readShare` (`skills/improve/read-share.mjs`, `decide.mjs`), and
its definition does not change: the share of in-scope files holding `read` coverage. A deferred file keeps its old entry, so it counts exactly as it
did before the run. A run that defers more reads less, so `/improve` stops as `provisional` rather than `reached` more often. That is the intended
signal. A file that an `/improve` fix changed is `changed`, the top bucket, so it is read first and the loop sees its own fixes. The server
(`server/src/rows/repo-state.ts`) reads `buckets.dependents` and `buckets.sample`, whose meaning does not change.

### D7. Dispatch and the auditor

- SKILL.md §3 *Deep tier, from the ledger*: the tag list becomes `[changed]`, `[dependents]`, `[backfill]` or `[sample]`, taken from `scope.json`.
  `unread` and `stale` both get `[backfill]`. The verbatim paragraph gets one sentence for `[backfill]`: the file has not been reviewed at this
  version under this rubric, so read it whole like a `[changed]` file, after the `[changed]` and `[dependents]` files. Its closing budget sentence stays
  word for word. It also says `<D>` more files are deferred to a later run and are not on the list, so the auditor does not go looking for them.
- `agents/auditor.md` rule 6 (order): `[changed]`, `[dependents]`, `[backfill]`, `[sample]`. The pinned-string test for the tag order is updated with
  it.
- SKILL.md §2 *Scope — the four buckets* becomes the seven buckets, with D2's table and D3's ceiling. The "500 KB … first calibration" paragraph in
  §3 keeps its rationale but points to `SHARD_TARGET_LINES` for ledger shards.

### D8. Resume

`scope.json` is written once per run and reused on resume (unchanged rule), so `deferred` and the shards are fixed for the run. No new state file.

## Edge cases

- **Empty read set** (nothing changed, sample empty): `shards` is `[]`, and step 2 skips an unnamed dimension, as today.
- **Ceiling met exactly**: a file whose lines bring the total to exactly 36,000 is taken; only a file that would go *past* it is deferred.
- **A file with 0 lines** (empty file): it costs 0 and is always taken when its bucket is reached, unless packing would put a seventh shard in
  play. It joins an existing shard.
- **A file with no `lines` entry** (vanished between census and scope, as today's `bytes` handles it): it counts as 0 lines, and its bucket follows D2
  (a missing version never equals a `read` entry's `v`, so it is `changed` or `unread`).
- **Every in-scope file over the line target**: the first goes in under the exception; each later one only if a shard slot is left and the total
  stays within the ceiling.
- **Docs dimension**: the unsynced-doc rule stays in `changed`. Docs scopes are small and are never expected to reach the ceiling.
- **Old ledgers** that carry a `tpl` from an older skill copy: those files become `stale`, not `changed`. That is the case #223 hit.
- **Old run records** without the new bucket fields: readers treat them as absent, not zero.

## Tests

The builder writes them; the plan names them. They must cover:

- D2 bucket assignment, one case per row: a content change goes to `changed`; a missing entry and a `listed` entry go to `unread`; same `v` with
  a different `tpl` goes to `stale`; same `v` with a shallower tier goes to `stale`; a dependent goes to `dependents`; unknown baseline with and
  without edges; a valid, unaffected file is `skipped` or `sample`.
- D3 priority and deferral: a fixture whose buckets together pass the ceiling defers the lowest buckets first and never takes a later file over an
  earlier one; the one-big-file exception; the ceiling met exactly; a `sample` file that does not fit goes back to `skipped`; inside a bucket,
  oldest date first.
- Grep dimensions: the ceiling counts only hit lines; non-hits are never deferred.
- `full`: every file is `unread`, the ceiling holds, and the overflow is deferred.
- D4 invariants, checked on randomized-size fixtures: every shard is within `SHARD_TARGET_LINES` unless it holds one file, there are at most 6
  shards, and the same input gives byte-identical output twice.
- D5: `carried-deferred` routing and its precedence against `recheck`, `carried-unchanged` and `carried-not-run`.
- D6: record bucket counts, the Mode header suffix, and the Coverage line.
- The #223 regression, as a fixture: a ledger whose entries all carry an older `tpl` at the current `v` gives `stale`, not `changed`, and the
  dispatch stays within the ceiling.

## Acceptance

The next deep run on audit-manager after merge, with the installed plugin synced:

- no auditor dispatch lists more than 6,000 lines, apart from a single-file shard;
- `cost.auditors.peakContext` is under 150k;
- every deferred file shows up in the report, and a second delta run with no code change dispatches the deferred files first.

## Left to the builder

- The packing algorithm, within D4's invariants.
- Where in `reconcile.mjs`'s order `carried-deferred` sits, within D5's precedence.
- Exact wording of the SKILL.md and auditor.md sentences, within D7's meaning. The closing budget sentence stays word for word.
