# Parallel runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **This plan specifies behaviour, signatures and exact test cases — never literal code.** It overrides the writing-plans template's code blocks: write
> the bodies yourself from the signature, the spec section cited and the listed test cases. If a case here looks wrong against the code or the spec,
> say so and follow the spec. Size notes in this plan are soft.

**Goal:** Let `/improve` loops and Measures on disjoint dimensions run on one repo at once, and make every audits PR that lands second reconcile its
ledger, report name and state onto the moved default branch, so readers keep a stored state block.

**Architecture:** A dimension-aware `isRepoBusy` (claims per live run). A new zero-dependency `skills/audit/reconcile-land.mjs` (library + CLI) that
merges ledgers with `mergeLedgers`, moves the landing run's clashing report, refolds the state with `asOf`, and re-renders. The `/improve` driver runs it
before every audits-PR merge and after it (repair), and spends one resolve session on a conflicted fix PR. `merge-ledger.mjs` reuses it for the
two-machine case. Readers trust any stored block whose basis equals the set present.

**Tech Stack:** Node ESM built-ins only under `skills/` (`node:test`); Nest + Jest for the one server change.

**Spec:** `docs/superpowers/specs/2026-12-09-parallel-runs-design.md` (read it whole first; section numbers below are its own).

## Global Constraints

- Everything under `skills/` is zero-dependency Node ESM (built-ins only); nothing under `skills/` imports app dependencies.
- Every CLI guards its main with `isMain(import.meta.url)` from `skills/audit/cli.mjs` and parses flags with that file's strict `parseCli`
  (`merge-ledger.mjs` keeps its positional `<repo>` shape).
- Authored prose (comments, docs) wraps at 160 columns; commit bodies at 72. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- `skills/audit/references/dimensions.md` does not change. No mock, no board copy, no client change (spec §6).
- Refusal copy, exactly: `<what> is running on this repo: one run per dimension (<shared>)` (one holder) and
  `<what>, <what> are running on this repo: one run per dimension (<shared>)` (several); `<shared>` in `DIMENSIONS` order joined by `, `.
- Failure reasons, exactly as spec §4.6 (ten templates); reconcile's own stderr line follows `reconcile refused: ` in the first two.
- Reconcile CLI: `node reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default <ref> --landing <ref>`; stdout `record <final audits/
  path>`; exit 0 ok, 1 refusal (one stderr line, nothing written), 2 usage. Stages, never commits.
- `merge-ledger.mjs` lines, exactly: `commit the merge, then run merge-ledger.mjs again to rebuild the state`;
  `merge-ledger.mjs: run it in a merge stopped on conflicts or on a merge commit` (exit 2);
  `audits/coverage.json: scope differs (<a> vs <b>) — resolve it by hand` and `duplicate run id <id> — resolve it by hand` (exit 1).
- `state.asOf` is a 40-hex-character string, written only on a reconciled block. Basis order in a reconciled block: other ids in run-id order, own id last.
- Re-reconcile cap: 5 passes per PR.
- Run `pnpm test` before claiming any task done that touches more than its own test file.

## Review Focus

1. **A rename is lost on resume.** A driver killed after reconcile moved the report, resumed, must read the score and push `loop.rounds[]` with the
   moved name (`loop.step.run`), not the session's `round-<n>.json` `run`, which no longer exists on the audits branch. Test in Task 8.
2. **A reconciled record that is not the newest by run id** must still be the state (reader rule), and the board's basis span must not show its own id
   as the newest. Tests in Tasks 1 and 6.
3. **A clean textual merge of `coverage.json`** (no conflict) must still be replaced by `mergeLedgers` — in `reconcile-land.mjs` (Task 4), the driver's
   use of it (Task 8) and `merge-ledger.mjs`'s stopped-merge state (Task 5).
4. **Same-second duplicate run id** across two files must refuse, never silently drop a record (`distinctRecords` keeps one). Tests in Tasks 3 and 5.
5. **The audits-only checks after a merge of the default branch**: three-dot diff, so the default branch's own fix files do not trip the check. Test in
   Task 8.

---

### Task 1: Reader rule, `foldState` and `asOf` validation (`state.mjs`)

**Files:**
- Modify: `skills/audit/state.mjs` (`stateOf` :138-149, `validateState` :163-201)
- Test: `skills/audit/test/state.test.mjs`

**Interfaces:**
- Produces: `foldState(records: Array<{file, run}>) -> State|null` — the full fold `stateOf` falls back to: `distinctRecords`, then `applyRun(state,
  regradeRun(run).run)` over every record in run-id order, from `null`; no `changedSince` nulling (callers decide). `stateOf` keeps its signature.
