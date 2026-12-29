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
| `/audit deep paired` · `/audit deep paired architecture,bugs` | deep | as above, one auditor for two dimensions whose shards list the same files |

Parse: the bare token `deep` anywhere sets the tier (default `quick`); the bare token `serial` anywhere turns on one-at-a-time
dispatch (step 3). The bare token `full` ignores prior coverage when picking deep files. The bare token `paired`
anywhere turns on paired auditors (step 3; nothing pairs on the quick tier). A comma-separated list overrides the dimensions.
The nine names are `architecture`,
`fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`. Any other token — ask, don't guess.
`dependencies` is **script-filed**: a script asks pnpm and files the findings, no auditor ever runs for it, and it is graded like any other dimension.

Three internal words, never typed by a person, come from `/improve` and the board: `--no-trace` (this audit is a round of a loop that already has its own
record: write no trace at all; the run's evidence capture and an `/improve` round's link to it are not part of the trace and are unchanged), `--trace <launchId>` (a board Measure session: beat that launch record, never create one) and `--tests-coverage <file>`
(an `/improve` round's fresh `tests-sync measure --json` file: pass it unchanged to every `census.mjs` call — step 1's and step 2's per-package re-run —
whose tests section then uses it instead of the committed stamp; a hand-run `/audit` has none and reads the stamp). They are not part of the
tier, dimension set or `full` identity above.

**Deep runs are incremental by default.** `audits/coverage.json` (the coverage ledger) records which files each dimension's auditors read, at which
content version. Deep runs prioritize changed files and (not in `architecture`, `fe-be`, `security`) their dependents, then backfill missing or stale
reviews and sample other covered files.
No ledger, or one that cannot be used, runs full and says why. The quick tier keeps its own sampling: it
writes ledger entries but never reads them. `/audit deep security` uses the ledger for security only.
The target repo is the current working directory unless the user names a path.

## Step files

This file is the program; the parts a run needs late, or only on a branch, live in their own files under `$CLAUDE_SKILL_DIR/references/`.
`$CLAUDE_SKILL_DIR`, here and in those files, is this skill's base directory, handed to you when the skill loads: substitute the real absolute path.

| File | Holds | Read it when |
|---|---|---|
| `resume.md` | step 0: what a resume reuses, and how a half-published run is finished or given up | the manifest matches this invocation, or `publication.json` exists and is not `settled` |
| `freshness.md` | steps 1 and 7 on a checkout that lacks commits of the default branch | step 1 prints `freshness: behind` or `not saved`, or before filing |
| `census-fallback.md` | step 1 without a census, and step 3's directory shards | `census.mjs` fails, or a deep dimension's `shards` is null |
| `scope-buckets.md` | step 2: how `scope.mjs` picks, caps and defers files | only to explain a pick or a deferral |
| `conventions-brief.md` | step 3: what goes into `conventions.md` | before writing that file |
| `pairs.md` | step 3 with `paired`: which files to send, how a pair's reply is checkpointed | `paired` is on and step 3 starts |
| `merge.md` | steps 4 and 5: the `settle.mjs` commands, what counts as the same defect, verify, rank, grade | step 4 starts |
| `report.md` | steps 6 and 7: the destination claim, the report commands, the chat output, the cleanup | step 6 starts |
| `edge-cases.md` | what to do in the situations *Edge cases* names | one of them comes up |

**Read a file when its step starts, never up front.** Loading late is what keeps your context small through the fan-out.

**After a compaction the step files are no longer in your context**, even when the summary mentions them. Before the next command of a step that has a file,
read that file again in full. Never run step 4, 5, 6 or 7 from memory or from the summary.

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
path could read it. Shell variables do not survive between Bash calls, so every Bash call that uses `"$TOKEN"` (steps 0, 1, 3, 6 and 7 below, and `evidence.mjs abandon`) starts with that same claim line,
as its **first command**: the owner is found from the process that runs it, and the owning session gets its own token back at any time (another session cannot). The claim is
kept outside `$STATE` and keyed by its physical path; a crashed session's claim is taken over automatically, and a state path another checkout flattened onto is
refused.

