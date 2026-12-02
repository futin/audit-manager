# Tests: one source of truth — `/tests-sync` measures and fixes, `/audit` reads its stamp — design

Date: 2026-12-02 · Status: draft · Size: project (three PRs: the checker, the measure, the fixer) · Spec 2 of the "interactive" phase (order agreed
2026-12-01: docs → **tests** → security → board). Built on the pattern of `2026-12-01-docs-one-truth-design.md`; does not need the parked improve loop.

## 1. Intent

The 2026-12-02 audit grades `tests` E 41, and that one grade holds the overall to D 56. Every one of its 15 findings is a Minor an LLM auditor wrote
after reading the part of the suite it was handed; the score is those Minors per 10 KLOC (`grade.mjs:22`). So the tests grade moves with what an auditor
happened to read, and nothing exists that knows the craft of raising it — only `/backlog-orchestrate` with a generic fixer, one hand-filed issue at a time
(#76, #77 today).

The docs slice fixed the same shape for docs: **one source of truth, three jobs** — a deterministic checker measures, `/audit` reads the measure and
keeps only judgment for its auditor, a specialist skill fixes. This spec does the same for tests:

| Job | Who | What |
|---|---|---|
| Measure | `/tests-sync` (new skill in this plugin) | runs the repo's own suites with coverage **in the user's checkout**, and commits a snapshot stamped with the commit it measured |
| Grade | `/audit` | reads the committed snapshot — never runs a test — and files one keyed Minor per source file the snapshot does not show as covered |
| Judge | `/audit`'s tests auditor | spends its lines on what coverage cannot see: tests that execute code without checking it, mirror-case gaps, happy-path-only suites |
| Plan | `/tests-sync plan` | lists the missing test cases per weak file — from uncovered ranges and the audit's judgment findings — and writes nothing |
| Fix | `/tests-sync` fix pass | writes tests for the weakest files and the open `tests` findings, re-measures, re-stamps — tests only |
| Gate | `tests-sync check --base <ref>` in CI | fails a PR whose changed sources are not covered, or that changed tests/config without re-stamping |

`/audit` stays read-only and never executes the audited repo's code for this: the stamp is how coverage reaches it. That is the user's decision, and it is
the reason the measure lives in a separate skill rather than in the census.

### Goals

- `/tests-sync` ships in this plugin (`skills/tests-sync/`), zero-dependency Node ESM like every skill here.
- A repo declares how its coverage is measured in a small plan file; `/tests-sync` proposes that plan from what it finds and the user confirms it.
- One measure, whatever the runner: every suite's coverage is read as lcov and reduced to one per-file summary (lines and branches).
- In a repo with a tests-sync plan, every in-scope source file that is not *verified-covered* is one script-filed Minor in `tests` — no LLM writes it,
  dedupes it or can lose it. Write the tests, re-stamp, and the finding is gone, provably.
- The fix pass changes tests only. A real bug its new test exposes becomes a backlog bug, never a product-code edit.
- Missing tests can be listed as proposed cases before any is written (`/tests-sync plan`).
- A PR gate, like SonarQube's new-code gate: changed files must be covered and the stamp refreshed, checked in CI with no model involved.
- A repo without a plan audits exactly as it does today.

### Non-goals

- `/audit` running tests, installing dependencies or reading coverage it did not get from a committed snapshot.
- The improve loop, a security specialist, any board change (later specs).
- Changing the score formula or the `tests` LOC denominator.
- Mutation testing, flaky-test detection, test speed.
- Coverage for languages other than JS/TS in this slice. The lcov reduction is language-neutral, so a later plan can name any command that writes lcov;
  this spec only proposes `node --test` and Jest commands.
- Re-routing old unkeyed `tests` findings when a plan appears (docs had `left-scope`; tests does not — §6.4).
- A whole "final audit phase" on pushed code (security, bugs, docs on the PR diff). `/audit` stays whole-repo; diffs stay `/code-review`'s. The PR gate
  here covers tests only; a broader gate is a later spec, after the security specialist.

### Anti-goals — failure even if it works

- **`/audit` executes the audited repo's code** to get coverage, by any path.
- **The fixer edits product code.** Any change outside test files and the `.tests-sync/` folder in a fix-pass commit.
- **A script-filed finding passes through an LLM** — written, re-worded, deduped or matched to its prior by one.
- **A second implementation of the keyed-findings machinery.** The docs one is generalised, not copied (§6).
- **A repo without a plan audits differently** — its census tests section, scope and findings must be what they were.
- **A stamp that lies about its tree.** A snapshot written from a dirty working tree, stamped with a HEAD whose files are not what was measured.

## 2. Approaches

| | Approach | Trade-off | |
|---|---|---|---|
| A | **Sibling skill `skills/tests-sync/`, mirroring docs-sync; the census imports its read half.** | Reuses every seam docs-one-truth proved (keyed findings, census route, render). A second skill to maintain. | **picked** |
| B | Fold it into `/audit` as `/audit tests --fix`. | One entry point — but the audit starts writing to the repo it audits, which every current guard assumes it never does. | dropped |
| C | Revive the parked `/improve` loop first, tests as its second plug-in. | The general shape eventually; the biggest option, and the loop is still unproven. Docs shipped without it. | dropped |

Inside A, the user settled four things:

- **Where coverage comes from:** the specialist stamps it in the user's checkout; `/audit` only reads the committed snapshot. Not the audit running the
  suite (untrusted code, slow, needs dependencies in the audit worktree), not static export-to-test matching (crude, blind to branches).
- **How it grades:** one keyed Minor per weak or unmeasured source file, plus the auditor's judgment findings on top. Not coverage-percent-as-score (blind
  to tests that check nothing), not leads-only (the ruler stays unstable).
