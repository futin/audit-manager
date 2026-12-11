# The /audit skill

`skills/audit/` is the `/audit` pipeline: it turns "audit this repo" into one severity-ranked report, a machine-readable run record and an updated coverage
ledger in the audited repo's `audits/` folder, then registers the repo with the board. The work is split between two kinds of actor.
[`SKILL.md`](../../skills/audit/SKILL.md) is read by the orchestrating model, which makes every judgment call: which dimensions apply, what the auditors
are told, which findings are the same defect, what to say in *Not covered*. The `.mjs` scripts beside it do everything that must be deterministic: the
census, the scope buckets, prior-finding routing, grading, the run record, the rendered report, the ledger and the registry entry. The model never computes
a number the scripts produce, and the scripts never judge code. Design history and rationale live in [DESIGN.md](../DESIGN.md); the two file formats this
pipeline writes are specified in [run-json.md](run-json.md) and [coverage-json.md](coverage-json.md).

## Mechanism

### Run state

Everything a run produces before its report lands in one state directory, `/tmp/audit-state/<slug of the path the user pointed at>` (`$STATE`), outside the
audited repo and outside the session scratchpad, so a run killed by a session death or a usage limit can resume. `manifest.json` is the run's identity:
the invoked path, tier, dimension set and the `full` flag. A re-invocation whose four values match resumes; any difference wipes the directory and starts
fresh (`serial` is deliberately not part of the identity). Resume is per agent, not per stage: each auditor's reply is a `### <dimension>` (or
`### <dimension> · shard <k>/<m>`) block in `findings-raw.md`, each skeptic's verdict a line in `findings-verified.md`, and only what is missing is
re-dispatched. Step 7 deletes `$STATE` once the report has been checked, and only ever a path under `/tmp/audit-state/`.

### The pipeline, file by file

| Step | Actor | Reads | Writes |
|---|---|---|---|
| 1 Census | [`census.mjs`](../../skills/audit/census.mjs) | the repo; with a tests-sync plan, `.tests-sync/snapshot.json` or the `--tests-coverage <file>` `/improve` passes | `census.json` (stdout, redirected into `$STATE`) |
| 2 Recon | model | `census.json` | `manifest.json` |
| 2 Scope | [`scope.mjs`](../../skills/audit/scope.mjs) | `census.json`, `<repo>/audits/coverage.json`, `references/dimensions.md` | `scope.json` |
| 3b Priors | [`reconcile.mjs`](../../skills/audit/reconcile.mjs) | `scope.json`, `census.json`, the prior run's `.json` (or a `prior.json` the model built from a markdown-only report) | `priors-routed.json` |
| 3 Census-findings file | [`census-findings.mjs`](../../skills/audit/census-findings.mjs) `file` (each source whose dimension runs: `docs`, `tests`) | `census.json`, `scope.json` | `census-findings.json` |
| 3 Fan-out | model + `Explore` subagents | `dispatch-<dim>[-<k>of<m>].md` | the agents' transcripts |
| 3c Checkpoint | [`checkpoint.mjs`](../../skills/audit/checkpoint.mjs) | an auditor's transcript | `findings-raw.md`, `spans/<agentId>.json` |
| 4 Merge, verify | model + skeptic subagents | `findings-raw.md`, `priors-routed.json` | `findings-verified.md`, `findings.json` |
| 4 Census-findings merge | `census-findings.mjs merge` (every run) | `findings.json`, `census-findings.json`, `census.json`, `scope.json`, `priors-routed.json`, the prior | `findings.json`, only when it changed |
| 5 Grade | [`grade.mjs`](../../skills/audit/grade.mjs) | `findings.json`, `census.json` `loc`, `scope.json` | `grades.json` |
| 6 Report path | [`report-path.mjs`](../../skills/audit/report-path.mjs) | `<repo>/audits/` (by `lstat`) | `$STATE/report-path.txt` (stdout, written only on success) |
| 6 Stats | [`record.mjs`](../../skills/audit/record.mjs) `--dry-run` | `scope.json`, `spans/` | `coverage-stats.json` |
| 6 Record | [`runjson.mjs`](../../skills/audit/runjson.mjs) | every `$STATE` piece, `agents.json`'s transcripts, the other valid records in `audits/` (for the state) | `audits/<date>-audit[-N].json` |
| 6 Report | [`render-report.mjs`](../../skills/audit/render-report.mjs) | that `.json` alone | the `.md` beside it (`--out`) |
| 6 Ledger | `record.mjs` | `scope.json`, `spans/`, the existing ledger | `audits/coverage.json` |
| 6 Register | [`register.mjs`](../../skills/audit/register.mjs) | the registry | `~/.audit-manager/registry.json` (or `$AM_HOME`) |
| 0, every boundary, 6 Trace | [`trace.mjs`](../../skills/audit/trace.mjs) `start` / `beat` / `end` | the launch record | `<AM_HOME>/launches/<launchId>.json`, `$STATE/trace.txt` |

