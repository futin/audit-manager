---
name: audit
description: >-
  Whole-repo weakness audit: one severity-ranked report (architecture, FE/BE seams, DB, tests, docs drift, bugs, security), file:line evidence, each dimension graded A–F. Use for /audit [deep|<dims>], "audit this repo", "find weaknesses", "health check the codebase". Not for a diff, branch or PR — that is /code-review.
---

# /audit — whole-repo weakness audit

Point at any repo, get one severity-ranked report of its systemic weaknesses — architecture,
FE/BE seams, DB inefficiency, test gaps, docs drift, bugs, security — each finding backed by
`file:line` evidence, each dimension graded. Fills the gap left by diff-scoped tools:
`/code-review` and `/security-review` audit a *change*; nothing audits the *system*.

The facts come from a deterministic census bundled with this skill. **You do the judgment.**
Never eyeball, estimate, or recall a repo statistic — read every number out of the census JSON
and cite it. **Stay read-only in the audited repo:** step 6's report is the only file you write.

## Invocation

| Typed | Tier | Dimensions |
|---|---|---|
| `/audit` | quick | recon picks |
| `/audit deep` | deep | recon picks |
| `/audit security,tests` · `/audit deep db,architecture` | quick / deep | only those named |
| "audit this repo", "find weaknesses", "health check the codebase" | quick | recon picks |
| `/audit serial` · `/audit deep serial security` | as above | as above, dispatched one agent at a time |

Parse: the bare token `deep` anywhere sets the tier (default `quick`); the bare token `serial` anywhere turns on one-at-a-time
dispatch (step 3); a comma-separated list of dimension names is the override set. The eight names are `architecture`,
`fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`. Any other token — ask, don't guess.
The target repo is the current working directory unless the user names a path.

## 0. Run state — resume before you start

Every artifact this skill makes before step 6 lands in one state directory, so a run killed
mid-flight (session death, token limit, connection loss) resumes instead of re-paying for both
fan-outs. Derive it once from the **absolute path the user pointed at** — not a monorepo
subpackage you pick later, or the retry derives a different directory and finds nothing — and
use `$STATE` everywhere below:

    STATE="/tmp/audit-state/$(printf '%s' "<abs-path-the-user-named>" | tr '/' '-' | sed 's/^-*//')"
    mkdir -p "$STATE"

It holds `manifest.json`, `census.json`, `dispatch-<dim>.md` (or `dispatch-<dim>-<k>of<m>.md` per shard), `findings-raw.md`,
`findings-verified.md`, `report-path.txt`. Outside the audited repo on purpose — step 6's
report stays the only file you write there. Not the session scratchpad either: that path is
session-scoped, and the session dying is the case this exists for.

**Before the census**, read `$STATE/manifest.json`:

| manifest | Do |
|---|---|
| absent | fresh run — including when `census.json` is already there. A run that died before step 2 settled its dimensions has nothing worth resuming, and the census is cheap next to the auditors |
| `invokedAt`, `tier`, `dimensions` all match this invocation | **resume** — below |
| any of the three differs | different scope, state is not reusable: `rm -rf "$STATE"`, fresh run |

Write it at the end of step 2, once the dimension set is settled:

    {"invokedAt":"<abs path the user pointed at>","repo":"<abs path actually censused>",
     "tier":"quick|deep","dimensions":["architecture", ...],"date":"YYYY-MM-DD"}

The two paths differ only on a monorepo, where step 2 asks which package and re-censuses it.
Match on `invokedAt` — that is what the user typed both times — then take `repo` from the
manifest and **do not re-ask the monorepo question**; it was already answered.

`dimensions` = every dimension that will own a `### <dimension>` block (or its shard blocks) in `findings-raw.md`:
the auditor-dispatched set, plus a dimension you filed from the census yourself (step 2's
no-test-infrastructure case). Skipped dimensions are not in it.

**Resuming is per-agent, not per-stage** — reuse everything already bought:

- `census.json` present and parses → skip step 1.
- `findings-raw.md` present → only the manifest dimensions with **no** `### <dimension>` block
  in it still need running: dispatch the auditor, or re-file the census-derived finding. Each
  block already there is that reply, verbatim; reuse it as-is. Match the header line exactly — `### db · shard 1/3` is not `### db`.
- Sharded dimensions (step 3), whether or not `findings-raw.md` exists yet: `m` comes from the `dispatch-<dim>-<k>of<m>.md` filenames. All `m` files
  present → reuse them, never re-plan; the dimension is done only when all `m` `### <dim> · shard <k>/<m>` blocks exist, and only the missing `k`
  are re-dispatched, from their saved files. Fewer than `m` files and no shard block (died while writing them) → delete them and re-plan the dimension.
- `findings-verified.md` present → step 4 dispatches a skeptic **only** for post-dedupe
  Critical/Important findings whose `file:line` has no verdict line in it.
- `report-path.txt` present → that run reached step 6. If the report at that path exists the
  run finished: say so and stop unless the user wants a fresh one. If it does not, write the
  report at **that same path** — never re-derive a `-2` suffix.

Say in one line what you reused and what still has to run.

## 1. Census — get the facts