- Produces: `validateState` accepts an optional `state.asOf`.

- [ ] **Step 1: Write the failing tests** (names and assertions):
  - `stateOf: a stored block whose basis equals the set present is used even when its record is not the newest by run id` — records r1, r2, r3 where r2's
    block has basis `[r1, r3, r2]` and r3's block has basis `[r1, r3]`: returns r2's block by identity (`assert.equal(result, r2.run.state)`).
  - `stateOf: two qualifying blocks → the newer record's` — r2 and r3 both carry a basis equal to `{r1,r2,r3}`: returns r3's.
  - `stateOf: no qualifying block → refold, changedSince null except the newest record's dimensions` — the existing refold case still passes unchanged.
  - `foldState equals stateOf's refold for the same records` (deep-equal on `overall` and every dim's `score`/`runId`).
  - `validateState: asOf` — 40 lowercase hex passes; `"abc"`, 41 hex chars, a number and `null` each give exactly `state.asOf must be a 40-character
    commit sha`; absent passes.
  - `validateState: a reconciled basis (others in run-id order, own id last) passes the unchanged basis rules`.
- [ ] **Step 2: Run** `node --test skills/audit/test/state.test.mjs` — the new cases FAIL.
- [ ] **Step 3: Implement.** `stateOf`: among `distinctRecords`, pick the newest record whose `state.basis` has the same length as the set present and
  contains every present id; else refold via `foldState` and null `changedSince` for every measured dim whose `runId` is not the newest record's (today's
  rule). `stateAfter` unchanged. Update the JSDoc and the `stateOf` doc comment to the new rule.
- [ ] **Step 4: Run** the state tests and `node --test skills/audit/test/*.test.mjs` — PASS (runjson and reads tests still green).
- [ ] **Step 5: Commit** `feat(skill): state reader trusts any block whose basis is complete`.

### Task 2: Dimension claims in the guard, preflights and trace

**Files:**
- Modify: `skills/audit/launch-record.mjs` (`isRepoBusy` :240-258, near `launchWhat` :222)
- Modify: `skills/improve/preflight.mjs` (`preflight` :47, `preflightMeasure` :77)
- Modify: `skills/audit/trace.mjs` (`start`, the `isRepoBusy` line)
- Test: `skills/audit/test/launch-record.test.mjs`, `skills/improve/test/preflight.test.mjs`, `skills/audit/test/trace.test.mjs`,
  `skills/improve/test/loop.test.mjs`, `test/server/launches.e2e.test.ts`

**Interfaces:**
- Produces: `claimOf(launch: object|null, loop: object|null) -> string[]` — spec §8 "Reading a claim": an improve launch → `[launch.dim]`, else
  `[loop.dimension]`; any other launch → `launch.dims`, else `loop.dims`; an unpaired loop → `[loop.dimension]` when it is a non-empty string, else
  `loop.dims`; `null`/absent everywhere → every dimension (`DIMENSIONS` copy). Result in `DIMENSIONS` order.
- Produces: `isRepoBusy(home, repo, now, { exceptLaunchId, dims })` — without `dims` (or empty): today's scan and return shapes, plus `holders`. With
  `dims`: only live runs whose claim intersects `dims` count. Not busy → exactly `{ busy: false }`. Busy → `{ busy: true, what, launchId?, loopId?,
  holders }`, `what`/`launchId`/`loopId` from the first holder, `holders: [{ what, dims, launchId?, loopId? }]` in scan order (launch records, then
  unpaired loops). The scan no longer returns at the first live record: it collects every holder.
- Produces: `oneRunPerDimension(busy, dims: string[]) -> string` — the refusal copy (Global Constraints); `<shared>` = requested dims any holder claims.