It holds `manifest.json`, `freshness.json`, `census.json`, `dependencies.json` and `scope.json` (step 2), `prior.json` (step 3b, a markdown prior only),
`priors-routed.json` (step 3b), `census-findings.json`, `conventions.md`, `lists/` and `dispatch-<dim>.md` (or `dispatch-<dim>-<k>of<m>.md` per shard) in step 3,
`findings-raw.md`, `spans/` and `agents.json` (step 3c),
`settle.json`, `settle-answers.json`, `skeptics/`, `findings-verified.md`, `scenarios.json`, `findings.json` (step 4), `grades.json` (step 5),
`report-path.txt`, `report-extras.json` and `coverage-stats.json` (step 6).
Outside the audited repo on purpose — step 6's report, its run.json and the coverage ledger stay the only files you write there. Not the session
scratchpad either: that path is session-scoped, and the session dying is the case this exists for.

**Before the census**, read `$STATE/manifest.json`:

| manifest | Do |
|---|---|
| absent | fresh run — including when `census.json` is already there. A run that died before step 2 settled its dimensions has nothing worth resuming, and the census is cheap next to the auditors |
| `invokedAt`, `tier`, `dimensions`, `full` all match this invocation | **resume** — below |
| any of the four differs | different scope, state is not reusable: `node "$CLAUDE_SKILL_DIR/state-owner.mjs" cleanup --state "$STATE" --token "$TOKEN"` (it deletes the state under the claim and releases it), then `mkdir -p -m 700 "$STATE"`, claim again, fresh run. When cleanup refuses with `unpublished`, the old run's evidence is half published: **finish that run first**, never start a fresh one on top of it and never `rm -rf` the state — re-run `node "$CLAUDE_SKILL_DIR/record.mjs" <old manifest repo> --state "$STATE"` under the destination claim, or, when it refuses to resume or keeps failing to stage with the same error, `node "$CLAUDE_SKILL_DIR/evidence.mjs" abandon --state "$STATE" --token "$TOKEN"` (the publication-recovery bullet in `references/resume.md`), then run cleanup again |

Write it at the end of step 2, once the dimension set is settled:

    {"invokedAt":"<abs path the user pointed at>","repo":"<abs path actually censused>",
     "tier":"quick|deep","dimensions":["architecture", ...],"full":true|false,"serial":true|false,"paired":true|false,"date":"YYYY-MM-DD","testsOverride":true|false}

`testsOverride` is `true` when the user named `tests` and `false` when `tests` runs unnamed; leave the key out when `tests` is not in this run. It is not part of
the four-field resume identity (never compare it), and `scope.mjs` reads it to tell a census-filed `tests` dimension from an unknown one.

`dimensions` is in step 4's fixed order (`architecture`, `fe-be`, `db`, `runtime`, `tests`, `docs`, `bugs`, `security`, `dependencies`).

`full` is the **requested** mode — whether the `full` token was typed — because it is all that is known before the census. The effective mode of each
dimension (delta, or full and why) lives only in `$STATE/scope.json`, which step 2's `scope.mjs` writes once; a resume reuses that file and never
recomputes it, so its buckets stay the ones the dispatch files were built from. `serial` and `paired` are not part of the identity: on a resume, rewrite both to
this invocation's values (`runjson.mjs` reads `serial` for the report header, `dispatch.mjs` reads `paired`).

The two paths differ only on a monorepo, where step 2 asks which package and re-censuses it.
Match on `invokedAt` — that is what the user typed both times — then take `repo` from the
manifest and **do not re-ask the monorepo question**; it was already answered.

`dimensions` = every dimension that will own a `### <dimension>` block (or its shard blocks) in `findings-raw.md`:
the auditor-dispatched set, plus a dimension you filed from the census yourself (step 2's
no-test-infrastructure case). Skipped dimensions are not in it.
One exception: `dependencies` is listed whenever it was picked, also when its check then could not run, so the resume identity never changes. It is
script-filed and owns no `### <dim>` block, so a resume never waits for one.

