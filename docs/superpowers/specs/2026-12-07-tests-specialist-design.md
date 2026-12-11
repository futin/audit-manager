# Tests specialist — coverage-driven `/improve tests` — design

Date: 2026-12-07, revised 2026-12-11 (§9) · Status: PR 2 shipped (#158); PR 3 and PR 4 to build · Size: project (three PRs) · Builds on `2026-12-02-tests-sync-design.md` (called *the tests-sync spec* below), whose PR 1
(the checker, `skills/tests-sync/`) shipped and whose PR 2 and PR 3 did not. This spec finishes those two with changes, and adds the wiring into `/improve`
as PR 4 of the series.

## 1. Intent

The user wants `/improve tests` to raise a repo's tests grade unattended, by a loop that does what a person would: **run coverage → read the uncovered
lines → write tests that cover them → re-measure → repeat**. First target: lookout (`/Users/andrejajevtic/Documents/custom-projects/lookout`, Nest API +
React/Vite client, Jest + Testing Library, Playwright e2e).

Today `/improve tests` runs the generic fixer on whatever the `tests` auditor happened to write, and the loop's yardstick — the `/audit` tests score —
never reads coverage, so even a fixer that raised coverage would not move the score the loop stops on.

**What success looks like (user's answer, 2026-12-07): coverage numbers.** A run worked when the plan's source files reach the coverage thresholds
(lines 80 %, branches 70 % unless the repo's plan says otherwise). Test *strength* (do the tests catch a changed line?) is not the measure in this spec;
the tests auditor keeps flagging assertion-free and happy-path-only tests as judgment findings, and mutation testing is a later specialist.

### What exists, what is missing

| Step | State |
|---|---|
| Run coverage | **Built.** `tests-sync.mjs measure` runs the plan's suites, reduces lcov per file (`skills/tests-sync/tools/lcov.mjs`); `--json <file>` writes the rows. |
| Load uncovered lines | **Built.** Each row carries `uncovered` ranges (`lcov.mjs:74-82`). |
| Coverage is the grade | **Designed, not built** — tests-sync spec §6–7 (its PR 2). `census-findings.mjs` is still docs-only (`KEY_PREFIX = "docs-sync:"`, `:20`). Changed here (§6). |
| Write tests for them | **Designed, not built** — tests-sync spec §8 (its PR 3). Revised here (§4). |
| Loop | **Built** (`/improve`), but `references/specialists.md` has only `## docs`, so `tests` gets the generic fixer. Wiring is §5. |

## 2. Approaches considered

**Build vs. adopt.** The closest open prior art is Meta's TestGen-LLM ("Automated Unit Test Improvement using Large Language Models at Meta", 2024) and its
open-source re-implementation Cover-Agent (CodiumAI/Qodo). Their loop is the user's loop; their contribution is the **acceptance filter**: a generated
test is kept only if it builds, passes, passes repeatedly (not flaky), and raises coverage — everything else is discarded. Cover-Agent itself is not
adopted: it is Python, calls its own model API with its own key, and `skills/` must stay zero-dependency Node that runs inside a Claude session. So:
**own implementation, the TestGen-LLM filter copied** (§4.3).

**Shape** (user picked A, 2026-12-07):

- **A — finish tests-sync (picked).** Coverage feeds the `/audit` grade (keyed findings), `/tests-sync fix` writes tests behind the acceptance filter, and a
  `## tests` specialist section makes every `/improve tests` round run that fix pass. One yardstick (`/audit`), and the fixer is usable by hand.
- B — specialist only: the test-writing procedure lives only in `specialists.md`. Less to build, but nothing to run by hand, and it still needs A's grading
  piece. Rejected.
- C — stop on coverage: `decide.mjs` stops the loop on coverage thresholds instead of the audit score. Fastest, but two yardsticks: the board's tests
  grade would disagree with what the loop reports. Rejected.

**One specialist or three** (the user's proposal: unit, e2e, FE). lcov reduces every runner to the same per-file rows, so the *loop* is one; what differs
is the *craft* of writing a test for a kind of file. So: **one tests specialist, with one guide per file kind** (§4.4). E2E is out of this spec (§3).

**Where a round's coverage comes from** (user picked fresh measure, 2026-12-07). The tests-sync spec has `/audit` read coverage only from the committed
stamp, `.tests-sync/snapshot.json`. A stamp goes stale for *every* file as soon as any test or config file changes (`tests-sync.mjs:152`), and repos that
do not re-stamp on every PR (audit-manager, by its `CLAUDE.md`, to avoid `snapshot.json` conflicts) would see their tests grade sink between stamps — and
a loop whose rounds did not stamp would stall after round 1. Options were: rounds always stamp; every PR stamps; **the round measures fresh at its base
and hands the numbers to `/audit` (picked)**. `/audit` still executes nothing; the round, which already runs the repo's suites for its checks, does. The
stamp stays what it was for a hand-run `/audit` and the CI gate — an optional cache — and no round writes one.

## 3. Goals, non-goals, anti-goals

### Goals

- In a repo with a tests-sync plan, `/audit`'s tests score moves with coverage: every in-scope source file not `covered` is one script-filed Minor
  (tests-sync spec §6, with §6 here).
- Inside an `/improve tests` round, that coverage is fresh: measured at the round's base commit, never read from a stamp.
- `/tests-sync fix [n | paths]` writes tests for the weakest files and keeps only tests that pass the acceptance filter.
- `/improve tests` on a repo with a plan runs that fix pass each round; `loop.mjs` and `decide.mjs` need no change.
- Per-kind guides: pure modules, server (Nest) units, server request-level, React components.
- Proof: one `/improve tests` loop on lookout after a hand-run bootstrap there.

### Non-goals

- E2E (Playwright) as a coverage source or a fix target. Browser-side coverage needs V8/istanbul instrumentation of the served bundle — a separate spec if
  ever. Playwright suites stay out of the plan.
- Mutation testing / test strength as a measure (a later specialist).
- Installing test dependencies (MSW, user-event, supertest…) in the audited repo: the fix pass writes tests with what the repo already has. A guide may
  note that a dependency would help; the pass records it as a `choices` line, never adds it.
- Bootstrapping a tests-sync plan unattended. A repo without `.tests-sync/plan.json` gets the generic fixer, as today; the plan needs a person once.
- Any stamp written by an improve round, in any mode. Any change to the repo's own stamping rule.
- Any board change, any `loop.mjs`/`decide.mjs` change.

### Anti-goals — failure even if it works

All of the tests-sync spec's anti-goals, plus:

- **A kept test case, written for a keyed coverage finding, that covers nothing new**, or any kept case that failed a run of the flake check. Padding
  passes the grade and rots the suite. (A product-bug `skip`/`todo` case, §4.5, and a fix for a judgment finding, §5.2 step 5, are not coverage cases.)
- **A test that pins a bug.** A test that fails because the product is wrong is never "fixed" by asserting the wrong result.
- **Coverage bought with snapshots.** A `toMatchSnapshot()` (or inline snapshot) as a new test's only assertion.
- **The fixer edits product code, the plan, or a runner config** to make coverage move.
- **`/audit` runs a test.** It reads numbers handed to it (§6) or the stamp; it never measures.

## 4. PR 3 (revised) — `/tests-sync fix`

The tests-sync spec §8 stands — baseline, worklist script, per-item work, product-bug rule, guard, the `/tests-sync plan` dry run —
with these changes.

### 4.1 Two modes

- **By hand** (`/tests-sync fix`), as §8: its own worktree and branch, ending in a PR (or a branch, on the user's word), `/backlog-capture` for product
  bugs after the user confirms. Close (§8.6) changes: the report lists before → after per file; the pass stamps only when run with `--stamp`, so a repo
  that does not stamp on PRs keeps its rule. *(Author's call.)*
- **Unattended**, inside an improve round (§5): the round's worktree (dependencies already installed — `improve-round` step 0.1), no branch, no PR, no
  stamp, no `/backlog-capture`; the round passes in the baseline numbers it already measured and gets back per-file results.

The skill prose has one section per mode; the steps they share are written once.

### 4.2 Worklist

`tests-sync.mjs worklist` as §8.2 specifies, plus `--findings <file>`: a JSON array of finding keys (`tests-sync:<path>`, the round's `open` list) that
restricts the worklist to those files (it lists `tests-sync:` keys only, so no `finding-only` entry occurs). Edges: `--findings` needs `--numbers` and
excludes paths and `--audit` (otherwise exit 2, usage); a file that is not a JSON array of strings is exit 2; an empty array gives an empty worklist, exit 0;
a key whose path is a plan source with no row in `--numbers` is listed `unmeasured`, after every row that has numbers; a key that is not a `tests-sync:`
key or names no plan source is dropped with one stderr line. With `--findings`, the order is **smallest
gap first**, from `--numbers`:

    need(hit, found, T) = found === 0 ? 0 : max(0, ceil(T · found / 100) − hit)
    gap = need(lines, T.lines) + need(branches, T.branches)

the lines and branches a file still has to hit to read `covered` (whose test is `floor(100 · hit / found) >= T`). Ties by path. A `loaded: false` file
(`[0, 0]` both, `lcov.mjs:65`) has no known size: it sorts after every loaded file, by path. Example, thresholds 80/70: lines `[70, 100]` → need 10,
branches `[10, 20]` → need 4, gap 14. The point is that a round turns as many findings `covered` as it can: a file raised but still `below` is re-filed
under the same key and resolves nothing (§5.2 *Outcomes*). *(Author's call, from the builder check.)* Default limit stays 5 by hand; a round uses its own
limit (§5).

### 4.3 The acceptance filter (from TestGen-LLM)

The unit of work is one worklist file. For it, the pass writes cases, each aimed at named uncovered ranges or branches from the baseline (the pass's report
records the target of every case). Then:

1. **Builds and passes.** Run the new or changed test files with the suite's scoped command (§4.6), without coverage. Red because the *test* is wrong: fix
   the test, at most 3 attempts per case, then drop the case. Red because the *product* is wrong: §4.5.
2. **Not flaky.** Run the same scoped command 3 more times. Any red run: drop the failing case (the whole new test file if the flaky case cannot be
   isolated).
3. **Covers something new.** One `measure --json` for the file (a suite's lcov covers all its sources, so it is the full measure), compared with the
   baseline on the file's lines and branches `[hit, found]`. Neither went up: revert the file's new tests. Per case, by reading: a case whose stated
   target was already covered at the baseline is dropped — that is the padding guard; a per-case measure would cost one full suite run per case.
   *(Author's call, from the builder check.)*
4. **Asserts.** Every kept case has at least one assertion on an outcome (return value, thrown error, rendered text/role, response status/body, a call made
   on a boundary mock). A snapshot is never the only assertion. Checked by reading, not by a script.

Every scoped run and `measure` in steps 1–3 (and in the round's Done check, §5.2) runs in the foreground with Bash `timeout` 600000 — the round's limit,
not the plan's per-suite 30 minutes (`tests-sync.mjs:222`). A step-3 measure that exits 1 (a suite red), exits 2 or is killed at the timeout: revert that
file's new tests, reason `measure red: <suites>`, `measure failed: <stderr line>` or `measure timed out`.

Dropped and reverted cases are reported (file, case name, why) in the pass's result; they are never committed.

### 4.4 Guides — one per file kind

`skills/tests-sync/references/` gains one guide per kind; the pass classifies each worklist file and reads only the guides it needs. Classification is the
model's call from the file's content and path, guided by a table in `SKILL.md`; the repo's existing tests for neighbouring files are always read first and
their style wins over the guide.

| Guide | Applies to | Core rules |
|---|---|---|
| `unit.md` | pure modules (no I/O, no framework) | table-driven cases from the uncovered branches; mirror case for every rule (accept the boundary-valid input as well as reject the invalid); error paths before more happy paths |
| `server.md` | Nest providers, guards, pipes, controllers called directly | `@nestjs/testing` `Test.createTestingModule` with the real class under test and its collaborators replaced at the provider boundary; no real network, fs only in a tmpdir |
| `server-http.md` | request-level behaviour (routes, validation, filters) | supertest against an app built from the module (if the repo has supertest), asserting status and body; one app per file, closed in `afterAll` |
| `react.md` | React components and hooks | Testing Library: query by role/label/text, assert what the user sees, drive with `fireEvent` (or `user-event` if the repo has it), mock data at the module or `fetch` boundary, never assert internal state or class names; `renderHook` for hooks |

The React guide gets a short research step during PR 3 (current Testing Library guidance, jsdom limits, how lookout's client tests are set up), recorded
in the guide's own header. *(The user flagged FE as needing research; it is a step of PR 3, not its own project.)*

### 4.5 A product bug

§8.4 stands: the product is never changed; the case stays as a *skipped case with a body*, named after the problem, asserting the *correct* behaviour —
Jest `it.skip`/`test.skip`, node:test the `skip: "<problem>"` option. Jest's `it.todo` takes no body (it throws when given one), so it is never used. Such a case is
exempt from the filter's steps 1 (it does not run) and 3 (it covers nothing yet), still needs step 4, and is kept. By hand it is filed with
`/backlog-capture` after the user confirms; in a round it is one `choices` line, `product bug: <file>: <case> — <what is wrong>`, and the finding on that
file is `skipped`, note `product bug, see choices` — unless the file still reaches `covered` from its other kept cases: then it is `addressed`
(§5.2), `covered` wins, and the `choices` line still names the bug. *(Author's call, from the builder check.)*

### 4.6 Scoped runs — two optional plan fields

The filter's steps 1–2 need to run only the new test files, and nothing today maps a test file to its suite: a suite is one free-form shell command. Each
suite in `plan.json` gains two optional fields:

- `tests` — globs of the test files this suite runs (bootstrap proposes them from the runner config and the suite's command);
- `scoped` — a shell command with the literal placeholder `{files}` exactly once, replaced by the space-separated, shell-quoted test paths; no `{lcov}`.
  Bootstrap proposes it from the runner: Jest `<the repo's jest command> --runTestsByPath {files}`, node:test `node --test {files}`, with the suite's env.

Which suites run a test file in steps 1–2: every suite whose `tests` matches it, with its `scoped` command (two matching suites: both run), and every
suite that has no `tests` field, with its full `command` (membership unknown; coverage written to a throwaway path) — slower, same result. A suite that
matches but has no `scoped` also runs its full `command`. A new test file no suite would run (every suite has `tests` and none matches) is dropped, reason
`no suite runs <path>`: a test must sit where the repo's suites pick it up. Plan validation accepts both fields and checks the placeholder count; the mirror rule (`skills/tests-sync/SKILL.md:47`) covers them: `tests` and `scoped`
use the same globs and env as the repo's own `package.json` test script for that suite, and change in the same commit when it does. Adding them changes
the plan, so a stamp reads `plan-changed` once until it is re-stamped; rounds do not read the stamp. *(Author's call, from the builder check.)*

### 4.7 Guard (tightened)

§8.5's guard — the diff touches only test-side files and `.tests-sync/snapshot.json` — gains: no change to any file `plan.json`'s `config` lists, no
change to `plan.json`, and no new dependency. In a round the snapshot is not allowed either (nothing stamps). A test helper or fixture file under a test
directory is test-side and allowed.

## 5. PR 4 — the round: measure fresh, the `## tests` specialist

### 5.1 `improve-round` step 1 — measure before the audit

When `<dim>` is `tests` and the repo has `.tests-sync/plan.json`:

- **No reuse.** The `--reusable` check is skipped: a reused record may have been graded from the stamp, and its coverage file would not exist. The round
  always audits (or, with `resume-audit`, keeps the committed audit, which was graded fresh).
- **Measure.** Whenever `<loopDir>/coverage-r<n>.json` is absent — a fresh round, or a resumed one whose earlier session died before writing it — run, at
  the base commit with the tree clean, `tests-sync.mjs measure --json <loopDir>/coverage-r<n>.json` (a path outside the repo; the file's shape is §6's). A
  present file is reused only when it parses to §6's shape and its `commit` is the base; otherwise it is measured again (overwritten). If the census still
  reports `coverage file unusable` (§6), end without round.json, naming the reason: a round graded without coverage could call the target `reached`. Then hand the file to `/audit` (§6), unless `resume-audit` skips the audit. The fix step
  reuses the file as its baseline.
- **Exit 1** (a suite failed): the file is written with that suite `ok: false`; the audit files the *suites failed* rows (§6) and the round goes on to
  §5.2's red-base rule.
- **Exit 2** (usage, no plan, a malformed plan — no file is written): end without round.json, naming the last line of stderr. A broken plan needs a person.
- **Too slow.** The measure runs in the foreground with Bash `timeout` 600000, like the checks (`improve-round/SKILL.md:186`); background commands are
  forbidden (`:24`). A measure killed at that timeout: end without round.json, `tests-sync measure took over 10 min`. A repo whose full suites take longer
  does not fit this specialist; named in §8.
- **Dirty tree.** After the measure, `git status --porcelain` must print nothing (a suite must write only to `{lcov}`); otherwise end without round.json,
  naming the paths.
- **Clock.** Step 0 of the round (every session, resumed ones too) writes `date -u +%s` to `<loopDir>/session-r<n>.start`, overwriting; the fix step's
  time budget (§5.2) reads it.

### 5.2 `specialists.md` `## tests`

Exactly the four fixed headings, as `## docs` has (`skills/improve/test/skill-doc.test.mjs:99-102` pins them): *Skill*, *Fix step*, *Guardrails*, *Done
check*. Everything below sits under one of them.

**Skill.** tests-sync, shipped in this plugin: `$CLAUDE_SKILL_DIR/../tests-sync/SKILL.md` (its unattended mode) and `tools/tests-sync.mjs`. Applies only
when the repo has `.tests-sync/plan.json`; without one the round is the generic fixer alone (as docs without `docs/.docs-sync.yml`).

**Fix step.**

1. Baseline: `<loopDir>/coverage-r<n>.json` from step 1. **Red at base** (a suite `ok: false`): nothing is written — neither tests nor the generic
   fixer's changes, since the round's checks would fail and nothing would land. Every `tests` finding is `skipped`, note `suite red at base: <names>`, and
   one `choices` line names the suites. With every finding skipped the round reports `needs-human` (`skills/improve/round.mjs:57-58`) and the loop ends
   there (`skills/improve/stop.mjs:10`): a red suite is a bug for a person.
2. Worklist: `worklist --numbers <that file> --findings <the round's open tests-sync: keys>`, cut to the round's limit — **3 files** by default, a constant
   in the section. Keyed findings beyond it are `skipped`, note `batch limit`.
3. **Time budget.** The round session has 90 minutes (`loop.mjs` `sessionMs`). Before each file, read `<loopDir>/session-r<n>.start` (§5.1); once 50
   minutes have passed, start no new file, so the checks and round.json still fit. Files not started are `skipped`, note `time budget`. *(Author's call,
   from the builder check: a smaller batch and a cut-off inside the round, no `loop.mjs` change.)*
4. Each file: the fix pass's per-file work and acceptance filter (§4.3), aiming to bring the file to `covered`.
5. Judgment `tests` findings (assertion-free, mirror-case gap, happy-path-only, covered-but-unchecked) are fixed by the generic fixer's rule, with the guides
   and the filter's steps 1, 2 and 4 (coverage need not move for them). A finding whose fix needs a non-test file — a runner/config mismatch, a product
   change — is refused by the guard (§4.7): `skipped`, note `needs a person: outside test files`.

Outcomes. A keyed finding is `addressed` only when its file reaches `covered` in the pass's last measure. A file raised but still `below` is `skipped`,
note `raised lines <a>→<b>%, branches <c>→<d>%; still below` — its tests are committed (they passed the filter), and if the loop goes on, the next round's
audit re-files what remains. A file whose tests all failed the filter is `skipped` with the reason. **The loop goes on only when the round addressed at
least one finding:** a round whose findings are all skipped or disputed must report `needs-human` (`round.mjs:57-58`), and the driver ends the loop
(`stop.mjs:10`, with a final audit when the round committed fixes). So a round that raised files but closed none ends the loop `needs-human` — accepted:
the smallest-gap order (§4.2) exists to make at least one file cross, and a round that cannot close even the closest file needs a person. A round that
closes at least one goes on; a round whose audit finds that the previous round's merged fixes resolved none of the previous record's findings and the
score did not rise is stopped `stalled` (`decide.mjs:50-56`).

**Guardrails.** §4.7's guard; never edit `plan.json` (a file that needs an `exclude` is `skipped`, note `needs a person: plan exclude`); never more than
the limit; every rule of the round skill. Never stamp — not in step 4, not in CI-fix mode, nowhere in the round: the next round measures fresh at its own
base (the merged `main`).

**Done check.** Before the commit: every suite green under the plan's commands, no kept case outside the filter, no diff outside §4.7's guard. When a
suite is red: revert the pass's changes file by file, newest first, re-running that suite after each, until it is green; the files reverted become
`skipped`, note `reverted: suite <name> red`. Nothing of the pass may be left that keeps a suite red.

## 6. PR 2 — coverage feeds the grade

As the tests-sync spec §6–7 (census `tests.plan`/`tests.coverage`, `census-findings.mjs` generalised to per-source keyed findings with key
`tests-sync:<path>`, reconcile by prefix, the auditors' contract change in `references/dimensions.md` `## tests`), with one change: **fresh numbers
override the stamp.**

- **`measure --json` changes shape (this PR).** Today it writes only the `files` array (`skills/tests-sync/tools/tests-sync.mjs:361`), so a red suite is
  invisible in it. It writes `{ "schema": 1, "commit": <HEAD sha at the measure>, "suites": [{ "name", "ok", "error"? }], "files": [<rows as today>] }`.
  `worklist --numbers` (PR 3, and the tests-sync spec §8.2) reads this shape, not a bare array.
- `/audit` accepts such a coverage file, passed by the caller (the builder picks the channel: a census flag, an env var the skill passes through, or an
  `/audit` argument; it must reach `census.mjs` unchanged). The census then builds `tests.coverage` from it: every row `covered` or `below` by the plan's
  threshold, and `tests.plan = { path, measured: <the file's commit>, source: "fresh", planChanged: false, inputsChanged: [], suitesFailed: [<names of
  suites ok: false>], threshold, counts: { covered, below, stale: 0, unmeasured } }`. The stamp path carries no `source` key, so its output stays
  byte-identical to the tests-sync spec's. A suite `ok: false` makes every file `unmeasured`,
  `suites-failed`, as a stamp with a failed suite does. A plan source missing from `files` is `unmeasured`, `new`. The stamp is not read.
- **An unusable coverage file** — missing, not JSON, not the shape above, or a `commit` other than the audited HEAD — is never silently replaced by the
  stamp: the census sets `tests.planError` to `coverage file unusable: <reason>` and the tests dimension is audited as the tests-sync spec's *plan present
  but unusable* path (a *Not covered* bullet, no keyed findings).
- Without a coverage file, the census reads the stamp exactly as the tests-sync spec says.
- **Fresh wording** — every place the tests-sync spec §6.2 and §6.5 name the snapshot gets a fresh form:

  | Case | Claim | Evidence / bullet |
  |---|---|---|
  | suites failed | `coverage not measured: a suite failed at <sha7>` | `tests-sync: fresh measure at <sha7>, suites failed: <names>` |
  | not in the file | `not in the fresh coverage measure` | `tests-sync: fresh measure at <sha7> has no row` |
  | `below` | as the stamp form | `tests-sync: fresh <sha7>; uncovered <ranges>…` (`…; never loaded` for a `loaded: false` file) |
  | *Not covered* bullet, suites failed | — | `tests-sync: fresh measure at <sha7> records failed suites: <names> — coverage treated as unmeasured` |
  | coverage bullet | — | `tests coverage measured fresh at <sha7>: <covered>/<total> covered` |

  A fresh file never yields `stale`, `plan-changed` or `snapshot unreadable` rows.
- `/audit` never produces the file and never runs a suite; a hand-run `/audit` reads the stamp.

Its line references predate a week of merges; the builder re-locates each before relying on it. `dimensions.md` changes only with a spec: §7 of the
tests-sync spec is that spec.

## 7. Order, proof and testing

Order: **PR 2 → PR 3 → PR 4**, each its own plan and PR. PR 2 alone makes `/audit` grade by coverage (stamp or handed numbers); PR 3 is usable by hand
before PR 4; PR 4 makes rounds measure fresh and run the fix pass.

Proof on lookout (after PR 4): the user runs `/tests-sync` bootstrap there by hand (plan: Jest only, Playwright out; `tests`/`scoped` fields; `exclude`
for files only reachable through a child process) and commits the plan — no stamp needed — then `/improve tests max 3`. Success: the run's tests score
rises each round, every kept test passed the filter (round reports), no product file changed, no round stalled while keyed findings remained under the
limit.

Testing:

- **PR 2** — as the tests-sync spec §9, plus: `measure --json` writes `{ schema, commit, suites, files }` with a red suite `ok: false`; a coverage file
  overrides the stamp (fresh rows only, a stale stamp ignored); a plan source missing from the file is `unmeasured`/`new`; a failed suite in the file files
  *suites failed* with the fresh wording; a missing, non-JSON, wrongly shaped or other-commit file sets `tests.planError` `coverage file unusable: …` and
  files no keyed finding; without the file, output is byte-identical to the stamp path.
- **PR 3** — `node:test` with fixture repos (existing helpers): `worklist --findings` restriction and smallest-gap order with exact expected order on fixed
  numbers (the §4.2 example gives gap 14), and its edges: no `--numbers` → exit 2, with paths or `--audit` → exit 2, a non-array file → exit 2, `[]` →
  empty list exit 0, a plan source with no row → `unmeasured` last, a non-source key → dropped with a stderr line; plan validation of `tests`/`scoped` (placeholder count 0 or 2 refused, absent fields fine); `{files}` quoting of a path with a space; the guard
  refuses a `plan.json`, config or `package.json` change; the filter's coverage comparison as a pure function (lines up / branches up / neither / file
  absent from the fresh rows); `worklist --numbers` reads the new `{ … files }` shape. Prose steps (writing tests, classifying files) are proved by hand:
`/tests-sync fix 3` on audit-manager itself (it has a plan), whose PR is PR 3's proof, and later by the lookout run.
- **PR 4** — the round's measure-before-audit and the specialist section; mirror any structure test `improve` has for `## docs`; the lookout run is the
  proof.

## 8. Left to the builder

- The channel that carries the coverage file into the census (§6).
- Scoped-run flags for runners beyond Jest and `node --test`.
- Flake-run count (3 here; the TestGen-LLM paper used 5) and the round's batch limit and time cut-off, if lookout's suite is slow.
- The guide texts, within §4.4's rules.
- Known limit, not solved here: a repo whose full suites take over 10 minutes cannot measure inside a round (§5.1). If lookout hits it, the fix is a
  later change to the round's foreground limit, not a background run.

## 9. Revisions — 2026-12-11, before PR 3 and PR 4

PR 2 shipped as #158 (`census.mjs --tests-coverage <file>` is the channel §6 left open). PR 3 and PR 4 were never built, and the first `/improve tests`
loop on audit-manager (rounds 1–4, PRs #188–#195) showed the cost: the tests score held at F 11 because ~150 of ~165 findings were `tests-sync:` rows
graded from a stamp stale since e95b262, which every round skipped as "needs a person". User decisions on 2026-12-11:

- **`/improve measure` measures fresh too (PR 4).** The Measure form (`skills/improve/SKILL.md` *Measure*, added after this spec) runs `/audit` in its own
  session. When its dimensions include `tests` (an empty dimension list means all) and the repo has `.tests-sync/plan.json`, that session first runs
  `tests-sync.mjs measure --json <AM_HOME>/improve/<loopId>/coverage.json` at the worktree's HEAD, foreground, Bash `timeout` 600000, and passes the file
  to `/audit` as `--tests-coverage <file>`. Exit 1 (a suite red): pass the file anyway — the audit files the *suites failed* rows. Exit 2, a timeout, or a
  dirty tree after it: run the audit without the file (it reads the stamp, as a hand-run `/audit` does) and say so in one line of the audits PR body.
  *(Author's call: a Measure has no target to reach, so §5.1's reason to end on an unusable file does not apply.)*
- **`bin/plugin-sync.js` and `bin/tailnet.js` are excluded (PR 3).** They are native ESM reached only through a child process, so no suite loads them
  (round 2's skipped finding). Bootstrap step 4's rule already says such a file gets an `exclude` entry; PR 3 adds both to `.tests-sync/plan.json`
  `exclude`. `bin/ci-scope.js` stays a source.
- **Two PRs, in order.** PR 3 merges first, proved by `/tests-sync fix 3` on audit-manager; PR 4 builds on it.
- Line references throughout predate two weeks of merges; the builder re-locates each before relying on it. `improve-round` is still `skills/improve-round/
  SKILL.md` (step 1 *Audit*, step 3 *Fix*), the four specialist headings are `### Skill`, `### Fix step`, `### Guardrails`, `### Done check`, and the
  session limit is `loop.mjs` `sessionMs` (90 min).
