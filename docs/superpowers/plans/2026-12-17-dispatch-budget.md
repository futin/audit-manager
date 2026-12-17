# Dispatch Budget Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Size `/audit deep` ledger shards by lines, cap each dimension at 36,000 lines a run, split today's `changed` bucket into `changed` /
`unread` / `stale`, and report what did not fit as `deferred`.

**Architecture:** A new pure module `skills/audit/budget.mjs` owns the constants, the per-file cost, the four-pass picker and line-based shard
packing. `scope.mjs` sorts files into the seven buckets (D2) and hands buckets 1–4 plus the sample pool to the picker. `record.mjs` / `runjson.mjs`
write the ledger and record from the new lists, `reconcile.mjs` gains the `carried-deferred` route and status, and the report, board and prose
docs follow.

**Tech Stack:** zero-dependency Node ESM (`node --test`) under `skills/`; TypeScript + Jest for `shared/`, `client/`, `server/`.

**Spec:** `docs/superpowers/specs/2026-12-17-dispatch-budget-design.md` (sections D1–D8 cited below). Read it with this plan.

**Plan conventions (override the superpowers template):** this plan states behaviour, signatures, exact values and exact test cases, never literal
code — write the bodies yourself, and disagree with the plan where the code shows it is wrong (say so in the commit body). Size budget is soft:
~400 lines; never drop a rule to meet it.

## Global Constraints

- `skills/` is zero-dependency Node ESM; nothing under `skills/` imports app packages. CLIs keep their `isMain` guard.
- `SHARD_TARGET_LINES = 6000`, `MAX_SHARDS = 6`, ceiling `MAX_SHARDS × SHARD_TARGET_LINES = 36000`, `SAMPLE_FRACTION = 0.15` (now in lines),
  `BACKFILL_RESERVE_LINES = 6000` (so pass 1 stops at 30,000 while backfill waits). `SHARD_TARGET_BYTES` is removed.
- File cost = `min(lines, SHARD_TARGET_LINES)`; a grep dimension's (`db`, `runtime`, `security`) non-hit file costs 0 and is never deferred.
- Dispatch tags: `[changed]`, `[dependents]`, `[backfill]` (both `unread` and `stale`), `[sample]`, in that order.
- Exact copy (spec D5/D6): verification `not re-checked — over this run's read budget`; Mode suffix `; <n> deferred to a later run (read budget)`;
  board tooltip `Files read in this run because they changed, were never read, or were read under an older rubric`; full cell `<dispatched> of <inScope>`.
- Coverage table header (spec D6), exactly: `| Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped | Deferred | Dispatched | Read | Listed | Changed, not read | Never covered | Oldest coverage | Read share |`.
- Old run records (no `unread`/`stale`/`deferred`): readers treat the fields as absent (`—`, or the old meaning), never as 0.
- Prose wraps at 160 columns; commit bodies at 72. Lasting docs cite `docs/subsystems/` or `docs/*.md`, never `docs/superpowers/`.
- Run only the suites a task touches (`node --test <file>`, `pnpm jest <path>`); never the whole `pnpm test` locally — CI runs it.

## Review Focus