- [ ] **Step 1: Write the failing tests.**
  - launch-record: disjoint passes (`docs` loop live, `dims: ["tests"]` → `{ busy: false }` exactly); overlap refuses; a board improve launch with
    `dim: "docs"` and no loop yet claims `["docs"]`; a typed loop (`dimension: "tests"`, no record) claims `["tests"]`; a Measure loop with `dims:
    ["docs","tests"]` claims both; a launch with `dims: null` claims all; `holders` lists two overlapping live runs and `what` is the first; without
    `dims` the busy object keeps `what`/`launchId`/`loopId` top-level and gains `holders`; existing whole-object assertions updated to include `holders`.
  - preflight: `docs` loop live, `/improve tests` passes the guard; `/improve docs` refuses with `docs is running on this repo: one run per dimension
    (docs)`; two holders (two typed loops, no launch records, ids chosen so the `docs` loop sorts first: a `docs` loop and a Measure loop with `dims:
    ["tests","security"]`) against a whole-repo Measure → `docs, An audit of 2 dimensions are running on this repo: one run per dimension (tests, docs,
    security)` (`<shared>` follows `DIMENSIONS`: architecture, fe-be, db, runtime, tests, docs, bugs, security);
    a whole-repo Measure beside a `docs` loop → `docs is running on this repo: one run per dimension (docs)`.
  - existing assertions that change, each rewritten knowingly: `preflight.test.mjs:74-77` (a live `tests` loop no longer refuses `/improve docs`:
    rename it to the overlap case, `/improve tests` → `tests is running on this repo: one run per dimension (tests)`, and add the disjoint pass);
    `preflight.test.mjs:101` and `:151` and `loop.test.mjs:1381` (a dimensionless run claims all → `An audit of the whole repo is running on this
    repo: one run per dimension (<the requested dims>)`); `loop.test.mjs:1738` (regex becomes `/is running on this repo: one run per dimension/`).
  - board gate (spec §7): `launches.e2e.test.ts` beside `:109` — two typed loops live on different dimensions → 409 `run-live`, message names the first
    loop's `what` with today's `one run at a time` copy (the board keeps the repo-wide guard).
  - trace: `start --dims tests` beside a live `docs` loop writes a launch record (prints its id, no warning); `start` (no dims) beside it keeps today's
    warning `a board run is live on this repo; this audit is not shown on the board` and writes no record.
- [ ] **Step 2: Run** the three test files — new cases FAIL.
- [ ] **Step 3: Implement** `claimOf`, `oneRunPerDimension` and the `isRepoBusy` change; the preflights pass `[dim]` / `dims ?? DIMENSIONS` and use
  `oneRunPerDimension`; trace passes `v.dims ? list(v.dims) : DIMENSIONS`. The board callers (`server/src/launches/launches.service.ts`, the live view)
  stay without `dims`.
- [ ] **Step 4: Run** `pnpm test` — PASS (server Jest included: its busy-object assertions may need `holders`).
- [ ] **Step 5: Commit** `feat(improve): one run per dimension instead of one per repo`.

### Task 3: `reconcile-land.mjs` — ledger, report name, duplicate run id

**Files:**
- Create: `skills/audit/reconcile-land.mjs`
- Test: Create `skills/audit/test/reconcile-land.test.mjs` (fixture repos via `makeTmpRepo({ git: true })` in `skills/audit/test/helpers.mjs`)

**Interfaces:**
- Consumes: `mergeLedgers` (`merge-ledger.mjs`), `contentVersions`/`serializeLedger` (`ledger.mjs`), `parseReportName`/`formatReportName`
  (`report-name.mjs`), `writeAuditsFile`/`assertWritable` (`audits-write.mjs`), `gitSafe` (`git.mjs`).