The order inside step 6 is fixed by SKILL.md (a doc test pins registration after the ledger): the report path, picked by `report-path.mjs`, goes to
`report-path.txt` before anything else, so a retry reuses the same `-N` suffix; the record is written before the report because the report is rendered from it; the ledger is
written once per run, after the report; registration comes after it, and closing the trace (`trace.mjs end`) is the last call.

### The typed-audit trace

So the board can show an audit someone typed in a terminal, step 0 runs `trace.mjs start --repo <dir> --depth quick|deep [--dims a,b] [--session <id>]`
once the run state exists. It writes a launch record (`origin: 'typed'`, `kind: 'audit'`, `status: 'started'`) under `<AM_HOME>/launches/` through
`launch-record.mjs` and prints its id, which the skill keeps in `$STATE/trace.txt` so a resumed run reuses it. Every step boundary and checkpoint runs
`trace.mjs beat --launch <id>` (a typed audit stays live on the board for 30 minutes after its last beat), the end of step 6 runs `end --outcome done
--scored <dims>`, and a stop the skill reports runs `end --outcome failed --reason <line>`. A run that finds another live on the repo
(`isRepoBusy`, asked with the dimensions of the audit being started, all of them for a bare `/audit`) writes no trace and warns "a board run is live on this
repo; this audit is not shown on the board": the audit is a local, read-only measurement, so it carries on. A live run on other dimensions is no overlap: the
audit then writes its launch record as when nothing is live. The guard is per dimension: every live run claims some (a loop its `dimension`, a Measure its
`dims`, a run with no list all of them), `isRepoBusy` with `dims` is busy only when a claim overlaps and returns `holders`, and without `dims` it stays
repo-wide.
Every `trace.mjs` failure is one `trace.mjs: ` stderr line with exit 0, and it writes only under `AM_HOME`, never in the
audited repo.

Two internal invocation words steer it, neither typed by a person: `--no-trace` (an audit that is a round of an `/improve` loop, which already has its
own records: no trace at all) and `--trace <launchId>` (an audit run by a board Measure session: it beats that launch record, writes `outcome: 'failed'`
when the audit stops on an error, and never creates a record; the Measure session writes the rest).

### Census

`census.mjs` walks the repo once — `git ls-files` in a work tree (less any file deleted but not yet staged), a recursive walk otherwise, both through the same skip predicate (`.git`, `node_modules`,
build output, lockfiles, binary extensions) — and hands the shared file list to eight independent sections. Each section runs in its own `try/catch`: a
section that throws is left out and its message lands under `errors.<section>`, while the rest still print. On top of the sections it emits `loc` (the
source and docs line totals; only `loc.source` is a grading denominator) and `scope` (per dimension, the file list its deep template would have an auditor read,
plus `hits` for the grep dimensions `db`, `runtime` and `security`). Both are left out when the walk or `inventory` failed. The output contract is the
census table in SKILL.md §1.

