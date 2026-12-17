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
   - the file has no ledger entry at all (a `listed` entry, written with the run's `v`, `tpl` and tier by `record.mjs` `buildEntries`, is valid
     today, so a dispatched-but-unread file sits in the sample pool instead, ranked first by `sampleOrder`);
   - the content is the same but the rubric hash differs.
   In #223, architecture had 168 of 168 files `changed`, and only 67 of them were still uncovered after the run (`neverCovered`). The 2026-12-10
   entries carry `tpl` `127df684`. Today's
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
- `BACKFILL_RESERVE_LINES = 6000`, new: the share of the ceiling kept for `unread` and `stale` files (D3).

A file's lines are `scope.json` `lines[rel]`. `scope.mjs` already computes it with `countLines`.

### D2. Buckets

A deep delta dimension sorts each in-scope file into exactly one bucket. The first rule that matches wins:

| Bucket | Rule | Dispatch tag |
|---|---|---|
| `changed` | a docs-sync planned doc that is not `current` or is over budget (as today), whatever its entry | `[changed]` |
| `unread` | no entry, or a `listed` entry (dispatched before, never read), at any version, `tpl` or tier | `[backfill]` |
| `changed` | a `read` entry whose `v` differs from the file's current version | `[changed]` |
| `stale` | a `read` entry at the current `v` whose `tpl` differs from this run's, or whose tier is shallower than this run's | `[backfill]` |
| `dependents` | a valid `read` entry, and something the file imports, tests or documents changed since that entry's run (as today) | `[dependents]` |
| `sample` | a valid `read` entry, unaffected, and picked by the rotating sample (D3) | `[sample]` |
| `skipped` | a valid `read` entry, unaffected, and not sampled | (not dispatched) |

So a `listed` file goes to `unread` before any other test, even when an import of it changed: it was never read, so it has no review for a change to
invalidate.

**Grep dimensions** (`db`, `runtime`, `security`): for a file that is not a grep hit this run, a `listed` entry is that dimension's normal coverage
(the auditor skims non-hits by grep, and `record.mjs` writes `listed` for them), so D2 treats it as a `read` entry: valid, it goes on to
`dependents`, `sample` or `skipped`; its `v` changed, it is `changed`; same `v` with another `tpl` or a shallower tier, it is `stale`. A non-hit is
never `unread` because of its `listed` entry, and costs 0 lines wherever it sits (D3). A file that is a hit this run follows the table as written.

The unknown-baseline rule changes. A valid `read` entry whose run's change set cannot be known goes to `dependents` if it has edges into the repo
and to the sample pool if not. Today's code puts the first case in `changed` (`scope.mjs` `computeScope`, the `baseline === null` branch). It moves
because its content was reviewed at this version; only what it depends on might have moved, which is exactly what `dependents` means.

`isValid` keeps its meaning: same `v`, same `tpl`, tier deep enough. It still decides `skipped`. Only the *priority* of a `tpl` or tier mismatch
changes: it moves from `changed` to `stale`.

### D3. Picking under the ceiling

A file's **cost** is `min(lines, SHARD_TARGET_LINES)`: an auditor reads at most about its budget from one shard, so a file over 6,000 lines costs
one full shard and no more. Every file therefore fits inside the 36,000-line ceiling on its own, and none can block its dimension.

**Backfill reserve.** While any `unread` or `stale` file is waiting, `changed` and `dependents` together may take at most
`MAX_SHARDS × SHARD_TARGET_LINES − BACKFILL_RESERVE_LINES` (with `BACKFILL_RESERVE_LINES = 6000`, so 30,000). The reserve goes to buckets 3–4
first (pass 2 below), and pass 3 hands back whatever it leaves unused. Without it, a dimension whose `changed` + `dependents` fill the ceiling
every run would never reach its backfill, the cross-bucket starvation the anti-goals forbid.

Per dimension, the picker fills the read set in four passes. Within a pass, files are taken in the pass's bucket order and, inside a bucket, in
the order below. The first file that does not fit ends the pass: it and every later file of that pass stay pending. Picking never skips ahead to a
smaller file, so a later file never displaces an earlier one.

1. **Pass 1:** `changed`, then `dependents`, up to 30,000 lines while any `unread` or `stale` file exists in the dimension, else up to the ceiling.
2. **Pass 2:** `unread`, then `stale`, up to the ceiling.
3. **Pass 3:** the files pass 1 left pending, in their order, up to the ceiling. This is where an unused reserve goes back.
4. **Pass 4:** `sample`: candidates are the `skipped` pool in `sampleOrder`, oldest coverage first. Files are taken until their lines reach
   `SAMPLE_FRACTION` of the pool's total lines, as today, and never past the ceiling.

Every file of buckets 1–4 still pending after pass 3 goes to `deferred`.