- Produces (all exported; `repo` absolute):
  - `readLedgerAt(repo, ref) -> object|null` — `audits/coverage.json` at a git ref; `null` when the ref has no ledger (a first Measure's base); throws a
    `Refusal` `audits/coverage.json at <ref> is not valid JSON` otherwise. `mergeSides` with one side `null` returns the other side as is; both `null` →
    no ledger is written. `merge-ledger.mjs` catches this refusal and keeps printing its own line `audits/coverage.json: a side is not valid JSON —
    resolve it by hand` (`merge-ledger.test.mjs:126` stays green).
  - `mergeSides(repo, defaultLedger, landingLedger) -> object` — throws `scope differs (<a> vs <b>)` when `scope` differs; else `mergeLedgers(default,
    landing, contentVersions(repo, rels, { git: true }))` over the union of entry keys.
  - `freeReportName(repo, recordRel, runId, defaultRef) -> string` — "taken" is judged on `defaultRef`, never on the checked-out tree (where the
    landing record always sits after a merge): the name is taken when `defaultRef` holds a `.json` of that name with another `runId`, or a `.md` of that
    name without a `.json` of `runId` (spec §4.2 step 2). Free → `recordRel` unchanged. Taken → the next `<date>-audit-N` free on both `defaultRef` and the
    checked-out tree (both `.md` and `.json`, both spellings, lstat as `merge-ledger.mjs` does today — move that helper here and import it back there).
    No `ownFile` parameter: the repair (Task 9) needs none, since its landing file at the tip holds its own run id.
    **Same name, same run id** (a same-second run from the same commit, `ledger.mjs:107-110`): `defaultRef:<recordRel>` carries the landing run id but
    differs from `landingRef:<recordRel>` outside `state` → `Refusal` `duplicate run id <id>` (never an overwrite); identical outside `state` (the
    repair) → not taken. Test: same name, same id, different dimension measured → exit 1, nothing written.
  - `duplicateRunId(repo, runId, recordRel) -> string|null` — `runId` when an `audits/*.json` record on the checked-out tree other than `recordRel`
    carries it. The two-machine caller (Task 5) runs it for every record the two sides added (`git diff --name-only --diff-filter=A <base>..<side>`),
    after report moves.
  - `class Refusal extends Error` — a refusal (exit 1) as opposed to a bug.

- [ ] **Step 1: Write the failing tests** (two runs branched from one base, `docs` on one branch and `tests` on the other, both committing
  `audits/2026-12-09-audit.{md,json}` and a `coverage.json` touching disjoint entries):
  - `mergeSides: equals mergeLedgers of both sides with the default side first` (deep-equal).
  - `mergeSides: differing scope throws a Refusal "scope differs (. vs src)"`.
  - `freeReportName`: the landing name held on `defaultRef` by another run id → `2026-12-09-audit-2`; **no clash** (fixture: the default side's run
    wrote `2026-12-08-audit.json`, the landing run `2026-12-09-audit.json`; after `git merge`, the landing file is on the tree) → unchanged; the landing
    file at `defaultRef` with the landing run id (the repair case) → unchanged; a legacy `2026-12-09-2-audit.json` holds number 2 → `-audit-3`.
  - `duplicateRunId: same runId in another file → that id; same file → null`.
- [ ] **Step 2: Run** `node --test skills/audit/test/reconcile-land.test.mjs` — FAIL (module missing).
- [ ] **Step 3: Implement** the functions; header comment states the module's job and cites spec §4.2 by the lasting doc `docs/subsystems/run-json.md`
  (not `docs/superpowers/`). Refactor `merge-ledger.mjs` to import the moved name helper; its existing tests must stay green.
- [ ] **Step 4: Run** `node --test skills/audit/test/reconcile-land.test.mjs skills/audit/test/merge-ledger.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skill): reconcile-land ledger merge and report rename`.

### Task 4: `reconcile-land.mjs` — state rebuild, re-render and CLI

**Files:**
- Modify: `skills/audit/reconcile-land.mjs`
- Test: `skills/audit/test/reconcile-land.test.mjs`

**Interfaces:**
- Consumes: Task 1 `foldState`, `validateState`; `validateRun` (`run-schema.mjs`); `changedSinceOf` (`runjson.mjs`); `runCensus` (`census.mjs`,
  `trusted: false`); `renderReport(run)` (`render-report.mjs:162`).
- Produces:
  - `rebuildState(repo, record, asOf, { census = runCensus } = {}) -> State` — `foldState` of every valid record in `audits/` (the landing record as it
    now stands included); `basis` = the other ids in run-id order, then `record.runId`; `asOf` set; for every measured dim, `changedSince =
    changedSinceOf(repo, entry.commit, asOf, scope[dim].files)` where `scope` is `census(repo).scope`; if `census` throws, every `changedSince` is null
    except the landing record's own measured dims (0). `census` is injectable for the throw test.
  - `reconcileLand({ repo, recordRel, defaultRef, landingRef }) -> { record: string }` — steps 1-4 of spec §4.2 on the checked-out tree,
    `git add` of every file written; throws `Refusal` for scope, duplicate run id, an invalid record (`validateRun`/`validateState` errors joined by
    `; `). Writes nothing before every check has passed. **Conflicted `audits/` paths** (an unmerged merge): every check reads them from `defaultRef`
    in memory (never the conflict-marked tree file); only after every check passed does each unmerged path under `audits/` other than
    `coverage.json` get the default side's content (`git show <defaultRef>:<path>`) written and staged — a record the
    default branch holds is never edited or removed; the landing record is read from `landingRef:<recordRel>`, never from the tree. When the report
    moves, the old name keeps (or gets back) the default side's files; nothing is deleted. A record that fails to parse on the tree is a `Refusal`
    naming it, never skipped.
  - CLI `main(argv) -> exit code` per Global Constraints; usage line `usage: reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default
    <ref> --landing <ref>`.
- [ ] **Step 1: Write the failing tests** (both landing orders: `docs` lands first then `tests` reconciles, and the reverse):
  - the rebuilt block deep-equals `foldState` of the merged records on `overall` and dims, `basis` ends in the landing id, `asOf` = `git rev-parse
    <defaultRef>` (40 hex);
  - `stateOf` of the resulting `audits/` returns the stored block by identity whichever record is newest by run id;
  - `changedSince` non-null for every measured dimension (fixture has commits and census scope for both dims); with an injected throwing `census`,
    non-own dims are null, own dims 0, the block is still written;
  - same-dimension overlap (two machines, both measured `docs`): the higher run id's `docs` entry wins in `state.dims.docs`;
  - the landing `.md` is re-rendered and moved with the `.json`, `reportPath` follows; the default side's files are byte-identical before and after;
  - CLI: stdout exactly `record audits/2026-12-09-audit-2.json`, exit 0, `git diff --cached --name-only` lists the written files and `git log` gains no
    commit; scope mismatch → exit 1, one stderr line `scope differs (. vs src)`, `git status --porcelain` unchanged; duplicate run id → exit 1 `duplicate
    run id <id>`; a landing record that fails `validateRun` → exit 1, one stderr line starting with the record path, nothing written; missing
    `--landing` → exit 2 with the usage line;
  - a clean textual merge of `coverage.json` (the branches edit different entries, `git merge` succeeds) is still replaced: the written ledger
    deep-equals `mergeSides` of both sides and differs from the textual result (fixture makes `lastFull` or `runs` differ);
  - add/add clash on `audits/2026-12-09-audit.{md,json}` in a stopped merge: after reconcile, `audits/2026-12-09-audit.*` equal the default side's
    bytes, the landing run sits at `-audit-2`, nothing is unmerged in `audits/`; the same stopped merge with a scope mismatch → exit 1 and `git status
    --porcelain` byte-identical before and after;
  - repair layout (spec §4.2 "The last window"): tree checked out at a tip that carries the landing `docs` record and a later `tests` record with its
    ledger entries, `--default` the tip, `--landing` the older `docs` PR head → the `tests` entries are kept, the name is unchanged, the basis lists
    every record, `asOf` is the tip.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Order inside `reconcileLand`: read both ledgers, `mergeSides`, duplicate check, `freeReportName`, read the record from
  `landingRef` (conflicted paths read from `defaultRef`), compute the state (on the record with its final `reportPath`), validate; then write: restore
  conflicted `audits/` paths to the default side, ledger, record, rendered `.md` (the old name keeps the default side's files, never removed),
  `git add`. Re-render only when the record or name changed.
- [ ] **Step 4: Run** the file, then `node --test skills/audit/test/*.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skill): reconcile-land rebuilds the state with asOf`.

### Task 5: `merge-ledger.mjs` — two entry states and state rebuild

**Files:**
- Modify: `skills/audit/merge-ledger.mjs` (header comment :1-7, `main` :55-160)
- Test: `skills/audit/test/merge-ledger.test.mjs`

**Interfaces:**
- Consumes: Task 3 `readLedgerAt`, `mergeSides`, `duplicateRunId`, `Refusal`; Task 4 `rebuildState`; `renderReport` (`render-report.mjs:162`).
  The duplicate check runs in both entry states before anything is written: on the planned names, with records read from stages `:2:` / `:3:` in a
  stopped merge (as `merge-ledger.mjs:68` reads the ledger) or from `HEAD^1` / `HEAD^2` on a merge commit, over every record either side added since
  the merge base; theirs' report moves only after it passes.
- Produces: CLI shape unchanged (`merge-ledger.mjs <repo>`); entry state detected as: `MERGE_HEAD` exists → stopped merge; `HEAD^2` exists and nothing
  unmerged → merge commit; else exit 2.

- [ ] **Step 1: Write the failing tests.**
  - existing cases stay green (they run in a stopped merge with a conflicted `coverage.json`);
  - stopped merge where `coverage.json` merged textually but reports conflict: the ledger is still rebuilt from `HEAD` / `MERGE_HEAD`, staged, and stdout
    ends with `commit the merge, then run merge-ledger.mjs again to rebuild the state`; no record's `state` changed;
  - merge commit: ledgers from `HEAD^1` / `HEAD^2`; the newest record by run id gets a rebuilt block with `asOf` = `git rev-parse HEAD` and its basis
    ending in its own id; result staged, no new commit;
  - outside a merge (clean `main`): exit 2, stderr `merge-ledger.mjs: run it in a merge stopped on conflicts or on a merge commit`; this changes today's
    silent exit 0 — update the old test knowingly;
  - scope mismatch: exit 1 `audits/coverage.json: scope differs (. vs src) — resolve it by hand`; duplicate run id: exit 1 `duplicate run id <id> —
    resolve it by hand`; nothing written in either.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; the report move of *theirs* in a stopped merge keeps today's rule (spec §4.2, two machines).
- [ ] **Step 4: Run** `node --test skills/audit/test/merge-ledger.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(skill): merge-ledger rebuilds the state on a merge commit`.

### Task 6: Board basis span by run id

**Files:**
- Modify: `server/src/rows/repo-state.ts:144`, the `RepoState` comment at `shared/types.ts:69`
- Test: `test/server/rows.e2e.test.ts` (near the basis assertions at :279-364)

- [ ] **Step 1: Write the failing test** `a reconciled newest-qualifying block whose own id is not the largest: first/last are the smallest/largest run
  id` — fixture records r1 (2026-11-20), r3 (2026-12-02), and r2 (2026-11-25) carrying the stored block with basis `[r3, r1, r2]` (neither end is the
  min or max): expect `basis` `{ size: 3, first: '2026-11-20', last: '2026-12-02' }`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/server/rows.e2e.test.ts` — FAIL (`last` is 2026-11-25). The server picks the state through the skill
  bridge's `stateOf` (`server/src/skill/skill.ts:49`), so Task 1's reader rule already applies here; assert too that the served state is r2's block
  (its `overall` differs from the refold's in the fixture).
- [ ] **Step 3: Implement** `first`/`last` as `dayOf(min(basis))` / `dayOf(max(basis))` (string compare; run ids sort by time). Comment in
  `shared/types.ts` says "a reconciled block ends in its own id, which need not be the newest".
- [ ] **Step 4: Run** `pnpm test` — PASS.
- [ ] **Step 5: Commit** `fix(board): basis span reads the smallest and largest run id`.

### Task 7: `round.mjs --resolve` and `resolve-r<n>.json`

**Files:**
- Modify: `skills/improve/round.mjs` (CLI :113-122, beside `validateCiFix` / `readCiFix`)
- Test: `skills/improve/test/round.test.mjs`

**Interfaces:**
- Produces: `validateResolve(obj) -> string[]`, `readResolve(file) -> { resolve } | { error }` (same shape as `readCiFix`). Fields: `schema` (`SCHEMA`,
  as `validateCiFix` checks at `round.mjs:69`), `round` (integer ≥ 1),
  `checks` (`{ result: "pass"|"fail", command: string, tail: string }`, as in ci-fix), `note` (string). CLI: exactly one of `--round`, `--ci-fix`,
  `--resolve`; usage `usage: round.mjs (--round <round-<n>.json> | --ci-fix <ci-fix-r<n>.json> | --resolve <resolve-r<n>.json>)`.
- [ ] **Step 1: Tests**: valid file passes; wrong `schema`, missing `checks`, `checks.result: "maybe"`, `round: 0` each give one named error;
  two modes at once → exit 2
  with the new usage line; existing `--round` / `--ci-fix` cases unchanged.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `node --test skills/improve/test/round.test.mjs` — PASS.
- [ ] **Step 5: Commit** `feat(improve): resolve-r<n>.json schema and round.mjs --resolve`.

### Task 8: Driver — reconcile before every audits-PR merge (`loop.mjs`)

**Files:**
- Modify: `skills/improve/loop.mjs` (`land` :584-652, `updateBranch` :497-507, `auditsTouched` :412, the fix-branch check :783-786, the round result
  :756-822, `runMeasure` :660-697)
- Test: `skills/improve/test/loop.test.mjs` (injected runner fakes, as the behind/conflict tests at :361-472)

**Interfaces:**
- Consumes: the Task 4 CLI, called as `runner("node", [<skills/audit/reconcile-land.mjs>, "--repo", wt, "--record", "audits/<name>.json",
  "--default", "origin/<default>", "--landing", <branch tip before the merge>])` so tests fake it like git; path resolved from `loop.mjs`'s own URL.
- Produces: `loop.step.run` (string, `<name>.json`) written and saved right after a reconcile that printed a record; `loop.step.reconciles` (pass count).

- [ ] **Step 1: Write the failing tests.**
  - `audits PR whose base moved is merged, reconciled, pushed and re-checked before squash-merge, also when GitHub reports it green (not behind)` — fake
    "moved" (§9: your choice of merge-base vs fetched tip; assert the sequence `fetch`, `merge --no-edit origin/main`, `node …reconcile-land.mjs`,
    `commit`, `push`, then checks again, then `pr merge --squash`).
  - `a conflict on an audits branch inside audits/ is resolved by reconcile (checkout of the merged tree, then reconcile), not failed`.
  - `a conflict outside audits/ on an audits branch fails: <where>: merging origin/main into <branch> conflicts outside audits/ (src/a.ts); PR left open`.
  - reconcile exit 1 with stderr `scope differs (. vs src)` → `<where>: reconcile refused: scope differs (. vs src); PR left open`; with `duplicate run id
    X` → `<where>: reconcile refused: duplicate run id X; PR left open`.
  - `a moved report is saved as loop.step.run and used by the loop.rounds[] entry` — reconcile prints `record audits/2026-12-09-audit-2.json`;
    `loop.json` after the round has `rounds.at(-1).run === "2026-12-09-audit-2.json"`; the next round's `prev` is that name.
  - `resume after a reconcile reads the score from loop.step.run` — start from a saved `loop.json` with `step.at: "pr-audit"` and `step.run` set while
    `round-<n>.json` still names the old file; the score read (`git show <ref>:audits/<step.run>`) and the entry use `step.run`.
  - Measure: the same reconcile before merge; `loop.rounds[0].run` is the moved name. A `measure.json` with no `run` (optional, `round.mjs:85`): the
    driver takes the one added `audits/` file that `parseReportName` accepts with ext `json` (`git diff --name-only --diff-filter=A
    origin/<default>...<branch> -- audits/`; `coverage.json` never counts); none or several → it merges without reconcile, as today. Tests: a
    branch adding `coverage.json` and one record is reconciled with that record; two records are not. The post-merge check (Task 9) uses the same
    name.
  - `five reconcile passes on one PR fail: <where>: the default branch keeps moving (5 reconcile passes); PR left open`.
  - audits-only checks before every push, three-dot: `git diff --name-only origin/main...<branch>`; an audits branch with `src/x.ts` →
    `<where>: the audits branch changes files outside audits/ (src/x.ts); nothing pushed, PR left open`; after a merge of the default branch whose own
    commits touch `src/`, the check passes. The fix-branch check runs before every fix push too (no longer only before the first).
- [ ] **Step 2: Run** `node --test skills/improve/test/loop.test.mjs` — new cases FAIL.
- [ ] **Step 3: Implement.** A `reconcileAudits(wt, branch, recordName)` helper inside `runLoop` used by `land` for `kind === "audit"` whenever the
  default branch moved (and in place of `updateBranch` for audits branches); the `behind` path for fix branches is unchanged until Task 10. Every read of
  the round's or Measure's record name goes through one accessor `recordName(step, fallback)` returning `step.run ?? fallback`.
- [ ] **Step 4: Run** `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(improve): reconcile an audits PR onto a moved default branch`.

### Task 9: Driver — post-merge repair of the last window

**Files:**
- Modify: `skills/improve/loop.mjs` (after the squash merge in `land`, kind `audit`; `runMeasure`)
- Test: `skills/improve/test/loop.test.mjs`

**Interfaces:**
- Consumes: Task 8 helper and CLI call; `loop.step.checked` (boolean).
- Produces: a reconcile-only audits branch `improve/<loopId>/r<n>-reconcile` (Measure: `measure/<loopId>-reconcile`) shipped through `land`.

- [ ] **Step 1: Tests.**
  - `after an audits-PR merge the driver checks the default branch; a stale stored state opens a reconcile-only audits PR` — the fake reports the
    stored-block test failing at the fetched tip; assert the reconcile CLI gets `--default <fetched tip sha> --landing <pushed PR head sha>` (the four
    flags only), the PR is opened and merged, then `step.checked: true`.
  - `another run landed after the squash commit` — the tip is past it and carries a `tests` record: the check reads the tip, the repair keeps that
    run's ledger entries (the CLI is called with the tip as `--default`).
  - `a consistent default branch → no PR, step.checked: true`; `a repair whose reconcile stages nothing → no commit, no PR, step.checked: true`.
  - `a driver killed after the merge and before step.checked runs the check on resume` — saved `loop.json` with the audits PR merged and no `checked`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** the check on the repair branch's worktree, created from the fetched tip before the check (so `mergeSides`'
  `contentVersions` hashes the tip's tree; it is removed when the check passes), as two reads through the injected runner: read every
  `audits/*.json` at the fetched
  default tip (`git ls-tree` + `git show`) and test whether some record's stored block has a basis equal to the set present (Task 1's rule, imported
  from `state.mjs`); read `coverage.json` at the tip and at the PR head and check `mergeSides(tip, head)` deep-equals the tip's ledger (spec §4.2 "The
  last window"). Either off → the repair branch from the tip, reconcile (`--default <tip> --landing <PR head>`), commit only when something is
  staged, `land` it. **Step 4: Run** `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(improve): repair a state that landed stale in the last window`.

### Task 10: Driver — one resolve session for a conflicted fix PR

**Files:**
- Modify: `skills/improve/loop.mjs` (`updateBranch` :497-507 for fix branches, the `conflicted` handler :621-624, `runCiFix` as the pattern :525-563,
  step order map :788)
- Modify: `skills/improve-round/SKILL.md` (resolve mode; invocation line beside ci-fix at :34-35)
- Test: `skills/improve/test/loop.test.mjs`, `skills/improve/test/skill-doc.test.mjs`

**Interfaces:**
- Consumes: Task 7 `readResolve`.
- Produces: prompt `/improve-round <dim> resolve round <n> loop <dir>` (no log: the conflict is in the worktree; the rest of the wording is yours,
  spec §9); step flags `step.at = "resolve"`, `step.resolved = true` (one per
  PR); session name `improve <loopId> r<n> resolve`, log `r<n>-resolve`.

- [ ] **Step 1: Tests** (each failure string exact, spec §4.6):
  - `a fix-branch update conflict spawns one resolve session; a valid pass with a finished merge is pushed and checks resume`.
  - `GitHub reports the fix PR conflicted → the same resolve session`.
  - second conflict on the same PR → `<where>: still conflicted after the resolve session (src/a.ts); PR left open`.
  - no file / invalid → `<where>: no valid resolve-r<n>.json (<error>); nothing pushed, PR left open`.
  - `fail` → `<where>: the resolve session reports fail (pnpm test): <last line>; nothing pushed, PR left open`.
  - `MERGE_HEAD` still present → `<where>: the resolve session left the merge unfinished; nothing pushed, PR left open`.
  - touched `audits/x.json` → `<where>: the resolve session changed audits/ (audits/x.json); nothing pushed, PR left open`.
  - resume at `step.at: "resolve"` reruns the session (CI-fix resume pattern).
  - skill-doc: `skills/improve-round/SKILL.md` documents the resolve invocation and `resolve-r<n>.json`, and says the session never edits `audits/` and
    never re-fixes findings.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (resolve prompt wording is yours, spec §9). **Step 4: Run** `pnpm test` — PASS.
- [ ] **Step 5: Commit** `feat(improve): one resolve session for a conflicted fix PR`.

### Task 11: Docs and skill docs

**Files:**
- Modify: `docs/subsystems/run-json.md` § `state` (reader rule, reconciled basis order, `asOf`)
- Modify: `docs/subsystems/improve-skill.md`, `docs/subsystems/improve-json.md` (claims, reconcile before merge, repair, resolve session,
  `resolve-r<n>.json`, `step.run`/`step.checked`/`step.reconciles`, the §4.6 reasons, §4.5 known effects)
- Modify: `docs/subsystems/audit-skill.md` (`reconcile-land.mjs`, `merge-ledger.mjs`'s two entry states, the dimension-aware guard; the trace warning
  wording unchanged)
- Modify: `docs/subsystems/board.md` (one sentence, spec §6)
- Modify: `skills/improve/SKILL.md` (parallel loops allowed on disjoint dimensions; the Measure hand-merge command from spec §8 "Measure path", with
  `reconcile-land.mjs`), `skills/audit/SKILL.md` (where it names `merge-ledger.mjs`)
- Test: `skills/improve/test/contract-docs.test.mjs`, `skills/improve/test/skill-doc.test.mjs`, `skills/audit/test/contract-docs.test.mjs`,
  `skills/audit/test/skill-doc.test.mjs`

- [ ] **Step 1:** Add contract-doc assertions that fail now: `run-json.md` names `asOf`; `improve-json.md` names `resolve-r<n>.json` and each new `step`
  field; `skills/improve/SKILL.md` contains the exact command `node skills/audit/reconcile-land.mjs --repo . --record`; `skills/audit/test/skill-doc.test.mjs`'s
  script list (:21-27, it checks `skills/audit/SKILL.md`) gains `reconcile-land.mjs`, and `skills/audit/SKILL.md` names it where it names
  `merge-ledger.mjs`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** Write the docs (160 columns, cite `docs/subsystems/…`, never `docs/superpowers/`). Run `/docs-sync` check mode
  if the docs carry provenance stamps for the touched sections (`docs/.docs-sync.yml`), and re-stamp only what you changed.
- [ ] **Step 4: Run** `pnpm test` — PASS.
- [ ] **Step 5: Commit** `docs: parallel runs, reconcile-land and the resolve session`.

### Task 12: Whole-branch verification

- [ ] `pnpm test` — every suite green; paste the summary lines.
- [ ] `git diff -U0 origin/main...HEAD -- '*.md' '*.mjs' '*.ts' | grep '^+[^+]' | awk 'length>161'` prints nothing for prose lines (comments,
  docs); a long code line is fine (the 160 rule covers authored prose).
- [ ] `grep -rn "one run at a time" skills/` — only the board-facing strings remain (preflights now say "one run per dimension").
- [ ] No UI change ships (spec §6), so `/ui-verify` does not apply; say so in the final report.
