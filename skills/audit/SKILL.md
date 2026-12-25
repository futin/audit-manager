---
name: audit
description: >-
  Whole-repo weakness audit: one severity-ranked report (architecture, FE/BE seams, DB, runtime, tests, docs drift, bugs, security, vulnerable or outdated packages), file:line evidence, each dimension scored 0–100 with a letter A–F. Use for /audit [deep|<dims>], "audit this repo", "find weaknesses", "health check the codebase". Not for a diff, branch or PR — that is /code-review.
---

# /audit — whole-repo weakness audit

Point at any repo, get one severity-ranked report of its systemic weaknesses — architecture,
FE/BE seams, DB inefficiency, test gaps, docs drift, bugs, security, vulnerable or outdated packages — each finding backed by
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
| `/audit deep full` · `/audit deep full security` | deep | as above, ignoring the coverage ledger |

Parse: the bare token `deep` anywhere sets the tier (default `quick`); the bare token `serial` anywhere turns on one-at-a-time
dispatch (step 3). The bare token `full` ignores prior coverage when picking deep files. A comma-separated list overrides the dimensions.
The nine names are `architecture`,
`fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`. Any other token — ask, don't guess.
`dependencies` is **script-filed**: a script asks pnpm and files the findings, no auditor ever runs for it, and it is graded like any other dimension.

Three internal words, never typed by a person, come from `/improve` and the board: `--no-trace` (this audit is a round of a loop that already has its own
record: write no trace at all; the run's evidence capture and an `/improve` round's link to it are not part of the trace and are unchanged), `--trace <launchId>` (a board Measure session: beat that launch record, never create one) and `--tests-coverage <file>`
(an `/improve` round's fresh `tests-sync measure --json` file: pass it unchanged to every `census.mjs` call — step 1's and step 2's per-package re-run —
whose tests section then uses it instead of the committed stamp; a hand-run `/audit` has none and reads the stamp). They are not part of the
tier, dimension set or `full` identity above.

**Deep runs are incremental by default.** `audits/coverage.json` (the coverage ledger) records which files each dimension's auditors read, at which
content version. Deep runs prioritize changed files and their dependents, then backfill missing or stale reviews and sample other covered files.
No ledger, or one that cannot be used, runs full and says why. The quick tier keeps its own sampling: it
writes ledger entries but never reads them. `/audit deep security` uses the ledger for security only.
The target repo is the current working directory unless the user names a path.

## 0. Run state — resume before you start

Every artifact this skill makes before step 6 lands in one state directory, so a run killed
mid-flight (session death, token limit, connection loss) resumes instead of re-paying for both
fan-outs. Derive it once from the **absolute path the user pointed at** — not a monorepo
subpackage you pick later, or the retry derives a different directory and finds nothing — and
use `$STATE` everywhere below. When the user named no path, that is the working directory as `pwd -P` prints it:

    STATE="${AM_HOME:-$HOME/.audit-manager}/audit-state/$(printf '%s' "<abs-path-the-user-named>" | tr '/' '-' | sed 's/^-*//')"
    mkdir -p -m 700 "$STATE"

It lives under the audit-manager home (`AM_HOME`, default `~/.audit-manager`), never the shared `/tmp`, where another local user could create the
directory first and plant symlinks or dispatch files the run would trust. `-m 700` applies to the last directory only, so the home itself keeps its mode;
never `umask 077` here. When the `mkdir` fails, stop: report the path and suggest setting `AM_HOME` to a writable folder — never fall back to `/tmp`.

**Claim the state before touching it** — before reading `manifest.json`, clearing or resuming anything. One audit owns a state directory at a time; a second
session on the same one would corrupt it:

    TOKEN=$(node "$CLAUDE_SKILL_DIR/state-owner.mjs" claim --state "$STATE" --invoked-at "<abs path the user pointed at>")

When it exits non-zero, **stop**: it printed who holds the state and the `release-claim` command the user runs only after confirming that session is gone. Never
run `release-claim` yourself and never work around the block. The token is the run's credential: it is never written into `$STATE`, where every session on this
path could read it. Shell variables do not survive between Bash calls, so every Bash call that uses `"$TOKEN"` (steps 0, 3, 6 and 7 below, and `evidence.mjs abandon`) starts with that same claim line, as its
**first command**: the owner is found from the process that runs it, and the owning session gets its own token back at any time (another session cannot). The claim is
kept outside `$STATE` and keyed by its physical path; a crashed session's claim is taken over automatically, and a state path another checkout flattened onto is
refused.

It holds `manifest.json`, `census.json`, `dependencies.json` and `scope.json` (step 2), `prior.json` (step 3b, a markdown prior only), `priors-routed.json`
(step 3b), `census-findings.json`, `conventions.md`, `lists/` and `dispatch-<dim>.md` (or `dispatch-<dim>-<k>of<m>.md` per shard) in step 3,
`findings-raw.md`, `spans/` and `agents.json` (step 3c),
`findings-verified.md`, `findings.json` (step 4), `grades.json` (step 5), `report-path.txt`, `report-extras.json` and `coverage-stats.json` (step 6).
Outside the audited repo on purpose — step 6's report, its run.json and the coverage ledger stay the only files you write there. Not the session
scratchpad either: that path is session-scoped, and the session dying is the case this exists for.

**Before the census**, read `$STATE/manifest.json`:

| manifest | Do |
|---|---|
| absent | fresh run — including when `census.json` is already there. A run that died before step 2 settled its dimensions has nothing worth resuming, and the census is cheap next to the auditors |
| `invokedAt`, `tier`, `dimensions`, `full` all match this invocation | **resume** — below |
| any of the four differs | different scope, state is not reusable: `node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"` (it deletes the state under the claim and releases it), then `mkdir -p -m 700 "$STATE"`, claim again, fresh run. When cleanup refuses with `unpublished`, the old run's evidence is half published: **finish that run first**, never start a fresh one on top of it and never `rm -rf` the state — re-run `node "$CLAUDE_SKILL_DIR/record.mjs" <old manifest repo> --state "$STATE"` under the destination claim, or, when it refuses to resume or keeps failing to stage with the same error, `node "$CLAUDE_SKILL_DIR/evidence.mjs" abandon --state "$STATE" --token "$TOKEN"` (the publication-recovery bullet below), then run cleanup again |

Write it at the end of step 2, once the dimension set is settled:

    {"invokedAt":"<abs path the user pointed at>","repo":"<abs path actually censused>",
     "tier":"quick|deep","dimensions":["architecture", ...],"full":true|false,"serial":true|false,"date":"YYYY-MM-DD","testsOverride":true|false}

`testsOverride` is `true` when the user named `tests` and `false` when `tests` runs unnamed; leave the key out when `tests` is not in this run. It is not part of
the four-field resume identity (never compare it), and `scope.mjs` reads it to tell a census-filed `tests` dimension from an unknown one.

`dimensions` is in step 4's fixed order (`architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`).

`full` is the **requested** mode — whether the `full` token was typed — because it is all that is known before the census. The effective mode of each
dimension (delta, or full and why) lives only in `$STATE/scope.json`, which step 2's `scope.mjs` writes once; a resume reuses that file and never
recomputes it, so its buckets stay the ones the dispatch files were built from. `serial` is not part of the identity: on a resume, rewrite it to this
invocation's value (`runjson.mjs` reads it for the report header).

The two paths differ only on a monorepo, where step 2 asks which package and re-censuses it.
Match on `invokedAt` — that is what the user typed both times — then take `repo` from the
manifest and **do not re-ask the monorepo question**; it was already answered.

`dimensions` = every dimension that will own a `### <dimension>` block (or its shard blocks) in `findings-raw.md`:
the auditor-dispatched set, plus a dimension you filed from the census yourself (step 2's
no-test-infrastructure case). Skipped dimensions are not in it.
One exception: `dependencies` is listed whenever it was picked, also when its check then could not run, so the resume identity never changes. It is
script-filed and owns no `### <dim>` block, so a resume never waits for one.

**Resuming is per-agent, not per-stage** — reuse everything already bought:

- `census.json` present and parses → skip step 1's census. `scope.json` present → keep it: `scope.mjs` itself exits at once when it finds one.
- `dependencies.json` present → keep it, whichever `status` it holds, and do not ask the registry again: findings must not change halfway through a run.
- `findings-raw.md` present → only the manifest dimensions with **no** `### <dimension>` block
  in it still need running (`dependencies` never does): dispatch the auditor, or re-file the census-derived finding. Each
  block already there is that reply, verbatim; reuse it as-is. Match the header line exactly — `### db · shard 1/3` is not `### db`.
- Keep `conventions.md` and every existing file in `lists/`. Supply only missing inputs and re-run `dispatch.mjs` (step 3). It writes only the missing
  dispatch files, even if the run stopped partway through a shard set. A sharded dimension is done when all `m` `### <dim> · shard <k>/<m>` blocks
  exist in `findings-raw.md`. Re-dispatch only the missing `k` from their saved files.
- `findings-verified.md` present → step 4 dispatches a skeptic **only** for post-dedupe
  Critical/Important findings whose `file:line` has no verdict line in it, and a re-check only for a prior id with no `recheck` line.
- `report-path.txt` present → that run reached step 6. If the report at that path exists the
  run rendered its report: run the ledger and registration commands (step 6's fifth and sixth; the ledger writes the same entries again) and close the trace (its seventh), say the run
  had finished, and stop unless the user wants a fresh one. If it does not, redo step 6 from its first command at **that same path** — never re-derive a `-2`
  suffix.
- `publication.json` present and its `stage` is not `settled` → the deep run's evidence is half published (a crash or a failed staging during step 6's
  fifth command). Re-run only that command, `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE"`, under the destination claim — no auditor, no
  model work. It resumes from the journal: it never rewrites a ledger it already wrote and never recomputes the frozen facts. Until it settles, step 7's
  cleanup refuses (`unpublished`): the state is the last durable copy of the run's evidence. Give up publishing that run in two cases only: it refuses to
  resume (`refused to resume`: the dispatch facts or captured attempts changed since the run was finalized) and they cannot be restored, or re-running it
  keeps ending in `evidence: not staged` with the same error and that cause cannot be fixed. Then run
  `node "$CLAUDE_SKILL_DIR/evidence.mjs" abandon --state "$STATE" --token "$TOKEN"` (that Bash call starts with the claim line): it takes the state claim,
  refuses unless the resume really is refused or the last staging failed (a healthy resumable journal is never abandoned), stages nothing, keeps a ledger
  it had not written yet in the recovery journal (for `recover-ledger`), and settles the journal so step 7 can clean up. Say so in the summary.