The `docs` section reads the docs-sync plan when the repo has one (`docs/.docs-sync.yml` at the git root). It calls the docs-sync checker's `snapshot()`
once, keeps the planned docs inside the audited directory, and gives each its `sync` state and `syncDeadLinks`; `docs.docs` and the docs scope are then
those docs only, each also carrying the checker's `lines`, `budget` and `overBudget` (the prose-line count against its per-kind cap), and `docs.plan` carries
the layout, counts and the checker's layout violations. A plan the checker rejects is `docs.planError` and the section falls back to today's list; without a
plan file nothing changes. That list is every `README*` and every markdown file under a `docs/` dir except those under `docs/superpowers/` (`isDocFile`'s
`IGNORED_DOC_DIRS`): specs and plans are pruned in time, so the census never scans them or counts them in `loc.docs`. `scope.mjs` puts every planned doc that
is not `current`, or is over budget, in the *changed* bucket. Both read a doc's links through docs-sync's
[`md-links.mjs`](../../skills/docs-sync/tools/md-links.mjs), the parser docs-sync's own `checkLinks` uses too, so the census's `deadLinks` and the checker's
`syncDeadLinks` agree: links inside inline code spans and fenced blocks are not links, scheme links (`https:`, `mailto:`, …) and anchor-only links name no file
and are not counted, a leading `/` is the repo root, `<…>` and percent-encoded targets are unwrapped and decoded, and a link title and a trailing `:<line>`
editor hint are dropped.

The `deadCode` section runs knip and jscpd only when they are already installed. It looks them up through `AUDIT_KNIP_BIN` / `AUDIT_JSCPD_BIN` (an empty
string means "not installed"), then `PATH`, and never in the audited repo's own `node_modules` — a checkout could commit an executable there, and a test
plants one to prove it is never run. knip additionally runs only on a trusted checkout (`census.mjs --trusted`, `runCensus(repo, { trusted: true })`):
it imports the repo's own knip config and every config its plugins detect, so on anything else it would execute that checkout's code. The lookup comes
first: a knip that is not found (an empty `AUDIT_KNIP_BIN` included) reports `not-installed`, and a knip that is found reports `untrusted` without the
flag, whatever `AUDIT_KNIP_BIN` names. jscpd needs no trust because it runs from a census-owned temp directory with the censused
dir passed by path, so it reads none of the checkout's jscpd config (`.jscpd.json`, `package.json`'s `jscpd` key); that config could otherwise turn on
`blame`, an unhardened `git blame` that runs the checkout's filter drivers, or name a `store` module for jscpd to `require` (#71). The same temp directory
takes its report and is removed afterwards; dupe paths are rebased onto the censused dir. Each tool's outcome is its own `status` (`ran`, `not-installed`, `untrusted`, `timed-out`, `failed`), so one tool breaking never hides
the other.

### Scope: four buckets per dimension

Recon (in the model) settles the dimension set; `scope.mjs` then decides, per dimension, which files the auditors are handed. Against the ledger, each
in-scope file lands in exactly one bucket: *changed* (no valid coverage entry), *dependents* (valid, but something it imports, tests or documents changed
since the entry's run), *sample* (a rotating ~15% of the rest by bytes, never-read and oldest coverage first) or *skipped* (covered and unchanged, never
dispatched). "Changed since" is a `git diff` against the entry's run commit plus untracked files, or, outside git, a diff against the version snapshot that
run stored; a dirty or unknown baseline sends any file with edges to *changed*. Buckets 1–3 are packed into at most six path-sorted shards of about
500 KB; a grep dimension sizes its shards by its hits only and carries its other files in shard 1.