1. **A ledger from the old skill copy** (every entry an older `tpl` at the current `v`, the #223 case): expect `stale` with `[backfill]` tags and a
   dispatch inside the ceiling, not `changed` everything — Task 2 pins it.
2. **A grep dimension whose non-hits all carry `listed`**: expect them `skipped`/`sample`, never `unread`, so the reserve does not switch on forever
   — Task 2 pins it.
3. **Packing fragmentation** (seven 3,500-line files): expect six shards and the last-picked file deferred, never a seventh shard or a dropped file
   — Task 1 pins it.
4. **A prior finding whose only cited file was deferred on a `full` run**: expect `carried-deferred`, graded, not an `auditor` route that later
   writes it `resolved` — Task 4 pins it.
5. **An old run record rendered after the change**: report Coverage shows `—` in Unread/Stale/Deferred and the board's Changed cell shows
   `changed` alone — Tasks 5 and 6 pin it.

---

### Task 1: `budget.mjs` — cost, four-pass picker, line-based shards

**Files:**
- Create: `skills/audit/budget.mjs`
- Create: `skills/audit/test/budget.test.mjs`
- Modify: `skills/audit/scope.mjs:18-20` (constants move out; `scope.mjs` re-exports `SAMPLE_FRACTION`, `MAX_SHARDS`, `buildShards` so existing
  importers keep working), `skills/audit/scope.mjs:53-75` (old byte `buildShards` deleted)
- Modify: `skills/audit/test/scope.test.mjs:323` (the byte `buildShards` test moves to `budget.test.mjs`, rewritten for lines)

**Interfaces:**
- Produces: `SHARD_TARGET_LINES`, `MAX_SHARDS`, `CEILING_LINES` (36000), `SAMPLE_FRACTION`, `BACKFILL_RESERVE_LINES` (exported numbers).
- Produces: `fileCost(rel, { lines, grep, hits }) → number` — `min(lines[rel] ?? 0, 6000)`, 0 for a grep non-hit.
- Produces: `pickReadSet({ changed, dependents, unread, stale, samplePool, lines, grep, hits })
  → { changed, dependents, unread, stale, sample, deferred, skipped, shards }`.
  Inputs `changed`/`dependents`/`unread`/`stale` are arrays already in D3 order (oldest date first, no date first, then path — the caller orders
  them); `samplePool` is already in `sampleOrder`. Outputs: the four bucket lists hold only the *picked* files plus any grep non-hits (bucket kept),
  `sample` the sampled files, `deferred` the pending files of buckets 1–4, `skipped` the pool minus `sample`; every list sorted by path;
  `shards` from `buildShards`.
- Produces: `buildShards({ files, lines, grep, hits }) → string[][]` — packing per spec D4; returns `[]` for no files.

Picker behaviour (spec D3, D4) — the algorithm the tests below pin:
- Grep non-hits in buckets 1–4 are taken out first: never priced, never deferred, always in the read set and in shard 1. Non-hits in
  `samplePool` stay in the pool: pass 4 samples or skips them like any pool file (their lines count toward the fraction, their cost is 0).
- Pass 1 takes `changed` then `dependents` in order while the running total + cost ≤ limit, limit = 30,000 if `unread` or `stale` is non-empty, else
  36,000. The first file that does not fit ends the pass; it and everything after it in pass 1 are *pending*.
- Pass 2 takes `unread` then `stale` up to 36,000, same stop rule (its leftovers are pending too).
- Pass 3 takes pass 1's pending files, in order, up to 36,000, same stop rule.
- Pass 4 walks `samplePool` adding files until the sampled lines reach `SAMPLE_FRACTION` × the pool's total lines (the crossing file included, as
  today), stopping early at the first file that would pass 36,000. Sample lines are counted with `lines`, not cost.
- Fragmentation: if `buildShards` needs more than 6 shards for the picked set, give back the last-picked file (reverse pick order: pass 4 first, then
  pass 3, 2, 1) to `deferred` (a sample file goes to `skipped` instead) and retry, until it fits.
- `buildShards`: path-sorted, contiguous, each shard ≤ 6,000 by cost unless it holds one file over 6,000 (alone); grep non-hits appended to shard 1
  (shard 1 exists even if only non-hits). Deterministic.

