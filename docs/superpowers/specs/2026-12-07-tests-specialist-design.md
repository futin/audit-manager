# Tests specialist — coverage-driven `/improve tests` — design

Date: 2026-12-07 · Status: draft · Size: project (three PRs) · Builds on `2026-12-02-tests-sync-design.md` (called *the tests-sync spec* below), whose PR 1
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

- **A kept test case that covers nothing new**, or that failed any run of the flake check. Padding passes the grade and rots the suite.
- **A test that pins a bug.** A test that fails because the product is wrong is never "fixed" by asserting the wrong result.
- **Coverage bought with snapshots.** A `toMatchSnapshot()` (or inline snapshot) as a new test's only assertion.
- **The fixer edits product code, the plan, or a runner config** to make coverage move.
- **`/audit` runs a test.** It reads numbers handed to it (§6) or the stamp; it never measures.

## 4. PR 3 (revised) — `/tests-sync fix`

The tests-sync spec §8 stands — baseline, worklist script, per-item work, product-bug rule, guard, the `/tests-sync plan` dry run, proof issues #76/#77 —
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
restricts the worklist to those files. With `--findings`, the order is **smallest gap first**: the number of uncovered lines plus uncovered branches the
file needs to reach both thresholds (from `--numbers`), ties by path; `finding-only` entries last. The point is that a round turns as many findings
`covered` as it can — a file raised but still `below` is re-filed under the same key, resolves nothing, and two such rounds stop the loop as `stalled`
(`decide.mjs:50-56`). *(Author's call, from the builder check.)* Default limit stays 5 by hand; a round uses its own limit (§5).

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

§8.4 stands: the product is never changed; the case stays as `skip`/`todo`, named after the problem, asserting the *correct* behaviour. Such a case is
exempt from the filter's steps 1 (it does not run) and 3 (it covers nothing yet), still needs step 4, and is kept. By hand it is filed with
`/backlog-capture` after the user confirms; in a round it is one `choices` line, `product bug: <file>: <case> — <what is wrong>`, and the finding on that
file is `skipped`, note `product bug, see choices`. *(Author's call, from the builder check.)*

### 4.6 Scoped runs — two optional plan fields

The filter's steps 1–2 need to run only the new test files, and nothing today maps a test file to its suite: a suite is one free-form shell command. Each
suite in `plan.json` gains two optional fields:

- `tests` — globs of the test files this suite runs (bootstrap proposes them from the runner config and the suite's command);
- `scoped` — a shell command with the literal placeholder `{files}` exactly once, replaced by the space-separated, shell-quoted test paths; no `{lcov}`.
  Bootstrap proposes it from the runner: Jest `<the repo's jest command> --runTestsByPath {files}`, node:test `node --test {files}`, with the suite's env.

A file matched by no suite's `tests`, or a suite without `scoped`: steps 1–2 run that suite's full `command` (coverage written to a throwaway path) — slower,
same result. Plan validation accepts both fields and checks the placeholder count; the mirror rule of the tests-sync spec covers them. Adding them changes
the plan, so a stamp reads `plan-changed` once until it is re-stamped; rounds do not read the stamp. *(Author's call, from the builder check.)*

### 4.7 Guard (tightened)

§8.5's guard — the diff touches only test-side files and `.tests-sync/snapshot.json` — gains: no change to any file `plan.json`'s `config` lists, no
change to `plan.json`, and no new dependency. In a round the snapshot is not allowed either (nothing stamps). A test helper or fixture file under a test
directory is test-side and allowed.

## 5. PR 4 — the round: measure fresh, the `## tests` specialist

### 5.1 `improve-round` step 1 — measure before the audit

When `<dim>` is `tests` and the repo has `.tests-sync/plan.json`: before running `/audit`, at the base commit with the tree clean, run
`tests-sync.mjs measure --json <loopDir>/coverage-r<n>.json` (a path outside the repo), and hand that file to `/audit` (§6). A failing suite is recorded in
the file (`ok: false`) and the audit files it as the tests-sync spec's *suites failed* rows; the round goes on. The file stays in the loop directory; the
fix step reuses it as its baseline.

### 5.2 `specialists.md` `## tests`

The four fixed headings, as `## docs` has.

**Skill.** tests-sync, shipped in this plugin: `$CLAUDE_SKILL_DIR/../tests-sync/SKILL.md` (its unattended mode) and `tools/tests-sync.mjs`. Applies only
when the repo has `.tests-sync/plan.json`; without one the round is the generic fixer alone (as docs without `docs/.docs-sync.yml`).

**Fix step.**

1. Baseline: `<loopDir>/coverage-r<n>.json` from step 1. A failing suite there: no tests are written; every `tests-sync:` finding is `skipped`, note
   `suite red at base: <names>`, and one `choices` line names the suites.
2. Worklist: `worklist --numbers <that file> --findings <the round's open tests-sync: keys>`, cut to the round's limit — **3 files** by default, a constant
   in the section. Keyed findings beyond it are `skipped`, note `batch limit; a later round takes it`.
3. **Time budget.** The round session has 90 minutes (`loop.mjs` `sessionMs`). The fix step starts no new file once 50 minutes of the session have passed,
   so the checks and round.json still fit; files not started are `skipped`, note `time budget; a later round takes it`. *(Author's call, from the builder
   check: a smaller batch and a cut-off inside the round, no `loop.mjs` change.)*
4. Each file: the fix pass's per-file work and acceptance filter (§4.3), aiming to bring the file to `covered`.
5. Judgment `tests` findings (assertion-free, mirror-case gap, happy-path-only, covered-but-unchecked) are fixed by the generic fixer's rule, with the guides
   and the filter's steps 1, 2 and 4 (coverage need not move for them).

**Outcomes.** A keyed finding is `addressed` only when its file reaches `covered` in the pass's last measure. A file raised but still `below` is
`skipped`, note `raised lines <a>→<b>%, branches <c>→<d>%; still below` — its tests are committed (they passed the filter) and the next round's audit
re-files what remains. A file whose tests all failed the filter is `skipped` with the reason.

**Guardrails.** §4.7's guard; never edit `plan.json` (a file that needs an `exclude` is `skipped`, note `needs a person: plan exclude`); never more than
the limit; never stamp; every rule of the round skill.

**Done check.** Before the commit: every suite green under the plan's commands, no kept case outside the filter, no diff outside §4.7's guard.

No stamp in step 4, in CI-fix mode or anywhere else in the round: the next round measures fresh at its own base (the merged `main`).

## 6. PR 2 — coverage feeds the grade

As the tests-sync spec §6–7 (census `tests.plan`/`tests.coverage`, `census-findings.mjs` generalised to per-source keyed findings with key
`tests-sync:<path>`, reconcile by prefix, the auditors' contract change in `references/dimensions.md` `## tests`), with one change: **fresh numbers
override the stamp.**

- `/audit` accepts a coverage file — the rows `measure --json` writes — passed by the caller (the builder picks the channel: a census flag, an env var
  the skill passes through, or an `/audit` argument; it must reach `census.mjs` unchanged). The census then builds `tests.coverage` from that file:
  every row `covered` or `below` by the plan's threshold, a failed suite as *suites failed*, `tests.plan.measured` the base commit, and a `tests.plan.source`
  of `fresh` (vs `stamp`). A plan source missing from the file is `unmeasured`, `new`. The stamp is not read.
- Without the file, the census reads the stamp exactly as the tests-sync spec says.
- The report's coverage bullet (tests-sync spec §6.5) names the source: `tests coverage measured fresh at <sha7>: <covered>/<total> covered` or the stamp
  wording.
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

- **PR 2** — as the tests-sync spec §9, plus: a coverage file overrides the stamp (fresh rows only, a stale stamp ignored); a plan source missing from the
  file is `unmeasured`/`new`; a failed suite in the file files *suites failed*; without the file, output is byte-identical to the stamp path.
- **PR 3** — `node:test` with fixture repos (existing helpers): `worklist --findings` restriction and smallest-gap order with exact expected order on fixed
  numbers; plan validation of `tests`/`scoped` (placeholder count 0 or 2 refused, absent fields fine); `{files}` quoting of a path with a space; the guard
  refuses a `plan.json`, config or `package.json` change; the filter's coverage comparison as a pure function (lines up / branches up / neither / file
  absent from the fresh rows). Prose steps (writing tests, classifying files) are proved by the lookout run and #76/#77, not unit tests.
- **PR 4** — the round's measure-before-audit and the specialist section; mirror any structure test `improve` has for `## docs`; the lookout run is the
  proof.

## 8. Left to the builder

- The channel that carries the coverage file into the census (§6).
- Scoped-run flags for runners beyond Jest and `node --test`.
- Flake-run count (3 here; the TestGen-LLM paper used 5) and the round's batch limit and time cut-off, if lookout's suite is slow.
- The guide texts, within §4.4's rules.