**Resuming is per-agent, not per-stage.** When the manifest matches this invocation, or `$STATE/publication.json` exists and its `stage` is not `settled`,
read `$CLAUDE_SKILL_DIR/references/resume.md` in full before you reuse, delete or re-dispatch anything.

**The trace — what the board sees of a typed audit.** Unless `--no-trace` was given, run state exists now, so open the trace once (it only writes under
`~/.audit-manager`, or `$AM_HOME`, never in the audited repo, and warns and exits 0 on any failure; none of its calls ever blocks the run):

- `--trace <launchId>`: `TRACE=<launchId>`; nothing to start.
- otherwise, when `$STATE/trace.txt` exists (a resume), `TRACE` is its content — the resumed run keeps its trace. When it does not:
  `TRACE=$(node "$CLAUDE_SKILL_DIR/trace.mjs" start --repo <abs path the user pointed at> --depth <tier> [--dims <a,b>] [--session <your session id, when you know it>])`,
  then store it: `printf '%s' "$TRACE" > "$STATE/trace.txt"`. `--dims` is the typed dimension list (none when recon picks). It prints nothing, and
  warns "a board run is live on this repo; this audit is not shown on the board", when another run is live on the repo: then `TRACE` is empty, the audit
  goes on, and every trace call below is skipped.

Whenever `TRACE` is set, run `node "$CLAUDE_SKILL_DIR/trace.mjs" beat --launch "$TRACE"` at each step boundary (the start of steps 1–6) and after each
checkpoint (3c, and the skeptic verdicts in step 4; `collect.mjs --trace` does that one itself): it is the board's proof of life. When the
audit stops on an error you report (a failed section that halts it, a usage limit, a refusal), run `trace.mjs end --launch "$TRACE" --outcome failed --reason
"<that line>"` before you say so. Under `--trace <launchId>` that is all you ever write to the record: the Measure session writes the rest.

## 1. Census — get the facts

Once you know whether the checkout is trusted (below), and before the census, see whether it lacks commits of the remote's default branch:

    node "$CLAUDE_SKILL_DIR/freshness.mjs" check <repo-path> --state "$STATE" [--trusted]

On `freshness: behind`, read `$CLAUDE_SKILL_DIR/references/freshness.md` in full and follow it; on `freshness: not saved`, follow its *Not saved*.
On any other line, go on.

Run the bundled census (no dependencies of its own, reads only; it optionally invokes knip and jscpd when they are already installed — never
downloads them). It looks them up through `AUDIT_KNIP_BIN` / `AUDIT_JSCPD_BIN` (a path, or `""` for not installed), then `PATH` — never in the
audited repo's own `node_modules`. knip loads, and so executes, the audited repo's own config files (`knip.json`, `vite.config.*`, …), so the census
runs it only with `--trusted`; without the flag knip reports `untrusted` and does not run. jscpd always runs, from a census-owned temp dir, so it
reads none of the checkout's jscpd config (`.jscpd.json`, `package.json`'s `jscpd` key), which could otherwise turn on an unhardened `git blame` or
name a `store` module to `require` (#71). Pass `--trusted`
only when the checkout is the user's own working repo: the user started the audit from it, or it is already in `~/.audit-manager/registry.json` (a linked git
worktree of a registered checkout counts as registered). For
any other checkout, or when unsure, ask the user in one line whether to trust it. `dependencies.mjs` (step 2) follows the same rule, with the same answer:
pnpm can execute the checkout's `.pnpmfile.cjs` and switches to the pnpm version its `packageManager` names. git needs no such care (`freshness.mjs`
aside): every git call the scripts make turns off the repo's own `core.fsmonitor`, hooks, filter drivers, `log.showSignature` and partial-clone lazy fetch, always, and never looks inside a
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
They are in no other list, the private inventory included. `skippedDirs` is there only when folders were left out as build output or vendored code: the
sorted paths of those named `dist`, `build`, `coverage`, `target` or `vendor`. In git that is one beside a tracked manifest (`package.json`, `go.mod`, …)
that holds a tracked file the census would otherwise list; anywhere else such a folder is source. Without git it is every folder with such a name.