- [ ] **Step 1: Write the failing tests** in `skills/audit/test/budget.test.mjs` (`lines` maps built inline; files named `f01`…):
  - `fileCost`: 13,000-line file → 6000; 0-line → 0; missing from `lines` → 0; grep non-hit with 9,000 lines → 0; grep hit 9,000 → 6000.
  - "passes, 2,000-line files": `changed` 10 files + `dependents` 10 files (40,000), `unread` 5 files (10,000) → picked `changed` 10, `dependents` 5
    (30,000), `unread` 3 (36,000); `deferred` = the other 5 `dependents` + 2 `unread`.
  - "unused reserve returns": same `changed`/`dependents`, `unread` 1 file (2,000) → `unread` 1, then pass 3 takes 2 more `dependents` (total
    36,000); `deferred` = the last 3 `dependents`.
  - "no backfill → no reserve": 20 `changed` files of 2,000 and empty `unread`/`stale` → 18 picked (36,000), 2 deferred.
  - "strict order", no backfill (sizes chosen to pack into six shards): `changed` = five 6,000 + one 5,000 + one 1,000 → all seven taken
    (36,000). `changed` = five 6,000 + 5,000 + 2,000 + 500 → the 2,000 does not fit (37,000), so the 2,000 **and** the 500 are deferred (no
    skipping ahead).
  - "ceiling met exactly": six 6,000-line files → all six picked, none deferred.
  - "huge file": one 13,000-line `changed` file + one 1,000 → both picked; the 13,000 file sits alone in its shard; total cost 7,000.
  - "sample in lines": pool of 10 files × 100 lines, empty buckets → sample 2 (crossing file included); pool of one 5-line file → 1; empty pool →
    `sample` `[]`.
  - "sample over ceiling": buckets fill 35,900 and the first pool file has 200 lines → `sample` `[]`, that file in `skipped`, not `deferred`.
  - "fragmentation": seven `changed` files of 3,500 → 6 shards, the 7th-picked file in `deferred`.
  - "grep": `grep: true`, seven hit files of 6,000 lines plus 50 non-hit files of 1,000 → six hits picked (36,000), one hit deferred, all 50
    non-hits in shard 1 and none deferred. Add 20 non-hit files of 100 lines to `samplePool`: about 15% of their lines are sampled (into shard
    1), the rest land in `skipped`, not in the read set.
  - "D4 invariants, randomized": 200 seeded-random fixtures (sizes 0–15,000, bucket sizes 0–30; use a small LCG so it is deterministic) → every
    picked file in exactly one shard, ≤ 6 shards, no shard over 6,000 cost unless single-file, picked cost ≤ 36,000, `deferred` ∪ picked ∪
    `skipped` ∪ `sample` = all inputs with no overlap, and two calls return deep-equal output.
  - `buildShards([])` → `[]`.
- [ ] **Step 2: Run** `node --test skills/audit/test/budget.test.mjs` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `skills/audit/budget.mjs` with the exports above; remove the byte `buildShards` and `SHARD_TARGET_BYTES` from
  `scope.mjs` and re-export from `budget.mjs`. Delete the byte test at `scope.test.mjs:323` (its line-based replacement is above).
- [ ] **Step 4: Run** `node --test skills/audit/test/budget.test.mjs` — PASS. (`scope.test.mjs` may fail until Task 2; that is expected.)
- [ ] **Step 5: Commit** `feat(skill): line-budget picker and line-sized shards for /audit deep`.

### Task 2: `scope.mjs` — seven buckets (D2), full → unread, picker wiring

**Files:**
- Modify: `skills/audit/scope.mjs` `computeScope` (bucket loop ~`:290-335`, full branch `:290-294`), JSDoc of `sampleOrder` if its meaning shifts
- Test: `skills/audit/test/scope.test.mjs`

**Interfaces:**
- Consumes: `pickReadSet`, `buildShards` (Task 1).
- Produces: per deep dimension in `scope.json`: `mode, ledger, hits, changed, dependents, unread, stale, sample, skipped, deferred, shards,
  sampleOldest` (all lists sorted). Quick tier and `census unavailable` shapes unchanged except they gain no new keys. Readers of an old
  `scope.json` (resume) treat missing `unread`/`stale`/`deferred` as `[]`.

Behaviour:
- D2 first-match order per file: unsynced doc → `changed`; no entry or a `listed` entry → `unread` (except: grep dimension and the file is not a hit
  this run → treat the `listed` entry as `read`); `read` entry with other `v` → `changed`; same `v`, other `tpl` or shallower tier → `stale`; else
  valid → dependents / sample pool by edges, as today.
- Unknown baseline (`baselineOf` null): with edges → `dependents` (was `changed`), without → sample pool.
- Buckets 1–4 are ordered by the entry's `date` ascending (no entry first), then path, before `pickReadSet`; the pool by `sampleOrder`.
- `full` (any `fullReason`): every in-scope file → `unread` ordered by path alone (no ledger); `samplePool` empty; picker applies, so `deferred`
  may be non-empty. `mode`/`reason` unchanged.
- `sampleOldest` = oldest `date` among sampled files, as today.

