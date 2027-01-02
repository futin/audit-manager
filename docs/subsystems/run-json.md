# run.json — schema 1

One file per /audit run, written beside its markdown report as `audits/<date>-audit[-N].json`. `skills/audit/runjson.mjs` assembles it from the run's
`$STATE`; `skills/audit/render-report.mjs` (`--out`) renders the markdown report from it alone. `import-legacy.mjs` writes a record from an older markdown
report, and two scripts rewrite both files to settle a git merge: `merge-ledger.mjs` (the newest record's `state`, prior links that moved, reports that need
another name) and `reconcile-land.mjs` (the landing run's record and report, see *Reconcile*). All five write through `skills/audit/audits-write.mjs`, which refuses a symlinked
`audits` folder or target.
The board reads this file, the registry (`~/.audit-manager/registry.json`) and, from the same `audits/` folder, the `.md` report beside each record
(served as is, never parsed) and the count of markdown reports that have no record beside them. Outside `audits/` it looks whether the repo's git root has
the two sync plans, `.tests-sync/plan.json` and `docs/.docs-sync.yml` (`shared/plans.ts`), and a file's coverage page reads that file from git at the audited
commit. It treats a record whose `schema` is not 1, or that fails `validateRun`, as unreadable.
`validateRun` in `skills/audit/run-schema.mjs` checks the fields marked *checked*; `validateState` in `skills/audit/state.mjs` checks the `state` block when a
record has one, and the
board's reader treats a record that fails either as unreadable. `readRecord` in `skills/audit/state.mjs` holds the whole rule, for the board and for the
scripts that fold the other records: both checks, and that regrading and folding the record does not throw.

A field the report needs and this page lacks is added here first, then to the code — never improvised in one place.

## Header

| Field | Type | Meaning |
|---|---|---|
| `schema` | `1` | *checked.* Schema version; a reader refuses any other. |
| `imported` | `{ from, at }` | Only on a record `skills/audit/import-legacy.mjs` built from a legacy markdown report: `from` is that report's filename, `at` the ISO timestamp of the import. Absent on records `/audit` writes. |
| `runId` | string | *checked.* `YYYYMMDDTHHMMSS-<7-char commit>` (or `-nogit`), from `scope.json`. Also the prefix of new finding ids. |
| `evidenceId` | string | *checked:* absent, or a canonical lowercase UUID. Only on a deep run: the run's evidence identity from `$STATE/evidence-id.txt`, the key of its evidence package on the board. Absent on quick, imported and older records. Moving or renumbering the report keeps it. |
| `repo` | string | The main checkout of the censused path (`identity.mjs`): a linked worktree maps to its main checkout, keeping the sub-path; otherwise the censused path. The report title uses its basename. |
| `scope` | string | Path of the audited package relative to the repo root, `.` for the whole repo (`scope.json` `scopePath`). |
| `commit` | string \| null | *checked:* absent, null or a string. `HEAD` sha the run audited; null outside git or before the repo's first commit. |
| `date` | `YYYY-MM-DD` | *checked.* UTC date of the run (`toISOString`); a run just after local midnight carries the previous day. The report filename carries the local date. |
| `tier` | `quick` \| `deep` | *checked:* absent, null or a string. From `manifest.json`; null on an imported record whose report names no tier. |
| `serial` | boolean | The invocation used `serial` (`manifest.json` `serial`, default false). |
| `paired` | number | Optional. How many auditors filled the shards of two dimensions, both accepted (`/audit deep paired`), counted from the saved attempts. Absent when none did, also when the run asked for pairs. |
| `mode` | `{ [dim]: { mode, reason? } }` | Per dimension that ran: `delta` or `full`, and for `full` why — `requested`, `no coverage ledger`, `coverage ledger unreadable: <cause>`, `coverage ledger scope differs`, `quick tier`, `script-filed` (`dependencies` on a deep run: a script checked all of it), `census unavailable for <dim>`. |
| `dims.run` | string[] | *checked:* an array of strings. Dimensions that ran, in the fixed dimension order. |
| `dims.skipped` | `[{ dim, reason }]` | *checked:* an array, each entry an object with a string `dim` and a string `reason`. Dimensions recon skipped, with the census reason, and dimensions the user did not request (reason `not requested`, the `NOT_REQUESTED` constant in `run-schema.mjs`) (`report-extras.json` `skippedDims`). `not checked: <cause>` (`NOT_CHECKED_PREFIX` there) is a `dependencies` check that could not run, or `runtime` in a frontend-only repo on the quick tier, which leaves it to a deep run: it measured nothing. `runjson.mjs` normalises it: a reason that reads `not requested` (case and surrounding whitespace ignored) is written as the constant, and every dimension that is neither in `dims.run` nor named in `skippedDims` is added with that reason. Any other wording is a census reason. |
| `priorReport` | string \| null | Path of the prior markdown report, null on a first audit. It names a run by its file name, so when a merge of two machines' audits moved that run's report, `merge-ledger.mjs` on the merge commit rewrites the file name here (the folder part stays) and in the report's link. |
| `reportPath` | string | Path of this run's markdown report. |
| `overall` | `{ grade, bump, score, heldBy? }` | *checked:* an object or null (a null `overall` reads as unscored and is regraded), `grade` absent, null or a string, `score` an integer 0–100 or null, `heldBy` a string when present. Overall grade (`A`–`F`, null when nothing ran) and score (integer 0–100, null when nothing ran); `heldBy` names the dimension whose cap held the score down, only when the cap applied. `bump` is kept for old records and is always `false` now (`grades.json`). |
| `census.files` | number | `inventory.fileCount`. |
| `census.loc` | `{ total, source, docs }` \| null | *checked:* an object or null; `total` a number ≥ 0, `source` and `docs` each a number ≥ 0 or null when present. `total` = sum of `inventory.locByLang`; `source` is the grading denominator for every dimension (imported records without it fall back to `total`). |
| `census.topLanguages` | `[[lang, loc]]` | The five largest entries of `inventory.locByLang`, largest first. |
| `census.deadCode` | object \| null | `{ applicable: true, tools: { knip, jscpd } }` with each tool's status (`ran`, `failed`, `timed-out`, `not-installed`, `untrusted`); `{ applicable: false, reason }` without a `package.json`; `{ error }` when the section failed. |
| `census.stamps` | string[] | Header stamps the orchestrator set on `census.json`, e.g. `census unavailable — figures approximated`. |
| `notCovered` | string[] | *checked:* absent or an array of strings. The *Not covered* bullets of SKILL.md §6, markdown, without the leading `- `. `runjson.mjs` appends one bullet listing deferred paths for each affected dimension, and one from `freshness.json`: the commits of the remote's default branch the audited one lacks, or `freshness not checked: <cause>`. A `behind` or `current` answer about another commit than `commit` becomes `freshness not checked: HEAD moved from <a> to <b> after the check`. A current checkout adds none; when the check could not save that file, the orchestrator adds the bullet through `report-extras.json`. |
| `unparsed` | string[] | *checked:* absent or an array of strings. Auditor lines step 4 could not parse, verbatim. Rendered under *Refuted*, marked `unparsed`. |
| `cost` | object \| null | *checked:* absent, null, or an object whose `agents` and every `auditors` / `skeptics` field below is a number ≥ 0; the optional `toolCalls` / `peakContext` / `compacted`, `auditorAgent` and `orchestrator` are checked when present. See *Cost*. |
| `state` | object | Optional. The repo's state as of this run; see *`state`*. Absent on records from before it existed and on imported records. |

An imported record holds only what its markdown report states. Its `runId` is `<YYYYMMDD>T0000<NN>-nogit`, `NN` being the report's 0-based position
among that day's reports — a shape a real non-git run started in the first minute after 00:00 UTC also has, so readers tell an imported record by its
`imported` block, never by its `runId`. `commit` and `cost` are null, `mode` is `{}`, every dimension's `buckets` is null, `cited` entries carry no `v`, and
`census.loc` is null when the report gave no LOC total. A finding whose location has no line number has no `line` key.
As with a markdown prior, `reconcile.mjs` sends
versionless findings to an auditor only after checking census, left-scope, carried-not-run and carried-deferred routes.

## `dimensions`

`{ [dim]: { grade, score?, note?, C, I, M, summary?, buckets } }` for every dimension in `dims.run`. *checked:* an object.

| Field | Meaning |
|---|---|
| `grade` | *checked:* absent, null or a string. `A`–`F` read off `score` (SKILL.md §5); records from before the health score carry the old severity/density grade. |
| `score` | *checked* when present. Integer 0–100 health score from `grades.json`; absent on records from before the health score. |
| `note` | `severity only: no denominator` when the density ladder had no denominator. |
| `C`, `I`, `M` | Critical, Important and Minor counts over graded statuses (`new`, `still-open`, `carried-unchanged`, `carried-deferred`); a finding with several dimensions counts in each. |
| `minorsWeighed` | *checked* when present: a whole number of at least 1. The weight of all the dimension's Minors, written only when it differs from `M` (a Minor with `standsFor` weighs that many, every other Minor weighs one). The score uses `minorsWeighed ?? M`. |
| `summary` | *checked:* absent or a string. The orchestrator's one-line report-card note (`report-extras.json` `cardNotes[dim]`). |
| `buckets.inScope` | Files in the dimension's scope this run: the seven buckets' union, or the dimension's census scope (scope.json `inScope`) on the quick tier and for the script-filed `dependencies`. |
| `buckets.changed` | Dispatched files with changed content or unsynced or over-budget planned docs. Older records include all files without valid coverage here. |
| `buckets.dependents`, `sample`, `skipped` | Files affected by dependencies, sampled for review or skipped with valid coverage, respectively. `dependents` is 0 for `architecture`, `fe-be` and `security`, where the changed file's own review is enough; older records can hold a count. |
| `buckets.unread`, `stale` | Dispatched backfill. Missing or listed reviews (all picks on full), then current content reviewed under another rubric or a shallower tier. Listed grep non-hits (`db` only) count as reviewed. |
| `buckets.deferred` | Files awaiting a later run because of the read budget. These remain in scope but outside dispatch. |
| `buckets.dispatched` | Files handed to the dimension's auditors (`coverage-stats.json`); null on the quick tier and for a dimension without a ledger. |
| `buckets.read`, `listed` | Files that got a `read` / `listed` coverage entry this run. |
| `buckets.changedNotRead` | Dispatched *changed* files below the read threshold, including huge files but excluding listed grep non-hits (`db` only). |
| `buckets.neverCovered` | In-scope files with no coverage entry after this run. |
| `buckets.oldestCoverage` | Oldest coverage date among in-scope entries after this run. |
| `buckets.readShare` | Share of in-scope files holding `read` coverage, 0–1, three decimals. 1 for `dependencies`, whose script checks every manifest and keeps no ledger. |
| `buckets.sampleOldest` | Oldest coverage date among this run's *sample* files, null with an empty sample. Feeds the Mode header. |

The seven bucket counts are zero for quick, census-unavailable and script-filed (`dependencies`) dimensions. Older records omit `unread`, `stale` and
`deferred`. Coverage prints a dash for each absent count. The board adds unread and stale to Changed when present. A full dimension with deferrals shows
dispatched files out of all in scope. The report's Mode line sums deferrals across dimensions that ran, counting each file once per dimension.

Every `buckets` field from `dispatched` on is null for a dimension whose census was unavailable. `dependencies` keeps no ledger either, but its script checks
every file in scope: `read` equals `inScope`, `readShare` is 1, `listed`, `changedNotRead` and `neverCovered` are 0, and `dispatched`, `oldestCoverage` and
`sampleOldest` are null.

## `state`

The repo's state after this run: every dimension's latest measurement, whichever run made it, and one overall over them. `runjson.mjs` writes it on every
run, built from the other valid records beside it in `audits/` (not the record being retried) plus this run (`applyRun` in `skills/audit/state.mjs`). A
record without the block still works everywhere: readers rebuild it from the records. The block never changes a score; it records which run each number
came from.

| Field | Meaning |
|---|---|
| `state.basis` | *checked.* Run ids of every record folded into this state, oldest first (a reconciled block lists its own `runId` last even when it is not the newest); a non-empty array of strings ending in this record's own `runId`. |
| `state.overall` | *checked.* `{ grade, score, heldBy }`, each a value or null: `overallOf` (`grade.mjs`) over every measured entry's score, so the mean rounded and capped at 15 points above the weakest, `heldBy` naming that dimension only when the cap decided it. Null grade and score when nothing is measured. |
| `state.asOf` | *checked* when present: a 40-hex-character string, the commit `changedSince` was measured against. Written only on a reconciled block (below); its presence is what marks one. |
| `state.dims[dim]` | *checked.* One entry per dimension that was ever measured or that recon skipped; a dimension nobody has requested is absent, and a key outside the skill's dimension list fails validation. |

A **measured** entry, `status: "measured"`:

| Field | Meaning |
|---|---|
| `depth` | *checked:* `audit`; the only value the skill writes. |
| `score`, `grade`, `C`, `I`, `M` | *checked:* `score` an integer from 0 to 100, `grade` a string, each count a whole number of at least 0. Copied from the measuring run's `dimensions[dim]`. |
| `minorsWeighed` | *checked* when present: a whole number of at least 1. Copied from the measuring run's `dimensions[dim].minorsWeighed`; absent when that had none. |
| `runId`, `commit`, `tier` | *checked:* `runId` a string, the other two a string or null. The measuring run's. The entry stores no date: a reader takes the measuring record's file day, or the digits of `runId` when that record is gone. |
| `inScope`, `readShare` | *checked:* each a number or null. The measuring run's `dimensions[dim].buckets.inScope` and `.readShare`; null when that run had no buckets. |
| `changedSince` | *checked:* a number or null. Files in the dimension's census scope that differ between `commit` and the commit of the run that wrote the block (`git diff --name-only`, through `gitSafe`); 0 for a dimension this run measured; null when it cannot be known (no git, a `commit` that is null or no commit id, no census file list, or a git failure). |

A **not-applicable** entry is `{ status: "not-applicable", reason, runId }` (*checked:* `reason` a non-empty string, `runId` a string), the reason being the
census reason from `dims.skipped`.

How a run updates the block (`applyRun`):

- A dimension in `dims.run` with a numeric `score` replaces its entry with a measured one. A dimension that ran but has no score measured nothing, so its
  previous entry stays.
- A skipped dimension replaces its entry with a not-applicable one, even over an earlier measurement, unless its reason is `not requested` or
  `not checked: <cause>`: then the entry is left as it was. An imported record's skips never change the state (their reasons are free text).
- `overall` is recomputed over every measured entry and the run id is appended to `basis`.

A record with no scores (anything imported, anything from before the health score) is regraded in memory first (`regradeRun`), so it can still be folded.

Which state a reader uses (`stateOf`, through `storedState`): records are ordered by run id and a run id that appears twice keeps the newer file
(`distinctRecords`). The state is the stored block of any record whose `basis` is exactly the set of run ids present; when several qualify, the newest of
them by run id. A reconciled record need not be the newest, because a run that started earlier can land after a later one. When none qualifies, every
record is regraded and folded from nothing, with `changedSince` null for every dimension the newest record did not measure, since a fold cannot run git.
The newest record is the one with the highest run id for every reader, never the one with the highest number in its file name: a merge of two machines'
audits can give an older run the higher number. `compareRunAge` in `state.mjs` is that one rule; the board, `merge-ledger.mjs`, `/improve` and tests-sync
(`listRunRecords`) and the audit's choice of its prior (`prior-report.mjs`, step 3b) all use it. A record without a run id is older than every one with one,
and the file name (date, then number) decides only between two without or two with the same id.
`stateAfter(records, runId)` is the same over the
records up to and including `runId`; Trends reads one per column.

## Reconcile

Runs on disjoint dimensions can be live at once (or on two machines), so a run may land on a default branch that moved since it started. `reconcile-land.mjs`
(`skills/audit/`) turns the landing run's audit files, on a branch that has just merged the default branch, into one consistent tree. Only the landing run's own
files change; another run's record or report is never rewritten. In order:

1. **Ledger.** `audits/coverage.json` becomes `mergeLedgers(default side, landing side)`, the default side first (it supplies `scope` and wins a full tie).
   It runs on every merge of the default branch into an audits branch, conflicted or not: a clean textual merge of two ledgers is not a valid ledger. The two
   sides must carry the same `scope`, else it refuses (`scope differs (<a> vs <b>)`).
2. **Report name.** When the landing run's report name is taken on the default branch by another run, the landing run's `.md` and `.json` move to the next free
   `<date>-audit-N` and its `reportPath` follows; the default branch's files never move. When the default branch holds that name with the landing run's own run
   id, the two must be the same run, which means equal outside `state`, `reportPath` and `priorReport` (`sameRun` in `merge-rules.mjs`): the landing run
   then keeps the name, and any other difference is a refusal (`duplicate run id <id>`). A run id already on the default branch under another file name is the
   same refusal, never a silent drop.
   A conflicted `audits/` path the default branch deleted stays deleted, unless it is the landing run's own record or report.
3. **State.** The landing record's `state` is rebuilt as a full fold of every record now in `audits/`, in run-id order, from nothing (the fold `stateOf` falls
   back to), so the latest measurement per dimension is the highest run id that measured it, whatever the landing order. `basis` lists every other run id in
   run-id order and then the record's own id last, so the basis rule above still holds and an install without this reader still accepts the record.
   `changedSince` is computed with git for every measured dimension against the tip of the default branch that was merged in, written as `state.asOf`; it is
   null where it cannot be known, exactly as `runjson.mjs` leaves it, and every one but the landing run's own dimensions (0) is null when the census throws.