Inside buckets 1–4, the order is oldest coverage date first (no date sorts first), then path. The date is the ledger entry's own `date` for this
dimension (`coverage.json` `entries[rel][dim].date`). `read` and `listed` entries both carry one, so only a file with no entry has no date.
Files that are deferred keep their bucket and their
old date, so next run they are first in line within their bucket. That is the starvation guard. There is no persisted queue.

A file over `SHARD_TARGET_LINES` gets a shard of its own (D4),
and the auditor reads it in windows as `agents/auditor.md` already says.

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
bring back the 206k shards. A user who wants everything runs `full` once, then plain deep runs: each of those is delta. A deferred file with
no valid `read` entry is `changed`, `unread` or `stale` there and is picked first within its bucket (oldest date); one whose old `read` entry is
still valid is `skipped` or sampled, because its coverage already holds. A repeated `full` ignores the ledger again, so it orders every file by
path alone and re-reads the same first files; that is documented in SKILL.md's `full` row, not prevented.

### D4. Shards

`buildShards` packs the read set into at most `MAX_SHARDS` shards. Each holds at most `SHARD_TARGET_LINES` lines, except a shard holding a single file
over that size (D3).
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
`carried-unchanged` for that finding, and `census`, `left-scope` and `carried-not-run` keep their precedence. It also comes before reconcile's
`full` / no-stored-version shortcut (`reconcile.mjs`, the `full || cited.some((c) => c.v === undefined)` branch). Otherwise a prior whose files were
all deferred would go to an auditor who never sees them, and step 4 would write it `resolved` for not being re-reported. The builder places it in
reconcile's existing order and pins it with a test, including that `full` case.

`carried-deferred` is also a new finding **status**, because statuses are a checked enum (`run-schema.mjs` `STATUS_CLASS`): `open`, `graded`,
`priorOpen`, like `carried-unchanged`. Its `verification` text is `not re-checked — over this run's read budget`, and the report puts it in the
*Still open* table. The places that list statuses or routes all gain it: `run-schema.mjs`, `docs/subsystems/run-json.md` (the `status` row, the
`C`/`I`/`M` graded list and *Report placement*), SKILL.md's route table (step 3b) and its outcome list (step 4), `render-report.mjs`, and
`shared/types.ts`.

### D6. Reporting