A dimension runs full instead of delta when the user typed `full`, when the ledger is missing or unusable, on the quick tier (no buckets, no shards; `inScope` lists the dimension's census scope instead, the universe its coverage numbers count over), or
when the census section its scope comes from failed (`census unavailable for <dim>`: no shards, directory dispatch, no ledger entries). The validity rule
and the ledger's shape are in [coverage-json.md](coverage-json.md).

`scope.json` also captures the run's id, commit, dirty flag, and the content version, byte size and line count of every captured file. It is written
once per run: the CLI exits at once when the file exists, so a resumed run keeps the buckets its dispatch files were built from even if the ledger or
tree changed since. Everything downstream — `reconcile.mjs`, `record.mjs`, `runjson.mjs` — reads versions and buckets from this one snapshot.

### Prior findings

On a re-run the model picks the newest prior report itself (the census's `priorAudits` list is string-sorted, so its first entry is not the newest). When
that report has a sibling `.json`, the record is the prior; otherwise the model transcribes the markdown's finding lines into `$STATE/prior.json`.
`reconcile.mjs` routes every open prior finding before anyone is dispatched: to the auditor (and shard) whose bucket holds a cited file, as
`carried-unchanged` when every cited file is skipped at the cited version in every dimension that runs, to one skeptic `recheck` when a cited file was
deleted, left scope or changed under still-valid coverage, or as `carried-not-run` when none of its dimensions runs. A prior with no stored versions — a
markdown prior or an imported record — always goes to an auditor. Two routes come before all of those: a prior with a `key` (filed by the census
script) routes `census`, its `dim` taken from the key prefix (`docs-sync:` and `docs-budget:` are `docs`, `tests-sync:` is `tests`),
and an unkeyed docs-only prior on a doc file the docs-sync plan does not list routes `left-scope`; nobody is handed either.
`recheckStatus` maps a re-check's `UPHELD` / `REFUTED` to `still-open` / `resolved`.

### Fan-out and checkpoint

Each auditor's prompt is a file the model assembles in `$STATE` from fixed pieces: a three-line frame, the repo's conventions brief, the `## Severity
rubric` and the dimension's own section of [`references/dimensions.md`](../../skills/audit/references/dimensions.md) verbatim, and three splices — the
dimension's census excerpt, its file list (deep tier: the shard's paths, each tagged with its bucket), and its routed prior findings. The auditor is told
only to read that file. Templates cap a reply at 15 finding lines in one pipe-separated format.

When an auditor returns, `checkpoint.mjs` finds its transcript under `~/.claude/projects/*/*/subagents/agent-<id>.jsonl`, takes the last
`SubagentHandback` message (else the last assistant text) and appends it verbatim to `findings-raw.md`, so the model never re-types a reply. A transcript
that ends on a usage-limit notice has no reply: the script exits 1 and writes nothing, which a resume reads as "not done". With `--spans` it also writes
the auditor's read spans, computed by [`reads.mjs`](../../skills/audit/reads.mjs) from the same transcript: only `Read` calls and plain Bash reads count
(a grep, or a read piped into a filter, covers nothing), and a Bash output Claude Code persisted to a file is credited only for the lines the agent then
read. A read counts for a file only when its path resolves under the audited checkout — any spelling, symlinks resolved; another worktree's copy of
the file never counts, since it may sit on another branch with other bytes. Those spans are the only source of coverage — an auditor whose reply was
typed in by hand earns none.

### Merge, verify, grade

Parsing, dedupe (same file, lines within ±3), skeptic verification of every Critical and Important finding, and reconciliation with the priors are the
model's work, and end in `findings.json`. The census-script findings are not, and there are two keyed sources: before the fan-out `census-findings.mjs file`
turns every planned doc that is not verified-current into one keyed Minor (`docs-sync:<doc path>`), every over-budget one into a second (`docs-budget:<doc
path>`, settled `within budget` once trimmed or exempted; the auditor never re-reports the budget), and, when `tests` runs with a tests-sync plan, every
in-scope source file whose coverage state is not `covered` into one (`tests-sync:<path>`); no auditor or skeptic sees either. After `findings.json` its `merge`
command drops every keyed object and every `census` / `left-scope` prior the model wrote, adds its own entries and those priors' outcomes at their rank, and
rewrites the file only when that changes it. `grade.mjs` then scores each dimension that ran from the graded statuses (`new`, `still-open`,
`carried-unchanged`): penalty `10·Critical + 3·Important + Minors per 10 KLOC` of source, for docs too so that trimming docs never raises it, score `round(1000
/ (10 + penalty))`, lettered A–F; the overall is the rounded mean capped at 15 points above the weakest dimension, and `heldBy` names that dimension only when
the cap strictly decided it. SKILL.md §5 has the anchor tables; the board imports the same functions rather than restating the formula.

### The repo state

A run measures some of the dimensions, so its own overall describes only those. [`state.mjs`](../../skills/audit/state.mjs) holds the repo's picture: every
dimension's latest measurement, whichever run made it, plus one overall over all of them. It is a pure module (imports only `grade.mjs`, `dimensions.mjs`,
`run-schema.mjs` and `report-name.mjs`) and the one place the rules live; the board calls the same functions through the bridge. `applyRun(previous, run)`
folds one run into the previous state: a dimension the run scored replaces its entry, a dimension recon skipped becomes a not-applicable entry (an
imported record's skips are free text and change nothing), a dimension nobody requested is left alone, and the overall is recomputed with `grade.mjs`
`overallOf`. `regradeRun` scores a record that was never scored, in memory, so old and imported records fold too. `stateOf(records)` is what a reader uses:
it keeps the newer file when a run id repeats (`distinctRecords`) and returns the stored block of the newest record whose `basis` is exactly the run ids on
disk (a reconciled record need not be the newest), otherwise it regrades and folds every record from nothing; `stateAfter(records, runId)` is the same up to one
run, and `measuredAll` says whether a
run scored every applicable dimension. `validateState` checks a stored block. The block's fields are in [run-json.md](run-json.md).

`runjson.mjs` is the writer: it reads the other valid records beside the one it is about to write (`siblingRecords`, by the board's reader rules, never the
record itself, nor any record with this run's id, so a retry does not fold its earlier self), folds this run into `stateOf` of them, and sets each older entry's
`changedSince` to the number of files in that dimension's census scope that `git diff --name-only` (through `gitSafe`) reports between the entry's commit and
this run's, null when that cannot be known. It also normalises `dims.skipped` so a dimension nobody requested always reads `not requested` (`NOT_REQUESTED`),
which is how `applyRun` tells it from a census skip, and writes an empty skip reason as `skipped (no reason recorded)` so it cannot block the write. A state
block that fails `validateState` stops the write, like `validateRun`.

### Record, render, ledger

`runjson.mjs` assembles the run record from `$STATE`: it keeps a matched prior's id and numbers every other finding `F-<runId>-<n>`, attaches each cited
file's version from `scope.json`, and sums the auditors' and skeptics' token usage from the transcripts listed in `agents.json`, once per API message.
It refuses to write — exit 1, nothing on disk — when `validateRun` fails or when a routed prior finding is missing from `findings.json`, so a prior can
never silently drop out of the chain. `render-report.mjs` builds the nine-section markdown from that record alone (plus `## State after this run` after the
report card when the record has a `state` block: the repo's overall and a row per dimension the state holds, or one line when this run measured every
applicable dimension), by concatenation, because finding text
fed to `String.prototype.replace` as a replacement would have `` $` `` and `$&` expanded (a test renders both verbatim).

`record.mjs` turns spans into ledger entries: a file whose captured lines an auditor read at least half of is `read`; a dispatched file read less is
`listed`, except a *changed* file, which gets nothing (unless it is a grep dimension's non-hit), so it comes back next run. A file edited after `scope.json`
captured it gets nothing, as does every file of a dimension that keeps no ledger, and a sharded dimension records only the shards whose auditor reported.
Folding the run in never lets a quick entry replace a still-valid deep one, prunes entries that left a dimension's scope and runs nothing references, and
serialises with sorted keys and one line per file so the ledger diffs and merges per file in git.

### Side tools

- [`seed-ledger.mjs`](../../skills/audit/seed-ledger.mjs) builds a first ledger from a finished audit session's auditor transcripts, at a given commit,
  so the first delta run need not be full. It writes `read` entries only, and stamps them with the current template hash, so templates edited since that
  run are treated as unchanged — the risk SKILL.md tells the model to state before running it.
- [`reconcile-land.mjs`](../../skills/audit/reconcile-land.mjs) makes a landing run's audit files consistent on a branch that has just merged the default
  branch: it merges the ledger (`mergeLedgers`, default side first), moves the landing run's own colliding report pair to the next free `<date>-audit-N`,
  rebuilds the landing record's `state` as a full fold of every record with `state.asOf` set, and re-renders the report. The `/improve` driver runs it before
  merging an audits PR whose `origin/<default>` moved (never for a Measure with no run that adds no report or several); the design is in
  [run-json.md](run-json.md) § Reconcile.
- [`merge-ledger.mjs`](../../skills/audit/merge-ledger.mjs) is the same for two machines, in two entry states. In *a merge stopped on conflicts* it reads the
  two ledgers from `HEAD` and `MERGE_HEAD` (also when `coverage.json` merged textually, which is not a valid merge), merges them, moves the incoming side of a
  colliding report pair, and, once nothing is left unmerged, prints `commit the merge, then run merge-ledger.mjs again to rebuild the state`. On *a merge
  commit* (two parents, nothing unmerged) it reads `HEAD^1` and `HEAD^2` and also rebuilds the state and report of the newest record by run id, `asOf`
  being `HEAD`. Either way the result is staged and uncommitted. A scope mismatch or a duplicate run id exits 1 with nothing written; anywhere else it exits 2.
- [`import-legacy.mjs`](../../skills/audit/import-legacy.mjs) converts markdown-only reports into schema-1 records beside them, oldest first along each
  repo's chain, with [`legacy-parse.mjs`](../../skills/audit/legacy-parse.mjs) (a pure parser) and [`legacy-chain.mjs`](../../skills/audit/legacy-chain.mjs)
  (ordering, run ids, one record per hop). It is a dry run unless given `--write`, and a writing run registers each repo unless given
  `--no-register`. Records land beside the reports, but the registry entry and each record's `repo` use the repo's identity (`identity.mjs`), so
  importing from a linked worktree registers its main checkout, as `register.mjs` does. What an imported record holds is in [run-json.md](run-json.md).
- [`audits-write.mjs`](../../skills/audit/audits-write.mjs) is the one way the skill writes into the audited repo's `audits/` folder. The checkout is
  untrusted and git stores symlinks, so `writeAuditsFile` refuses (throws, writing nothing) when `audits` or the target is a symlink, dangling or not,
  then writes a temp file with `O_EXCL` and renames it over the target; runjson, `render-report.mjs --out`, the ledger (`writeLedgerFile`),
  merge-ledger and import-legacy all write through it. `nextReportName` is the report-name pick behind `report-path.mjs`: the first number none of
  whose four files exists by `lstat`, so a committed link is never chosen as a path to write through.
- Two leaf modules, which import nothing, hold what the scripts above and the board share.
  [`report-name.mjs`](../../skills/audit/report-name.mjs) is the report file-name grammar: `parseReportName` reads `<date>-audit[-N]` and the legacy
  `<date>-N-audit` (`.md` or `.json`) and rejects a name with a number in both positions or a canonical suffix `formatReportName` never writes (`-audit-1`,
  `-audit-0`, `-audit-02`), and `formatReportName` writes either spelling; merge-ledger, legacy-chain, import-legacy and the board's reader all go through it.
  [`run-schema.mjs`](../../skills/audit/run-schema.mjs) holds `validateRun` and the schema's vocabulary, including `NOT_REQUESTED` (the `dims.skipped` reason of
  a dimension nobody asked for) and `STATUS_CLASS` — each finding status marked open, graded and prior-open — from which `STATUSES` and the `OPEN_STATUSES`,
  `GRADED_STATUSES` and `PRIOR_OPEN_STATUSES` sets that reconcile, legacy-chain, grade and render-report use are derived.

## Interfaces

- **The audited repo's `audits/` folder.** The skill reads prior reports (`*-audit*.md`, and the `.json` beside one) and `coverage.json`, and writes
  exactly three things there: the report, its run record, and the ledger. A run scoped to a workspace package uses that package's `audits/` folder, and
  the ledger's `scope` field (the package path inside the work tree) makes a ledger from another scope unusable rather than silently reused.
- **The registry.** `register.mjs` upserts the audited folder (by identity — the realpath, or for a linked worktree its main checkout's path (`identity.mjs`) —
  with its scope and a display name) into `registry.json` under `AM_HOME` or
  `~/.audit-manager`, with a temp-file-and-rename write. It is the one write to the registry; the trace's launch record and `$STATE/trace.txt` are the
  other writes outside the audited repo (see *Invariants*). `--remove` drops a folder's entries.
- **The board.** The server loads seven skill modules at runtime through
  [`server/src/skill/skill.ts`](../../server/src/skill/skill.ts): `run-schema.mjs` for `validateRun`, `dimensions.mjs` for the dimension list,
  `register.mjs` for the registry functions, `grade.mjs` for the score formula and letter bands, `report-name.mjs` for the report file-name grammar, and
  `state.mjs` for the repo state (regrading, folding, `stateOf` / `stateAfter`, `validateState`), and `launch-record.mjs` (loaded as `launch`) for the
  launch record the board and the trace share.
  `register.mjs`'s JSDoc is the board's type for it, emitted into the committed `register.d.mts` by `pnpm types:skill`. A test reads the module list out of
  `skill.ts` and asserts that none of their import graphs reaches `runjson.mjs`, `checkpoint.mjs`, `reads.mjs`, `record.mjs`, `ledger.mjs` or
  `census.mjs`, and that `dimensions.mjs`, `lines.mjs`, `report-name.mjs` and `run-schema.mjs` import nothing, and `state.mjs` imports only `grade.mjs`,
  `dimensions.mjs`, `run-schema.mjs` and `report-name.mjs`. What the board reads from `audits/` is
  listed in [run-json.md](run-json.md); it never reads `coverage.json`.
- **The plugin install.** The skill ships as the `audit-manager` Claude Code plugin (`.claude-plugin/`), and the installed copy is a copy, not a link:
  `pnpm run plugin:sync` ([`bin/plugin-sync.js`](../../bin/plugin-sync.js)) reinstalls it from pushed work. The model runs each script as
  `node "$CLAUDE_SKILL_DIR/<script>"`, where the skill directory is reached through a symlink — which is why every CLI uses the shared
  `isMain(import.meta.url)` guard from [`cli.mjs`](../../skills/audit/cli.mjs) (see *Invariants*).
- **Claude Code transcripts.** `checkpoint.mjs`, `runjson.mjs` and `seed-ledger.mjs` read subagent transcripts under `~/.claude/projects/`; coverage and
  cost both depend on that layout.
- **The auditors' contract.** `references/dimensions.md` is spliced verbatim into every dispatch, and `templateHash` in
  [`ledger.mjs`](../../skills/audit/ledger.mjs) hashes its severity rubric plus each dimension's section into every ledger entry, so editing either
  invalidates that dimension's coverage. A test pins the file's sha256; per CLAUDE.md it changes only with a spec.

## Invariants

- **Built-ins only.** Every script imports only `node:` modules and sibling skill modules, never the app's dependencies (CLAUDE.md). knip and jscpd are
  run as external binaries when present, never imported, installed or downloaded.
- **git runs hardened.** Every git call in `skills/audit/*.mjs` goes through `gitSafe` in [`git.mjs`](../../skills/audit/git.mjs), which turns off
  each way the audited checkout's config or `.git` directory can make those calls run its code: `core.fsmonitor`, hooks (`core.hooksPath=/dev/null`,
  so neither `.git/hooks` nor a configured hooks directory runs; `status`, `diff` and `add` fire `post-index-change`), `log.showSignature` (and with
  it `gpg.program`), every filter driver the repo's own (local or worktree) config defines, and lazy fetch of missing objects in a partial clone
  (`GIT_NO_LAZY_FETCH=1`, git 2.44+; it would run `core.sshCommand` or a remote helper), where such a read now fails and counts as unknown. System
  and global filter drivers (git-lfs) are left on. A submodule's own config (`.git/modules/<name>/config`) is out of gitSafe's reach, so no call lets
  git into a submodule's work tree: scope's `status` and `diff` pass `--ignore-submodules=dirty` (a moved submodule pointer still counts;
  uncommitted edits inside a submodule do not), and merge-ledger only `add`s paths it has just written as regular files. Every other program-naming
  key (`core.pager`, `diff.<d>.textconv`, `diff.external`, `core.editor`, `credential.helper`, …) was checked against each argv the scripts run and
  is not reached by them; a new git call, or new flags on an old one, needs the same check (the list is in `git.mjs`'s header). Tests plant each
  closed path, and one fails on any direct `git` spawn. The docs-sync `snapshot()` the `docs` section calls runs its git through `gitSafe` too: the
  census injects a runner built on it (`snapshot(root, { git })`), and a test fails if `provenance.mjs` gains a second direct git spawn beside its
  default runner. That default, used by the standalone `/docs-sync` CLI, keeps the repo's own config, which on the user's own repo is wanted. This
  covers the git calls only: knip has its own `--trusted` gate above.
- **One entry guard.** Every CLI guards its main with `isMain(import.meta.url)`, which resolves `process.argv[1]` through `fs.realpathSync`; the library
  modules (`cli`, `dimensions`, `git`, `lines`, `ledger`, `reads`, `legacy-parse`, `legacy-chain`, `report-name`, `run-schema`, `state`,
  `test-paths`, `identity`, `launch-record`, `audits-write`)
  have no main. Tests assert the realpath comparison lives only in `cli.mjs` and that every skill CLI still runs its main through a symlinked skill
  directory. Without it, a CLI reached through the symlink was a silent no-op that exited 0 (the comment in `cli.mjs` records the incident).
- **Strict flags.** Skill CLIs that take flags parse them with `parseCli` (strict `node:util` `parseArgs`); an unknown flag or a flag missing its value is a
  usage error with exit 2 and nothing written. `register.mjs` and `import-legacy.mjs` keep their own `parseArgs` call.
- **The census fails open.** A failing walk or section is recorded under `errors` and never stops the other sections; the census exits non-zero only when
  the repo path does not exist. SKILL.md turns that into a rule for the model: a failed section never reads as "no signal" — the dimension still runs.
- **Read-only in the audited repo, except three files.** The census and the auditors only read; the run's writes inside the repo are the report, its
  `.json` and `audits/coverage.json`. Outside the repo the skill writes only the registry entry (`registry.json` under `AM_HOME` or `~/.audit-manager`),
  the trace's launch record (`<AM_HOME>/launches/<launchId>.json`, with the `.lock` beside it that lives only while one write lasts) and the run state's `$STATE/trace.txt`. `register.mjs` and `trace.mjs` never block a
  run: every failure is one stderr line and exit 0, and an unreadable registry is left byte-identical.
- **`scope.json` is captured once.** The CLI never recomputes an existing one; every later step reads versions and buckets from it.
- **No dropped priors.** Every id in `priors-routed.json` must appear in the run record, or `runjson.mjs` writes nothing.
- **No coverage without evidence.** Coverage comes only from transcript read spans; a file edited mid-run, an unread *changed* file, and every file of
  a census-unavailable dimension get no entry. `record.mjs --dry-run` writes only `$STATE/coverage-stats.json`, and a run in which no dimension keeps a
  ledger leaves `coverage.json` untouched.
- **The report is rendered, never assembled.** `render-report.mjs` reads only the run record and builds its output by concatenation.

<!-- docs-sync:
  sources:
    - skills/audit/
  kind: subsystem
  verified: e267bcd0b3f5a8b6fed5d119cc6d6b628f9e9761
-->