- [ ] **Step 1: Write/update the failing tests** in `scope.test.mjs` (fixture repos via `helpers.mjs`):
  - Rename/rewrite "changed: new file, edited file, template changed, quick entry on a deep run" into one case per D2 row: new file → `unread`;
    edited file with a `read` entry → `changed`; template changed at same `v` → `stale`; quick `read` entry on a deep run → `stale`; `listed`
    entry at the current `v` → `unread`; `listed` entry whose import changed → `unread` (not `dependents`).
  - "grep non-hit `listed`": `security` with a `listed` non-hit at current `v`/`tpl` → `skipped` or `sample`, not `unread`; the same file made a
    hit (fixture with a matching grep pattern) → `unread`.
  - "unknown baseline": update the tests at `:213` and `:223` — the would-be dependent (unreachable commit / dirty run, and the name-paired test)
    now lands in `dependents`, not `changed`.
  - "#223 regression": ledger where every entry carries `tpl: "127df684"` at the current `v` → zero `changed`, all files `stale`, picked cost ≤
    36,000 (use 40 files of 1,000 lines → 36 picked, 4 `deferred`).
  - "full": `--full` on a repo with a valid ledger → every file `unread`, `deferred` holds the overflow (fixture over 36,000 lines), `shards` ≤ 6.
  - "no ledger → every dim full …" (`:78`): expectation changes from "all scope in changed" to "all scope in unread".
  - "buckets disjoint" (`:304`): extend to all seven lists; union = the dimension's scope.
  - "order inside a bucket", dimension `bugs` (not grep): `changed` = `c1.mjs`…`c5.mjs`, 6,000 lines each (pass 1 stops at 30,000; the names
    sort before `m.mjs` so the picked `m.mjs` and `z.mjs` share shard 6); `unread` = `a.mjs` (`listed` entry dated 2026-12-01),
    `m.mjs` (`listed` 2026-11-01), `z.mjs` (no entry), 3,000 lines each → `z.mjs` and `m.mjs` picked, `a.mjs` deferred (a path-only sort would
    defer `z.mjs`). Variant with 4,000 lines each → only `z.mjs` picked; `m.mjs` and `a.mjs` deferred.
  - "sample: bytes, not count" (`:277`) becomes "sample: lines, not count" (pool of one 300-line file and three 10-line files: fraction counted in lines).
- [ ] **Step 2: Run** `node --test skills/audit/test/scope.test.mjs` — expect the new cases to FAIL.
- [ ] **Step 3: Implement** in `computeScope` as above.
- [ ] **Step 4: Run** `node --test skills/audit/test/scope.test.mjs skills/audit/test/budget.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skill): split changed into changed, unread and stale; defer over the read budget`.

### Task 3: ledger write and run-record buckets (D6a, D6)

**Files:**
- Modify: `skills/audit/record.mjs:13` (`BUCKETS`), `:28-35` (`dimUniverse`), `:42-63` (`buildEntries`), `:71-92` (`applyRun`, `lastFull`),
  `:100-116` (stats), `:167` (`full` flag)
- Modify: `skills/audit/runjson.mjs:90-95` (buckets gain `unread`, `stale`, `deferred` counts)
- Test: `skills/audit/test/record.test.mjs`, `skills/audit/test/runjson.test.mjs`

**Interfaces:**
- Consumes: Task 2's `scope.json` shape. Every reader of `d.unread`/`d.stale`/`d.deferred` uses `?? []` (old scope.json on resume).
- Produces: `buckets.{unread, stale, deferred}` numbers in the run record; `stats.dispatched` = `changed + dependents + unread + stale + sample`
  lengths.

Behaviour (spec D6a):
- `dimUniverse` (deep): union of all seven lists. `BUCKETS` = changed, dependents, unread, stale, sample.
- `buildEntries`: read to `READ_THRESHOLD` → `read`. Dispatched, not read: `changed`/`stale` → nothing; `unread`/`dependents`/`sample` → `listed`;
  grep non-hit → `listed`; any file with `scope.lines[rel] > 12000` → `listed` whatever its bucket. Then, for a file in the `unread` bucket only (the
  full-run case spec D6a names): never write `listed` over a prior entry that `isValid` for `{ v, tpl, tier }` with `kind: "read"`. A not-read
  `dependents`/`sample` file still gets `listed` over its valid `read` entry, as the spec's bullet says. `buildEntries` needs the prior ledger
  for this: add an optional `ledger` parameter, and in `record.mjs` main move the `readLedger` call (`:166`) above the `buildEntries` call (`:163`).