Run the bundled census (no dependencies of its own, reads only; it optionally invokes knip and jscpd when they are already installed — never
downloads them). knip loads, and so executes, the audited repo's own config files (`knip.json`, `vite.config.*`, …). It lives next to this skill;
use the skill's own base directory:

    node "$CLAUDE_SKILL_DIR/census.mjs" <repo-path> > "$STATE/census.json"

Give that Bash call an explicit `timeout` of 300000 ms: the `deadCode` section can take up to ~4 min on a large repo (120 s per tool), past the
default Bash timeout.

`$CLAUDE_SKILL_DIR` = this skill's base directory, handed to you when the skill loads (e.g.
`~/.claude/skills/audit`) — substitute the real absolute path, never one from another machine.
`<repo-path>` defaults to `.`. Output is one JSON object on stdout, tens of thousands of bytes
on a real repo: it goes to `$STATE` (step 0), never inside the audited repo. Pull fields from
that file; never paste the whole census into a dispatch or into chat.

Top level: `repo`, `generatedAt`, `git` (false = not a git work tree), the eight sections below, and `errors` only when something failed.

| Section | Fields |
|---|---|
| `inventory` | `fileCount`, `locByLang` (extension → LOC; key `""` = extensionless), `biggestFiles[]` (`path`, `loc`; top 20), `skippedForSize` |
| `boundary` | `feDirs[]`, `beDirs[]`, `sharedTypeFiles[]`, `crossImports[]` (`from`, `to`; capped at 50), `crossImportCount` |
| `db` | `deps[]`, `schemaPaths[]`, `sqlFiles[]`, `queryHits[]` (`path`, `count`), `dataFiles[]` (`path`, `bytes`, `walBytes`; SQLite-style files found by their own walk, gitignored ones included, largest first, top 20) |
| `tests` | `testFileCount`, `sourceFileCount`, `runners[]`, `testDirs[]`, `zeroTestDirs[]` |
| `docs` | `docs[]` (`path`, `links`, `deadLinks[]`, `staleAgainst[]`) |
| `security` | `envFiles[]`, `lockfile` (bool), `manifestAgeDays`, `grepHits` (keyed by the literals `eval(`, `child_process`, `exec(`, `dangerouslySetInnerHTML`, `pickle.loads`, `yaml.load(` → `{path, count}[]`) |
| `meta` | `churnTop[]` (`path`, `commits`; empty when the top-level `git` is false), `entryPoints[]`, `priorAudits[]` (**string-sorted, NOT newest first** — see step 3b), `workspaces` (`type`, `packages[]`) |
| `deadCode` | `applicable` (`reason` when false — no `package.json` at the root), `tools.knip` / `tools.jscpd` (`status`: `ran` \| `not-installed` \| `timed-out` \| `failed`, plus `source`, `version`, `secs`, `message`), `unusedFiles[]` (cap 50) + `unusedFileCount`, `unusedExports[]` (`path`, `name`, `line`; cap 50) + `unusedExportCount`, `unusedDeps[]` (`name`, `manifest`, `dev`), `unlistedDeps[]` (`name`, `path`; cap 20) + `unlistedDepCount`, `dupes[]` (`lines`, `a`, `b`; cap 30) + `dupeCount`, `dupePercent`. The list fields are present only for a tool whose status is `ran` (knip's lists for knip, the `dupe*` fields for jscpd) |

A section that throws is **omitted from the output entirely** — its key is absent, and the
reason lands under `errors.<section>: "<message>"` — while every other section still prints. So
an absent section is ambiguous on its face: it means either "nothing to report" or "the
measurement broke", and only `errors` tells you which. Treat a dimension's excerpt as
**missing, not empty** whenever its `errors` key is present, say so in its dispatch, and see
step 2's failed-section rule before deciding anything is skippable. The script exits non-zero
only when the repo path does not exist.

**Script failure** (non-zero exit, or stdout that will not parse as JSON): don't retry twice
and don't invent numbers. Dispatch **one** `Explore` agent to approximate the census — file
count, biggest files, FE/BE dirs, DB signals, test files and runners, docs, entry points —
run the pipeline off its answer and stamp the header `census unavailable — figures approximated`.

## 2. Recon — pick the dimensions (in-model, no subagent)

Read the census, then apply this table. `architecture`, `bugs` and `security` always
run; the other five are signal-gated.

| Dimension | Applicable when | When not |
|---|---|---|
| `architecture` | always | — |
| `fe-be` | `boundary.feDirs` **and** `boundary.beDirs` both non-empty | skip |
| `db` | any of `db.schemaPaths`, `db.sqlFiles`, `db.queryHits` non-empty (`db.deps` alone never counts — below) | skip |
| `runtime` | `boundary.beDirs` non-empty, **or** `db` is applicable | skip |
| `tests` | `tests.testFileCount > 0` **or** `tests.testDirs` non-empty (`tests.runners` alone never counts — below) | **no auditor** — file the finding yourself (below) |
| `docs` | `docs.docs` non-empty | skip |
| `bugs` | always | — |
| `security` | always | — |

**A skipped dimension is never a passing grade.** No auditor runs for it, its report-card
grade is `—`, and it is named in *Not covered* with the census reason. `A` means "audited and
clean"; `—` means "nobody looked" — never let a skip read as a clean bill of health.

**Fixture-only signal skips too.** A signal above can be non-empty and still mean nothing:
if every path behind it sits under a fixture or test-data directory (`test/fixture`,
`fixtures`, `__fixtures__`, `testdata`, `test/data`), skip the dimension anyway, reason
"signal was fixture-only" — the same skip as above, not a competing rule. One real,
non-fixture path in the signal still establishes applicability and dispatches normally.
Not every applicability signal has a path to test this way, though. `db.deps` is a list of
dependency names, not paths, so the test above can't reach it — `db.deps` alone never
establishes `db`'s applicability. Check `db`'s three path-bearing signals instead —
`db.schemaPaths`, `db.sqlFiles`, `db.queryHits` — against the same test: if all three are
empty or fixture-only, skip `db` as fixture-only regardless of what `db.deps` holds, recorded
in *Not covered* the same way as any other fixture-only skip. A repo that declares a DB
dependency but only exercises it inside test fixtures has nothing for a `db` auditor to
read — that's correct, not a workaround. `tests.runners` is path-less for the same reason and
gets the same treatment: judge `tests` on `testFileCount` and `testDirs`, never on a runner
config alone.

**An empty `db.deps` vetoes `db`, whatever the path signals say.** `db.queryHits` is a bare
grep for query-shaped text, so in a package with no datastore at all it fires on ordinary
code — a `query` state variable behind a search box, an `onSelect(` handler — and those hits
alone would dispatch a `db` auditor at a repo holding no database, which then grades `A` for
"audited and clean". That is the false-clean this skill exists to prevent, arriving through the
front door. So: when `db.deps` is empty **and** `db.schemaPaths` and `db.sqlFiles` are both
empty, skip `db` no matter what `db.queryHits` holds — reason "no datastore in scope; queryHits
were grep false positives", and **name the specific hits and what they actually were** in *Not
covered*, so the skip is auditable rather than a bare assertion. Note the asymmetry with the
rule above, and keep both: `db.deps` alone never establishes applicability, and an empty
`db.deps` plus no schema/SQL paths actively removes it. A declared DB dependency with real
schema or SQL paths still dispatches normally.

**A failed census section is not "no signal".** Because a section that threw is absent from
the output (step 1), a broken `boundary`, `db`, `docs` or `tests` section looks identical to a
repo with nothing to find — and the gate above would skip it as `—`. Never let it. When
`errors.<section>` is present for the section a dimension reads, that dimension **runs**:
dispatch it with the `errors` text where its census excerpt would go (the templates tell the
auditor to fall back to its own reads), and name the census failure in *Not covered* so the
report shows the measurement failed rather than implying there was nothing there. A dimension
reading as clean because the census broke is the single outcome this skill exists to prevent.

**User override wins both ways.** A named dimension runs even with no census signal — dispatch
it, telling the auditor the census found no signals, so `No findings.` is a correct answer. An
unnamed one does not run even when applicable (report `—`, reason "not requested").

**No test infrastructure** (`tests.runners` empty, `tests.testFileCount` is 0, no override):
spawn no `tests` auditor — nothing exists for one to read. File this finding into the pipeline
from the census alone, pointed at whatever root manifest the repo has, then grade `tests` on it:

    Important | tests | package.json:1 | No test infrastructure: 0 test files and no runner config across <sourceFileCount> source files | census tests.testFileCount=0, tests.runners=[]

Append that line to `$STATE/findings-raw.md` under a `### tests` block, like any auditor's —
a resume rebuilds the finding set from that file and must not lose it.

**Monorepo** (`meta.workspaces.type` is not null): ask **one** `AskUserQuestion` — which
package, or all. Options: each `meta.workspaces.packages` entry (globs like `packages/*`
resolved to the real directories they match), or the marker's name when that list is empty,
plus "all". On a single package, **re-run the census against its directory** — `census.mjs`
takes any subdirectory and re-bases churn to it — and use that census from here on. Ask once,
never per dimension. The re-run is the same Bash call as step 1, with the same explicit 300000 ms `timeout`.

**Too little to audit** — `inventory.fileCount` under 10, or `inventory.locByLang` summing
under 200 LOC: say so, give both numbers, stop. No fan-out and no report unless asked.

## 3. Fan-out — one auditor per dimension, one parallel batch (not under `serial`)

Dispatch every applicable dimension in a **single message** carrying one Agent call
each. They are independent; running them in sequence wastes the whole design — except under `serial`, below.

**Batch in waves of at most 20.** The harness enforces a hard concurrent-subagent cap — 20
unless `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` says otherwise — and every call past it is
refused outright ("Do not retry"), not queued. Count the Agent calls before sending them; if
the total exceeds the cap, send a full wave and then send the remainder as slots free. This
bites hardest at step 4, where one skeptic per Critical/Important finding routinely clears 20:
a 2026-09-06 deep run sent 26, had 5 refused, and hand-queued them across three later turns.

**Under `serial`** (the token in the invocation): one Agent call per message — wait for its result and checkpoint it (3c for an auditor, the verdict
line for a skeptic) before sending the next. Order: dimensions as `manifest.json` lists them, a sharded dimension's shards in `k` order; at step 4, skeptics in
post-dedupe finding order. For a weak plan: a usage limit then costs at most the one agent in flight, not a whole wave.

**Stop on a usage limit (both modes, steps 3 and 4).** An Agent call that errors on a usage, rate or session limit, or whose returned text is such a
limit notice ("You've hit your … limit · resets …") instead of finding lines or a verdict — a brief rate limit included — ends dispatch: no retry,
no next wave, no next serial agent. In this order:
1. Checkpoint every reply that did succeed (in parallel mode, the rest of that wave).
2. Write nothing for the limit-failed agent — no `checkpoint.mjs`, no hand-written block, no verdict line; any of them reads as done on resume.
3. End the run: no step 4 after a step-3 stop, no merge, grade, report or `report-path.txt`, and keep `$STATE` — never `rm -rf` it.
4. Tell the user in one line what finished, what is left, and to re-run `/audit <same arguments>` after the limit resets — adding `serial` if this
   run was not already serial. Best-effort: the limit may cut off this turn too; the edge-case "Run interrupted" row covers that.

The concurrent-subagent cap refusal above is not a limit stop: send the remainder as slots free.

**Agent type: `Explore`** — read-only by construction (no Edit/Write), and still carrying
Bash/Grep/Glob for the repo-wide searches and the deep-tier enumeration below. If `Explore` is
unavailable, use `general-purpose` plus one line: "You are read-only — no edits, no writes."

**Assemble each dispatch into a file, then hand the auditor its path** — do not paste the
template text into the Agent call. The eight templates run ~90 lines each, so pasting means
reading ~530 lines of `references/dimensions.md` into your own context just to retype it,
every run. Instead write `$STATE/dispatch-<dimension>.md` per dimension (per shard when sharded, below), splicing the pieces
below with a short script rather than by hand, and give each Agent one instruction: read that
file in full, follow it exactly, obey its output contract, dispatch nothing, write nothing. The
auditor receives byte-identical text either way — this only keeps it out of your context.

Assemble each dispatch in this order and add **nothing else** — above all no output contract
of your own: each template ends with one, and a rival is how a 15-line reply becomes 200.

1. **Frame** — three lines: the repo's absolute path, `Tier: quick|deep`, `Dimension: <name>`.
2. **`### Documented conventions — NOT defects`** — see *The conventions brief* below. Write it
   once, reuse it verbatim in all eight dispatches.
3. **`## Severity rubric`** from `references/dimensions.md`, verbatim, once per dispatch.
   It lives only in that one section — do not paraphrase it.
4. **`## <dimension>`** — that dimension's whole section from
   `references/dimensions.md`, verbatim, `### Role` through `### Output contract`.
5. **The three splices**, each immediately after the italic placeholder paragraph that
   asks for it (the templates mark all three):
   - *census excerpt* → a fenced `json` block holding **only** this dimension's fields
     per the map below, plus the top-level `git` flag, plus any `errors.<section>` key
     covering those fields. Never the whole census.
   - *file list* → the line `Tier: <quick|deep>`, then a `Resolved file list (<N> files)`
     heading, then the paths one per line. Resolve them from the census using that
     template's own sampling rule for the active tier — the template states the rule, you
     supply the paths. Deep tier is different: see *Deep tier* below.
   - *known findings* → the raw finding lines for this dimension from step 3b, or the
     literal word `none`.
6. **Code index line — only when `<repo>/.codegraph/` exists.** Append verbatim: "This repo
   has a CodeGraph index. Before grep or reading a file to find a symbol, its callers or a
   call path, run `codegraph explore \"<symbols or question>\" -p <repo>` (Bash) — one call
   returns the symbols' source plus who calls them. Use grep for literal strings, Read for a
   line range you already know." Subagents do not inherit the habit from any CLAUDE.md: the
   2026-10-24 deep runs over four indexed repos made 18 codegraph calls against 878 greps
   across 59 subagents, none of whose dispatches mentioned it.

### The conventions brief

**Before dispatching anything, spend one pass reading what this repo says about itself, and
splice the result into every dimension.** The census measures *shape* — counts, paths, churn —
and says nothing about *intent*, so an auditor handed only census data has to infer design
intent from source. It routinely infers wrong in the same direction: it reads a deliberate,
documented decision as a defect. Those findings look strong (they cite real code), survive
into the skeptic pass, and are refuted there at full price — a third of one run's verification
budget went to refuting three conventions the repo had written down, one of them stated in a
source comment the auditor had open.

Read, in this order, and stop when you have enough: the repo's `CLAUDE.md` / `AGENTS.md`
(root and `.claude/`), any doc it points at for conventions, and the root `README`. Then write
a short block — a dozen lines, not an essay — stating only decisions that would otherwise read
as defects. Each line is the rule plus **where it is written**, so an auditor can weigh it
rather than take your word:

- **Deliberate omissions.** Platforms, themes, viewports, browsers, features the project has
  ruled out of scope. An auditor that does not know will file every one of them.
- **The testing architecture, always — this is the line most worth getting right.** Whether the
  package has a DOM/browser test environment at all, and what the project's convention is about
  what gets tested and what does not (e.g. "pure logic lives in tested `*.ts` modules, JSX is
  untested by design"). Without it the `tests` auditor files every unrendered component and
  every untested hook as a coverage gap, and each one is correct about the absence and wrong
  about it being a gap. Confirm it from the package's own `package.json` and test config, not
  only from prose — a stated convention and an installed jsdom disagree sometimes.
- **Structural choices the project has already argued.** A single global stylesheet, a monolith
  kept on purpose, a hand-maintained mirror with a stated reason, a documented duplication.
- **Language/module rules that differ per package.** Import extensions, module resolution,
  naming traps the repo warns about.
- **Data scale, whenever `db` or `runtime` runs.** One line: the largest real data volume the
  repo, its docs or the user's memory names (row counts, database size, "production holds X"),
  with where it is written; else the largest `db.dataFiles` entry, labelled "local copy, real
  size unknown". Auditors read code, not data, so without this line every query is judged at
  fixture size and a 40-second production read passes as fine.
- **Size premises, as premises.** A documented performance or caching trade-off whose reason is a
  size claim ("cheaper than the cache row", "the table stays small", "fast enough") goes in as
  "premise to check at the stated data scale", never as a settled convention. An auditor told a
  choice is deliberate will not re-weigh its premise unless the brief asks it to.

Two boundaries on this. It is a brief, **not a shield**: a convention explains a choice, it
does not immunise it, so tell the auditor a documented decision can still be reported when the
evidence is that it is actively costing something — just never reported *as a surprise*. And
it is not licence to pre-judge findings: state what the repo says, not what you expect the
auditor to conclude.

| Dimension | Census excerpt = |
|---|---|
| `architecture` | `inventory.fileCount`, `inventory.locByLang`, `inventory.biggestFiles`, `meta.churnTop`, `meta.entryPoints`, `meta.workspaces`, all of `deadCode` |
| `fe-be` | all of `boundary` |
| `db` | all of `db` |
| `runtime` | `db.deps`, `db.dataFiles`, `db.schemaPaths`, `boundary.beDirs`, `meta.entryPoints`, `meta.churnTop` |
| `tests` | all of `tests`, plus `meta.churnTop` |
| `docs` | `docs.docs` |
| `bugs` | `meta.churnTop`, `meta.entryPoints`, `inventory.fileCount`, `deadCode.applicable`, `deadCode.tools.knip`, `deadCode.unlistedDeps`, `deadCode.unlistedDepCount` |
| `security` | all of `security`, plus `meta.entryPoints` |

**Deep tier.** The census emits no file list (`inventory` holds counts; `feDirs` /
`zeroTestDirs` hold directory names), so where a deep rule says "every file under X" or
"every file the census counted", hand over the census-named **directories** instead of
paths, plus this line: "Enumerate these yourself with Glob, skipping the census's own skip set
— `.git`, `node_modules`, `dist`, `build`, `vendor`, `coverage`, `.next`, `.venv`, `target`,
lockfiles and binary assets — and treat that enumeration as your file list." Name whatever it
still excludes in *Not covered*. Shard a large scope — ~150 paths per agent when you hold
paths, else a split of the directory set — same dimension and template plus `Shard <k> of <m>`,
so the template's "treat your shard as complete" rule lands. All shards ride the one batch (under `serial`, one at a time).
Each shard gets its own `$STATE/dispatch-<dimension>-<k>of<m>.md` (no plain `dispatch-<dimension>.md`), and all `m` are written before any shard
of that dimension is dispatched, in either mode — the saved files are the shard plan a resume reuses.

**Size deep shards by source volume, not by directory count.** Measure each census-named
directory once (`git -C <repo> ls-files -- <dir> | xargs wc -c`, skip set excluded, tests
excluded for every dimension but `tests`) and pack directories into shards of roughly
**500 KB of source** each — a soft target, at most 6 shards per dimension, still inside the
20-agent wave cap. A shard's cost grows with the square of its context, because every tool
turn replays everything it has read: in the 2026-10-24 deep runs the 15 shards that ran 35+
tool turns spent 52% of all subagent context (44.5M of 85.7M) and peaked near 200k, so two
half-size shards cost less than one big one even after the second preamble (~17k) and the
extra hand-back turn here. The 500 KB figure is a first calibration — check it against the
next deep run's per-shard tool-turn counts.

### 3b. Prior report (re-runs only)

`meta.priorAudits` is the candidate list. It lists only `<repo>/audits/`, so also run
`git ls-files "*/audits/*-audit.md"` (and a `find` for untracked ones). A run scoped to one workspace package writes its
report under that package (`apps/web/audits/`), and a whole-repo re-run that misses it grades as a first audit. Add any such
report to the candidates and name its scope in the report header. **No candidate at all means a first audit** — skip this step and
pass every auditor `none`. Otherwise pick the newest **yourself, never
`meta.priorAudits[0]`**: that array is sorted as a string, so `…-audit.md` sorts ahead of
`…-audit-3.md` and index 0 is the day's *first* report, not its latest. Parse each entry's
`YYYY-MM-DD` and its `-N` suffix (absent = 1); take the highest date, then the highest suffix.
From that file read **only** the finding lines: the Minor table's rows (four columns, no evidence),
and the 5-field header line each Critical/Important entry begins with (step 6 mandates that shape). Never the prose.
Also read every row of its *Still open from last audit* table, whatever its Status. A finding that
was still open last time must stay in the chain, or it drops out of the record after one re-run.
In a report older than that table, the section is a bullet list: from each bullet, take its
`file:line`, claim and dimension, plus the severity if the bullet names one, else `Minor`. Skip the
section's prose.

Split the whole list by `<dimension>`. A dimension that runs this time gives its auditor its own
findings and nothing else. A dimension that does not run this time (not requested, or skipped in
step 2) dispatches nothing. Its findings are **carried**, and step 4 handles them. Keep each
finding's original severity: step 4 needs it to restore a `still-open` confirmation's grade.

### 3c. Checkpoint every reply

As each auditor returns, append its reply to `$STATE/findings-raw.md` **before** doing anything
with it:

    ### <dimension>
    <the auditor's reply, verbatim — its finding lines, or `No findings.`>

Verbatim and un-merged: a resume re-parses this file as step 4's input, and a reflowed line is a
corrupted finding. One `### <dimension>` block per dimension, written once; a sharded dimension
writes one `### <dimension> · shard <k>/<m>` block per shard instead, so a resume can tell which shards are done.

**Copy the reply from disk, never re-type it.** The Agent result names the auditor's `agentId`; run
`node "$CLAUDE_SKILL_DIR/checkpoint.mjs" <agentId> "$STATE/findings-raw.md" --header "<dimension>"`
(a shard: `--header "<dimension> · shard <k>/<m>"`). It reads the reply out of the subagent's own transcript and appends it verbatim, so the
reply enters this context once, as the Agent result, instead of a second time as a heredoc you emit — the 2026-10-24 backlog-manager deep run paid
for every reply twice, once in context and once as output tokens. Only when it exits non-zero (no transcript, no reply found) fall back to writing
the block by hand — never for an agent that failed on a usage limit (step 3's stop rule); a transcript ending on a limit notice exits non-zero.

## 4. Merge, verify, rank

### Parse each finding line

Auditors reply in one format, or with the single line `No findings.`:

    <severity> | <dimension> | <file>:<line> | <claim> | <evidence>

**Split on the first four `|` only; the fifth field is the entire remainder, unsplit.** Claim
and evidence are prose and may legitimately contain a pipe — a naive split-on-every-pipe turns
one finding into six fields and corrupts it. So: severity = before the 1st `|`; dimension =
between 1st and 2nd; `file:line` = between 2nd and 3rd; claim = between 3rd and 4th; evidence =
everything after the 4th `|`, verbatim. Trim each field.

A line with fewer than four `|`, a third field with no `:`, or a severity outside
`Critical` / `Important` / `Minor` / `still-open` is malformed: reproduce it verbatim under
*Refuted*, marked `unparsed`. Never guess its fields, never drop it silently.

### Dedupe

Two findings citing the same file with lines within ±3 are one finding: keep the higher
severity and the more concrete evidence, and record both dimensions (`db+bugs`). A `still-open`
line dedupes the same way and loses to a new `Critical`/`Important` about the same place.
Restore each surviving `still-open` to the severity it carried in the prior report (step 3b).

### Reconcile with the prior report

Skip this on a first audit. Otherwise, sort every prior finding from step 3b into exactly one of
these outcomes, taking the **first row that applies**, top to bottom. A prior finding **matches** a line from this run when that line names the same file
with a line number within ±3 of the prior one, or when the line's evidence ends with
`(was <file>:<line>)` and that names the prior finding. A **new** (Critical/Important/Minor) line within ±3 matches only when its claim
describes the same defect. Two different bugs in neighbouring lines are not one finding, and a positional match alone once
kept a fixed Loading-state bug "still open" through an unrelated logs bug three lines away (ixray, 2026-11-06). A `still-open` line
or a `(was …)` reference needs no claim check.

| Prior finding | Outcome |
|---|---|
| a `still-open` or new line from this run matches it | **still open** (re-checked). Dedupe above already placed it: in the Still-open table, or merged into a new finding that beat it |
| its dimension did not run this time | **carried**, `not re-checked — dimension not run` |
| its dimension's auditor returned 15 lines (the cap) | **carried**, `not re-checked — auditor at line cap` |
| otherwise | **resolved**: its auditor was handed it, re-checked it and dropped it, which the template allows only when the claim no longer holds |

The cap case is not "resolved" because an auditor that ran out of lines may simply have dropped
the confirmation. A carried finding goes in the Still-open table and is **not graded**: nobody
looked at it this run.

### Verify (skeptic pass)

Every **Critical** and **Important** finding, post-dedupe, gets one skeptic subagent.
Dispatch them **all in one parallel batch** — in waves of at most 20, per the cap in step 3;
this is the step that most often exceeds it — `Explore` again. Under `serial`, one at a time, in post-dedupe finding order; a usage limit stops
the pass per step 3's stop rule. Prompt:

> Re-read the code around `<file>:<line>` in `<repo>`. A prior auditor claims: "<claim>". Its
> stated evidence: "<evidence>". Your job is to **refute** this, not to confirm it — read the
> actual lines, and follow the callers when the claim depends on them. Default to REFUTED
> whenever you are uncertain: an unproven finding is worse than a missing one. Reply with
> exactly one line and nothing else — `UPHELD | <reason>` or `REFUTED | <reason>`. If the
> code you read contains a secret value (key, password, token), your reason names its
> identifier and writes the value as `<REDACTED>` — never the value itself.

Append step 3's code index line to this prompt too when `<repo>/.codegraph/` exists — "follow
the callers" is the query it answers in one call.

- **UPHELD** → keeps its severity; the reason becomes its *verification note*.
- **REFUTED** → moves to the *Refuted* appendix with the refutation text, and is
  **excluded from the grade**.
- **Minor** findings get no skeptic and are labeled `unverified` in the report.
- **Census-derived findings you filed yourself** — step 2's no-test-infrastructure line, or any
  finding whose evidence is a census field, not a claim about code — get no skeptic and are
  labeled `census-verified`. A fact the script measured is not an LLM claim to refute, and a
  skeptic sent to `package.json:1` would default to REFUTED and hand a zero-test repo an A.
- **still-open** findings get no skeptic either — the auditor's re-check of the cited
  `file:line` *is* their verification. They are listed **only** under *Still open from last
  audit*, never repeated in Critical/Important, but they do count toward the grade.

**Checkpoint each verdict.** As each skeptic returns, append one line to
`$STATE/findings-verified.md`:

    <file>:<line> | UPHELD|REFUTED | <reason>

Findings that get no skeptic — Minor, `census-verified`, `still-open` — get no line; there is
nothing to re-run for them. A skeptic that failed on a usage limit gets no line either (step 3's stop rule). On a resume, any finding already
listed here keeps its recorded verdict and is not re-dispatched.

### Rank

Critical, then Important, then Minor. Within a severity, order by dimension in this
fixed order: `architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`.

## 5. Grade

Per dimension, on **post-verification** counts — refuted excluded; `census-verified` counted,
still-open counted at its restored severity, carried (`not re-checked`) excluded:

    score = 10·Critical + 3·Important + 1·Minor
    A = 0   ·   B ≤ 2   ·   C ≤ 6   ·   D ≤ 12   ·   F > 12

A dimension that ran and found nothing is **A**. A dimension nobody audited gets **`—`**
and is excluded from the overall grade.

**Overall** = the worst grade among the dimensions that ran. Bump it **one letter better** only
when **both** hold: more than one dimension ran, **and** exactly one dimension holds that worst
grade. One bad area is not the whole system's verdict — but on a single-dimension run there is
no rest-of-the-system to weigh it against, so `/audit security` reports security's own grade,
unbumped. Two or more dimensions tied at the worst grade: no bump either.

The ladder is A · B · C · D · F — **there is no E**, so a lone F bumps to D, and **A never
bumps** (it is already the top).

*Example:* security 1 Critical + 1 Minor = 11 → D; tests 2 Important = 6 → C; rest A or B; `db`
skipped (`—`). Six ran, D held by one → **overall C**; state the bump in the report card.

## 6. Write the report

Path `<repo>/audits/YYYY-MM-DD-audit.md`, where `<repo>` is the path you censused and the date
is today's local one. If that file exists insert `-2` before `.md`, then `-3`, and so on —
never overwrite a prior report. Create `audits/` if missing. It is the only file you write in
the audited repo. Write the chosen path to `$STATE/report-path.txt` **before** writing the
report itself, so an interruption between the two does not shift the suffix on the retry.

**Assembling the report by script splices auditor text — so never as a replacement string.**
`String.prototype.replace(placeholder, text)` reads `` $` ``, `$'`, `$&` and `$1` inside `text` as
patterns, and finding lines quote shell metacharacters all the time: on 2026-10-15 one ``($`, …)``
in a security finding pasted the whole report prefix into the Minor table, twice. Pass a function
(`.replace(ph, () => text)`), or concatenate. Same for `sed` with untrusted text in the RHS.

Sections in exactly this order, all nine always present; an empty one says `None.`
rather than disappearing:

    # Audit — <repo name> — YYYY-MM-DD
    header: tier (plus `serial` when this invocation used it) · dimensions run · dimensions skipped · census topline (files, LOC,
    top languages) · `dead-code tools: knip <status>, jscpd <status>` (`dead-code tools: n/a — no package.json` when
    `deadCode.applicable` is false; `dead-code tools: measurement failed — <errors.deadCode>` when the section errored; append
    `install knip / jscpd for measured dead code` when either status is `not-installed`) · prior report link or "first audit" · the
    "census unavailable — figures approximated" stamp when step 1 fell back
    ## Report card
    | Dimension | Grade | C / I / M | Note |  one row per dimension, skipped ones
    included with grade `—` + census reason; then overall grade and the bump applied.
    ## Critical findings
    each entry MUST begin with the auditors' own 5-field line —
    `<severity> | <dimension> | <file>:<line> | <claim> | <evidence>` — as its header line,
    then prose beneath: failure scenario + verification note (the skeptic's UPHELD reason,
    or `census-verified`). Step 3b re-reads that exact line, so never reflow or reword it.
    ## Important findings
    same shape, header line included.
    ## Minor findings
    table only — severity, dimension, `file:line`, claim — every row `unverified`.
    ## Still open from last audit
    table only — | Severity | Dimension | file:line | Claim | Status | — severity is the
    restored one, Status is `re-checked` or `not re-checked — <reason>` (step 4's reconcile).
    A re-checked row cites this run's `file:line` and claim, a carried row the prior report's.
    Rows in step 4's rank order: severity, then the fixed dimension order.
    Step 3b re-reads every row, so keep the columns. `None.` on a first audit.
    ## Resolved since last audit
    table only — | Severity | Dimension | file:line | Claim | — each prior finding step 4
    marked resolved, cited as the prior report cited it. `None.` on a first audit.
    ## Refuted
    appendix: the finding, then the skeptic's refutation. Malformed auditor lines go
    here too, verbatim, marked `unparsed`.
    ## Not covered
    the honesty section — what this run did not look at:
      - each dimension skipped in step 2, with its census reason
      - quick tier: how many of `inventory.fileCount` files were in no sampling list
      - dimensions whose auditor hit its 15-line cap (there may be more there)
      - how many prior findings were carried `not re-checked`, and why
      - `inventory.skippedForSize` files excluded from content stats
      - "no churn data (not a git work tree)" when the census's `git` is false
      - any section that failed (`errors.<section>`)
      - deep tier: whatever the auditors' own Glob enumeration left out

## 7. Chat output

Four things, then stop:

1. **One verdict line** — dimensions run, counts per severity, overall grade, and on a re-run
   the reconcile counts. E.g. `7 dimensions · 1 Critical, 4 Important, 9 Minor · overall C ·
   vs last: 3 still open, 5 resolved, 2 not re-checked`.
2. **The Critical findings inline**, one `file:line — claim` per line. Importants get a count
   only; they are in the report.
3. **The report path.**
4. **One offer, once:** "promote these to the backlog?" Its first option is **group and file
   all** — Importants stand alone, Minors grouped by the area of code or theme they share,
   every finding in exactly one item, findings an open item already covers added to it rather
   than duplicated. The other options: pick findings yourself, or file nothing. On a pick, use
   the `backlog-capture` skill per item. Never file anything unasked. Grouped-file-all leads
   because all four 2026-10-24 deep runs ended with the user asking for exactly that.

No census dump, no methodology recap, no per-dimension prose — the report is the long form.

**Check the written report before dropping state:** exactly one `# Audit` heading, the nine `##`
sections once each, and the Minor-table, Still-open and Resolved row counts equal to what step 4
produced. Every prior finding from step 3b appears exactly once: in Still open, in Resolved, or
merged into a new finding. The
inputs to rebuild it live only in `$STATE`; delete them first and a corrupt report can only be
repaired by hand, as the 2026-10-15 backlog-manager run had to.

Then drop the run state — `rm -rf "$STATE"`, and only ever a path under `/tmp/audit-state/`.
The report is the durable artifact; state left behind makes the next run look like a resume.

## Edge cases

| Situation | Do |
|---|---|
| Not a git work tree (`git: false`) | Everything still runs. `meta.churnTop` is empty, so churn-based sampling falls back to `inventory.biggestFiles` / `meta.entryPoints`; say "no churn data" in *Not covered*. |
| Empty / near-empty repo | Under 10 files or under 200 total LOC: "too little to audit", give the numbers, write no report unless asked. |
| User overrode an inapplicable dimension | Run it anyway. Tell the auditor the census found no signals; `No findings.` or "not applicable — verified" is a correct answer, and grades A. |
| Huge repo on quick tier | Sampling is the design, not a bug. Do not silently widen it — name the uncovered file count in *Not covered* and offer `deep`. |
| A census section failed (`errors.<section>`) | **Not a skip.** Dispatch that dimension with the `errors` text in place of its excerpt — the templates tell the auditor to fall back to its own reads — and name the failure in *Not covered*. See step 2. |
| Run interrupted (session died, token or usage limit, connection dropped) | Re-invoke with the **same** tier and dimensions. Step 0 finds `$STATE/manifest.json`, reuses the census and every checkpointed auditor/skeptic reply, and re-dispatches only what is missing. A different tier or dimension set wipes the state and starts fresh. `serial` is not part of that identity: add it to finish a run under a tight usage limit, one agent at a time. |
| Partial re-run (`/audit security` after a full audit) | Only security's prior findings go to an auditor. Every other dimension's prior findings are carried into Still open as `not re-checked — dimension not run`. They are never dropped and never marked resolved. |
| An auditor returns `No findings.` | That dimension ran and is clean **at this tier**: grade A, with the tier's scope stated in *Not covered*. Distinct from a skipped `—`. |