Say in one line what you reused and what still has to run.

**The trace — what the board sees of a typed audit.** Unless `--no-trace` was given, run state exists now, so open the trace once (it only writes under
`~/.audit-manager`, or `$AM_HOME`, never in the audited repo, and warns and exits 0 on any failure; none of its calls ever blocks the run):

- `--trace <launchId>`: `TRACE=<launchId>`; nothing to start.
- otherwise, when `$STATE/trace.txt` exists (a resume), `TRACE` is its content — the resumed run keeps its trace. When it does not:
  `TRACE=$(node "$CLAUDE_SKILL_DIR/trace.mjs" start --repo <abs path the user pointed at> --depth <tier> [--dims <a,b>] [--session <your session id, when you know it>])`,
  then store it: `printf '%s' "$TRACE" > "$STATE/trace.txt"`. `--dims` is the typed dimension list (none when recon picks). It prints nothing, and
  warns "a board run is live on this repo; this audit is not shown on the board", when another run is live on the repo: then `TRACE` is empty, the audit
  goes on, and every trace call below is skipped.

Whenever `TRACE` is set, run `node "$CLAUDE_SKILL_DIR/trace.mjs" beat --launch "$TRACE"` at each step boundary (the start of steps 1–6) and after each
checkpoint (3c, and each skeptic verdict in step 4): it is the board's proof of life. When the audit stops on an error you report (a failed section that
halts it, a usage limit, a refusal), run `trace.mjs end --launch "$TRACE" --outcome failed --reason "<that line>"` before you say so. Under
`--trace <launchId>` that is all you ever write to the record: the Measure session writes the rest.

## 1. Census — get the facts

Run the bundled census (no dependencies of its own, reads only; it optionally invokes knip and jscpd when they are already installed — never
downloads them). It looks them up through `AUDIT_KNIP_BIN` / `AUDIT_JSCPD_BIN` (a path, or `""` for not installed), then `PATH` — never in the
audited repo's own `node_modules`. knip loads, and so executes, the audited repo's own config files (`knip.json`, `vite.config.*`, …), so the census
runs it only with `--trusted`; without the flag knip reports `untrusted` and does not run. jscpd always runs, from a census-owned temp dir, so it
reads none of the checkout's jscpd config (`.jscpd.json`, `package.json`'s `jscpd` key), which could otherwise turn on an unhardened `git blame` or
name a `store` module to `require` (#71). Pass `--trusted`
only when the checkout is the user's own working repo: the user started the audit from it, or it is already in `~/.audit-manager/registry.json` (a linked git
worktree of a registered checkout counts as registered). For
any other checkout, or when unsure, ask the user in one line whether to trust it. `dependencies.mjs` (step 2) follows the same rule, with the same answer:
pnpm can execute the checkout's `.pnpmfile.cjs` and switches to the pnpm version its `packageManager` names. git needs no such care: every git call the scripts
make turns off the repo's own `core.fsmonitor`, hooks, filter drivers, `log.showSignature` and partial-clone lazy fetch, always, and never looks inside a
submodule's work tree, whose own config it cannot override. The census lives next to this skill; use the skill's own base
directory:

    node "$CLAUDE_SKILL_DIR/census.mjs" <repo-path> [--trusted] [--tests-coverage <file>] --inventory-out "$STATE/inventory.json" > "$STATE/census.json"

`--inventory-out` keeps the walk's sorted path list in private state for the run's evidence; the census output on stdout is the same with or without it,
so never read, quote or splice `inventory.json` into a prompt.

Give that Bash call an explicit `timeout` of 300000 ms: the `deadCode` section can take up to ~4 min on a large repo (120 s per tool), past the
default Bash timeout.

`$CLAUDE_SKILL_DIR` = this skill's base directory, handed to you when the skill loads (e.g.
`~/.claude/skills/audit`) — substitute the real absolute path, never one from another machine.
`<repo-path>` defaults to `.`. Output is one JSON object on stdout, tens of thousands of bytes
on a real repo: it goes to `$STATE` (step 0), never inside the audited repo. Pull fields from
that file; never paste the whole census into a dispatch or into chat.

Top level: `repo`, `generatedAt`, `git` (false = not a git work tree), the eight sections below, `errors` only when something failed, and `unrecordable`
only when files were left out: the sorted paths the run's evidence cannot hold (such as a root name starting with `~`, or any path with a backslash).
They are in no other list, the private inventory included.