- `deferred` files get nothing and are not pruned.
- `lastFull` moves only when every dimension is `reason: "requested"` (as today) **and** every ledger dimension's `deferred` is empty.
- `changedNotRead`, `neverCovered`, `oldestCoverage`, `readShare`: same formulas over the new universe.

- [ ] **Step 1: Write the failing tests** in `record.test.mjs`:
  - deferred file with an old `read` entry → entry unchanged after `applyRun` (not pruned); `neverCovered` unchanged.
  - `unread` file dispatched, 10% read → `listed`, dated this run.
  - `changed` file and `stale` file dispatched, not read → no new entry, old `read` entry kept.
  - `dependents` file holding a valid `read` entry, not read → `listed`, dated this run (the guard does not apply outside `unread`).
  - full run: 13,000-line `unread` file holding a valid `read` entry, not read → still `read` (the guard also wins over the huge-file rule).
  - full run: `unread` file holding a valid `read` entry, not read → still `read` (old entry kept).
  - 13,000-line `changed` file with spans covering lines 1–6000 → `listed`.
  - `stats.dispatched` with 2 changed, 1 dependents, 3 unread, 1 stale, 2 sample → 9.
  - `lastFull`: full run with all `deferred` empty → moves to the run date; full run with one `deferred` file → stays at its prior value.
  - grep non-hit dispatched → `listed` (unchanged).
- [ ] **Step 2:** in `runjson.test.mjs`: the record's `buckets` carry `unread: 3, stale: 1, deferred: 2` from a scope with those list lengths;
  `inScope` counts all seven lists.
- [ ] **Step 3: Run** `node --test skills/audit/test/record.test.mjs skills/audit/test/runjson.test.mjs` — FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run** the two files plus `skills/audit/test/merge-ledger.test.mjs skills/audit/test/seed-ledger.test.mjs` — PASS.
- [ ] **Step 6: Commit** `feat(skill): ledger and run record follow the read budget`.

### Task 4: `carried-deferred` route and status (D5)

**Files:**
- Modify: `skills/audit/reconcile.mjs:27` (`inBuckets` adds `unread`, `stale`), `:66-90` (new route)
- Modify: `skills/audit/run-schema.mjs:19-26` (`STATUS_CLASS` gains `"carried-deferred": { open: true, graded: true, priorOpen: true }`)
- Modify: `skills/audit/render-report.mjs:145-150` (`stillOpenStatus` returns `not re-checked — over this run's read budget` for it)
- Test: `skills/audit/test/reconcile.test.mjs`, `skills/audit/test/run-schema.test.mjs`, `skills/audit/test/grade.test.mjs`,
  `skills/audit/test/render-report.test.mjs`

**Interfaces:**
- Produces: route string `"carried-deferred"` in `priors-routed.json`; status `"carried-deferred"` in `findings.json` / run.json, with
  `verification: "not re-checked — over this run's read budget"` and no `reason`.