4. **Report.** The landing run's markdown report is rendered again from the record.

CLI: `node reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default <ref> --landing <ref>`. `--record` is the landing record as it stands on
`--landing`; `--default` and `--landing` name the two ledger sides. It works on the checked-out tree, which must already contain the default side, stages the
result and commits nothing. Stdout is one line, `record <final audits/ path>` (the name after any move), exit 0; a refusal prints one line to stderr, writes
nothing and exits 1; a usage error or an unknown ref exits 2. The merge rules (steps 1 and 2) live in `merge-rules.mjs`, which `merge-ledger.mjs` uses too
for two machines' merges, and the `/improve` driver runs `reconcile-land.mjs` before it merges any audits PR (`reconcileAudits` in
`skills/improve/loop-steps.mjs`, the audits-PR reconcile pass).

## `findings`

Array in report order — *checked:* an array. Each:

| Field | Meaning |
|---|---|
| `id` | *checked.* Stable id: the prior finding's id when step 4 matched it (`settle.mjs`, `priorId` in `findings.json`), else `F-<runId>-<n>` from 1 in report order. Never matched by position. |
| `severity` | *checked.* `Critical` \| `Important` \| `Minor` — for a prior finding, its restored severity. |
| `dimensions` | *checked.* A non-empty array of strings; two after a cross-dimension dedupe (`["db", "bugs"]`). |
| `file`, `line` | *checked:* `file` absent or a string, `line` absent, null or a number. Where the defect is. |
| `claim`, `evidence` | *checked:* each absent or a string. The auditor's line fields, verbatim but for a closing `(was <file>:<line>)` in the evidence, which step 4 drops. |
| `failureScenario` | *checked:* absent or a string. Concrete inputs or state that go wrong. |
| `verification` | *checked:* absent or a string. The skeptic's verdict text (`UPHELD` reason, refutation, or `census-verified`); `not re-checked — over this run's read budget` for `carried-deferred`, `not re-checked — coverage is not current` for a coverage gap whose file's coverage is no longer current, `not re-checked[ — <source> unavailable]` on other carries. A keyed `resolved` finding the census settled carries a text starting with its source — `<source>: <verdict>` (`docs-sync: verified current`, `docs-sync: within budget`, `docs-sync: doc missing`, `docs-sync: path left out of the audit`, `docs-sync: no longer planned`, `tests-sync: verified covered`, `tests-sync: no longer in scope`, `tests-sync: every source file measured`, `tests-sync: remaining files have their own findings`, `deps: no longer vulnerable or deprecated`, `deps: no direct dependency behind`, `<source>: duplicate of <id>`), `<source> plan removed`, or `left docs scope (docs-sync plan)`, with source `docs-sync` \| `tests-sync` \| `deps`. The board reads that prefix to name the settle's source. |
| `status` | *checked.* `new` \| `still-open` (re-checked) \| `carried-unchanged` (every cited file skipped and unchanged; for a keyed finding, the census could not re-check it this run) \| `carried-deferred` (no auditor assigned a citation and at least one citation deferred) \| `carried-not-run` \| `resolved` \| `refuted`. |
| `reason` | *checked* for `carried-not-run`: `dimension not run` \| `auditor at line cap`. |
| `firstSeen` | *checked:* absent or a `YYYY-MM-DD` string. Date the defect was first reported: the routed prior's `firstSeen` (`priors-routed.json`), else this run's date. |
| `cited` | *checked:* absent or an array whose entries each have a string `path` and a `v` that is absent or a string. `[{ path, v? }]` — every file the finding cites, with its content version (git blob sha) at this run; no `v` for a file this run did not capture (deleted, outside scope). |
| `fix` | *checked:* absent or a string. The auditor's suggested fix, when it gave one. |
| `origin` | *checked* when present: `introduced` \| `older`, and only on a `new` finding without a `key` (a script-filed finding, or one of any other status, has none). Whether the cited line was added or changed since the baseline, the commit of the last run that measured the finding's dimension. A finding in two dimensions is `older` when the line is old against either baseline, `introduced` when it is new against every baseline there is (a dimension never measured has none), and has no `origin` when one baseline could not be compared and none says `older`. Left out, not guessed, when that cannot be told: the dimension was never measured before, the finding has no line in a changed or renamed file, the cited file was deleted or renamed away, it is inside a submodule, its path is absolute or leaves the audited folder, goes through a link or is written in another letter case than the file's name, the file is neither in the comparison, nor at the baseline, nor on disk, the baseline is not in the clone, or git cannot answer. |
| `standsFor` | *checked* when present: a whole number of at least 1. How many files a grouped finding stands for; its Minor weighs that many in the score. Absent otherwise (`deps-behind` has none). |
| `key` | *checked:* absent or a string. Present only on a finding a script filed: `docs-sync:<doc path>` or `docs-budget:<doc path>` for a docs finding, `tests-sync:<source path>` for a tests finding, `tests-stamp` for the one grouped finding on source files whose coverage is not current, `deps:<package>` for a vulnerable or deprecated package and `deps-behind` for the one grouped finding on outdated direct dependencies; stable across runs for the same doc, source file or package (`tests-stamp` and `deps-behind` are one per repo). |

Report placement follows status. `new` goes to Critical / Important / Minor by severity, `resolved` to *Resolved since last audit* and
`refuted` to *Refuted*. *Still open from last audit* holds `still-open` (re-checked), `carried-unchanged` (not re-checked — file unchanged),
`carried-deferred` (not re-checked — over this run's read budget) and `carried-not-run` (not re-checked — <reason>).
A keyed `carried-unchanged` finding is one the census could not re-check this run, and its Status cell is its `verification` text.

## Cost

`{ agents, auditors, skeptics }` and, when any auditor's meta file names an `agentType`, `auditorAgent`; when a parent session transcript exists, `orchestrator`. `agents` counts the agent ids in `$STATE/agents.json`.
`auditors` and `skeptics` each sum their agents' transcripts: `{ inputTotal, input, cacheRead, cacheCreation, output, messages }`, counted once per `message.id`
(a transcript repeats a message's usage on every content-block record). `inputTotal` = `input` + `cacheRead` + `cacheCreation`. An agent whose transcript cannot
be found is counted in `agents` but adds no tokens; `runjson.mjs` says so on stderr.

Five optional fields, absent on records written before them:

| Field | Meaning |
|---|---|
| `auditors.toolCalls`, `skeptics.toolCalls` | Tool calls the side's agents made: `tool_use` blocks across their transcripts, each `tool_use` id counted once. |
| `auditors.peakContext`, `skeptics.peakContext` | The largest input one API message of any of the side's agents carried: the maximum over messages of `input` + `cacheRead` + `cacheCreation`. 0 with no transcript. |
| `auditors.compacted`, `skeptics.compacted` | How many of the side's agents compacted at least once: transcripts holding a `system` record with `subtype` `compact_boundary`. |
| `auditorAgent` | The `agentType` in the auditors' `agent-<id>.meta.json` files (beside each transcript): that type when every auditor with a readable meta file shares it, `mixed` when they differ, absent when none is readable. Skeptics' files are not read. |
| `orchestrator` | The orchestrating session's own cost, in the same keys as `auditors` (the three optional ones included; `peakContext` the maximum): the sum of each distinct parent session transcript of an auditor or skeptic — `<projects>/<project>/<session>.jsonl` beside the `<session>/subagents/` folder that holds the agent's — counted once, so a run resumed in a second session sums both. Absent when no such file exists (a Codex run, a moved transcript). A snapshot taken when `runjson.mjs` runs at §6: the session's later steps are not in it. The board's token total does not include it. |

`toolCalls / messages` is the calls-per-message figure (the batching measure). An agent whose transcript cannot be found adds nothing to any of them.

## `$STATE` inputs

| File | Written by | Used for |
|---|---|---|
| `scope.json` | `scope.mjs` (§2) | header ids, `tier`, `mode`, buckets, cited versions |
| `dependencies.json` | `dependencies.mjs` (§2), only when the dimension was picked | its findings and *Not covered* bullets, through `census-findings.mjs` |
| `coverage-stats.json` | `record.mjs --dry-run` (§6) | buckets from `dispatched` on |
| `priors-routed.json` | `reconcile.mjs` (§3b) | `firstSeen`; every routed id must appear in `findings` once: `runjson.mjs` refuses to write a run that drops one or repeats one |
| `findings.json` | `settle.mjs write`, then `census-findings.mjs merge` (§4) | `findings`, counts |
| `grades.json` | `grade.mjs` (§5) | `score`, `grade`, `note`, `overall`, `overallScore`, `heldBy` |
| `census.json` | `census.mjs` (§1) plus the orchestrator's `stamps` | `census`, and each dimension's `scope` file list for `state.dims[dim].changedSince` |
| `freshness.json` | `freshness.mjs check` (§1) | one `notCovered` bullet for `behind` and `not-checked`, in general words when the file lacks a part, and for a `behind` or `current` answer whose `commit` is not the one in `scope.json`; a missing file, or one that is no answer of the check, adds none |
| `manifest.json` | orchestrator (§2) | `repo`, `tier`, `serial` |
| `report-extras.json` | orchestrator (§6) | `{ reportPath, priorReport, notCovered, unparsed, skippedDims: { [dim]: reason }, cardNotes: { [dim]: string } }` |
| the other records in `audits/` | earlier runs | `state`: `runjson.mjs` folds them under the board reader's rules (a report name `parseReportName` accepts, a regular file, and a record to `readRecord`) |
| `attempts/` | `collect.mjs` (§3c, §4), `checkpoint.mjs`, `attempt.mjs` | `paired` |
| `agents.json` | `collect.mjs` (§3c, §4) | `{ auditors: [agentId], skeptics: [agentId] }` for `cost` |

<!-- docs-sync:
  sources:
    - skills/audit/runjson.mjs
    - skills/audit/run-schema.mjs
    - skills/audit/render-report.mjs
    - skills/audit/import-legacy.mjs
    - skills/audit/reconcile-land.mjs
    - skills/audit/merge-ledger.mjs
    - skills/audit/merge-rules.mjs
    - skills/audit/state.mjs
    - server/src/records/
    - server/src/rows/
    - shared/types.ts
    - shared/plans.ts
  kind: subsystem
  verified: 117a3ee60fa68d65bc2a86bdd4c73a088e4b945f
-->