- **What the fixer may touch:** tests only; a bug its test exposes is filed with `/backlog-capture`.
- **Build shape:** sibling skill, three PRs (§4–§7).

## 3. Constraints

- `skills/` stays zero-dependency Node ESM; nothing under it imports the root `package.json`'s dependencies. lcov parsing and the plan reader are
  hand-written over Node built-ins. Node ≥ 22 (`package.json` `engines`) has `node --test --experimental-test-coverage --test-reporter=lcov`.
- `skills/audit/references/dimensions.md` changes only with a spec — this is that spec, for its `## tests` section only (§7).
- `run.json` stays schema 1. The optional finding `key` already exists (docs-one-truth §6.3); a `tests-sync:` key is a new value, not a new field.
  `docs/subsystems/run-json.md` documents the new prefix first.
- The census is fail-open per section: a tests section that cannot use the snapshot falls back to today's, never fails the run.
- Every git call the census makes runs through `gitSafe` (hardened); the tests-sync read half takes the census's runner the way the docs-sync snapshot
  does (`census.mjs:42`).
- Every CLI guards its main with `isMain(import.meta.url)` and parses flags with `skills/audit/cli.mjs`'s `parseCli`, per `CLAUDE.md`.

## 4. The plan and the snapshot — files in the measured repo

Both live in one folder at the git root, `.tests-sync/`, and both are committed. *(Author's call: JSON, not YAML — `JSON.parse` keeps the skill
zero-dependency without a second hand-rolled YAML reader; one folder keeps the hand-edited file and the generated one side by side.)*

### 4.1 `.tests-sync/plan.json` — written once, edited by hand

| Field | Meaning |
|---|---|
| `schema` | `1` |
| `suites` | `[{ name, command }]` — each a shell command run from the git root. The command contains the literal placeholder `{lcov}` once; `/tests-sync` replaces it with a fresh temp-dir path (outside the repo) and reads the lcov written there. At least one. |
| `setup` | optional shell command that makes the suites runnable in a fresh checkout (e.g. `pnpm install --frozen-lockfile`). Run by the fix pass in its new worktree (§8), and by `measure` only when asked (`--setup`). |
| `sources` | glob list of the source files that count (e.g. `["skills/**/*.mjs", "server/src/**/*.ts", "client/src/**/*.{ts,tsx}", "bin/**/*.js"]`) |
| `exclude` | glob list carved out of `sources` (generated code, type-only files, entry shims). Test files and fixture paths are always excluded. |
| `config` | repo-relative files whose change can change any suite's result (e.g. `["package.json", "jest.config.ts", "pnpm-lock.yaml"]`). Bootstrap proposes them from the runners it detects. |
| `threshold` | `{ lines: 80, branches: 70 }` by default; per-repo |