| Section | Fields |
|---|---|
| `inventory` | `fileCount`, `locByLang` (extension → LOC; key `""` = extensionless), `biggestFiles[]` (`path`, `loc`; top 20), `skippedForSize` |
| `boundary` | `feDirs[]`, `beDirs[]`, `sharedTypeFiles[]`, `crossImports[]` (`from`, `to`; capped at 50), `crossImportCount` |
| `db` | `deps[]`, `schemaPaths[]`, `sqlFiles[]`, `queryHits[]` (`path`, `count`), `dataFiles[]` (`path`, `bytes`, `walBytes`; SQLite-style files found by their own walk, gitignored ones included, largest first, top 20) |
| `tests` | `testFileCount`, `sourceFileCount`, `runners[]`, `testDirs[]`, `zeroTestDirs[]`; only with a tests-sync plan (`.tests-sync/plan.json` at the git root): `plan` (`path`, `measured` (commit or null), `source?` (`"fresh"`), `planChanged`, `inputsChanged[]` (≤ 5) + `inputsChangedCount`, `suitesFailed[]`, `threshold` (`lines`, `branches`), `counts` (`covered`, `below`, `stale`, `unmeasured`), `snapshotError?`) and `coverage[]` (`path`, `state`, `why?`, `loaded?`, `lines?`, `branches?`, `uncovered?`; the plan's sources inside the audited directory); only when the plan file is there but unusable: `planError` (one line) |
| `docs` | `docs[]` (`path`, `links`, `deadLinks[]`, `staleAgainst[]`; only with a docs-sync plan: `sync` (`kind?`, `state`, `verified?`, `sources[]`, `changed[]?`, `bad[]?` — `state` is the checker's: `current`, `stale`, `unstamped`, `baseline-missing`, `bad-sources`, `no-sources` or `untracked`) and `syncDeadLinks[]` (`line`, `target`, `reason`), `lines` (its prose lines), and, when a cap applies, `budget` (`max`, `kind?`, `reason?`) with `overBudget` (true when `lines` > `max`)); only with a docs-sync plan: `plan` (`path`, `layout`, `planned`, `outOfScope`, `violations[]`); only when the repo has a plan file the checker could not use: `planError` (one line) |
| `security` | `envFiles[]`, `lockfile` (bool), `manifestAgeDays` (days since the manifest's last commit; its mtime when untracked or without git), `grepHits` (keyed by the literals `eval(`, `child_process`, `exec(`, `dangerouslySetInnerHTML`, `pickle.loads`, `yaml.load(`, `innerHTML`, `insertAdjacentHTML`, `postMessage`, `localStorage`, `sessionStorage`, `document.cookie` → `{path, count}[]`) |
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

**Script failure** — when `census.mjs` exits non-zero or its stdout will not parse as JSON, read `$CLAUDE_SKILL_DIR/references/census-fallback.md` in full
and follow it.

The census also emits, beside the eight sections, `loc` (`source`, `docs`: the grading denominators of step 5) and `scope` (per dimension, the
`files` its template would have an auditor enumerate at deep tier, and `hits` for the grep dimension `db`). `security`'s
`files` leave out a source file under `feDirs` and not under `beDirs` that matches no `grepHits` key, unless `beDirs` is empty or it may be
server code (its nearest `package.json` lists a full-stack or backend framework, or the folder is no frontend by name or dependency). They feed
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
| `runtime` | `boundary.beDirs` non-empty, **or** `db` is applicable, **or**, on the deep tier only, `boundary.feDirs` non-empty | skip; on the quick tier with `boundary.feDirs` non-empty, reason `not checked: runtime in a frontend-only repo needs a deep run`, word for word in step 6's `skippedDims` (the prefix keeps the last measured score standing) |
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

`scope.mjs` computes the buckets, so a normal run needs no more than this. Only to explain why a file was picked or deferred, read
`$CLAUDE_SKILL_DIR/references/scope-buckets.md`.

The `reason` of a full dimension is one of `requested`, `no coverage ledger`,
`coverage ledger unreadable: <cause>`, `coverage ledger scope differs`, `quick tier` (the quick tier dispatches as it always has, `shards` null, and the
dimension carries `inScope`, its census scope's files, sorted), `script-filed` (`dependencies` on a deep run: no buckets, no shards, no ledger entry, every
manifest counted as read), or `census unavailable for <dim>` (the census failed as a whole or the section that dimension's scope comes from errored: `shards`
null, it dispatches by directory as today, and no ledger entry is written for it). `scope.mjs` writes `scope.json` once per run and exits at once when it
already exists — never delete it to "refresh" a resumed run.

## 3. Fan-out — one auditor per dimension, one parallel batch (not under `serial`)

Dispatch every applicable dimension in a **single message** carrying one Agent call
each. They are independent; running them in sequence wastes the whole design — except under `serial`, below.

**Script findings first.** When `docs`, `tests` **or** `dependencies` is among the dimensions that run, or the census has `unrecordable` or `skippedDirs`,
before the fan-out:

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
Whatever runs, a census with `unrecordable` adds one *Not covered* bullet naming those files, and one with `skippedDirs` a bullet naming those folders.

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
2. Write nothing for the limit-failed agent — no `checkpoint.mjs` (`collect.mjs` skips it by itself), no hand-written block, no verdict line; any of them reads
   as done on resume. Its evidence is the one exception: when the Agent result names an id,
   `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role auditor --attempt <n> --dim <dispatch key> --repo <manifest repo>`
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

**With `paired` on**, read `$CLAUDE_SKILL_DIR/references/pairs.md` in full before you run it: the `pair` lines it then prints change what you send
and how that reply is checkpointed. Without `paired` it prints none, and you never read that file.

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

Before you write `$STATE/conventions.md`, read `$CLAUDE_SKILL_DIR/references/conventions-brief.md` in full. Skip it on a resume that already has that file.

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

`<S>` counts the dimension's `skipped` files and `<D>` its `deferred` files. For the grep dimension `db` the template's own
deep rule stands — grep the repo yourself and read every hit, wherever it is, except files this run deferred (the `<D>` group); the list and its tags
tell you which files changed, and a listed file your grep does not hit needs no read.
An empty `shards` (`[]`: the dimension's scope holds no file) reaches this step only when the user named the dimension — step 2
skips an unnamed one — and dispatches with "the census found no signals" in place of the list. The ledger has already sized and split the shards; never re-shard them.

**Deep tier, by directory** — when a deep dimension's `shards` is null (`census unavailable for <dim>`), read
`$CLAUDE_SKILL_DIR/references/census-fallback.md` in full before you build its lists.

### 3b. Prior report and routing

`meta.priorAudits` is the candidate list. It lists only `<repo>/audits/`, so also run
`git ls-files "*/audits/*-audit.md" "*/audits/*-audit-*.md"` (and a `find` for untracked ones). A run scoped to one workspace package writes its
report under that package (`apps/web/audits/`), and a whole-repo re-run that misses it grades as a first audit. Add any such
report to the candidates and name its scope in the report header. **No candidate at all means a first audit** — go straight to
*Route every prior finding* below and omit `--prior` from both commands. Otherwise pass **every** candidate, never
only `meta.priorAudits[0]` or the highest number (a merge can give an older run the higher one):

    node "$CLAUDE_SKILL_DIR/prior-report.mjs" --repo <repo-path> <candidate .md> …

It prints `{"report","record"}`: the prior is `record` when not null, else `report`; both null is a first audit. On exit 1 stop and report its line.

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

As auditors return, save their replies **before** doing anything with them. One command takes every agent that has returned, a whole wave or the one agent of
`serial`, by the `agentId` its Agent result names:

    node "$CLAUDE_SKILL_DIR/collect.mjs" --state "$STATE" --repo <manifest repo> --trace "$TRACE" auditor <agentId> <agentId> …

It reads each reply out of the subagent's own transcript, **so never re-type one** (a reply re-typed is paid for twice, once in context and once as output
tokens), and the shard's key out of the agent's own prompt. Per agent it appends the block to `$STATE/findings-raw.md`:

    ### <dimension>
    <the auditor's reply, verbatim — its finding lines, or `No findings.`>

Verbatim and un-merged: a resume re-parses this file as step 4's input, and a reflowed line is a
corrupted finding. One `### <dimension>` block per dimension, written once; a sharded dimension
writes one `### <dimension> · shard <k>/<m>` block per shard instead, so a resume can tell which shards are done.

Beside it go the auditor's read spans (which lines of which files its own tool calls read) as `$STATE/spans/<agentId>.json`, which step 6 turns into coverage,
its evidence as `$STATE/attempts/<agentId>.json`, and its id in `$STATE/agents.json`, from which step 6 sums the token cost (this session's own comes from their
parent transcripts). Last it beats the trace; an empty `$TRACE` is no trace. It prints one line per agent and never stops at a bad one:

- `saved`, with the number of finding lines, or `kept` (the block stood already): done. A second run of the same command changes nothing.
- `wrong key`: nothing was written and stderr says why. When the prompt names no dispatch file, or several, give the key yourself: `<agentId>=<dispatch key>`,
  the dispatch file's own suffix (`bugs`, `bugs-2of3`).
- `no transcript` or `no reply`: nothing was written. Write the block by hand, as below, but never for an agent that failed on a usage limit (step 3's stop
  rule); a transcript ending on a limit notice is `no reply` too.
- `failed`: stderr names the cause. Fix it and run the command again: it writes only what is missing.

It exits 1 when any agent has one of the last three, 0 when all are done, and 2 for a wrong command, with nothing written: correct it and run it again.
Exit 3 comes only with `paired` on (`references/pairs.md`).

The single-agent form, which checks for no block that stands already, adds no id and beats no trace:

    node "$CLAUDE_SKILL_DIR/checkpoint.mjs" <agentId> "$STATE/findings-raw.md" --header "<dimension>" --spans "$STATE/spans" --dim <dimension> --repo <manifest repo> --state "$STATE"

A shard: `--header "<dimension> · shard <k>/<m>"` and `--dim <dimension>-<k>of<m>`.

**A block written by hand** records no spans, so that auditor's files earn no new coverage: no transcript, no coverage. Still add its id under `auditors` in
`agents.json` (`{"auditors":[…],"skeptics":[…]}`) and beat the trace (step 0's `trace.mjs beat`).

The evidence is each tool call and the line fragments it showed, kept beside `spans/` and never inside it; a failure there only warns and never fails the
checkpoint. A reply you had to write by hand still has an agent id: record it as missing evidence with the same
dispatch key, `node "$CLAUDE_SKILL_DIR/attempt.mjs" --state "$STATE" --agent <agentId> --role auditor --attempt <n> --dim <dispatch key> --repo <manifest repo> --accepted`
(with no transcript it saves an `unavailable` attempt; when the transcript exists but held no reply — `no reply` above — it saves a
`captured` one, so the shard shows `reported` with no gap while the hand-written block still earns no coverage). With no agent id at all there is nothing to
record: the shard shows as a gap. A re-dispatched shard (a retry) is its own agent: pass the next `--attempt` number.

## 4. Merge, verify, rank

When every auditor's reply is checkpointed, read `$CLAUDE_SKILL_DIR/references/merge.md` in full before you touch a single finding. It holds steps 4 and 5.
A run that stopped on a usage limit ends before this step and does not read it.

## 5. Grade

Still `$CLAUDE_SKILL_DIR/references/merge.md`; read it again if a compaction came between.

## 6. Write the report

When `$STATE/grades.json` is written, read `$CLAUDE_SKILL_DIR/references/report.md` in full before the first command of this step. It holds steps 6 and 7.

## 7. Chat output

Still `$CLAUDE_SKILL_DIR/references/report.md`; read it again if a compaction came between.

## Edge cases

Read `$CLAUDE_SKILL_DIR/references/edge-cases.md` in full when one of these comes up: the target is no git work tree · the repo is empty or near-empty · the
user named a dimension the census found no signals for · a huge repo on the quick tier · a census section failed · the run was interrupted · a partial
re-run after a full audit · an auditor returned `No findings.` · the coverage ledger is unusable · a `git merge` stopped on files under `audits/` · a first
delta run that could seed its ledger from an earlier audit.
