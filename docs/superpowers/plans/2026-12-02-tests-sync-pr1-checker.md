# tests-sync PR 1 — the checker — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `skills/tests-sync/` — a zero-dependency coverage checker that measures a repo's suites into a committed, content-addressed stamp
(`.tests-sync/snapshot.json`), reads that stamp back without running anything, and gates a PR on its changed sources — plus this repo's own plan, first
stamp and CI job.

**Architecture:** A read half (`snapshot()`: plan + stamp + per-file state from git blob shas, no execution) and an execution half (`measure`: runs the
plan's suite commands with an `{lcov}` placeholder, unions their lcov, optionally stamps). `check` prints the read half; `check --base <ref>` is the PR
gate. The census's test-path rules move into a small shared module so tests-sync can use them without importing `census.mjs` (import cycle, spec §5).

**Tech Stack:** Node ≥ 22 ESM, built-ins only (`node:child_process`, `node:fs`, `node:path`, `node:util`); `node:test` for tests; git CLI.

**Spec:** `docs/superpowers/specs/2026-12-02-tests-sync-design.md` — this plan covers §4 and §5 (PR 1) and §9's PR 1 tests. PR 2 (§6–§7) and PR 3 (§8)
get their own plans after this one lands.

**How to read this plan (override of the writing-plans template).** Tasks specify behaviour, signatures, exact values and exact test *cases* — never
literal code. Write the bodies yourself; disagree with the plan where the spec says otherwise, and say so in the task's commit body.

## Global Constraints

- Everything under `skills/` is zero-dependency Node ESM (built-ins only); nothing there imports the root `package.json`'s dependencies (`CLAUDE.md`).
- Node `>=22` (`package.json` `engines`). Glob matching must not print an `ExperimentalWarning` to stderr (if `path.matchesGlob` warns on 22, write a
  small matcher covering `*`, `**`, `?` and `{a,b}`).
- The CLI guards its main with `isMain(import.meta.url)` and parses flags with the strict `parseCli` — both from `skills/audit/cli.mjs`.
- Authored prose wraps at 160 columns; commit bodies at 72.
- `skills/audit/references/dimensions.md` is not touched in this PR.
- Stamp commit message, exact: `test(tests-sync): stamp coverage at <sha7>` (`<sha7>` = first 7 of HEAD's sha when measured).
- Exit codes, exact: `measure` 0 ran / 1 a suite failed or a stamp was refused / 2 usage; `check --base` 0 pass / 1 fail / 2 usage, unresolvable
  `<ref>`, no plan, or not a git repo.
- Defaults, exact: `threshold` `{ lines: 80, branches: 70 }`; `config` `[]`; `exclude` `[]`.
- Percentages: `floor(100 · hit / found)`; `found` 0 prints `n/a`. 79.6 % prints `79%` and is `below` at 80.
- Paths in plan, snapshot and output are repo-relative POSIX; snapshot `files` and `inputs` keys sorted; snapshot JSON is 2-space indented with a
  trailing newline (stable diffs).

## Review Focus

1. Run from a subdirectory of the repo → everything resolves against `git rev-parse --show-toplevel`, same output as from the root. (Task 4 test.)
2. A temp dir path containing a space (`TMPDIR="/tmp/a b"`) → the `{lcov}` substitution is shell-quoted and the suite still writes there. (Task 5 test.)
3. Run outside any git repo → `snapshot()` returns `{ plan: null, stamp: null, files: [] }`; `check` exits 2 with `not a git repository`. (Task 4,
   Task 6 tests.)
4. A source renamed with `git mv` after the stamp → new path `unmeasured/new`, old path simply absent, no crash. (Task 4 test.)
5. lcov with CRLF line endings, `end_of_record` missing on the last record, or an `SF:` for an untracked file → parsed; the untracked file dropped.
   (Task 3 test.)

## File map

| Path | Action | Responsibility |
|---|---|---|
| `skills/audit/test-paths.mjs` | Create | `isTestFile`, `isTestCodeFile`, `isFixturePath`, new `isTestSide` — moved out of `census.mjs` |
| `skills/audit/census.mjs` | Modify `:132-133`, `:160-210`, `:236-246` | import the four from `test-paths.mjs` and re-export them (callers keep importing from `census.mjs`) |
| `skills/tests-sync/tools/plan.mjs` | Create | `readPlan`, `PlanError`, `matchGlob`, `inScopeSources` |
| `skills/tests-sync/tools/lcov.mjs` | Create | `parseLcov`, `reduceCoverage`, `formatRanges` |
| `skills/tests-sync/tools/tests-sync.mjs` | Create | library `snapshot`, `pct`, `fmtPct`, `measure`, `gate`; the CLI |
| `skills/tests-sync/test/helpers.mjs` | Create | fixture git repos in tmpdirs, a fake suite |
| `skills/tests-sync/test/fake-suite.mjs` | Create | test-only suite: copies a given lcov file to the `{lcov}` path, exits with a given code |
| `skills/tests-sync/test/*.test.mjs` | Create | `plan`, `lcov`, `snapshot`, `measure`, `gate` tests |
| `skills/audit/test/test-paths.test.mjs` | Create | `isTestSide` cases, cycle test |
| `skills/tests-sync/SKILL.md` | Create | bootstrap, measure-and-stamp |
| `package.json:17` | Modify | `test:skill` adds `'skills/tests-sync/test/*.test.mjs'` |
| `.claude-plugin/plugin.json:3`, `.claude-plugin/marketplace.json:8` | Modify | description names tests-sync |
| `.github/workflows/ci.yml` | Modify | `tests-sync` job, `pull_request` only |
| `docs/workflows/ci.md` | Modify `## The gate` | the `tests-sync` check |
| `CLAUDE.md`, `docs/overview.md` | Modify | tests-sync in the zero-dep rule, test command and doc map |
| `.tests-sync/plan.json`, `.tests-sync/snapshot.json` | Create | this repo's plan and first stamp (Task 9) |

*Plan's call:* tests live in `skills/tests-sync/test/` (like `skills/audit/test/`), not beside the tools as docs-sync's do — the helpers then sit in a
`test` dir and are test-side by the census rule instead of counting as sources.

---

### Task 1: Shared test-path rules

**Files:** Create `skills/audit/test-paths.mjs`, `skills/audit/test/test-paths.test.mjs`. Modify `skills/audit/census.mjs` (move `TEST_FILE_BASENAME_RE`,
`TEST_DIR_SEGMENTS`, `FIXTURE_DIR_SEGMENTS`, `isTestFile`, `isTestCodeFile`, `isFixturePath` with their doc comments; `isSourceFile` and `CODE_EXTENSIONS`
stay — `isTestCodeFile` needs the extension set, so move `CODE_EXTENSIONS` too; `census.mjs` re-imports `CODE_EXTENSIONS` and `TEST_DIR_SEGMENTS`,
which `buildTests` still uses at `census.mjs:714` and `:733`).

*Plan's call:* the runner-detection rules (`census.mjs:211-236`) stay in `census.mjs`, against spec §5's "move". tests-sync never detects runners
itself: bootstrap is SKILL.md prose that reads `tests.runners` from the census CLI's output, so no tests-sync module needs them.

**Interfaces — Produces:** `isTestFile(rel: string): boolean`, `isTestCodeFile(rel): boolean`, `isFixturePath(rel): boolean`,
`isTestSide(rel): boolean`, `CODE_EXTENSIONS: Set<string>`, `TEST_DIR_SEGMENTS: Set<string>`, all from `skills/audit/test-paths.mjs`; `census.mjs`
re-exports the first three unchanged. `test-paths.mjs` imports nothing from `census.mjs`.

- [ ] **Step 1: Failing tests** in `test-paths.test.mjs`:
  - `isTestSide` true for: `skills/audit/test/fixture-tools/fake-git.mjs`, `skills/audit/test/fixture-legacy/a.md`, `client/src/__snapshots__/x.snap`,
    `src/fixtures-x/a.js`, `src/fixture-y/b.ts`, `src/foo.test.ts`, `src/foo.spec.tsx`, `test/data/x.json`, `pkg/testdata/a.txt`,
    `src/__tests__/a.ts`.
  - `isTestSide` false for: `server/src/app.ts`, `src/data/x.json`, `skills/audit/census.mjs`, `bin/tailnet.js`, `src/testing.ts`.
  - `isTestSide(p) === isTestFile(p) || isFixturePath(p) || <has a __snapshots__ or fixture-*/fixtures-* dir segment>` over every path above.
  - Every existing `isTestFile` / `isTestCodeFile` / `isFixturePath` test in `census.test.mjs` still passes, importing from `census.mjs` (re-export).
- [ ] **Step 2:** `node --test skills/audit/test/test-paths.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Create the module, move the code, re-export from `census.mjs`.
- [ ] **Step 4:** `pnpm test:skill` → all PASS (census and scope suites unchanged).
- [ ] **Step 5:** Commit `refactor(audit): move the test-path rules into test-paths.mjs`.

### Task 2: Plan reading and source scope

**Files:** Create `skills/tests-sync/tools/plan.mjs`, `skills/tests-sync/test/helpers.mjs`, `skills/tests-sync/test/plan.test.mjs`. Modify
`package.json:17` (add `'skills/tests-sync/test/*.test.mjs'` to `test:skill`).

**Interfaces — Consumes:** `isTestSide` (Task 1). **Produces:**
- `class PlanError extends Error` (message is the one-line reason).
- `readPlan(gitRoot: string): Plan | null` — `null` when `.tests-sync/plan.json` is absent; throws `PlanError` when malformed. `Plan` =
  `{ schema: 1, suites: [{ name, command }], setup?: string, sources: string[], exclude: string[], config: string[], threshold: { lines, branches } }`
  with defaults filled.
- `matchGlob(path: string, glob: string): boolean`.
- `inScopeSources(tracked: string[], plan: Plan): string[]` — sorted; matched by some `sources` glob, by no `exclude` glob, and not `isTestSide`.
- helpers: `makeRepo(files: Record<string,string>, { commit = true } = {}): string` (tmp git repo, user.name/email set locally, one commit), `commitAll(dir,
  msg)`, `git(dir, ...args): string`.

- [ ] **Step 1: Failing tests** — `readPlan`:
  - absent file → `null`.
  - `{ schema: 1, suites: [{ name: "a", command: "x {lcov}" }], sources: ["src/**/*.js"] }` → threshold `{ lines: 80, branches: 70 }`, `exclude` `[]`,
    `config` `[]`.
  - `threshold: { lines: 60 }` → `{ lines: 60, branches: 70 }`; `threshold: { lines: 90, branches: 50 }` kept as given.
  - each throws `PlanError`: invalid JSON; `schema: 2`; `suites: []`; a suite with no `name`; two suites with the same `name`; a command with no
    `{lcov}`; a command with `{lcov}` twice; `sources` missing or empty; `threshold.lines` 120 or −1.
- `matchGlob`: `src/**/*.js` matches `src/a.js` and `src/x/y/a.js`, not `lib/a.js`; `client/src/**/*.{ts,tsx}` matches `client/src/a/b.tsx`, not
  `client/src/a.css`; `bin/*.js` matches `bin/a.js`, not `bin/x/a.js`.
- `inScopeSources(["src/a.js","src/a.test.js","src/gen/b.js","src/test/h.js","lib/c.js"], { sources: ["src/**/*.js"], exclude: ["src/gen/**"] })` →
  `["src/a.js"]`.
- [ ] **Step 2:** `node --test skills/tests-sync/test/plan.test.mjs` → FAIL.
- [ ] **Step 3:** Implement. Validation messages name the field (e.g. `suite "a": command must contain {lcov} exactly once`).
- [ ] **Step 4:** PASS; `pnpm test:skill` runs the new file.
- [ ] **Step 5:** Commit `feat(tests-sync): read and validate .tests-sync/plan.json`.

### Task 3: lcov parsing and reduction

**Files:** Create `skills/tests-sync/tools/lcov.mjs`, `skills/tests-sync/test/lcov.test.mjs`.

**Interfaces — Produces:**
- `parseLcov(text: string, gitRoot: string): Map<string, { lines: Map<number, number>, branches: Map<string, { line: number, taken: number }> }>` —
  keys repo-relative; `SF:` absolute or `./`-relative or relative-to-root; a path outside `gitRoot` dropped. Branch key `<line>:<block>:<branch>`;
  `BRDA` taken `-` = 0. Within one file, a repeated `DA` line takes the max.
- `reduceCoverage(parsed: Array<ReturnType<parseLcov>>, sources: string[]): Record<string, { loaded, lines: [hit, found], branches: [hit, found],
  uncovered: string }>` — one entry per `sources` path; union across suites (a line is hit if any suite hit it; a branch taken if any suite took it);
  a path in no suite → `{ loaded: false, lines: [0,0], branches: [0,0], uncovered: "" }`; a parsed path not in `sources` is dropped.
- `formatRanges(lines: number[]): string` — sorted, deduped, runs of ≥ 2 as `a-b`: `[40,12,13,14,77,78,79,80,15,16,17,18]` → `"12-18,40,77-80"`; `[]` →
  `""`.

- [ ] **Step 1: Failing tests:**
  - One file `src/a.js`: `DA:1,1 DA:2,0 DA:3,0 DA:5,1 BRDA:5,0,0,1 BRDA:5,0,1,-` → `lines [2,4]`, `branches [1,2]`, `uncovered "2-3,5"` (line 5 is
    hit but holds an untaken branch).
  - All lines hit, one branch untaken on line 7 → `uncovered "7"`.
  - Two records in one lcov text, `src/a.js` (`DA:1,1 DA:2,0`) then `src/b.js` (`DA:1,0 DA:2,0 DA:3,1`) → `a` `lines [1,2]`, `b` `lines [1,3]`: the
    records are not merged.
  - Union: suite A `DA:2,0`, suite B `DA:2,3` for the same file → line 2 hit; suite A `BRDA:4,0,0,0`, suite B `BRDA:4,0,0,2` → taken.
  - `SF:` as `<gitRoot>/src/a.js`, `./src/a.js` and `src/a.js` all key `src/a.js`; `SF:/elsewhere/x.js` dropped.
  - A `sources` path absent from every suite → the `loaded: false` record above.
  - A loaded file with no `DA` lines → `lines [0,0]` (found 0), `loaded: true`.
  - CRLF line endings, a missing final `end_of_record`, and an `SF:` not in `sources` (dropped) — Review Focus 5.
  - `formatRanges` cases above.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(tests-sync): parse and union lcov per source file`.

### Task 4: `snapshot()` — the read half and the state table

**Files:** Create `skills/tests-sync/tools/tests-sync.mjs` (library part), `skills/tests-sync/test/snapshot.test.mjs`.

**Interfaces — Consumes:** `readPlan`, `inScopeSources` (Task 2), `isTestSide` (Task 1). **Produces:**
- `git(repo: string, args: string[]): string | null` (same contract as `provenance.mjs:201`: stdout trimmed, `null` on non-zero).
- `snapshot(repo: string, { git } = {}): { plan: Plan | null, stamp: Stamp | null, files: FileState[] }` — `repo` may be any dir inside the work tree.
  Outside a work tree: `{ plan: null, stamp: null, files: [] }`. `readPlan` errors propagate (throw).
  - `Stamp` = `{ measured, planChanged: boolean, inputsChanged: string[] (≤ 5), inputsChangedCount: number, suites: [{ name, ok }] }`, or
    `{ unreadable: "<error>" }`.
  - `FileState` = `{ path, state: "covered"|"below"|"stale"|"unmeasured", why?, loaded?, lines?, branches?, uncovered? }` for every
    `inScopeSources(git ls-files, plan)`, sorted by path.
- `currentInputs(repo, plan, { git }): Record<string, string>` — blob of every tracked test-side file plus every `config` file present (index blobs from
  `git ls-files -s`).
- `pct(hit: number, found: number): number | null` (floor; `null` when found 0); `fmtPct(hit, found): string` (`"79%"` or `"n/a"`).

State, first match (spec §5 table): `unmeasured/no-snapshot`; `unmeasured/snapshot-unreadable`; `unmeasured/suites-failed`; `unmeasured/plan-changed`
(plan blob ≠ snapshot `plan`); `unmeasured/new` (path not in snapshot `files`); `stale/source` (blob ≠); `stale/inputs` (`currentInputs` ≠ snapshot
`inputs` — any key added, removed or with another blob); `below` (`loaded: false`, or line % < threshold, or branches found > 0 and branch % < threshold);
`covered` (incl. a loaded file with `found` 0). Stale files keep last-known `lines`/`branches`/`uncovered`.

Unreadable = invalid JSON, `schema` ≠ 1, or any `files` entry missing `blob`/`loaded`/`lines`/`branches`/`uncovered`, or a missing top-level
`measured`/`plan`/`inputs`/`files`/`suites`.

- [ ] **Step 1: Failing tests** — build each snapshot by hand (JSON written with real blob shas from `git hash-object`), no suites run. Every fixture
  holds at least two sources with distinct numbers (e.g. `src/a.js` `lines [9,10]`, `src/b.js` `lines [5,10]`), and each test asserts the untouched
  file's state too — so a per-file rule applied to every file, or to none, fails:
  - no plan → `plan: null`, `files: []`; malformed plan → throws `PlanError`.
  - plan, no snapshot → every file `unmeasured/no-snapshot`.
  - each state row reached, one test each: `stale/source` after editing `src/a.js`; `stale/inputs` after editing, after adding and after deleting
    `src/a.test.js`, after editing `package.json` listed in `config`, after editing `test/fixtures/x.json` and `src/__snapshots__/a.snap`;
    `unmeasured/plan-changed` after a plan edit (committed); `unmeasured/new` for an added source; `below` at 79.6 % lines (`lines [796,1000]`);
    `covered` at exactly 80/70; `below` at lines 100 % and branches 69 % (`branches [69,100]`); `covered` with `branches [0,0]`; `below` for
    `loaded: false`; `unmeasured/suites-failed` when a suite has `ok: false`.
  - a non-default threshold `{ lines: 50, branches: 40 }`: a file at `lines [49,100]` is `below`, one at `lines [50,100] branches [40,100]` is
    `covered`.
  - `unmeasured/snapshot-unreadable` for each of: conflict markers in the file, `schema: 2`, a `files` entry without `blob` — `stamp.unreadable` set,
    no throw.
  - `inputsChanged` lists at most 5 paths and `inputsChangedCount` the full count (7 test files edited → 5 + 7).
  - **squash survival:** stamp on branch `feat` (snapshot committed there), then on `main` create a single squash commit with the same tree
    (`git merge --squash feat && git commit`) → every file still `covered`; and a `git clone --depth 1 file://…` of that `main` → same.
  - Review Focus 1: `snapshot(<repo>/src)` equals `snapshot(<repo>)`. Focus 3: a non-git tmpdir → the empty result. Focus 4: `git mv src/a.js
    src/b.js` after the stamp → `src/b.js` `unmeasured/new`, no `src/a.js` entry.
  - `pct(796,1000) === 79`, `pct(0,0) === null`, `fmtPct(0,0) === "n/a"`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(tests-sync): snapshot() states each source from the stamp`.

### Task 5: `measure` and the stamp

**Files:** Modify `skills/tests-sync/tools/tests-sync.mjs`; create `skills/tests-sync/test/fake-suite.mjs`, `skills/tests-sync/test/measure.test.mjs`.

**Interfaces — Consumes:** Tasks 2–4. **Produces:**
- `measure(repo, { stamp = false, setup = false, json = null, git } = {}): { exitCode: 0|1|2, files: FileState[], suites: [{ name, ok, reason? }],
  refused?: string, report: string }`.
- CLI `tests-sync.mjs measure [--stamp] [--setup] [--json <file>]`; prints `report` (stderr for refusals), exits `exitCode`.
- `fake-suite.mjs <lcov-src> <dest> [exitCode]` copies `<lcov-src>` to `<dest>` (or writes nothing when `<lcov-src>` is `-`, an empty file when `empty`)
  and exits with `exitCode` (default 0).

Behaviour: resolve the git root; read the plan (none → exit 2, `no .tests-sync/plan.json — run /tests-sync to bootstrap one`); with `--setup` run
`plan.setup` first (failure → exit 1). Per suite, in order: make a fresh `fs.mkdtempSync(os.tmpdir()/tests-sync-)` dir; replace `{lcov}` with the
shell-quoted path `<dir>/lcov.info` (*plan's call:* the placeholder is always a file path; Jest's directory flag takes `"$(dirname {lcov})"` and Jest
names its file `lcov.info`); run with `spawnSync(command, { shell: true, cwd: root, stdio: inherit-stdout-to-stderr })`; `ok` = exit 0 **and** the lcov
file exists, is non-empty and yields at least one `SF` record — else `ok: false` with `reason` (`exit <n>` / `no lcov written` / `empty lcov` /
`unparsable lcov`). Remove each temp dir after reading. Reduce over `inScopeSources`. Files get states as `covered`/`below` from fresh numbers.

Report: one row per file, worst first (`below` before `covered`; then line % ascending; then path): `path  state  lines% / branches%  uncovered`, then
`<covered>/<total> covered`, then one line per failed suite.

`--json <file>`: write the `files` array (fresh numbers) as JSON; a path inside the repo → exit 2 before running anything.

Without `--stamp`, a failed suite still prints the report and exits 1.

`--stamp`: the suites always run and the report always prints first (spec §4.2: a refused stamp still prints the report); then refuse (exit 1, no file
written, reason printed after the report) when `git status --porcelain` shows anything other than `.tests-sync/snapshot.json` —
an uncommitted or untracked `plan.json` included (`commit the plan first`) — or when any suite has `ok: false`. Otherwise write the snapshot (§4.2
fields: `schema: 1`, `measured` = full HEAD sha, `plan` = plan blob, `inputs` = `currentInputs`, `files` keyed by path with
`{ blob, loaded, lines, branches, uncovered }`, `suites`) and commit only that path with the exact stamp message.

- [ ] **Step 1: Failing tests** (fixture repos; suites are `node <abs>/fake-suite.mjs <lcov file outside repo> {lcov} [code]`):
  - two suites unioned into one stamp; stamp commit's `git show --name-only HEAD` lists only `.tests-sync/snapshot.json`; message
    `test(tests-sync): stamp coverage at <sha7>`; `git status --porcelain` empty after; `snapshot()` then shows `covered`/`below` as expected.
  - after `measure` (no stamp) the tree is clean — nothing written inside the repo.
  - refused, exit 1, no snapshot file: dirty tracked file; untracked file; uncommitted `plan.json` edit; untracked `plan.json`; a suite exiting 1; a
    suite exiting 0 with no lcov (`-`); with an empty lcov (`empty`); with an lcov of garbage text.
  - a refused stamp on a dirty tree still prints the full report (the per-file rows) before the refusal line.
  - `measure` (no `--stamp`) with one suite exiting 1 → report printed, exit 1. `--setup` runs `plan.setup` before the suites (setup writes a marker
    outside the repo and the fixture suite exits 1 unless the marker exists; with `--setup` → exit 0); `measure` without `--setup` on the same plan
    → setup not run, marker absent; a failing `setup` → exit 1, no suite run.
  - exact lines: a file at `lines [796,1000] branches [0,0]` prints a row containing `79% / n/a`, and the summary line reads `<covered>/<total> covered`.
  - a snapshot already dirty in the tree (re-stamp before committing) is allowed.
  - `--json /tmp/…/out.json` writes the files array; `--json <repo>/out.json` exits 2 and runs no suite (a suite that would `touch` a marker proves it).
  - no plan → exit 2. unknown flag → exit 2.
  - Review Focus 2: with `TMPDIR` set to a dir whose name contains a space, a stamp still succeeds.
  - report ordering: a `below` 40 % file prints before a `below` 70 % file before a `covered` file.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(tests-sync): measure suites and write the coverage stamp`.

### Task 6: `check` and the PR gate

**Files:** Modify `skills/tests-sync/tools/tests-sync.mjs`; create `skills/tests-sync/test/gate.test.mjs`.

**Interfaces — Consumes:** `snapshot`, `measure`, `currentInputs`. **Produces:** `gate(repo, { base, measure = false, git } = {}): { exitCode, lines:
string[] }`; CLI `tests-sync.mjs check [--base <ref>] [--measure]`.

Usage errors, every subcommand (`measure`, `check`, `check --base`), exit 2 with one stderr line: not in a git repo → `not a git repository`; no plan
→ `no .tests-sync/plan.json — run /tests-sync to bootstrap one`; a `PlanError` → `tests-sync: plan.json: <message>`; an unknown flag or a missing
value → the usage line.

`check` with no `--base`: print `snapshot()` as the same table `measure` prints (plus each `why`), exit 0; never runs a command. `--measure` without
`--base` → exit 2.

`check --base <ref>` — exit 2 also when `<ref>` does not resolve (`cannot resolve <ref>`) or there is no merge base. *Diff* = every path in
`git diff --no-renames --name-only <ref>...HEAD`, deletions included (`--no-renames` so a rename lists both the old and the new
path). *Changed sources* = the diff's paths that still exist ∩ `inScopeSources`. Rules 3 and 4 read the
full diff, so a PR that only deletes a test file still needs a re-stamp. Fail (exit 1) when any of:
1. (stamp form) the snapshot is unreadable → one line `tests-sync: snapshot unreadable — <error>`.
2. a changed source's state is not `covered` → `path  state  lines% / branches%  first uncovered ranges (first 5)`.
3. (stamp form) the diff touches a test-side file, a `config` file or `.tests-sync/plan.json`, and the snapshot's `inputs`/`plan` do not match HEAD →
   `tests-sync: tests, config or plan changed without a re-stamp`.
4. (stamp form) the diff touches `.tests-sync/snapshot.json` and the stamp does not match the checked-out tree in full — any `inputs` blob, the `plan`
   blob or any recorded file's `blob` differs → `tests-sync: stamp does not match this tree — take the base and re-stamp`.
With `--measure`: run `measure` (no stamp), gate rule 2 on the fresh numbers; rules 1, 3, 4 do not apply; no snapshot is fine. Pass → exit 0 and one line
`tests-sync: <n> changed source(s) covered`; files outside the diff that are not covered print after it as `info:` lines and never fail.

- [ ] **Step 1: Failing tests:**
  - a changed `below`, a changed `stale` and a changed `unmeasured` source each fail; a changed `covered` source passes; an unchanged `below` file
    outside the diff prints `info:` and passes.
  - a changed test file with the old stamp fails (rule 3); after `measure --stamp` on the branch it passes. A PR that only deletes a test file fails
    rule 3 the same way, and so does a PR that only renames a `config` file (`git mv`) under the old stamp.
  - exact lines: a changed `below` source at `lines [796,1000] branches [0,0]` prints a row with `below  79% / n/a`; a pass prints exactly
    `tests-sync: 1 changed source(s) covered`; an uncovered file outside the diff prints a line starting `info: `.
  - every usage error above: exit 2 and its exact line (plain `check` with no plan; a `PlanError` under `measure` and under `check --base`).
  - `check` without `--base` runs no suite (a suite command that would create a marker file; marker absent).
  - bad `<ref>` → 2; no plan → 2; non-git dir → 2 (Review Focus 3).
  - `--measure` with no snapshot at all passes for a covered changed source and fails for a below one.
  - unreadable snapshot → exit 1 with the line above, even with no changed sources.
  - **two PRs (silent case, spec §4.2):** branches `a` and `b` off `main`, each editing only a different source (no test, no config) and stamping. Merge
    `a` into `main` (squash). Check out `b`'s merge with the new `main` (`git checkout b && git merge main`, the `snapshot.json` conflict resolved by
    taking `b`'s, as a careless hand-merge would) → `check --base main` exits 1 and its output contains exactly the rule-4 line and no rule-2 or
    rule-3 line. Then `measure --stamp`, and `check --base main` → exit 0 with the pass line.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS.
- [ ] **Step 5:** Commit `feat(tests-sync): check and the PR gate`.

### Task 7: No import cycle with the census

**Files:** Modify `skills/audit/test/test-paths.test.mjs`.

- [ ] **Step 1: Test** (a guard for PR 2, when the census will `await import()` tests-sync and a back-import would deadlock): a static import-graph
  assertion in the style of `skills/audit/test/module-graph.test.mjs:18-35` — follow every relative `import` from each file in
  `skills/tests-sync/tools/` transitively and assert none reaches `skills/audit/census.mjs`; and assert `test-paths.mjs` has no relative import at all.
- [ ] **Step 2:** Run; it must pass. Prove it can fail: temporarily add `import "../../audit/census.mjs"` to `plan.mjs`, see it fail, revert.
- [ ] **Step 3:** Commit `test(audit): tests-sync and the census load together`.

### Task 8: SKILL.md, plugin strings, CI job and docs

**Files:** Create `skills/tests-sync/SKILL.md`. Modify `.claude-plugin/plugin.json:3`, `.claude-plugin/marketplace.json:8`, `.github/workflows/ci.yml`,
`docs/workflows/ci.md`, `CLAUDE.md`, `docs/overview.md`.

- **SKILL.md** (frontmatter `name: tests-sync`, a description in docs-sync's style: what it does + "Use on /tests-sync or 'measure coverage'"):
  - Every command is written against `$CLAUDE_SKILL_DIR`, as the sibling skills do (`skills/docs-sync/SKILL.md:41-43`, `skills/audit/SKILL.md:115`):
    `node "$CLAUDE_SKILL_DIR/tools/tests-sync.mjs" …`, and the census as `node "$CLAUDE_SKILL_DIR/../audit/census.mjs" <repo>`.
  - *Bootstrap* (no plan): run the census and read `tests.runners`; propose `plan.json` — one suite per runner
    with the `{lcov}` rule (node:test: `--experimental-test-coverage --test-reporter=lcov --test-reporter-destination={lcov}`; Jest:
    `--coverage --coverageReporters=lcov --coverageDirectory="$(dirname {lcov})"`), `sources` from the source dirs, `config` from the runners' configs
    and lockfile; show it and write only after the user confirms. Then run `measure` once and propose `exclude` entries for files `loaded: false` that a
    test names (spawn-only, spec §4.1); the user confirms. Commit the plan alone.
  - *Measure and stamp*: `measure` to look, `measure --stamp` to stamp (clean tree, all suites green; it commits); re-stamp on the branch before merging
    any PR that touches sources, tests or config; a `snapshot.json` conflict is never merged by hand — take the base, re-stamp.
  - *Gate*: what `check --base` fails on, in the user's words. The fix pass is not in this PR; say it is coming (PR 3), nothing more.
- **Plugin strings** (both files, same text): `Incremental whole-repo audit (/audit) with a coverage ledger, docs-sync (/docs-sync) for reference docs,
  and tests-sync (/tests-sync) for test coverage stamps`.
- **ci.yml:** a second job `tests-sync` (no `name:` — see the file's header), `if: github.event_name == 'pull_request'`, `runs-on: ubuntu-latest`,
  steps: `actions/checkout@v4` with `fetch-depth: 0`; `actions/setup-node@v4` `node-version: 22`; run
  `node skills/tests-sync/tools/tests-sync.mjs check --base "origin/${{ github.base_ref }}"`. No install (zero-dep). A plain job's check reports as
  `tests-sync`, not `ci / tests-sync` — the `ci / <x>` names come from the reusable-workflow call (`ci.yml:1-2`, `:21-22`); say so in the job's
  comment. Task 9's last step confirms the name on the PR's first run.
- **ci.md `## The gate`:** a fourth table row `tests-sync` — PRs only; fails when a changed source is not covered by the
  committed stamp, or
  tests/config/plan changed without a re-stamp, or the stamp does not match the merged tree; how to fix (`/tests-sync`, `measure --stamp`). The
  "Not enforced" paragraph's "three contexts" becomes four.
- **CLAUDE.md:** the zero-dep bullet names `skills/tests-sync/`; the Tests bullet adds `skills/tests-sync/test/*.test.mjs`; the CLI bullet needs no
  exception (tests-sync uses `isMain` + `parseCli`).
- **overview.md:** one paragraph in the seams list beside the docs-sync one: tests-sync is the tests specialist; `/audit` will read its stamp (PR 2).
  Then run `/docs-sync` on the touched reference docs so their stamps stay honest.

- [ ] **Step 1:** Write the files. **Step 2:** `pnpm test` → PASS (skill-doc and contract tests included); `actionlint` if installed, else
  `node -e` YAML-free check: `grep -n "tests-sync" .github/workflows/ci.yml` shows the job and the `if`.
- [ ] **Step 3:** Commit `feat(tests-sync): SKILL.md, CI gate job and docs`.

### Task 9: This repo's plan and first stamp

**Files:** Create `.tests-sync/plan.json` (commit 1), `.tests-sync/snapshot.json` (commit 2, by the tool).

- [ ] **Step 1:** `pnpm install --frozen-lockfile` in the worktree if `node_modules` is missing.
- [ ] **Step 2:** Write the plan: suites `skill` = `node --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination={lcov}
  'skills/audit/test/*.test.mjs' 'skills/docs-sync/tools/*.test.mjs' 'skills/tests-sync/test/*.test.mjs'` and `app` =
  `TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules pnpm exec jest --coverage --coverageReporters=lcov --coverageDirectory="$(dirname {lcov})"`;
  `setup` `pnpm install --frozen-lockfile`; `sources` `["skills/**/*.mjs", "server/src/**/*.ts", "client/src/**/*.{ts,tsx}", "shared/**/*.ts"]`;
  `config` `["package.json", "pnpm-lock.yaml", "jest.config.ts", "tsconfig.json"]` (only those that exist); default threshold.
- [ ] **Step 3:** `node skills/tests-sync/tools/tests-sync.mjs measure` → exit 0; both suites `ok`; `git status --porcelain` empty (Jest wrote nothing
  under `coverage/`). Add `exclude` entries for any `loaded: false` file that is only spawned (none expected — `bin/` is not in `sources`) and for
  type-only files that report `found` 0 only if they clutter the table (they are `covered` anyway).
- [ ] **Step 4:** Commit the plan alone: `chore(tests-sync): this repo's coverage plan`.
- [ ] **Step 5:** `node skills/tests-sync/tools/tests-sync.mjs measure --stamp` → exit 0, one commit touching only `.tests-sync/snapshot.json`.
- [ ] **Step 6:** `node skills/tests-sync/tools/tests-sync.mjs check --base main` → the summary line, exit 0 or a list of changed `below` sources
  (this branch's own new files). Record the output and the covered/total count in the PR's `## Verification`; if the gate fails on this branch's own
  sources, that is the honest first reading — say so in the PR body, do not lower the threshold.
- [ ] **Step 7:** `pnpm test` → PASS.
- [ ] **Step 8 (after the PR is opened — the user opens it):** read the PR's checks (`gh pr checks`); if the new job's check is not named
  `tests-sync`, correct the ci.md row and the ci.yml comment to the shown name in one commit.