For this repo bootstrap would propose two suites — `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination={lcov}
<the test:skill globs>` and Jest with `--coverage --coverageReporters=lcov --coverageDirectory=<dir of {lcov}>` under the env `test:app` sets (Jest
names its file `lcov.info`; how the placeholder maps onto a directory-taking flag is the builder's). The rule: each suite writes lcov only where
`{lcov}` points and nothing in the repo's tree — Jest's default `coverage/` is not git-ignored here and would dirty the tree.

### 4.2 `.tests-sync/snapshot.json` — generated, never hand-edited

| Field | Meaning |
|---|---|
| `schema` | `1` |
| `measured` | the full commit sha of HEAD when the suites ran. **Information only** — shown in reports, never used to decide staleness. |
| `plan` | the git blob sha of `plan.json` as measured |
| `inputs` | `{ "<path>": "<blob sha>" }` for every test file (the census's test-path rule) and every `config` file, as measured — the suites' inputs other than the sources |
| `files` | `{ "<repo-relative path>": { blob, lines: [hit, found], branches: [hit, found], uncovered: "<line ranges>" } }` for every in-scope source file, sorted by path; `blob` is the file's git blob sha as measured. A file no suite loaded is present with `hit` 0 — that is the point of `sources`. `uncovered` is a compact range list (`"12-18,40,77-80"`) for the fixer and the auditor. |
| `suites` | `[{ name, ok }]` — whether each command exited 0 |

**Why blob shas, not commit ancestry.** Every change here lands by squash merge: the commit a branch stamped is not an ancestor of `main` after the
merge, and a shallow or CI clone does not have it at all — docs-sync's stamps hit exactly this (`baseline-missing`, and an open 2026-12-02 docs finding
on four stamps a squash threw away). Content identity survives both: if a file's blob today equals the blob the snapshot recorded, the measurement
still describes it, whatever the history. *(Author's call, from the builder check.)*

**Merging suites.** The same file can appear in two lcov outputs (a shared module loaded by both runners). Per line and per branch the union wins: a line
is hit if any suite hit it. Paths are made repo-relative; a path outside the git root or matching no `sources` glob is dropped.

**When a stamp may be written.** Only from a clean tree (`git status --porcelain` empty, `.tests-sync/` aside) and only when every suite exited 0. A
failing suite or a dirty tree still prints the report; it writes no snapshot, and says why. A stamp is committed alone, message
`test(tests-sync): stamp coverage at <sha7>`, so nothing but the snapshot moved. Because staleness is by content, a stamp made on a branch stays valid
on `main` after the squash merge — the workflow is "re-stamp on the branch before merging any PR that touches sources, tests or config".

## 5. PR 1 — the checker (`skills/tests-sync/`)

Shape mirrors `skills/docs-sync/`: a `SKILL.md`, `tools/tests-sync.mjs` (CLI and library), `tools/*.test.mjs` (`node:test`, fixture repos in tmpdirs),
added to `pnpm test:skill`'s globs. The plugin finds skills from `skills/` (no skill list in `.claude-plugin/plugin.json`); only the description strings
in `plugin.json:3` and `marketplace.json:8`, which name docs-sync, gain tests-sync.

**Shared rules live in one small module.** tests-sync needs the census's test-path, fixture-path and runner-detection rules. It must not import
`census.mjs` for them: the census loads its checkers with a top-level `await import()`, so a checker importing the census back deadlocks the module
graph and the process exits on an unsettled top-level await. Those rules move out of `census.mjs` into a module both import (name the builder's).

**Library (read half — no execution).** `snapshot(gitRoot, { git })` returns, as data:

| Field | Meaning |
|---|---|
| `plan` | `null` when `.tests-sync/plan.json` is absent; else the parsed plan. A malformed plan throws. |
| `stamp` | `null` when no snapshot; else `{ measured, planChanged: bool, inputsChanged: [path] (up to 5) + count, suites }` — `inputsChanged` lists test or `config` files added, removed or with a different blob since the snapshot |
| `files` | one per in-scope source file the census would list (git-tracked, matched by `sources`, not by `exclude`, not a test or fixture path): `{ path, state, why?, lines?, branches?, uncovered? }` |

Blobs are read with `git ls-files -s` (index) — no history needed, so a shallow clone works. `state` per file, first match:

| State | When | `why` |
|---|---|---|
| `unmeasured` | no snapshot, the plan's blob differs from the snapshot's, or the file is absent from it (new since the stamp) | `no-snapshot` / `plan-changed` / `new` |
| `stale` | the file's own blob differs from the snapshot's; last-known numbers kept | `source` |
| `stale` | the file is unchanged but any test or `config` file was added, removed or changed since the snapshot (`inputsChanged` non-empty) — every measured file goes stale at once; last-known numbers kept | `inputs` |
| `below` | measured and current, and line % < `threshold.lines` or (branches found > 0 and) branch % < `threshold.branches` | |
| `covered` | measured, current, at or above both thresholds | |

Only `covered` is *verified-covered*, and a `stale` file is a finding even when its last-known numbers were good. *(User's decision: any change to the
file, a test or the runner config since the stamp makes coverage stale — nobody raises or keeps a grade by deleting tests. Cost: a PR that touches tests
or config and is merged without a re-stamp turns every file stale until the next one.)*

**CLI (execution half — the user's checkout only).** `tests-sync.mjs measure [--stamp]` runs the plan's suites, reduces, prints a per-file table worst
first (state, line %, branch %, churn rank when available), and with `--stamp` writes and commits the snapshot under §4.2's rules. Exit 0 when it ran,
1 when a suite failed or a stamp was refused, 2 on usage. `tests-sync.mjs check` is the read half printed — no execution — for a quick look.

**The PR gate — `tests-sync.mjs check --base <ref>`.** What SonarQube's "new code" quality gate does, deterministically and without a model:

- *Changed sources* = plan sources in `git diff --name-only <ref>...HEAD` (merge-base diff; deleted files dropped).
- **Fails (exit 1)** when any changed source is not `covered` (`below`, `stale`, `unmeasured`), or when the PR changed any test or `config` file or the
  plan and the snapshot was not re-stamped (its `inputs`/`plan` blobs do not match HEAD). The second rule is what makes the strict stale rule (§5)
  workable: a PR cannot merge green and leave every file stale behind it.
- Passes (exit 0) with a one-line summary otherwise; files outside the PR are reported for information, never gate.
- Prints one line per failing file: `path  state  lines% / branches%  first uncovered ranges`. Exit 2 on usage, on a `<ref>` git cannot resolve, or
  with no plan.
- `--measure` runs the plan's suites first (CI is the repo's own pipeline, so executing tests there is fine — the audit still never does) and gates the
  changed sources on the fresh numbers instead of the stamp; the stamp-refresh rule still applies. *(Author's call: this repo's CI uses the stamp form —
  fast, and it enforces re-stamping; `--measure` is for repos that prefer not to commit stamps on every PR.)*

PR 1 adds a `tests-sync` job to this repo's CI workflow running `check --base origin/<PR base>` (fetch depth enough for the merge base), and documents it
in `docs/workflows/ci.md`. Nothing enforces checks in this repo (private, no ruleset — `CLAUDE.md`), so the gate reports; the user reads it before merging.

**`SKILL.md` in PR 1:** bootstrap (no plan: detect runners as the census does — `tests.runners` — propose `plan.json`, the user confirms before it is
written) and measure-and-stamp. The fix pass is PR 3.

**This repo** gets its plan and first stamp in PR 1 (separate commits), so PR 2 has real data to measure.

## 6. PR 2 — `/audit` reads the stamp

### 6.1 Census — the tests section

`census.mjs` loads `snapshot` once at module load from `../tests-sync/tools/tests-sync.mjs`, inside `try`/`catch`, exactly as it loads docs-sync's
(`census.mjs:30-35`); a `testsSync` test seam beside `docsSync` (`census.mjs:1667`).

- **No plan file** (or no git): the tests section is byte-identical to today's — no new key.
- **Plan present but unusable** (malformed, import failed, snapshot threw): today's section plus `tests.planError` (one line) → a *Not covered* bullet.
- **Plan present:** `tests.plan = { path: ".tests-sync/plan.json", measured: <sha|null>, planChanged, inputsChanged, suitesFailed: [name], threshold,
  counts: { covered, below, stale, unmeasured } }` and `tests.coverage = [{ path, state, why?, lines?, branches?, uncovered? }]` for the in-scope files
  inside the audited directory (re-based, as docs are for a scoped package). `tests.zeroTestDirs`, `runners`, the counts and `loc` stay as today — the
  tests grade keeps its denominator `loc.source` (`grade.mjs:68`; `census.loc` is `{ source, docs }`, `census.mjs:1707`).
- **Scope is unchanged.** Unlike a docs plan, which *replaces* the docs file set (`census.mjs:1604`), a tests plan does not touch the tests dimension's
  file set (`census.mjs:1595-1603`, `scope.mjs:299-306`), its buckets, the ledger or the shards. Keyed findings cover every plan source whether or not
  the dimension's scope holds it — they cost no reading. The auditor's scope stays the test files and the sources it reads today, and §7 points it at
  covered files' tests. *(Author's call, from the builder check: growing the scope to every plan source — 56 more files here — would spend auditor
  reads on files whose findings are already filed.)*

### 6.2 Script-filed findings — the generalised script

`census-findings.mjs` today is docs-only (`KEY_PREFIX = "docs-sync:"`, `census-findings.mjs:20`). It becomes one script with one **source** per keyed
checker — docs-sync and tests-sync — each a small module that turns its census section into `{ key, severity: "Minor", file, line, claim, evidence }`
entries and *Not covered* bullets. *File* mode runs every source whose dimension runs; *merge* mode is unchanged in contract (it owns every keyed
finding and every prior routed `census`, whatever the prefix). Today `mergeFindings` hard-codes docs in four places — `docsRan`, `unavailable`,
`plannedPaths`, and `fromEntry`'s `dimensions: ["docs"]` — each becomes per-source, keyed off the prefix. Docs output must be byte-identical to today's
(its tests pin it).

One entry per in-scope file that is not `covered`. **Key:** `tests-sync:<path>`.

| State | `file:line` | Claim | Evidence |
|---|---|---|---|
| `unmeasured`, no snapshot | `<file>:1` | `coverage never measured` | `tests-sync: no snapshot` |
| `unmeasured`, plan changed | `<file>:1` | `coverage not measured since the plan changed` | `tests-sync: plan changed since <sha7>` |
| `unmeasured`, new file | `<file>:1` | `added since coverage was last measured` | `tests-sync: not in snapshot <sha7>` |
| `stale`, `source` | `<file>:1` | `changed since coverage was measured at <sha7>` | `tests-sync: stale; last lines <l>%, branches <b>%` |
| `stale`, `inputs` | `<file>:1` | `tests or runner config changed since coverage was measured at <sha7>` | `tests-sync: stale; inputs changed: <up to 5 paths>[ (+k more)]; last lines <l>%, branches <b>%` |
| `below` | `<file>:<first uncovered line>` | `coverage below threshold: lines <l>%, branches <b>%` | `tests-sync: <sha7>; uncovered <ranges, first 5>[ (+k more)]` |

A state this script does not know is filed, never dropped (as docs does, `census-findings.mjs:58-59`). A failed suite in the stamp is a *Not covered*
bullet, not a finding: the stamp-writer refuses to stamp one (§4.2), so seeing it means a hand-edited snapshot.

**Flood guard.** None. Every weak file is one Minor: the first measured run here will likely grade lower than E 41, and climbs as stamps land — the docs
slice behaved the same (E 42 → up). *(User's decision — grading per weak file.)*

### 6.3 Reconcile — keyed priors by prefix

The `census` route (`reconcile.mjs:3`, `:59`) already sends every keyed prior to the merge step. Today it — and `mergeFindings` (§6.2) — assume
`dim: "docs"`; both derive the dimension from the key prefix instead (`docs-sync:` → docs, `tests-sync:` → tests). The outcome table of docs-one-truth §6.4 applies per prefix, with tests
wording: row 2 `not re-checked — tests-sync unavailable`; row 4 `tests-sync: verified covered`, `tests-sync: no longer in scope`, `tests-sync: file
missing`; row 5 `tests-sync plan removed`.

### 6.4 No `left-scope` for tests

Docs retired unkeyed docs priors on files that left its scope. Tests has no such scope change: the tests dimension still audits the same test and source
files, and an old unkeyed "untested exports in X" finding is still a judgment claim its auditor re-checks by the existing routes. *(Author's call.)*

### 6.5 `skills/audit/SKILL.md`, `render-report.mjs`

Prose follows the mechanics: the census field table's `tests` row; step 3 runs *file* mode when docs **or** tests runs; step 6 copies the tests
bullets verbatim — `tests coverage from .tests-sync/snapshot.json measured at <sha7>: <covered>/<total> covered` or `tests-sync plan unusable — tests
audited without it: <error>`, or `tests-sync: no snapshot yet`. `render-report.mjs` already keys `census-verified` and keyed `carried-unchanged` off
`f.key` (`render-report.mjs:119`, `:141`); its `Resolved since last audit` suffix list gains `tests-sync plan removed`. A run with no tests plan renders
as today.

## 7. The auditors' contract — `references/dimensions.md` `## tests`

Only when the census carries `tests.plan`; without it the section reads as today.

- **Census fields** gain `tests.plan` and `tests.coverage`.
- **What to look for** — with a plan, drop *zero-test directories that matter* and *untested exports in high-churn files*: coverage files those, keyed,
  and an auditor line on the same file would double-count. Keep and lead with: **assertion-free tests**, **mirror-case gaps**, **happy-path-only
  coverage**, **runner/config mismatch** — and one new item: **covered but unchecked** — a file the snapshot shows `covered` whose tests execute its
  lines without asserting on what they produce. Coverage proves execution, never checking; that gap is now the auditor's main job.
- **Sampling, deep tier** — read the test files of every `covered` file in the dimension's scope first (that is where false confidence hides once
  coverage is green), then the rest as today. Files in `below`/`stale`/`unmeasured` are already filed; the auditor may still file a judgment finding on
  one, at a line other than the keyed one's.
- **Never** restate a keyed finding (coverage below threshold, unmeasured, stale) in a line of its own.

## 8. PR 3 — the fix pass (`/tests-sync fix`)

`SKILL.md` gains the fix pass. It runs in a worktree on its own branch and ends in a PR (or a branch, on the user's word).

1. **Baseline.** In the new worktree run the plan's `setup` (a fresh worktree has no `node_modules`), then `measure` (no stamp). No `setup` and a suite
   cannot run: stop and say the plan needs one. Refuse to start if a suite fails — a red suite is a bug to file, not a coverage task.
2. **Worklist.** Open `tests` findings from the repo's latest audit record (keyed and judgment), plus files in `below`/`unmeasured`, ordered by: keyed
   findings the audit filed, then churn (`git log` commit count over the census window), then lowest branch %. The user may pass paths or a count
   (`/tests-sync fix 5`, `/tests-sync fix skills/audit/record.mjs`). Default: the first 5. *(Author's call.)*
3. **Per item:** read the source and its `uncovered` ranges, write tests that assert behaviour (not merely execute it — the same bar §7 sets the
   auditor), run that suite, re-measure the file. Mirror cases and error branches before more happy paths.
4. **A test that fails because the product is wrong:** do not fix the product. Keep the case as a `todo`/`skip` that names the issue, and file it via
   `/backlog-capture` (bug, with the failing case as repro). A test that fails because the test is wrong is fixed.
5. **Guard.** Before each commit, the diff may touch only test files (the census's test-path rule) and `.tests-sync/`. Anything else aborts the pass.
6. **Close.** `measure --stamp`; the report lists before → after per file and the bugs filed. PR body from `.github/pull_request_template.md`.

**Dry run — `/tests-sync plan [n | paths]`.** The same baseline and worklist as steps 1–2, then, per item and without writing anything to the repo: the
file, its state and numbers, its `uncovered` ranges, the open audit findings on it, and the **proposed test cases** — for each, the behaviour it pins,
the input or setup, and the exact expected result, mirror and error cases marked. Printed as one markdown report (and saved to the session's scratch
space, never the repo). `/tests-sync fix` accepts that report as its worklist (`fix --from <report>`), so the user can strike cases before any test is
written. Proposing cases needs judgment, so this is skill prose, not a script; the worklist itself comes from the script. *(User's decision: plan mode
beside fix.)*

Proof cases for PR 3: issues #76 (eleven skill-script gaps) and #77 (four board/bin gaps) are worked by the fix pass instead of `/backlog-execute`, and
closed by its PR.

## 9. Testing

- **PR 1** — `node:test`, fixture repos via the existing helpers pattern: lcov reduction (lines, branches, `BRDA` with `-` taken counts, two suites
  unioned, absolute and `./` paths, a path outside the root dropped); a `sources` file absent from lcov shows `hit` 0; `exclude` and test/fixture paths
  never in scope; every row of §5's state table reached — `stale/source` after editing the file, `stale/inputs` after editing, adding and deleting a test
  file and after editing a `config` file, `unmeasured/plan-changed` after a plan edit, `unmeasured/new` for an added source; **a stamp made on a branch
  is still `covered` after that branch is squash-merged onto a main that never had its commits**, and in a `--depth 1` clone; `{lcov}` replaced with a
  path outside the repo and the tree still clean after `measure`; the stamp refused on a dirty tree and on a failed suite (exit 1, no file written); a
  stamp commit touches only `.tests-sync/snapshot.json`; a malformed plan throws from `snapshot`; `check` runs no command (a suite command that would
  fail if run proves it); tests-sync and the census both load in one process (no import cycle). Gate: a changed `below`/`stale`/`unmeasured` source
  fails, a changed `covered` source passes, an unchanged weak file outside the diff does not fail, a changed test file with an un-refreshed stamp fails
  and passes after re-stamping, a bad `<ref>` and no plan exit 2, `--measure` gates on fresh numbers (fixture suite) not the stamp.
- **PR 2** — census: no plan → tests section deep-equal to today's on the existing fixtures; plan + snapshot → `tests.plan`/`tests.coverage` as §6.1;
  unusable plan → `planError`; the tests dimension's scope, buckets and ledger are deep-equal with and without a plan. Findings script: one row per state of §6.2's table; unknown state filed; docs
  output unchanged on every existing docs test. Reconcile: a `tests-sync:` prior routes `census` with `dim: tests` and settles by each outcome row;
  `docs-sync:` routing unchanged. Render: a tests keyed Minor prints `Minor (census-verified)`.
- **PR 3** — the guard: a staged product-code change aborts the pass (fixture repo); `plan` leaves `git status` empty and `fix --from` works only the
  report's surviving items. The rest is a skill run, proven live on #76/#77: their PR closes
  both, touches tests and `.tests-sync/` only, and the next `/audit` shows their keyed findings resolved.

## 10. Left to the builder, and calls to check

Left to the builder: module and function names inside `skills/tests-sync/` and of the shared rules module; exact suite flags for this repo and how
`{lcov}` maps onto Jest's directory flag; the `uncovered` range format beyond "compact and readable"; how *file* mode's sources are registered.

Settled with the user: stale rule — any change to the file, a test or runner config since the stamp (§5); a PR gate in PR 1 (§5); a dry-run plan mode
in PR 3 (§8).

Calls I made that the user should check:

1. **Staleness by git blob sha, not commit ancestry** (§4.2) — survives squash merges and shallow clones; `measured` is information only.
2. **A tests plan leaves the tests dimension's scope alone** (§6.1) — keyed findings cover all plan sources; the auditor's reads are not spent on them.
3. **`{lcov}` placeholder and an optional `setup` command** in the plan (§4.1) — suites write outside the repo; the fix pass installs dependencies.
4. **Plan and snapshot are JSON in `.tests-sync/`** at the git root (§4), not YAML beside the docs-sync plan.
5. **Default thresholds** lines 80 %, branches 70 % (§4.1).
6. **No `left-scope` route for tests** (§6.4).
7. **Fix pass default batch of 5**, worklist order keyed findings → churn → branch % (§8).
8. **This repo's CI gates on the stamp, not `--measure`** (§5) — fast, and forces re-stamping before merge.
9. **A forged snapshot can raise a score.** The audit reads the stamp as the repo's claim and never re-runs it; `census-verified` here means
   "verified against the committed snapshot". Acceptable because the alternative is the audit executing untrusted code, which the user ruled out; the
   report's coverage bullet names the stamp sha so a reader can re-measure.