Behaviour: after `census`, `left-scope` and `carried-not-run`, and **before** the `full || missing v` shortcut: if no ran dimension with non-null
`shards` has a cited file in its dispatched buckets (and no ran dimension has `shards === null`), and some ran dimension has a cited file in
`deferred` → `carried-deferred` (dim = the first such dimension in reconcile's order). Otherwise as today.

- [ ] **Step 1: Write the failing tests:**
  - reconcile: cited file in `deferred` only → `carried-deferred`; same on a `full` run → `carried-deferred` (not `auditor`); one cited file
    deferred and another in `unread` → `auditor`; cited file `deferred` but finding's only dimension did not run → `carried-not-run`; cited file in
    `stale` → `auditor`; a `census`-keyed prior whose file is deferred → `census`; delta run, cited entry without `v`, file only in `deferred`
    → `carried-deferred` (the missing-`v` half of the shortcut, `reconcile.mjs:78`, comes after the new route too).
  - run-schema: a finding with status `carried-deferred` validates; `GRADED_STATUSES`, `OPEN_STATUSES`, `PRIOR_OPEN_STATUSES` contain it.
  - grade: an Important `carried-deferred` finding counts in its dimension's `I`.
  - render-report: it sits in *Still open* with status cell `not re-checked — over this run's read budget`.
- [ ] **Step 2: Run** those four files — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the four files plus `skills/audit/test/reconcile-land.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skill): carry prior findings on deferred files, graded`.

### Task 5: report Mode header and Coverage table (D6)

**Files:**
- Modify: `skills/audit/render-report.mjs:34-48` (`modeLine`), `:103-112` (`coverage`)
- Test: `skills/audit/test/render-report.test.mjs`

Behaviour: `deferred` total = sum of `buckets.deferred ?? 0` over `run.dims.run`. When > 0, append `; <n> deferred to a later run (read budget)` (n
with the existing `num` formatter) to the delta line and to every full form. Coverage header is the Global Constraints row; new cells use `num`
on `b.unread`, `b.stale`, `b.deferred`; `num` (`render-report.mjs:21`) already prints `—` for null/undefined.

- [ ] **Step 1: Write the failing tests:**
  - delta: two dims with `deferred` 60 and 36, `dispatched` 812, `inScope` 1,204, `sampleOldest` 2026-12-01 → exactly `- **Mode:** delta — 812
    files dispatched of 1,204 in scope; sample reached coverage dated 2026-12-01; 96 deferred to a later run (read budget)`.
  - full requested with `deferred` 96 → `- **Mode:** full (requested); 96 deferred to a later run (read budget)`; deferred 0 → unchanged
    `- **Mode:** full (requested)`.
  - Coverage header equals the Global Constraints row; a new record prints its Unread/Stale/Deferred counts; an old record (no such fields)
    prints `—` in those three cells.
- [ ] **Step 2: Run** `node --test skills/audit/test/render-report.test.mjs` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(skill): report deferred files in the Mode line and Coverage table`.

### Task 6: shared types and board (D6)

**Files:**
- Modify: `shared/types.ts:9` (`FindingStatus` + `'carried-deferred'`), `:31-45` (`Buckets` gains `unread?: number; stale?: number; deferred?: number`)
- Modify: `shared/derive.ts:4-10` (open map: `'carried-deferred': true`; update the `:29` comment)
- Modify: `client/src/lib/findings.ts:59-90` (`statusShort` → `carried`; `statusLong` → `still open · over this run's read budget` — my call, the
  spec fixes only the verification text; `tabOf` folds it into open as the other carried statuses)
- Modify: `client/src/views/Run/ReportCard.tsx:28` (tooltip), `:47-55` (`bucketCells`)
- Modify: `docs/design/mockups/00-mock-audit.md` (one row, tagged `dispatch-budget`: the Changed tooltip and the full-with-deferred cell
  override `Run.dc.html` and `RunFinding.dc.html:229`; the `carried-deferred` short/long status copy overrides the status maps at
  `Run.dc.html:326-327` and `RunFinding.dc.html:324-325`). Row-only, no board edit: `.claude/rules/design.md` has the audit file list every place
  a spec overrides a mock, and the file already holds such rows.
- Test: `test/client/run-view.test.tsx`, `test/client/findings.test.ts`, `test/server/derive.test.ts`

Behaviour: Changed cell = `changed + (unread ?? 0) + (stale ?? 0)` when `unread` or `stale` is defined, else `changed`. Full mode: `all` when
`deferred` is 0 or undefined, else `` `${dispatched} of ${inScope}` ``. Tooltip text from Global Constraints. Run modal estimate untouched.

- [ ] **Step 1: Write the failing tests:**
  - run-view: delta record `changed 4, unread 10, stale 3` → Changed cell `17`; old record `changed 4` (no unread/stale) → `4`; full record with
    `deferred 48, dispatched 120, inScope 168` → `120 of 168`; full with `deferred 0` → `all`; Changed header tooltip equals the new text.
  - findings: `tabOf` folds `carried-deferred` into open; `statusShort` → `carried`; `statusLong` → `still open · over this run's read budget`.
  - derive: a `carried-deferred` finding counts as open by severity.
- [ ] **Step 2: Run** `pnpm jest test/client/run-view.test.tsx test/client/findings.test.ts test/server/derive.test.ts` — FAIL.
- [ ] **Step 3: Implement**; run `pnpm typecheck` — no new errors.
- [ ] **Step 4: Run** the three Jest files — PASS.
- [ ] **Step 5: Commit** `feat(board): count backfill in the Changed cell and show deferred full runs`.