| Section | Fields |
|---|---|
| `inventory` | `fileCount`, `locByLang` (extension → LOC; key `""` = extensionless), `biggestFiles[]` (`path`, `loc`; top 20), `skippedForSize` |
| `boundary` | `feDirs[]`, `beDirs[]`, `sharedTypeFiles[]`, `crossImports[]` (`from`, `to`; capped at 50), `crossImportCount` |
| `db` | `deps[]`, `schemaPaths[]`, `sqlFiles[]`, `queryHits[]` (`path`, `count`), `dataFiles[]` (`path`, `bytes`, `walBytes`; SQLite-style files found by their own walk, gitignored ones included, largest first, top 20) |
| `tests` | `testFileCount`, `sourceFileCount`, `runners[]`, `testDirs[]`, `zeroTestDirs[]`; only with a tests-sync plan (`.tests-sync/plan.json` at the git root): `plan` (`path`, `measured` (commit or null), `source?` (`"fresh"`), `planChanged`, `inputsChanged[]` (≤ 5) + `inputsChangedCount`, `suitesFailed[]`, `threshold` (`lines`, `branches`), `counts` (`covered`, `below`, `stale`, `unmeasured`), `snapshotError?`) and `coverage[]` (`path`, `state`, `why?`, `loaded?`, `lines?`, `branches?`, `uncovered?`; the plan's sources inside the audited directory); only when the plan file is there but unusable: `planError` (one line) |
| `docs` | `docs[]` (`path`, `links`, `deadLinks[]`, `staleAgainst[]`; only with a docs-sync plan: `sync` (`kind?`, `state`, `verified?`, `sources[]`, `changed[]?`, `bad[]?` — `state` is the checker's: `current`, `stale`, `unstamped`, `baseline-missing`, `bad-sources`, `no-sources` or `untracked`) and `syncDeadLinks[]` (`line`, `target`, `reason`), `lines` (its prose lines), and, when a cap applies, `budget` (`max`, `kind?`, `reason?`) with `overBudget` (true when `lines` > `max`)); only with a docs-sync plan: `plan` (`path`, `layout`, `planned`, `outOfScope`, `violations[]`); only when the repo has a plan file the checker could not use: `planError` (one line) |
| `security` | `envFiles[]`, `lockfile` (bool), `manifestAgeDays` (days since the manifest's last commit; its mtime when untracked or without git), `grepHits` (keyed by the literals `eval(`, `child_process`, `exec(`, `dangerouslySetInnerHTML`, `pickle.loads`, `yaml.load(` → `{path, count}[]`) |
| `meta` | `churnTop[]` (`path`, `commits`; files in the census's own file list only, so no deleted or moved-away path; empty when the top-level `git` is false), `entryPoints[]`, `priorAudits[]` (**string-sorted, NOT newest first** — see step 3b), `workspaces` (`type`, `packages[]`) |
| `deadCode` | `applicable` (`reason` when false — no `package.json` at the root), `tools.knip` / `tools.jscpd` (`status`: `ran` \| `not-installed` \| `untrusted` (knip only: no `--trusted`) \| `timed-out` \| `failed`, plus `source`, `version`, `secs`, `message`), `unusedFiles[]` (cap 50) + `unusedFileCount`, `unusedExports[]` (`path`, `name`, `line`; cap 50) + `unusedExportCount`, `unusedDeps[]` (`name`, `manifest`, `dev`), `unlistedDeps[]` (`name`, `path`; cap 20) + `unlistedDepCount`, `dupes[]` (`lines`, `a`, `b`; cap 30) + `dupeCount`, `dupePercent`. The list fields are present only for a tool whose status is `ran` (knip's lists for knip, the `dupe*` fields for jscpd) |

With a docs-sync plan (`docs/.docs-sync.yml` at the git root), `docs.docs[]` and the docs dimension's scope are the plan's docs inside the audited
directory (paths relative to it, as every census path is), `sync.sources` and `sync.changed` stay git-root-relative (they are git pathspecs), and
`loc.docs` is unaffected: still every README and `docs/` markdown file. Without a plan file the `docs` section is exactly what it was before. Either way,
markdown under a `docs/superpowers/` dir (specs and plans, pruned in time) is never a doc: not in `docs.docs`, the docs scope or `loc.docs`.

With a tests-sync plan the census adds those `tests` fields (without one the section is unchanged); a coverage file passed as `--tests-coverage <file>` (a
`tests-sync measure --json` output at the audited HEAD) replaces the committed stamp, and one that cannot be used is a `planError`, never a silent fallback to
the stamp.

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
run the pipeline off its answer and stamp the header `census unavailable — figures approximated`. Write its answer to `$STATE/census.json` as one
JSON object using the section names above where it can, plus `"stamps": ["census unavailable — figures approximated"]` — the stamp list is where
`runjson.mjs` reads header stamps from — and **no** `scope` or `loc` key: without the census's per-dimension scope lists, `scope.mjs` (step 2) marks
every dimension `census unavailable for <dim>`, so they dispatch by directory as below, score on severity alone (no Minor term), and write no ledger.

The census also emits, beside the eight sections, `loc` (`source`, `docs`: the grading denominators of step 5) and `scope` (per dimension, the
`files` its template would have an auditor enumerate at deep tier, and `hits` for the grep dimensions `db`, `runtime`, `security`). They feed
`scope.mjs` and `grade.mjs`; never splice them into a dispatch. Both are absent when the walk or `inventory` failed, and a dimension is absent from `scope`
when the section its rule reads failed. This table and paragraph are `census.mjs`'s output contract: a field is added here first, then to the code.

## 2. Recon — pick the dimensions (in-model, no subagent)

Read the census, then apply this table. `architecture`, `bugs` and `security` always
run; the other six are signal-gated.

| Dimension | Applicable when | When not |
|---|---|---|
| `architecture` | always | — |
| `fe-be` | `boundary.feDirs` **and** `boundary.beDirs` both non-empty | skip |
| `db` | any of `db.schemaPaths`, `db.sqlFiles`, `db.queryHits` non-empty (`db.deps` alone never counts — below) | skip |
| `runtime` | `boundary.beDirs` non-empty, **or** `db` is applicable | skip |
| `tests` | `tests.testFileCount > 0` **or** `tests.testDirs` non-empty (`tests.runners` alone never counts — below) | **no auditor** — file the finding yourself (below) |
| `docs` | `docs.docs` non-empty | skip; with `docs.plan` set and `docs.docs` empty, reason `no planned docs in <scope>` (`<scope>` the audited path, `.` at the repo top) |
| `bugs` | always | — |
| `security` | always | — |
| `dependencies` | `scope.dependencies.files` non-empty | skip, also when the user named it; reason `no pnpm project at the audited root` |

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
unnamed one does not run even when applicable (report `—`, reason "not requested"). The exception is `dependencies`: without a `pnpm-lock.yaml` at the audited
root there is nothing to ask pnpm about, so naming it does not override the skip. When the census has no `scope.dependencies` at all (it failed), look for that
file yourself.

**Deep tier: an empty census scope is not applicable.** On the deep tier, a dimension whose census `scope.<dimension>.files` is empty —
`architecture`, `bugs` and `security` included, e.g. a repo whose only code is Terraform, YAML or a language the census does not count — has no file
to hand an auditor. Unless the user named it, skip it like a gated dimension (`—`, reason "no files in census scope") and leave it out of `--dims`
below, so scope.mjs, grade.mjs and the run.json never see it: a dimension graded from zero findings that no auditor looked for would read as a false
A. This does not apply when the census has no `scope` at all — that is `census unavailable`, which dispatches by directory (step 3).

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
never per dimension. The re-run is the same Bash call as step 1, with the same explicit 300000 ms `timeout` (and the same `--tests-coverage <file>`, when
one was given); its `--inventory-out "$STATE/inventory.json"` replaces step 1's. On "all", keep step 1's census of the root.

**Too little to audit** — `inventory.fileCount` under 10, or `inventory.locByLang` summing
under 200 LOC: say so, give both numbers, stop. No fan-out and no report unless asked. When the census has `unrecordable`, also say how many files it left
out because the run's evidence cannot hold their paths, and name the first ten: neither number counts them.

**The dependency check.** Only when `dependencies` was picked, after `manifest.json` is written and before `scope.mjs`:

    node "$CLAUDE_SKILL_DIR/dependencies.mjs" <manifest repo> --state "$STATE" [--trusted]

Give that Bash call an explicit `timeout` of 300000 ms: with its retries it can take about 250 s. `--trusted` follows step 1's rule. It sends the repo's package
names and versions to the registry the repo is configured for, so never run it when the dimension was not picked. It writes `$STATE/dependencies.json` and
nothing in the repo, and exits 0 either way; its last line says which:

- `dependencies: ran, <n> findings` → keep `dependencies` in `--dims` below.
- `dependencies: not checked: <cause>` → it measured nothing, which is neither clean nor "not applicable". Leave `dependencies` out of `--dims`, put
  `not checked: <cause>` as its reason in step 6's `skippedDims`, word for word (that prefix is what keeps the repo's last score standing), and add the *Not
  covered* bullet `dependencies not checked: <cause>`. The other dimensions carry on.

**Nothing left to audit.** When `dependencies` was the only dimension left and it was skipped, stop here: an empty `--dims` means every dimension to `scope.mjs`,
and a record without a score would become the newest one. Run no `scope.mjs` and write no report, run.json or ledger. The message is one of:

    Nothing to audit: dependencies not checked: <cause>. No report written.
    Nothing to audit: dependencies: no pnpm project at the audited root. No report written.

First end the trace, whenever `TRACE` is set: `node "$CLAUDE_SKILL_DIR/trace.mjs" end --launch "$TRACE" --outcome failed --reason "<that message>"`. Then drop
the state, so the next try asks pnpm again: `node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"`. Then say the message, and
stop.

**Scope — the seven buckets.** Once the dimension set is settled and `manifest.json` is written, run, from any directory:

    node "$CLAUDE_SKILL_DIR/scope.mjs" <manifest repo> --state "$STATE" --tier <quick|deep> --dims <manifest dimensions, comma-separated> [--full]

`--dims` leaves out a `dependencies` that was not checked (above). `scope.mjs` refuses it otherwise (exit 2, `dependencies was not measured`), and never
writes `scope.json` then: when `dependencies.json` is missing, run the check; when it says `not-checked`, follow the rule above.

`--full` only when the `full` token was typed. It reads `$STATE/census.json` and `<repo>/audits/coverage.json` and writes `$STATE/scope.json`: the
`runId`, `commit`, `git` (the version hash scheme: true in any git work tree, even before its first commit), `date` and `dirty`; `versions`, `bytes` and `lines` of every captured file; `tpl`, `scopePath`; and `dims`, per dimension a `mode` (`delta` or `full`), a
`reason` for `full`, the buckets below and `shards`, the file lists for step 3. Treat absent `unread`, `stale` and `deferred` lists on resume as empty.
Beside it `scope.mjs` saves the run's private plan record, `plan.json`, from the same calculation; it changes no pick, order or charge, and no step reads it.

For deep ledger dimensions, classify each delta file by the first matching rule. The final lists are disjoint and sorted by path.

| Bucket | Rule |
|---|---|
| `changed` | A planned doc is not `current` or exceeds its prose budget, regardless of coverage. |
| `unread` | No entry, or only `listed` at any version, rubric or tier. |
| `changed` | The file's version differs from the reviewed version. |
| `stale` | Same version, different rubric hash or shallower tier. |
| `dependents` | Valid review, but an import, tested file or documented target changed. With an unknown baseline, any edge into the repo qualifies. |
| `sample` | Selected from the remaining valid reviews, including files with no edges and no baseline. |
| `skipped` | Remaining valid reviews outside the sample. |
| `deferred` | A file from changed, dependents, unread or stale that did not fit. Keep its old entry and date. |

For `db`, `runtime` and `security`, treat a `listed` entry as a read when the file is a non-hit this run. Non-hits cost zero and never defer.
Dispatched non-hits ride in shard 1. Non-hits in the sample pool still count toward its line target.

A full ledger dimension starts with every file `unread` in path order. The same cap applies. Repeating `full` reads the same first files again.
Use `full` once, then plain deep runs to catch up. Delta picks within each priority bucket use oldest entry date first (missing first), then path.

`budget.mjs` caps each dimension at nine shards of 4,000 lines (36,000 total). Charge the smaller of captured lines and 4,000 per file.
Stop each pass at the first file that would exceed its limit. Never jump ahead to a smaller file within a pass.

1. Take `changed` then `dependents` up to 30,000 lines if backfill waits, otherwise 36,000.
2. Take `unread` then `stale` up to 36,000 total.
3. Return unused space to pending files from pass 1 in order. Defer remaining pending files from all three passes.
4. Sample the remaining valid pool, listed first then oldest date and path, through the file reaching 15% of pool lines, within the ceiling.

Pack in path order. A file over 4,000 lines gets its own shard, counting only hits for grep dimensions. If packing needs a tenth shard,
return files in reverse pick order until nine suffice. Returned samples go to `skipped` and all other returns to `deferred`.
The reserve protects lines, not shard slots. Nine large changes can crowd out backfill even below the line limit. Repeatedly listed huge files
can also delay stale reviews indefinitely because unread files take priority.

The `reason` of a full dimension is one of `requested`, `no coverage ledger`,
`coverage ledger unreadable: <cause>`, `coverage ledger scope differs`, `quick tier` (the quick tier dispatches as it always has, `shards` null, and the
dimension carries `inScope`, its census scope's files, sorted), `script-filed` (`dependencies` on a deep run: no buckets, no shards, no ledger entry, every
manifest counted as read), or `census unavailable for <dim>` (the census failed as a whole or the section that dimension's scope comes from errored: `shards`
null, it dispatches by directory as today, and no ledger entry is written for it). `scope.mjs` writes `scope.json` once per run and exits at once when it
already exists — never delete it to "refresh" a resumed run.

## 3. Fan-out — one auditor per dimension, one parallel batch (not under `serial`)

Dispatch every applicable dimension in a **single message** carrying one Agent call
each. They are independent; running them in sequence wastes the whole design — except under `serial`, below.

**Script findings first.** When `docs`, `tests` **or** `dependencies` is among the dimensions that run, or the census has `unrecordable`, before the fan-out:

    node "$CLAUDE_SKILL_DIR/census-findings.mjs" file --state "$STATE"

It writes `$STATE/census-findings.json`: one keyed Minor (`key` `docs-sync:<doc path>`) for each planned doc that docs-sync does not report
verified-current — unstamped, untracked, stale, baseline-missing, bad-sources, no-sources, or current with dead links — and one (`key`
`docs-budget:<doc path>`) for each planned doc over its prose-line budget, plus the *Not covered* bullets for the docs
scope, when `docs` runs; and, when `tests` runs, one keyed Minor (`key` `tests-sync:<path>`) for every in-scope source file whose `tests.coverage` state
is not `covered` — `below`, `stale` or `unmeasured` — plus the tests coverage bullet for *Not covered*; and, when `dependencies` runs, what
`dependencies.json` holds: one finding (`key` `deps:<package>`) per vulnerable or deprecated package, at the severity the script gave it, one grouped Minor
(`key` `deps-behind`) for the direct dependencies that are merely behind, and its *Not covered* bullets. Those findings are the script's: never append them
to `findings-raw.md`, never hand them to an auditor or a skeptic, never re-word them. Step 4's
merge command adds them to `findings.json`. Without a docs-sync or tests-sync plan the file holds no finding and nothing changes.
Whatever runs, a census with `unrecordable` adds one *Not covered* bullet naming those files.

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
2. Write nothing for the limit-failed agent — no `checkpoint.mjs`, no hand-written block, no verdict line; any of them reads as done on resume. Its evidence is the one
   exception: when the Agent result names an id, `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role auditor --attempt <n> --dim <dispatch key> --repo <manifest repo>`
   (no `--accepted`) saves it under `$STATE/attempts/`, which a resume never reads as a finished reply.
3. End the run: no step 4 after a step-3 stop, no merge, grade, report or `report-path.txt`, and keep `$STATE` — never `rm -rf` it. Pause the claim without
   deleting: `node "$CLAUDE_SKILL_DIR/state-owner.mjs" release --state "$STATE" --token "$TOKEN"`.
4. Tell the user in one line what finished, what is left, and to re-run `/audit <same arguments>` after the limit resets — adding `serial` if this
   run was not already serial. Best-effort: the limit may cut off this turn too; the edge-case "Run interrupted" row covers that.

The concurrent-subagent cap refusal above is not a limit stop: send the remainder as slots free.

**Agent type: `audit-manager:auditor`** when the Agent tool lists it — it carries the reading rules (batching, whole files, a
budget). Otherwise `Explore` — read-only by construction (no Edit/Write), and still carrying Bash/Grep/Glob for the repo-wide
searches and the deep-tier enumeration below. If `Explore` is unavailable too, use `general-purpose` plus one line: "You are
read-only — no edits, no writes." Quick and deep tiers, parallel and `serial` alike.

**Prepare the dispatch inputs.** On resume keep `$STATE/conventions.md` and the files in `$STATE/lists/`. Write only missing inputs.

- Write the body of *The conventions brief* below to `$STATE/conventions.md` once, without a heading. Use `none written` for an empty brief.
- For each auditor on the quick tier or a deep dimension with `shards: null`, write the entire file-list splice to `$STATE/lists/<dim>.txt`.
  For a split list use `$STATE/lists/<dim>-<k>of<m>.txt` for every `k` from 1 through the same `m`, with no plain file. Each file starts with
  `Tier: quick` or `Tier: deep`. Follow it with `#### Resolved file list (<N> files)` and one path per line using the template's quick sampling rule,
  or the directories and enumeration instruction under *Deep tier, by directory*. For a named dimension with no signal follow the tier line with
  `the census found no signals`. The script inserts each list verbatim. It builds deep ledger lists itself.

**Run step 3b first**, including `reconcile.mjs` on a first audit. Then run:

    node "$CLAUDE_SKILL_DIR/dispatch.mjs" --state "$STATE" [--prior <same path as reconcile.mjs>] [--census-filed tests]

Omit `--prior` on a first audit. Pass `--census-filed tests` only when step 2 filed the no-test-infrastructure finding itself. A user-named
`tests` or a failed census section (`errors.tests`) still gets an auditor.

`dispatch.mjs` also keeps a private `dispatch-facts.json` (what it wrote, kept or could not write, with digests only); no step reads it.

Read stderr on failure and re-run after fixing the cause. Exit 2 means correct the invocation. On exit 1, restore a missing or invalid input
at the step that produced it, check the prior against step 3b, or complete the named lists. For a missing deep dimension revisit step 2's scope.
If shard counts disagree, restore the original inputs or, only before any shard reply for that dimension, remove its dispatch files and re-run.
Report a broken rubric, section or placeholder as a skill error and stop.

For each `wrote <path> <bytes>` or `kept <path> <bytes>` line, send one Agent call only if `$STATE/findings-raw.md` lacks the exact
`### <dim>` or `### <dim> · shard <k>/<m>` block. Ignore `skip <dim> census-filed` and `skip <dim> script-filed`. Give the Agent the path and one instruction
only: read that file in full, follow it exactly, obey its output contract, dispatch nothing, write nothing.

**What `dispatch.mjs` writes**, in order. Each template ends with its own output contract.

1. **Frame** — exactly these three lines (four with `Shard <k> of <m>` for a shard):

       Repo: <absolute path censused>
       Tier: quick|deep
       Dimension: <name>
2. **`### Documented conventions — NOT defects`** followed by the same brief in every dispatch.
3. **`## Severity rubric`** from `references/dimensions.md`, verbatim, once per dispatch.
   It lives only in that one section — do not paraphrase it.
4. **`## <dimension>`** — that dimension's whole section from
   `references/dimensions.md`, verbatim, `### Role` through `### Output contract`.
   In both 3 and 4 a section is its `## ` heading line through the line before the next `## ` heading (the last one runs to the end of the file).
5. **The three splices**, each immediately after the italic placeholder paragraph that
   asks for it (the templates mark all three) — for the file list that is before the template's quick/deep tier bullets:
   - *census excerpt* → a fenced `json` block holding **only** this dimension's fields
     per `EXCERPT_FIELDS` in `dispatch.mjs`, plus the top-level `git` flag and any `errors.<section>` key covering those fields.
     The script preserves nesting and omits absent fields. For multiple ledger `tests` shards it trims `tests.coverage` to listed files,
     sources paired by test name and known findings' files, adds `tests.coverageScope` and explains the cut after the fence.
   - *file list* → the saved list or the deep ledger list below, starting with `Tier: <quick|deep>`.
   - *known findings* → the raw finding lines for this dimension from step 3b, or the
     literal word `none`.
6. **Code index line — only when `<repo>/.codegraph/` exists.** The script appends: "This repo
   has a CodeGraph index. Before grep or reading a file to find a symbol, its callers or a
   call path, run `codegraph explore \"<symbols or question>\" -p <repo>` (Bash) — one call
   returns the symbols' source plus who calls them. Use grep for literal strings, Read for a
   line range you already know." Subagents do not inherit the habit from any CLAUDE.md: the
   2026-10-24 deep runs over four indexed repos made 18 codegraph calls against 878 greps
   across 59 subagents, none of whose dispatches mentioned it.

### The conventions brief

**When writing `conventions.md`, spend one pass reading what this repo says about itself.** The census measures *shape* — counts, paths, churn —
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
rather than take your word. A category the repo says nothing about gets no line, and a brief of the single line "none written" is fine:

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
  size unknown"; with neither, "data scale unknown". Auditors read code, not data, so without this line every query is judged at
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

### Deep tier

**Deep tier, from the ledger** (every deep dimension whose `scope.json` `shards` is not null — delta or full alike). The file list is the
dimension's `shards`: one dispatch per shard, `m` = the number of shards. `m` = 1 writes a plain `$STATE/dispatch-<dimension>.md`; `m` > 1 writes
`dispatch-<dimension>-<k>of<m>.md` per shard and adds `Shard <k> of <m>` to the frame. `ledgerFileList` writes every path of shard `k`, one
per line, each followed by two spaces and its tag from `scope.json` — `[changed]`, `[dependents]`, `[backfill]` (both `unread` and `stale`)
or `[sample]`. The list ends with this paragraph, verbatim:

> The tags say why each file is on your list. Read every `[changed]` file whole.
> Read each `[dependents]` file for its relation to a change in something it imports, tests or documents.
> After `[changed]` and `[dependents]`, read each `[backfill]` file whole like `[changed]` because this run needs a review at this version and rubric.
> Read `[sample]` files as a fresh look at code reviewed before. <S> more files have valid coverage and are off your list.
> <D> more files are deferred to a later run and are not on your list. Do not go looking for either group.
> When your reading budget runs out first, stop there: files you did not reach are picked up by a later run.

`<S>` counts the dimension's `skipped` files and `<D>` its `deferred` files. For the grep dimensions (`db`, `runtime`, `security`) the template's own
deep rule stands — grep the repo yourself and read every hit, wherever it is, except files this run deferred (the `<D>` group); the list and its tags
tell you which files changed, and a listed file your grep does not hit needs no read.
An empty `shards` (`[]`: the dimension's scope holds no file) reaches this step only when the user named the dimension — step 2
skips an unnamed one — and dispatches with "the census found no signals" in place of the list. The ledger has already sized and split the shards; never re-shard them.

**Deep tier, by directory** (a dimension whose `shards` is null: `census unavailable for <dim>`). The census emits no file list for it, so where a
deep rule says "every file under X" or "every file the census counted", hand over the census-named **directories** instead of
paths, plus this line: "Enumerate these yourself with Glob, skipping the census's own skip set
— `.git`, `node_modules`, `dist`, `build`, `vendor`, `coverage`, `.next`, `.venv`, `target`,
lockfiles and binary assets — and treat that enumeration as your file list." Name whatever it
still excludes in *Not covered*. Shard a large scope — ~150 paths per agent when you hold
paths, else a split of the directory set — same dimension and template plus `Shard <k> of <m>`,
so the template's "treat your shard as complete" rule lands. All shards ride the one batch (under `serial`, one at a time).
Save the whole splice in `$STATE/lists/<dim>.txt` or one `$STATE/lists/<dim>-<k>of<m>.txt` per shard. Complete all `m` lists before running
`dispatch.mjs`. Each numbered list gives a matching `dispatch-<dim>-<k>of<m>.md` with the shard line in its frame.

**Size directory shards by source volume, not by directory count**. Measure each census-named
directory once (`git -C <repo> ls-files -- <dir> | xargs wc -c`, skip set excluded, tests
excluded for every dimension but `tests`) and pack directories into shards of roughly
**500 KB of source** each — a soft target, at most 6 shards per dimension, still inside the
20-agent wave cap. A shard's cost grows with the square of its context, because every tool
turn replays everything it has read: in the 2026-10-24 deep runs the 15 shards that ran 35+
tool turns spent 52% of all subagent context (44.5M of 85.7M) and peaked near 200k, so two
half-size shards cost less than one big one even after the second preamble (~17k) and the
extra hand-back turn here. The 500 KB figure is a first calibration for directory shards. Check it against the next deep run's tool-turn counts.
At about 0.5 tokens per byte, 500 KB is far past any one auditor's reading budget, so an auditor reads a directory shard only up to that budget.
Ledger shards use `SHARD_TARGET_LINES` in `budget.mjs` to match the auditor's reading budget: 4,000 lines (`agents/auditor.md` rule 7). The 2026-12-17
deep run measured about 28 tokens per line read on tests shards (22–24 elsewhere), so 6,000 lines meant ~170k of reading and a 206k peak; 4,000 lines
projects to ~131k for tests. `MAX_SHARDS` (nine) keeps the per-dimension ceiling at 36,000 lines: smaller shards, not less reading.

### 3b. Prior report and routing

`meta.priorAudits` is the candidate list. It lists only `<repo>/audits/`, so also run
`git ls-files "*/audits/*-audit.md" "*/audits/*-audit-*.md"` (and a `find` for untracked ones). A run scoped to one workspace package writes its
report under that package (`apps/web/audits/`), and a whole-repo re-run that misses it grades as a first audit. Add any such
report to the candidates and name its scope in the report header. **No candidate at all means a first audit** — go straight to
*Route every prior finding* below and omit `--prior` from both commands. Otherwise pick the newest **yourself, never
`meta.priorAudits[0]`**: that array is sorted as a string, so `…-audit.md` sorts ahead of
`…-audit-3.md` and index 0 is the day's *first* report, not its latest. Parse each entry's
`YYYY-MM-DD` and its `-N` suffix (absent = 1); take the highest date, then the highest suffix.

**A `run.json` beside it is the source.** When the chosen `<date>-audit[-N].md` has a sibling `<date>-audit[-N].json`, that file is the prior: read
nothing from the markdown, and pass the `.json` to `reconcile.mjs` below as it is. Its findings carry ids, severities, dimensions and the content
version of every cited file.

**Otherwise the markdown** (a report written before run.json existed). From that file read **only** the finding lines: the Minor table's rows (four columns, no evidence),
and the 5-field header line each Critical/Important entry begins with (step 6 mandates that shape). Never the prose.
Also read every row of its *Still open from last audit* table, whatever its Status. A finding that
was still open last time must stay in the chain, or it drops out of the record after one re-run.
In a report older than that table, the section is a bullet list: from each bullet, take its
`file:line`, claim and dimension, plus the severity if the bullet names one, else `Minor`. Skip the
section's prose. Skip *Resolved since last audit* and *Refuted*: they are not open. Write what you read to `$STATE/prior.json` as
`{"date":"<the report's YYYY-MM-DD>","findings":[…]}`, one object per finding, in the report's own top-to-bottom order:
`{"id":"F-<date>-md-<n>","severity":"…","dimensions":[…],"file":"…","line":<number>,"claim":"…","evidence":"…","cited":[{"path":"<file>"}]}` —
`n` from 1; `severity` without any suffix (`Minor (unverified)` → `Minor`); `file` without backticks; `dimensions` the dimension field split on `+`;
`evidence` `""` for a table row; `cited` the finding's own `file` only, even when the evidence names more; and **no `v`** in `cited`: a markdown prior
stored no versions. Respect `carried-deferred` before the missing-version shortcut. Follow the route output below for every finding.

**Route every prior finding** before dispatching anything (on a first audit, run it without `--prior`; it writes `[]`):

    node "$CLAUDE_SKILL_DIR/reconcile.mjs" --state "$STATE" --prior <the prior .json, or $STATE/prior.json>

It writes `$STATE/priors-routed.json`: one `{id, route, dim, shard?, firstSeen?}` per open prior finding, `route` one of —

| route | Means | Goes to |
|---|---|---|
| `census` | a prior with a `key` (`docs-sync:`, `docs-budget:`, `tests-sync:`, `deps:` or `deps-behind`) — filed by a script, decided before every other route, whatever ran, also under `full` and on the quick tier | nobody — step 4's merge command settles it |
| `left-scope` | an unkeyed prior whose only dimension is `docs`, on a doc file the docs-sync plan does not list, while `docs` runs with a plan | nobody — step 4's merge command writes it `resolved`, `left docs scope (docs-sync plan)` |
| `carried-deferred` | a running dimension deferred a citation, none dispatches any citation and none has null shards, even under `full` or with missing versions | nobody — keep open and graded |
| `auditor` | a cited file is in *changed*, *dependents*, *unread*, *stale* or *sample* of a dimension that runs (or that dimension has no shards, or the prior stored no versions, or `full`) | the *known findings* splice of dispatch `dim` (shard `shard` when sharded) |
| `carried-unchanged` | every cited file is in the *skipped* bucket of every dimension of the finding that runs, at the cited version | nobody — step 4 carries it, graded, with no auditor or skeptic spend |
| `recheck` | a cited file was deleted, left the dimension's scope, or changed under coverage that is still valid | one skeptic re-check in step 4 |
| `carried-not-run` | none of its dimensions runs this time (not requested, or skipped in step 2) | nobody — carried ungraded, as `not re-checked — dimension not run` |

`dispatch.mjs` writes the routed findings' 5-field lines in the known-findings splice, or `none` if no finding was routed there:
`<severity> | <dimensions joined by +> | <file>:<line> | <claim> | <evidence>`. An unsharded route goes to every shard of its dimension.
The rule is to write each `|` in the stored claim as `\|` unless it sits inside a backtick pair. Evidence goes in raw, or as `-` when empty.
The script keeps the original severity so step 4 can restore a `still-open` confirmation's grade.

### 3c. Checkpoint every reply

As each auditor returns, append its reply to `$STATE/findings-raw.md` **before** doing anything
with it:

    ### <dimension>
    <the auditor's reply, verbatim — its finding lines, or `No findings.`>

After each checkpoint, beat the trace (step 0's `trace.mjs beat`).

Verbatim and un-merged: a resume re-parses this file as step 4's input, and a reflowed line is a
corrupted finding. One `### <dimension>` block per dimension, written once; a sharded dimension
writes one `### <dimension> · shard <k>/<m>` block per shard instead, so a resume can tell which shards are done.

**Copy the reply from disk, never re-type it.** The Agent result names the auditor's `agentId`; run

    node "$CLAUDE_SKILL_DIR/checkpoint.mjs" <agentId> "$STATE/findings-raw.md" --header "<dimension>" --spans "$STATE/spans" --dim <dimension> --repo <manifest repo> --state "$STATE"

A shard: `--header "<dimension> · shard <k>/<m>"` and `--dim <dimension>-<k>of<m>` — the dispatch file's own suffix (the dispatch key), which is how step 6's
`record.mjs` knows which shard's files this auditor was handed. `--spans` also saves the auditor's read spans (which lines of which files its own tool
calls read) as `$STATE/spans/<agentId>.json`; step 6 turns them into coverage. Then add the id to `$STATE/agents.json`, creating it on first use (step
6 sums the auditors' and skeptics' token cost from it, and this session's own from their parent transcripts):

    node -e 'const fs=require("fs"),[f,k,id]=process.argv.slice(1),a=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{auditors:[],skeptics:[]};if(!a[k].includes(id))a[k].push(id);fs.writeFileSync(f,JSON.stringify(a))' "$STATE/agents.json" auditors <agentId>

It reads the reply out of the subagent's own transcript and appends it verbatim, so the
reply enters this context once, as the Agent result, instead of a second time as a heredoc you emit — the 2026-10-24 backlog-manager deep run paid
for every reply twice, once in context and once as output tokens. Only when it exits non-zero (no transcript, no reply found) fall back to writing
the block by hand — never for an agent that failed on a usage limit (step 3's stop rule); a transcript ending on a limit notice exits non-zero. A
hand-written block records no spans, so that auditor's files earn no new coverage: no transcript, no coverage. Still add its
id to `agents.json`.

`--state` also saves the auditor's evidence — each tool call and the line fragments it showed — as `$STATE/attempts/<agentId>.json`, beside `spans/` and never inside
it; a failure there only warns and never fails the checkpoint. A reply you had to write by hand still has an agent id: record it as missing evidence with the same
dispatch key, `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role auditor --attempt <n> --dim <dispatch key> --repo <manifest repo> --accepted`
(with no transcript it saves an `unavailable` attempt; when the transcript exists but held no reply — `checkpoint.mjs` exited 1 with `no reply in …` — it saves a `captured` one, so the shard shows `reported` with no gap while the hand-written block still earns no coverage). With no agent id at all there is nothing to record: the shard shows as a gap.
A re-dispatched shard (a retry) is its own agent: pass the next `--attempt` number.

## 4. Merge, verify, rank

### Parse each finding line

Auditors reply in one format, or with the single line `No findings.`:

    <severity> | <dimension> | <file>:<line> | <claim> | <evidence>

**Split on the first four separators only; the fifth field is the entire remainder, unsplit.** Claim
and evidence are prose and may legitimately contain a pipe — a naive split-on-every-pipe turns
one finding into six fields and corrupts it. A `|` is a separator only when it is (a) not written `\|` and (b) not inside a matched pair of backticks
(a code span on that line). So: severity = before the 1st separator; dimension = between 1st and 2nd; `file:line` = between 2nd and 3rd; claim = between
3rd and 4th; evidence = everything after the 4th separator, verbatim. Then turn every `\|` in the claim and the evidence back into `|`, and trim each field.
The contract (`references/dimensions.md`) asks auditors to write a claim's pipe as `\|`; rule (b) recovers one quoted in code without the escape, but a bare
pipe outside backticks in the claim still mis-splits.

A line with fewer than four separators, a third field with no `:`, or a severity outside
`Critical` / `Important` / `Minor` / `still-open` is malformed: reproduce it verbatim under
*Refuted*, marked `unparsed`. Never guess its fields, never drop it silently.

### Dedupe

Two findings citing the same file with lines within ±3 are one finding: keep the higher
severity and the more concrete evidence, and record both dimensions (`db+bugs`). A `still-open`
line dedupes the same way and loses to a new `Critical`/`Important` about the same place.
Restore each surviving `still-open` to the severity it carried in the prior report (step 3b).

### Reconcile with the prior report

Skip this on a first audit. Otherwise every entry of `$STATE/priors-routed.json` (step 3b) lands in exactly one outcome, by its `route`:

- `carried-unchanged` → status `carried-unchanged`, the prior's own severity, file, line, claim, evidence and cited files. No auditor read it and no
  skeptic checks it; it is **graded** — its files are unchanged and covered, so the defect is still there.
- `carried-deferred` → status `carried-deferred`. Keep the prior's severity, file, line, claim, evidence and citations. Keep it open and **graded**.
  Set `verification` to `not re-checked — over this run's read budget`. Omit `reason`.
- `carried-not-run` → status `carried-not-run`, reason `dimension not run`. Not graded.
- `recheck` → the outcome of its re-check in *Verify* below: `still-open` (UPHELD) or `resolved` (REFUTED).
- `auditor` → the table below.
- `census` and `left-scope` → nothing: leave them out of `findings.json`. Step 4's merge command (below) writes their outcome.

An `auditor`-routed prior finding is sorted into exactly one of
these outcomes, taking the **first row that applies**, top to bottom. A prior finding **matches** a line from this run when that line names the same file
with a line number within ±3 of the prior one, or when the line's evidence ends with
`(was <file>:<line>)` and that names the prior finding. A **new** (Critical/Important/Minor) line within ±3 matches only when its claim
describes the same defect. Two different bugs in neighbouring lines are not one finding, and a positional match alone once
kept a fixed Loading-state bug "still open" through an unrelated logs bug three lines away (ixray, 2026-11-06). A `still-open` line
or a `(was …)` reference needs no claim check.

| Prior finding | Outcome |
|---|---|
| a `still-open` or new line from this run matches it | **still open** (re-checked), status `still-open`. Dedupe above already placed it: in the Still-open table, or merged into a new finding that beat it |
| its auditor (the shard it was routed to) returned 15 lines (the cap) | **carried**, status `carried-not-run`, reason `auditor at line cap` |
| otherwise | **resolved**, status `resolved`: its auditor was handed it, re-checked it and dropped it, which the template allows only when the claim no longer holds |

The cap case is not "resolved" because an auditor that ran out of lines may simply have dropped
the confirmation. A `carried-not-run` finding goes in the Still-open table and is **not graded**: nobody
looked at it this run. A finding that matched a prior keeps the prior's id (`priorId` in `findings.json`, below); one merged into a new finding
that beat it hands that new finding its `priorId`.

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

**Re-checks ride the same pass.** Every `recheck`-routed prior finding (step 3b), whatever its severity — Minor included, since the alternative is
carrying it unseen — gets one skeptic with the same prompt, using the prior's `<file>:<line>`, claim and evidence. When a cited file no longer exists,
add one sentence and the diff that removed it (`git -C <repo> log --diff-filter=D -1 -p -- <path>`, or "deleted, not in git history" when that is
empty): "`<path>` has since been deleted; here is the change that removed it." Batch them with the new findings' skeptics, in the same waves of at
most 20 (under `serial`, after them, in `priors-routed.json` order).

After every skeptic returns — a re-check included — add its id to `$STATE/agents.json` with step 3c's command, `skeptics` in place of `auditors`, and save its
evidence: `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role skeptic --attempt 1 --repo <manifest repo>`.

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

and for a re-check, tagged with the prior's id so a resume does not repeat it:

    recheck | <prior id> | UPHELD|REFUTED | <reason>

A re-check's verdict maps as `reconcile.mjs`'s `recheckStatus` does: `UPHELD` → `still-open` at the prior's severity, the reason its verification
note; `REFUTED` → `resolved`. Any other verdict is a skeptic that broke its reply contract: re-dispatch it once, and never guess its status.

Findings that get no skeptic — Minor, `census-verified`, `still-open`, `carried-unchanged`, `carried-deferred`, `carried-not-run` — get no line; there is
nothing to re-run for them. A skeptic that failed on a usage limit gets no line either (step 3's stop rule). On a resume, any finding already
listed here keeps its recorded verdict and is not re-dispatched.

### Rank

Critical, then Important, then Minor. Within a severity, order by dimension in this
fixed order: `architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`.

### Write `findings.json`

Step 4 ends by writing `$STATE/findings.json`: a JSON array, in rank order, of **every** finding this run settled — new ones (verified, census-verified
or Minor), refuted ones, and every prior finding from `priors-routed.json` in its outcome. Each object:

| Field | Value |
|---|---|
| `dimensions` | array of dimension names; two after a cross-dimension dedupe (`["db","bugs"]`) |
| `severity` | `Critical` \| `Important` \| `Minor` — a prior's restored severity |
| `file`, `line` | from the `file:line` field; `line` a number |
| `claim`, `evidence` | the line's fields, verbatim |
| `fix` | the auditor's suggested fix, when its reply gave one; else omit |
| `failureScenario` | the concrete inputs or state that go wrong, one or two sentences (`""` for a Minor or a carried prior) |
| `verification` | the skeptic's reason (UPHELD or REFUTED), `census-verified`, `unverified` (Minor), `re-checked by its auditor` (an auditor-matched `still-open`), or `not re-checked — over this run's read budget` (carried-deferred) or `not re-checked` (other carries) |
| `cited` | `[{"path": …}]`: `file`, then every other `path:line` the evidence names, de-duplicated; a prior's own `cited` paths for a carried or re-checked prior |
| `status` | `new`, `refuted`, `still-open`, `carried-unchanged`, `carried-deferred`, `carried-not-run` or `resolved` |
| `reason` | `carried-not-run` only: `dimension not run` or `auditor at line cap` |
| `priorId` | the prior finding's `id` whenever this finding is, or absorbed, a prior one; else omit |
| `key` | script-filed findings only (`docs-sync:<doc path>`, `docs-budget:<doc path>`, `tests-sync:<path>`, `deps:<package>`, `deps-behind`) — never set it by hand |

Every id in `priors-routed.json` must appear as a `priorId` exactly once — after the merge below, not before it: step 6's `runjson.mjs` refuses to
write a run that drops one or repeats one. When dedupe
folds two prior findings into one, that finding takes the first one's id in `priors-routed.json` order, and the other is written as its own
`still-open` entry with its prior fields and `priorId`.

### Merge the census-script findings

Then, on **every** run — a first audit, a run without `docs`, `tests` or `dependencies` and a repo without a docs-sync or tests-sync plan included — before
step 5:

    node "$CLAUDE_SKILL_DIR/census-findings.mjs" merge --state "$STATE" --prior <the same prior you passed reconcile.mjs>

with no `--prior` on a first audit. The command owns every finding that has a `key` and every prior routed `census` or `left-scope`: it drops any of
them you wrote, adds the filed entries (`census-verified`, status `new`, or `still-open` with the prior's `priorId` when a prior has the same key) and
each such prior's outcome at its rank, and rewrites `findings.json` only when that changes it — with nothing of its own to add, it leaves the file
untouched. So never write, dedupe or re-word a keyed finding or a `census` / `left-scope` prior yourself. A keyed prior comes back
`carried-not-run` when `docs` did not run; `carried-unchanged` with `not re-checked — docs-sync unavailable` when the census could not re-check it (the
plan is unusable, or the docs section failed); `resolved` when its doc is verified current, missing, left out of the audit by its path
(`docs-sync: path left out of the audit`, for a doc in `unrecordable`), or no longer planned, or with
`docs-sync plan removed` once the plan file is gone. A `docs-budget:` prior settles the same way, except `resolved` with `docs-sync: within budget` when its
doc is back under its cap (`docs-sync: doc missing` and `docs-sync: no longer planned` as above). A `left-scope` prior comes back `resolved` with `left docs
scope (docs-sync plan)`.
A `tests-sync:` prior settles the same way against `tests` and its coverage: `carried-not-run` (`not re-checked`, reason `dimension not run`) when
`tests` did not run; `carried-unchanged` with `not re-checked — tests-sync unavailable` when the tests section failed or the plan or coverage file is
unusable; `resolved` with `tests-sync: duplicate of <id>` when an earlier prior took its key; `still-open` when this run files the same key again;
otherwise `resolved` with `tests-sync: verified covered` (its file is `covered` now), `tests-sync: no longer in scope` (its file is not in
`tests.coverage` at all), or `tests-sync plan removed` once the plan file is gone.
A `deps:` or `deps-behind` prior settles against `dependencies.json`: `carried-not-run` when `dependencies` did not run, a check that could not run included;
`carried-unchanged` with `not re-checked — deps unavailable` when the dimension ran but that file holds no result; `resolved` with `deps: duplicate of <id>`
when an earlier prior took its key; `still-open` when this run files the same key again; otherwise `resolved` with `deps: no longer vulnerable or deprecated`,
or with `deps: no direct dependency behind` for `deps-behind`.

## 5. Grade

Run, after `findings.json` is written:

    node "$CLAUDE_SKILL_DIR/grade.mjs" --state "$STATE"

It writes `$STATE/grades.json` — per dimension `{score, grade, note?}`, plus `overall`, `overallScore` and `heldBy` — from `findings.json`, the
census `loc` denominators and the dimensions in `scope.json`. Never grade by hand — `grade.mjs` writes `grades.json`; this section says what it
computes, so you can explain a score.

Counted, per dimension, are `new` (including `census-verified`), `still-open` at its restored severity, `carried-unchanged` and `carried-deferred`.
The grade describes the repo. Exclude `refuted` and `carried-not-run`. A finding with two
dimensions counts in each.

**Dimension score**, 0–100, higher is healthier:

    penalty = 10·Critical + 3·Important + Minors per 10 KLOC
    score   = round(100 / (1 + penalty / 10))     computed as 1000 / (10 + penalty), half rounds up (62.5 → 63)

"Minors per 10 KLOC" is `Minor × 10000 / loc`, over the census `loc.source`, for every dimension — not the dimension's scope size: security's scope
can be a handful of files. With no denominator (0, or a census that could not produce it) the Minor term is 0 and the report-card Note says
`severity only: no denominator`. A dimension that ran and found nothing scores 100. A dimension nobody audited gets **`—`** and is excluded from the
overall.

**Letter**

| A | B | C | D | E | F |
|---|---|---|---|---|---|
| 90–100 | 75–89 | 60–74 | 45–59 | 30–44 | 0–29 |

Anchors, `loc` 100,000 and Minors 0 unless stated:

| Open in the dimension | penalty | score | letter |
|---|---|---|---|
| nothing | 0 | 100 | A |
| 10 Minors | 1 | 91 | A |
| 12 Minors | 1.2 | 89 | B |
| 1 Important | 3 | 77 | B |
| 2 Important | 6 | 63 | C |
| 3 Important | 9 | 53 | D |
| 1 Critical | 10 | 50 | D |
| 4 Important | 12 | 45 | D |
| 1 Critical + 1 Important | 13 | 43 | E |
| 5 Important | 15 | 40 | E |
| 2 Critical | 20 | 33 | E |
| 3 Critical | 30 | 25 | F |
| 10 Critical | 100 | 9 | F |
| 89 Minors, `loc` 80,000 | 11.125 | 47 | D |
| 2 Critical, `loc` 80,000 | 20 | 33 | E |
| 5 Minors, no `loc` | 0 | 100 | A, note `severity only: no denominator` |

**Overall**

    overall = min( round(mean of the scores of the dimensions that ran), lowest of those scores + 15 )

One dimension ran: its own score. Nothing ran: no score, no letter. The cap decided the result only when lowest + 15 is strictly
below the rounded mean; then `heldBy` names the lowest dimension (on a tie, the first in dimension order) and the report says so.

| Dimension scores | mean | cap | overall |
|---|---|---|---|
| 100, 100, 100, 100, 100, 100, 100, 50 | 94 | 65 | 65 C, held by the 50 |
| 49, 91, 52, 52, 52, 79, 37, 99 | 64 | 52 | 52 D, held by the 37 |
| 77, 63 | 70 | 78 | 70 C, not capped |
| 100, 70 | 85 | 85 | 85 B, not capped (equal is not capped) |
| 40 (single dimension) | 40 | — | 40 E |

*Example:* security 1 Critical + 1 Minor on 100,000 LOC = penalty 10.1 → 50, D; tests 2 Important = 63, C; the other four 100; `db` skipped (`—`).
The mean is 86 and the cap is 65, so the overall is **65 C, held by security**; the rendered report card says so.

That overall describes this run's dimensions only; the repo's overall is the `state` block in run.json, which `runjson.mjs` builds from this run and the
earlier ones, and the report prints it as `## State after this run`.

## 6. Write the report

**Claim the destination first**, before choosing or reusing any path — quick audits, interrupted runs and resumes included. `<package>` is the resolved package
directory the report goes into (`<repo>`, below); a root invocation that picked a package and a direct run in that package share one destination, and separate
worktrees do not:

    node "$CLAUDE_SKILL_DIR/state-owner.mjs" claim --state "$STATE" --token "$TOKEN" --destination <package>

On a non-zero exit another run publishes there (or the claim cannot be taken): **postpone publication** — keep `$STATE` and its checkpoints, pause with
`state-owner.mjs release --state "$STATE" --token "$TOKEN"`, tell the user the destination is busy and to re-run `/audit <same arguments>` when it is free, and write
nothing. Hold the destination through the ledger (step 5 below), then release it (end of this step). On a resume that already has `$STATE/report-path.txt`,
repeat the claim with `--slot "$(cat "$STATE/report-path.txt")"`: it refuses (non-zero) a slot another run took or a file this run never wrote — stop the same way,
never overwrite it.

Path `<repo>/audits/YYYY-MM-DD-audit.md`, where `<repo>` is the path you censused and the date is today's local one, with `-2`, `-3`, … before `.md`
when that number is taken. Never pick it by hand:
`P=$(node "$CLAUDE_SKILL_DIR/report-path.mjs" <repo>) && printf '%s\n' "$P" > "$STATE/report-path.txt"` — the script prints the absolute path of the
first number none of whose `.md`/`.json` files (either spelling, legacy `YYYY-MM-DD-N-audit.md` included) exists; a committed symlink, dangling or not,
counts as taken, so it is never chosen as a path to write through. It exits 1 when `<repo>/audits` is a symlink: write nothing, say so in the summary,
and end the run there, after `state-owner.mjs release --state "$STATE" --token "$TOKEN" --destination <package>` (the `&&` leaves no `report-path.txt` behind). The chosen path goes to `$STATE/report-path.txt` **before** anything else, so an
interruption does not shift the suffix on the retry (a retry reads that file, never re-runs the pick). Right after it, register the slot under the destination
claim: the claim command above again, with `--slot "$P"`; when it refuses, stop as above. Its `run.json` takes the same name with `.json`
for `.md` (`2026-11-30-audit-2.md` → `2026-11-30-audit-2.json`). The report, its `run.json` and `audits/coverage.json` are the only files you write in
the audited repo, plus the board's registry entry in `~/.audit-manager/` (and, on a deep run, its evidence package and preview snapshot under
`~/.audit-manager/coverage/`, written by the ledger command).

Then, in this order — each command run from any directory, `<repo>` the manifest's `repo`:

1. **Write `$STATE/report-extras.json`** — the parts of the report only you know:

       {"reportPath":"<the .md path>","priorReport":"<the prior .md path, or null on a first audit>",
        "notCovered":["<one Not covered bullet, markdown, no leading '- '>", …],
        "unparsed":["<each malformed auditor line, verbatim>", …],
        "skippedDims":{"<dim>":"<census reason>", …},
        "cardNotes":{"<dim>":"<one-line report-card note>", …}}

   `skippedDims` holds every dimension step 2 skipped (a dependency check that could not run as `not checked: <cause>`) or the user did not request (reason
   `not requested`); `cardNotes` is optional per dimension.
   When `$STATE/census-findings.json` exists, copy its `notCovered` strings into `notCovered` verbatim.
2. **Coverage stats:** `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE" --dry-run` — reads `scope.json` and `spans/`, writes
   `$STATE/coverage-stats.json` (per dimension: files dispatched, `read`, `listed`, `changed, not read`, never covered, oldest coverage, read share)
   and nothing in the repo.
3. **run.json:** `node "$CLAUDE_SKILL_DIR/runjson.mjs" --state "$STATE" --out <the .json path>` — assembles the run from `$STATE` (contract:
   `docs/subsystems/run-json.md` in this plugin) and validates it. A non-zero exit writes nothing and names what is wrong — most often a prior finding missing
   from `findings.json`: fix `findings.json` and run it again. Never write the report around it.
   If `audits` or the `.json` in the checkout is a symlink it writes nothing and exits 1 with `runjson: not written: … is a symlink`: leave the link
   alone, say so in the summary, run step 8's release, and end the run there — unlike the ledger, there is no report to carry on without.
4. **The report:** `node "$CLAUDE_SKILL_DIR/render-report.mjs" <the .json path> --out <the .md path>` — never a `>` redirect, which opens the path
   through any symlink. A symlinked `audits` or `.md` is refused the same way (`render-report: not written: …`, exit 1, nothing written): say so and end
   the run there (after step 8's release). The renderer builds the markdown from run.json alone, by concatenation; never hand-edit its output and never assemble a report yourself.
   If you ever must splice finding text into a template,
   never as a replacement string: `String.prototype.replace(placeholder, text)` reads `` $` ``, `$'`, `$&` and `$1` inside `text` as patterns, and
   finding lines quote shell metacharacters all the time — on 2026-10-15 one ``($`, …)`` in a security finding pasted the whole report prefix into the
   Minor table, twice. Pass a function (`.replace(ph, () => text)`), or concatenate. Same for `sed` with untrusted text in the RHS.
5. **The ledger:** `node "$CLAUDE_SKILL_DIR/record.mjs" <repo> --state "$STATE"` — writes `<repo>/audits/coverage.json`: a `read` entry for each
   non-deferred file an auditor read at least half of, `listed` where applicable (see `docs/subsystems/coverage-json.md`), nothing for a file edited mid-run
   or a dimension without a ledger. Once per run, after the report — never per checkpoint.
   If `audits` or `audits/coverage.json` in the checkout is a symlink it writes nothing and exits 1 (the link could aim the write outside the repo):
   say so in the summary, leave the link alone, and carry on with step 6.
   On a deep run whose `$STATE/report-path.txt` names this report (its `.json` carries `$STATE/evidence-id.txt` as `evidenceId`) the same command
   also publishes the run's evidence for the board: it journals the frozen facts and both ledger texts in `$STATE/publication.json` before replacing
   the ledger, writes the next-plan preview snapshot, then stages one `run-<evidenceId>` package under `~/.audit-manager/coverage/pending/` (the board's
   ingester, the only database writer, applies it; it waits there while the board is stopped). Exit status and the `ledger:` line are as above.
   A stderr line starting `evidence:` is a warning, never a reason to stop: on a failed ledger write it ends with the command that finishes the write
   later, once the cause is fixed — `node "$CLAUDE_SKILL_DIR/evidence.mjs" recover-ledger <evidenceId> --repo <repo>` (it takes the destination claim
   itself, so run it after step 8); put that command in the summary. A failed or conflicting ledger keeps both ledger texts in a recovery journal
   under `~/.audit-manager/coverage/recovery/`; while that journal cannot be written the publication stays unsettled, and a re-run of this command
   retries it. On a deep run the command's stdout ends with one `verify:` line, either `verify: node "<skill dir>/verify-preview.mjs" . --evidence <uuid>`
   (the independent, no-agent check of the saved next-run preview, with this skill's absolute directory) or `verify: no preview to verify for evidence <uuid>:
   <reason>`. Copy that line **verbatim** into the final summary, whichever form it takes; never rebuild it by hand.
   `node "$CLAUDE_SKILL_DIR/evidence.mjs" status [<evidenceId>]` lists what is still
   pending, rejected or awaiting recovery. Quick runs, imported runs and `--dry-run` publish nothing.
6. **Register the repo with the board:** `node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>` — `<repo>` and `<scope>` are run.json's
   `repo` and `scope`. It writes `~/.audit-manager/registry.json` (or `$AM_HOME/registry.json`), outside the audited repo; it warns and exits 0 on any
   failure and never blocks the run.
7. **Close the trace** (unless `--no-trace`, or `TRACE` is empty, or `--trace <launchId>`, whose Measure session closes its own record):
   `node "$CLAUDE_SKILL_DIR/trace.mjs" end --launch "$TRACE" --outcome done --scored <the dimensions that were scored, comma-separated>`. Same
   rules: it warns and exits 0, and never blocks the run.
8. **Release the destination:** `node "$CLAUDE_SKILL_DIR/state-owner.mjs" release --state "$STATE" --token "$TOKEN" --destination <package>`. Its claim covers
   everything above, so no other publisher interleaves a ledger write.

The rendered report holds these sections in exactly this order, all nine `##` sections always present (plus `## State after this run` right after
`## Report card` when the record has a `state` block); an empty one says `None.` rather than disappearing:

    # Audit — <repo name> — YYYY-MM-DD
    header: tier (plus `serial` when this invocation used it) · mode — `delta — <D> files dispatched of <S> in scope; sample reached coverage
    dated <date>` (or `sample empty`), `full (requested)` or `full — <reason>` · dimensions run · dimensions skipped · census topline (files, LOC,
    top languages) · `dead-code tools: knip <status>, jscpd <status>` (`dead-code tools: n/a — no package.json` when
    `deadCode.applicable` is false; `dead-code tools: measurement failed — <errors.deadCode>` when the section errored; a tool whose status is
    `untrusted` reads `<tool> skipped: untrusted checkout`; append
    `install knip / jscpd for measured dead code` when either status is `not-installed`) · prior report link or "first audit" · the
    "census unavailable — figures approximated" stamp when step 1 fell back
    Append `; <n> deferred to a later run (read budget)` to any mode with a positive deferred total over file × dimension pairs.
    ## Report card
    | Dimension | Grade | C / I / M | Note |  one row per dimension, skipped ones
    included with grade `—` + census reason, the others as `letter score` (`B 77`); on a delta run a dimension that ran full says so and why in its
    Note; then the overall line `**Overall: C 70.**`, and when the cap decided it, the average and the dimension holding it.
    ## State after this run
    only when the record has a `state` block: the repo's overall line and one row per dimension the state holds (grade, score, date measured, tier),
    or one line when this run measured every applicable dimension.
    ## Coverage
    | Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped | Deferred | Dispatched | Read | Listed | Changed, not read |
    Never covered | Oldest coverage | Read share | — one row per dimension that ran. `changed, not read` counts *changed* files an auditor was handed
    and did not read to threshold, excluding listed grep non-hits.
    ## Critical findings
    each entry MUST begin with the auditors' own 5-field line —
    `<severity> | <dimension> | <file>:<line> | <claim> | <evidence>` — as its header line,
    then prose beneath: failure scenario (none on a script-filed finding) + verification note (the skeptic's UPHELD reason,
    or `census-verified`). Step 3b re-reads that exact line, so never reflow or reword it.
    ## Important findings
    same shape, header line included.
    ## Minor findings
    table only — severity, dimension, `file:line`, claim — every row `Minor (unverified)`, except a keyed (census-script) finding, which reads
    `Minor (census-verified)`.
    ## Still open from last audit
    table only — | Severity | Dimension | file:line | Claim | Status | — severity is the
    restored one, Status is `re-checked` (still-open), `not re-checked — file unchanged` (carried-unchanged),
    `not re-checked — over this run's read budget` (carried-deferred) or `not re-checked — <reason>`
    (carried-not-run); a keyed carried-unchanged row shows its verification instead (`not re-checked — docs-sync unavailable`).
    A re-checked row cites this run's `file:line` and claim, a carried row the prior report's.
    Rows in step 4's rank order: severity, then the fixed dimension order.
    Step 3b re-reads every row, so keep the columns. `None.` on a first audit.
    ## Resolved since last audit
    table only — | Severity | Dimension | file:line | Claim | — each prior finding step 4
    marked resolved, cited as the prior report cited it; a row resolved `left docs scope (docs-sync plan)`, `docs-sync plan removed` or
    `tests-sync plan removed` appends
    ` — <that text>` to its claim. `None.` on a first audit.
    ## Refuted
    appendix: the finding, then the skeptic's refutation. Malformed auditor lines go
    here too, verbatim, marked `unparsed`.
    ## Not covered
    the honesty section — what this run did not look at (`report-extras.json` `notCovered`):
      - each dimension skipped in step 2, with its census reason
      - quick tier: how many of `inventory.fileCount` files were in no sampling list
      - `runjson.mjs` appends deferred paths by dimension from `scope.json`. Do not duplicate them in `report-extras.json`.
      - deep delta: each dimension's *skipped* count — covered at their current version, not re-read this run (the Coverage table has the numbers)
      - dimensions whose auditor hit its 15-line cap (there may be more there)
      - how many prior findings were carried `not re-checked`, and why
      - `inventory.skippedForSize` files excluded from content stats
      - "no churn data (not a git work tree)" when the census's `git` is false
      - any section that failed (`errors.<section>`), and each dimension that ran without a ledger because of it
      - docs-sync: the docs-scope line and the layout notes `census-findings.mjs file` wrote, or why the plan was unusable
      - tests-sync: the coverage bullet `census-findings.mjs file` wrote, or why the plan or coverage file was unusable
      - files left out by path (`unrecordable`): the bullet `census-findings.mjs file` wrote
      - dependencies: the bullets `census-findings.mjs file` wrote, or `dependencies not checked: <cause>`
      - deep tier by directory: whatever the auditors' own Glob enumeration left out

## 7. Chat output

Four things, then stop:

1. **One verdict line** — dimensions run, the mode, counts per severity, overall score and letter, and on a re-run
   the reconcile counts. E.g. `7 dimensions · delta, 212 of 1,480 files · 1 Critical, 4 Important, 9 Minor · overall C 70 ·
   vs last: 3 still open, 6 carried unchanged, 5 resolved, 2 not re-checked`.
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
sections once each — Report card, Coverage, Critical findings, Important findings, Minor findings, Still open from last audit, Resolved since last
audit, Refuted, Not covered — the Coverage table holding one row per dimension that ran, and the Minor-table, Still-open and Resolved row counts equal
to what step 4 produced. Every prior finding from step 3b appears exactly once: in Still open, in Resolved, or
merged into a new finding. The `.json` beside the report and `audits/coverage.json` both exist (no `coverage.json` only when every dimension ran
without a ledger, as `dependencies` alone does). The inputs to rebuild them live only in `$STATE`; delete them first and a corrupt report can only be
repaired by hand, as the 2026-10-15 backlog-manager run had to.

Then drop the run state with `node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"`. It checks the token is still the current claim's,
then runs `rm -rf "$STATE"` only for a path strictly below `<AM_HOME or ~/.audit-manager>/audit-state/`, never that folder or its parent, which holds the board's
registry; it holds the claim through the deletion and then releases it. It refuses with `unpublished` while `$STATE/publication.json` is not `settled`:
re-run step 6's ledger command on the state (step 0) and clean up after it settles; if that command refuses to resume, or keeps failing to stage with the
same error, step 0's `evidence.mjs abandon --state "$STATE" --token "$TOKEN"` settles it. Never delete such a state by hand.
A done cleanup also sweeps what earlier runs left under the audit-manager home (`sweep.mjs`: previews older than 30 days, staging directories older than an
hour, and the state of a dead run whose checkout is gone, unless it holds a `publication.json` that is not `settled`); a failed sweep prints one line and
changes nothing here.
The report, its run.json and the ledger are the durable artifacts; state left behind makes the next run look like a resume.

## Edge cases

| Situation | Do |
|---|---|
| Not a git work tree (`git: false`) | Everything still runs. `meta.churnTop` is empty, so churn-based sampling falls back to `inventory.biggestFiles` / `meta.entryPoints`; say "no churn data" in *Not covered*. The ledger keeps a content snapshot per run instead of a commit, so dependents still work. |
| Empty / near-empty repo | Under 10 files or under 200 total LOC: "too little to audit", give the numbers, write no report unless asked. |
| User overrode an inapplicable dimension | Run it anyway. Tell the auditor the census found no signals; `No findings.` or "not applicable — verified" is a correct answer, and grades A. Not `dependencies`: without a pnpm lockfile it is skipped, named or not (step 2). |
| Huge repo on quick tier | Sampling is the design, not a bug. Do not silently widen it — name the uncovered file count in *Not covered* and offer `deep`. |
| A census section failed (`errors.<section>`) | **Not a skip.** Dispatch that dimension with the `errors` text in place of its excerpt — the templates tell the auditor to fall back to its own reads — and name the failure in *Not covered*. See step 2. Its `scope.json` mode is `full — census unavailable for <dim>`: directory dispatch, no ledger entries. |
| Run interrupted (session died, token or usage limit, connection dropped) | Re-invoke with the **same** tier, dimensions and `full` token. Step 0 finds `$STATE/manifest.json`, reuses the census, `scope.json` and every checkpointed auditor/skeptic reply, and re-dispatches only what is missing. A different tier, dimension set or `full` wipes the state and starts fresh. `serial` is not part of that identity: add it to finish a run under a tight usage limit, one agent at a time. The ledger is untouched until step 6, so an interrupted run never half-writes it. |
| Partial re-run (`/audit security` after a full audit) | Only security's prior findings are routed (step 3b). Every other dimension's prior findings are carried into Still open as `not re-checked — dimension not run`. They are never dropped and never marked resolved. |
| An auditor returns `No findings.` | That dimension ran and is clean **at this tier**: grade A, with the tier's scope stated in *Not covered*. Distinct from a skipped `—`. |
| Unusable coverage ledger (invalid JSON, merge-conflict markers, unknown schema, or written for a different scope — whole repo vs one package) | `scope.mjs` runs every dimension full with reason `coverage ledger unreadable: <cause>` or `coverage ledger scope differs`; the report header names it, and step 6 writes a fresh ledger over it. Never hand-repair a ledger to rescue it. |
| `git merge` stops on `audits/coverage.json` or on an `audits/<date>-audit[-N].md/.json` that both sides added or both changed (two machines audited the same repo) | From the conflicted merge, run `node "$CLAUDE_SKILL_DIR/merge-ledger.mjs" <repo>`: it merges the two ledgers per file and dimension (current content version first, then deeper tier, then later run) and stages it, and moves the incoming report pair to the next free `<date>-audit-N`. A report that both sides changed is one record, not a name clash: when the two sides differ only in `state` and `reportPath` it keeps ours (`kept ours: …`), otherwise it exits 1 with `both sides changed this record — resolve it by hand` and writes nothing. A report one side changed and the other deleted is yours to resolve. Once nothing is left unmerged it prints `commit the merge, then run merge-ledger.mjs again to rebuild the state` (other conflicts are yours to resolve first). Commit the merge, then run it again on the merge commit: it rebuilds the newest record's `state` (with `asOf`) and re-renders its report, staged for you to commit. `reconcile-land.mjs` is the same step the `/improve` driver runs before it merges an audits PR. |
| First delta run on a repo already audited without a ledger | Optional, the user's call: seed the ledger from that audit's session instead of paying for a full run — `node "$CLAUDE_SKILL_DIR/seed-ledger.mjs" <session-id> --at <commit that run audited> --tier <quick\|deep> --repo <repo>` (a retried shard is merged with its first attempt, with a note on stderr; `--after <ISO time>` is for a session that ran the whole audit twice; `--force` to replace an existing ledger). It seeds `read` entries only and prints its one risk: templates edited since that run are treated as unchanged. Tell the user that risk before running it; without a seed the first run is full (`no coverage ledger`). |