- `scope.json` per dimension gains `unread`, `stale` and `deferred` lists. `changed` narrows to D2's meaning.
- Run record (`docs/subsystems/run-json.md`): `dimensions[dim].buckets` gains `unread`, `stale` and `deferred` counts. `changed` narrows to D2's
  meaning, and older records keep the old meaning (document it in the field's row). `shared/types.ts` gains the optional fields.
- Board: the Run report card's *Changed* cell (`client/src/views/Run/ReportCard.tsx` `bucketCells`) shows `changed + unread + stale` when the record
  has those fields, so it keeps counting "files needing a read" as before, and shows `changed` alone on older records. Its tooltip becomes
  `Files read in this run because they changed, were never read, or were read under an older rubric`. A `full` dimension shows `all` when
  `buckets.deferred` is 0 or absent, else `<dispatched> of <inScope>` (e.g. `120 of 168`). The Run modal estimate
  (`client/src/views/State/runEstimate.ts`) does not apply the ceiling, so it overestimates a run that will defer. That is a known gap, named here
  and left for later.
- Report Mode header (`render-report.mjs` `modeLine`): when any dimension that ran deferred files, append `; <n> deferred to a later run (read
  budget)` to whichever form the line takes, with `<n>` summed over file × dimension pairs. Delta: `- **Mode:** delta — 812 files dispatched of 1,204
  in scope; sample reached coverage dated 2026-12-01; 96 deferred to a later run (read budget)`. Full: `- **Mode:** full (requested); 96 deferred
  to a later run (read budget)`.
- `render-report.mjs` Coverage table header becomes `| Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped |
  Deferred | Dispatched | Read | Listed | Changed, not read | Never covered | Oldest coverage | Read share |`. `Changed` is `buckets.changed`
  alone (D2's meaning); `Unread`, `Stale` and `Deferred` are their bucket counts, `—` when the record has no such field.
- Ledger reference (`docs/subsystems/coverage-json.md`): its `kind` row and its *Validity* section state the rules this spec changes (what a
  `listed` entry means for the next run, *changed* for a file with no valid entry, the unknown-baseline rule, and that editing the template
  invalidates every entry). Rewrite them to D2 and D6a.

### D6a. Ledger write (`record.mjs`)

- **Universe.** `dimUniverse` for a deep dimension is the union of all seven lists: `changed`, `dependents`, `unread`, `stale`, `sample`,
  `skipped` and `deferred`. Deferred files stay in the universe, so `applyRun` does not prune their old entries.
- **Dispatched.** The buckets a dispatch can come from (`BUCKETS`) are `changed`, `dependents`, `unread`, `stale` and `sample`.
- **Entries.** A file read to `READ_THRESHOLD` gets `read`, wherever it sits, as today. A dispatched file not read to it gets:
  - `changed` or `stale`: nothing, so its old `read` entry stays and it lands in the same bucket next run (as `changed` does today);
  - `unread`: `listed`, which keeps it `unread` next run, dated this run;
  - `dependents` or `sample`: `listed`, as today. Next run this file is `unread`, a deliberate change: an auditor was handed it and did not read it.
  - a grep dimension's non-hit file: `listed`, as today.
  A `deferred` file gets nothing. A `listed` entry never replaces a still-valid `read` entry (same `v`, `tpl` and a tier at least as deep): that
  case arises on a `full` run, where a file with valid coverage sits in `unread`.
- **Huge files.** A file over `2 × SHARD_TARGET_LINES` (12,000 lines) cannot reach `READ_THRESHOLD` from one 6,000-line shard. Dispatched and
  not read to the threshold, it gets `listed` whatever its bucket (subject to the rule just above), so next run it is `unread`, dated this run,
  behind older backfill, instead of taking a full shard at the head of `changed` every run. Such a file is never `read`; full coverage of files
  over 12,000 lines is out of scope.
- **`lastFull`** moves only on a `full` run that deferred nothing in any ledger dimension; a capped `full` did not audit everything.
- **Stats.** `dispatched` is the size of the five dispatched buckets. `changedNotRead` keeps its meaning (`changed` files dispatched but not
  read). `neverCovered`, `oldestCoverage` and `readShare` keep their definitions over the larger universe.

**Other readers of the buckets** (beyond `record.mjs`, D6a, and the board, D6) **need no change.** `/improve` reads only `buckets.readShare`
(`skills/improve/read-share.mjs`, `decide.mjs`), and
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
- **Every in-scope file over the line target**: each costs 6,000 and gets its own shard, so at most six are taken a run; the rest are deferred in
  priority order.
- **Docs dimension**: the unsynced-doc rule stays in `changed`. Docs scopes are small and are never expected to reach the ceiling.
- **Old ledgers** that carry a `tpl` from an older skill copy: those files become `stale`, not `changed`. That is the case #223 hit.
- **Old run records** without the new bucket fields: readers treat them as absent, not zero.

## Tests

The builder writes them; the plan names them. They must cover:

- D2 bucket assignment, one case per row: a content change goes to `changed`; a missing entry and a `listed` entry go to `unread`; same `v` with
  a different `tpl` goes to `stale`; same `v` with a shallower tier goes to `stale`; a dependent goes to `dependents`; unknown baseline with and
  without edges; a valid, unaffected file is `skipped` or `sample`; in a grep dimension, a non-hit with a valid `listed` entry is `skipped` or
  `sample`, not `unread`, while a hit with a `listed` entry is `unread`.
- D3 priority and deferral: a fixture whose buckets together pass the ceiling defers the lowest buckets first and never takes a later file over an
  earlier one; a file over 6,000 lines costs 6,000 and gets its own shard; the backfill reserve (with `unread` waiting, `changed` +
  `dependents` stop at 30,000, and an unused reserve returns to them); the ceiling met exactly; a `sample` file that does not fit goes
  back to `skipped`; inside a bucket, oldest date first.
- Grep dimensions: the ceiling counts only hit lines; non-hits are never deferred.
- `full`: every file is `unread`, the ceiling holds, and the overflow is deferred.
- D4 invariants, checked on randomized-size fixtures: every shard is within `SHARD_TARGET_LINES` unless it holds one file, there are at most 6
  shards, and the same input gives byte-identical output twice.
- D5: `carried-deferred` routing and its precedence against `recheck`, `carried-unchanged`, `carried-not-run` and the `full` / no-stored-version
  shortcut; the status passes `run-schema.mjs` and is graded.
- D6: record bucket counts, the Mode header suffix in both its delta and its full form, the Coverage `Deferred` column (`—` on an old record),
  and the board's *Changed* cell on a new and an old record.
- D6a ledger write: a deferred file keeps its old entry (not pruned); an unread-and-not-read `unread` file gets `listed`; a not-read `changed` or
  `stale` file gets nothing and keeps its old `read` entry; `dispatched` counts all five dispatched buckets; on a `full` run a not-read file
  keeps its valid `read` entry; a 13,000-line `changed` file read 6,000 lines gets `listed`; `lastFull` moves on a `full` run that deferred
  nothing and stays put on one that deferred.
- D3 passes, files of 2,000 lines each: `changed` + `dependents` totalling 40,000 with 10,000 `unread` waiting → pass 1 stops
  at 30,000, pass 2 takes 6,000 of `unread`, pass 3 takes nothing more; with only 2,000 `unread`, pass 3 hands the unused 4,000 back to the pending
  `dependents`.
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