### Task 7: prose — SKILL.md, auditor.md, subsystem docs (D5–D7)

**Files:**
- Modify: `skills/audit/SKILL.md` §2 (*Scope — the four buckets* → seven, D2 table, D3 passes and ceiling), §3 *Deep tier, from the ledger*
  (`:444-458`: tag list, `[backfill]` sentence, deferred count `<D>`), the "500 KB … first calibration" paragraph (points to `SHARD_TARGET_LINES`
  for ledger shards; directory shards keep ~500 KB), §3b route table (`:517-524`, new `carried-deferred` row), §4 outcome list (`:591-598`), the
  `findings.json` `status` row (`:693`) and `verification` row (`:691`), the `full` description (repeated `full` re-reads the same first files)
- Modify: `skills/audit/SKILL.md` places that list statuses: the no-skeptic list (`:669`), the graded "Counted" list (`:735`), the Still open
  Status cell texts (`:881-882`, add `not re-checked — over this run's read budget` (carried-deferred))
- Modify: `skills/improve-round/SKILL.md:139` (the graded `open` list gains `carried-deferred`); the route comment `skills/audit/reconcile.mjs:2-11`
  (gains a `carried-deferred` line — or do it in Task 4)
- Modify: `agents/auditor.md:23` (rule 6: `[changed]`, `[dependents]`, `[backfill]`, `[sample]`)
- Modify: `docs/subsystems/run-json.md` (`status` row `:155`, the `C`/`I`/`M` graded list `:60`, *Report placement* `:162`, `buckets` rows: `changed`
  narrowed with old records keeping the old meaning; `unread`, `stale`, `deferred` added)
- Modify: `docs/subsystems/coverage-json.md` (`kind` row, `lastFull` row, *Validity* section per D2/D6a)
- Test: `skills/audit/test/auditor-agent.test.mjs:30` (tag order with `[backfill]`), `skills/audit/test/skill-doc.test.mjs` (any pinned strings)

Behaviour: the verbatim dispatch paragraph keeps its closing sentence word for word (`When your reading budget runs out first, stop there: files
you did not reach are picked up by a later run.`), gains one `[backfill]` sentence (read it whole like `[changed]`, after `[changed]` and
`[dependents]`), and a sentence with `<D>` = the dimension's `deferred` count saying those files are deferred to a later run and not on the list.

- [ ] **Step 1:** update `auditor-agent.test.mjs` to pin the four tags in order; add to `skill-doc.test.mjs` (follow its existing pattern) that
  SKILL.md contains `[backfill]`, `carried-deferred` and `not re-checked — over this run's read budget`. Run both — FAIL.
- [ ] **Step 2:** edit the prose. Run both tests — PASS.
- [ ] **Step 3:** `grep -rn "four buckets\|SHARD_TARGET_BYTES\|500 KB" skills agents docs/subsystems docs/workflows README.md` — every remaining
  hit is the directory-shard rule or intentionally historical. Then `grep -rn "carried-unchanged" skills agents docs/subsystems shared client/src`
  — every place that lists statuses also names `carried-deferred`, or says why not.
- [ ] **Step 4: Commit** `docs(skill): seven buckets, backfill tag and carried-deferred`.

### Task 8: verification

- [ ] **Step 1:** `node --test skills/audit/test/*.test.mjs` and `pnpm jest test/client test/server/derive.test.ts` — all PASS (scoped suites,
  not the whole `pnpm test`).
- [ ] **Step 2:** dry run on this repo: `node skills/audit/scope.mjs . --state <scratch dir> --tier deep --dims <all eight, comma-separated>` (with
  no `census.json` in `--state` it runs the census itself, `scope.mjs:381-385`) against
  the live `audits/coverage.json`; confirm every dimension's picked cost ≤ 36,000, no shard over 6,000 cost unless single-file, and the old-`tpl`
  files land in `stale`. Record the per-dimension counts in the PR's `## Verification`.
- [ ] **Step 3:** note for the PR: the spec's Acceptance (peakContext < 150k, deferred picked first next run) needs a real deep run after merge
  with the plugin synced — list it as unverified.
