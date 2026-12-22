# `dependencies` dimension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Override of the writing-plans template:** this plan gives behaviour, signatures and exact test *cases*, never literal code. The implementer writes the code
> and the test scaffolding, and may disagree with a case: say so in the task report instead of bending the code to it. Any size mentioned is a soft guide.

**Goal:** Add a script-only `dependencies` dimension to `/audit` that files vulnerable, deprecated and outdated pnpm packages and scores them.

**Architecture:** A pure lockfile scanner and a pure classifier feed one CLI, `dependencies.mjs`, which runs pnpm and writes `$STATE/dependencies.json`.
`census-findings.mjs` files and merges those entries as a third keyed source. A new `SCRIPT_DIMENSIONS` list tells the scope, record, dispatch and `/improve`
scripts that the dimension has no auditor, no shards and no ledger entries.

**Tech Stack:** Node ESM, built-ins only (`skills/`); `node --test`; Jest for the one client change.

**Spec:** `docs/superpowers/specs/2026-12-22-dependencies-dimension-design.md`

## Global Constraints

- Everything under `skills/` is zero-dependency Node ESM. CLIs use `isMain(import.meta.url)` and `parseCli` from `skills/audit/cli.mjs`.
- `skills/audit/references/dimensions.md` does not change, not even its "all eight dimensions" sentence.
- No test calls the network or a real pnpm. Tests use a fake through `AUDIT_PNPM_BIN`.
- Exact texts: finding keys `deps:<package>` and `deps-behind`; evidence starts `deps: `; resolved texts `deps: no longer vulnerable or deprecated`, `deps: no
  direct dependency behind`, `deps: duplicate of <id>`; skip reasons `no pnpm project at the audited root` and `not checked: <cause>`; dispatch line `skip
  dependencies script-filed`; board tile `Dependencies`.
- Causes, verbatim: `untrusted checkout`, `pnpm not installed`, `<command> timed out` and `<command> failed: <line>` for the commands `pnpm --version`, `pnpm
  audit` and `pnpm outdated`, `unrecognised pnpm <version> output`, `unsupported pnpm-lock.yaml (<version or error>)`.
- Stop messages, when nothing is left to audit: `Nothing to audit: dependencies not checked: <cause>. No report written.`, and when the dimension does not apply
  `Nothing to audit: dependencies: <reason>. No report written.`
- Prose wraps at 160 columns, commit bodies at 72. Code and lasting docs never cite `docs/superpowers/`; `00-mock-audit.md`'s legend is the one exception.
- Run only the suites a task touches; CI runs the rest. Commit at the end of each task, on `feat/dependencies-dimension`, by path. Never push.

## Review Focus

- **1.** A direct dependency *ahead* of `latest` (a `next` or `rc` version): a person expects it not to be called behind. (Task 2)
- **2.** A registry URL with a user and password in a pnpm error: it must not reach `dependencies.json`, the report or `run.json`. (Task 3)
- **3.** Two advisories on one package where only one row is production: the worst *judged* row wins, not the worst raw severity. (Task 2)
- **4.** An npm alias (`"foo": "npm:bar@1"`): deprecation and advisories are looked up under `bar`, the finding points at the `foo` line. (Tasks 1, 2)
- **5.** pnpm prints a warning line before its JSON: the run must not read as failed when the JSON is there. (Task 3)

## File map

| File | Change | Responsibility |
|---|---|---|
| `skills/audit/pnpm-lock.mjs` | Create | Line scanner for `pnpm-lock.yaml` 9.x. Pure |
| `skills/audit/deps-findings.mjs` | Create | Audit, outdated and lock data → findings and `notCovered`. Pure |
| `skills/audit/find-tool.mjs` | Create | The PATH and env-seam lookup, moved out of `census.mjs`, shared by both |
| `skills/audit/dependencies.mjs` | Create | CLI: trust, run pnpm, retry, write `dependencies.json` |
| `skills/audit/dimensions.mjs` | Modify | `DIMENSIONS` + `dependencies`; `SCRIPT_DIMENSIONS`; `isScriptDim` |
| `skills/audit/census.mjs` | Modify | `scope.dependencies`; use `find-tool.mjs` |
| `skills/audit/{scope,plan-facts,record,reconcile,dispatch}.mjs` | Modify | Script dimension handling |
| `skills/audit/{census-findings,run-schema,state,runjson,evidence-batch}.mjs` | Modify | Third keyed source; `not checked: ` skips |
| `skills/improve/decide.mjs` | Modify | `--reusable` is null for a script dimension |
| `client/src/lib/findings.ts`, `client/src/views/Overview/GradeGrid.tsx` | Modify | `deps:` tile; column head `deps` |
| `skills/audit/SKILL.md`, `skills/improve-round/SKILL.md`, `skills/improve/references/specialists.md`, `README.md`, `docs/subsystems/*.md`, `docs/design/mockups/00-mock-audit.md` | Modify | Procedure and contracts |

---

### Task 1: Lockfile scanner

**Files:** Create `skills/audit/pnpm-lock.mjs`, `skills/audit/test/pnpm-lock.test.mjs`.

**Interfaces — Produces:**
- `parsePnpmLock(text: string) → { version: string, importers: Importer[], deprecated: Map<string, string> }`
  - `Importer = { dir: string, deps: Dep[] }`; `dir` as the lockfile writes it (`.`, `apps/web`).
  - `Dep = { name, pkg, version, dev }`: `name` is the key in `package.json`; `pkg` the registry name (differs only for an npm alias); `version` without peer
    suffix, or `null` when the entry is not a registry version (git, tarball, `file:`, `link:`); `dev` boolean.
  - `deprecated: Map<string, string>`: `<pkg>@<version>` → the message on one line, for each `packages` entry with a `deprecated:` line.
- `class UnsupportedLock extends Error`, `message` is the bare version (`6.0`) or a short cause (`no lockfileVersion`).

A line scanner by indentation, no YAML library. A document with no counted dependency group is ignored whole; the others are merged.

- [ ] **Step 1: Write the failing tests.** Cases:
  - A two-importer lock (`.` and `apps/web`): names, versions and `dev` for `dependencies`, `optionalDependencies` (`dev` false) and `devDependencies`; a
    `peerDependencies`-like unknown group is ignored.
  - Quoted names (`'@scope/a'`) and an unquoted one give the bare name.
  - `version: 18.3.1(react@18.3.1)(zod@3.0.0)` → `18.3.1`.
  - `link:../x`, `file:x.tgz`, `https://codeload.github.com/…`, `git+ssh://…` → `version: null`.
  - Alias: key `foo`, `specifier: npm:bar@^1`, `version: bar@1.2.3` → `{ name: "foo", pkg: "bar", version: "1.2.3" }`; a scoped alias `'@s/bar@1.2.3'` too.
  - `packages` with `deprecated:` on `a@1.0.0` and none on `a@2.0.0` → only `a@1.0.0` in the map, with its message; a quoted and a multi-line (`>-`) message
    come out as plain one-line text.
  - Two YAML documents (`---`): the first has an importer with only `packageManagerDependencies` and a deprecated `packages` entry, the second the project →
    only the second's deps and deprecated entries.
  - `lockfileVersion: '9.0'` and `9.1` accepted; `'6.0'` throws `UnsupportedLock` with message `6.0`; empty text throws `no lockfileVersion`.
  - CRLF line endings give the same result as LF.
  - `importers: {}` → no importers, no throw.
- [ ] **Step 2:** `node --test skills/audit/test/pnpm-lock.test.mjs` → fails, module missing.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command → all pass. Also run the scanner once over this repo's own `pnpm-lock.yaml`: `@testing-library/jest-dom` 6.10.0 is the only
  deprecated direct dependency.
- [ ] **Step 5:** Commit `feat(audit): read direct and deprecated packages from pnpm-lock.yaml`.

### Task 2: Classifier

**Files:** Create `skills/audit/deps-findings.mjs`, `skills/audit/test/deps-findings.test.mjs`.

**Interfaces:**
- Consumes: Task 1's `parsePnpmLock` result.
- Produces: `buildDepsFindings({ audit, outdated, lock, manifests }) → { findings: Entry[], notCovered: string[] }`
  - `audit`, `outdated`: the parsed pnpm outputs. `manifests: Map<string, string>`: importer dir → `package.json` text.
  - `Entry = { key, severity, file, line, claim, evidence }`, the shape `census-findings.mjs` already files. `file` is relative to the audited directory.
- Produces: `isAuditShape(value) → boolean` (an object with an object `advisories`), `isOutdatedShape(value) → boolean` (an object whose values are all objects
  with a string `latest`; `{}` passes; an object with `error` does not).

Rules the tests pin: the spec's *Findings and severity* section, in full. Points it leaves open:
- Behind = the installed version is lower than `latest` by semver precedence. The size of the gap is the first differing part of major, minor, patch; a
  difference in the prerelease alone counts as patch.
- A direct package behind in several workspaces is one row, shown with its lowest installed version.
- Entries are sorted by severity (Critical first), then key; `deps-behind` is last among the Minors.
- The `via` list names direct parents. For a package that is itself direct it includes the package itself, as in the spec's vite example.

- [ ] **Step 1: Write the failing tests.** Fixture values differ per package so a swapped lookup fails. Cases:
  - Severity, one test per cell: critical/high/moderate/low/info × production/dev; severity `"severe"` (unknown) → as high; deprecated direct production →
    Important, dev → Minor.
  - One package, a critical dev row and a high production row → Important (both judge to Important), and a critical dev row with a moderate production row →
    Important, both without `(dev-only)`; a critical production row anywhere → Critical.
  - `optional: true, dev: false` → production.
  - Vulnerable and deprecated → one finding, worst severity, claim ends `; also deprecated`, evidence has the advisory part first.
  - Deprecated installed version, good latest → `@testing-library/jest-dom 6.10.0 is deprecated (dev-only)`, evidence `deps: deprecated: <message>; latest
    8.0.0`, the message cut at 200 characters. `isDeprecated: true` → `request 2.88.2 is deprecated, no supported version`; with no lockfile message the
    evidence says `deprecated: latest 2.88.2 is deprecated`.
  - Deprecated transitive package → no finding; `notCovered` has `dependencies: 2 deprecated transitive packages not filed` for two, `dependencies: 1 deprecated
    transitive package not filed` for one, nothing for zero.
  - Production in `.` and dev in `apps/web` → production.
  - Exact vite texts from the spec: claim `vite 5.4.21 has known vulnerabilities: 1 critical, 1 high, 6 moderate, 1 low (dev-only)`; evidence starts `deps:
    GHSA-p4f5-76q4-ffq7 (critical)`, orders equal severities by advisory id, ends `; patched in >=6.4.6; via @vitejs/plugin-react, vite`, and shows 5 advisories
    then `(+4 more)`. A production package has no `(dev-only)`. Two installed versions → `minimatch 3.1.2, 9.0.5 has known vulnerabilities: …`.
  - `patched_versions` missing or `<0.0.0` → `patched version unknown`.
  - Grouped finding: `19 direct dependencies are behind their latest version (18 major, 1 patch)`, singular `1 direct dependency is behind its latest version (1
    minor)`; evidence lists 10 as `name installed → latest`, then `(+9 more)`; severity Minor; `package.json:1`.
  - A vulnerable package that is also behind is absent from the grouped finding. Nothing behind → no `deps-behind`.
  - Installed `7.0.0-rc.2` with latest `6.4.6` → not behind. Installed `7.0.0-rc.2`, latest `7.0.0` → behind, patch.
  - Rows of `outdated` with `current` present, missing or wrong → byte-identical output.
  - Location: direct in `apps/web/package.json` on the dependency's own line; transitive path `apps__api>fastify>find-my-way` → `apps/api/package.json` at
    `fastify`'s line; path with an unknown importer → `package.json:1`; the same name under `scripts` and `dependencies` picks the dependency's line.
  - Alias `foo` → `bar`: an advisory on `bar` points at the `foo` line; key is `deps:bar`. A second alias `baz` → `qux@1.2.3`, deprecated in the lock, with no
    advisory: one finding, key `deps:qux`, at the `baz` line.
  - Five direct parents → the first 3 by name, then `(+2 more)`. Deprecated at latest too and vulnerable → claim ends `; also deprecated, no supported version`.
    An unknown severity `severe` beside one high → `1 high, 1 severe`.
  - Same input, reordered advisory and package keys → byte-identical output.
  - Everything clean → `{ findings: [], notCovered: [] }`.
  - The two shape guards on `{}`, `[]`, `null`, `{ error: {} }`, and one good value each.
- [ ] **Step 2:** `node --test skills/audit/test/deps-findings.test.mjs` → fails, module missing.
- [ ] **Step 3:** Implement. **Step 4:** same command → all pass.
- [ ] **Step 5:** Commit `feat(audit): classify vulnerable, deprecated and outdated packages`.

### Task 3: The `dependencies.mjs` CLI

**Files:** Create `skills/audit/find-tool.mjs`, `skills/audit/dependencies.mjs`, `skills/audit/test/dependencies.test.mjs`; modify `skills/audit/census.mjs`
(its `findTool` and `isExecutable`), `skills/audit/test/cli.test.mjs` (`SKILL_CLIS` gains `dependencies`), `skills/audit/test/fixture-tools/fake-tool.mjs` (or a
sibling `fake-pnpm.mjs` if the audit/outdated split does not fit it).

**Interfaces:**
- Consumes: `parsePnpmLock`, `UnsupportedLock`, `buildDepsFindings`, `isAuditShape`, `isOutdatedShape`.
- Produces: `findTool(name: string, envVar: string) → { bin, source: "path" | "env" } | null` in `find-tool.mjs`, same behaviour as today's private one.
- Produces: CLI `dependencies.mjs <repo> --state <dir> [--trusted]`; exit 0 or 2. `<state>/dependencies.json` is `{ status: "ran", pnpm, checkedAt, findings,
  notCovered }` or `{ status: "not-checked", reason }`. An existing parseable file is kept and pnpm is not started. It is written to a temp file and renamed.
  The last stdout line is `dependencies: ran, <n> findings` or `dependencies: not checked: <cause>`.
- Test seams: `AUDIT_PNPM_BIN`, `AUDIT_PNPM_TIMEOUT_MS` (default 60000), `AUDIT_PNPM_RETRY_MS` (default 5000).

`dependencies.mjs` must not import `census.mjs`. pnpm is started with `spawn` without a shell, cwd the audited directory. Only the failed command is retried,
not both.

- [ ] **Step 1: Write the failing tests.** Cases:
  - Both commands succeed: exact argument lists `audit --json` and `outdated -r --format json`, cwd the repo, status `ran`, the pnpm version, no file written in
    the repo.
  - They overlap: each fake records its start and end time, and each starts before the other ends.
  - Exit 1 with valid JSON → `ran`. Exit 1 with `Error: ERR_PNPM_OUTDATED_REGISTRY_ERROR` on stderr, twice → `pnpm outdated failed: Error:
    ERR_PNPM_OUTDATED_REGISTRY_ERROR`.
  - `pnpm --version` runs first, alone, in the repo; its failure or timeout, twice, gives `pnpm --version failed: …` / `pnpm --version timed out` and starts
    neither other command.
  - Stderr empty and the error on stdout → the reason takes stdout's first non-empty line.
  - A failed first attempt and a good second one → `ran`; the other command ran once.
  - Timeout twice → `pnpm audit timed out`; in a second case, where only outdated hangs, `pnpm outdated timed out`; the child's recorded pid is gone afterwards.
    A pid the test started itself is still alive.
  - `{"foo":1}` from audit → `unrecognised pnpm 9.9.9 output` (the fake's version), with no retry.
  - One JSON value after a leading `WARN …` line → `ran`.
  - An error line of 400 characters is cut to 300. `https://u5er-x:s3cret-x@host/` in pnpm's error, once on its stderr and once on its stdout → neither `u5er-x`
    nor `s3cret-x` in the file or in what the script itself prints.
  - Lockfile 6.0 → `unsupported pnpm-lock.yaml (6.0)`; missing → `unsupported pnpm-lock.yaml (ENOENT)`; neither starts pnpm.
  - Causes are checked in this order: `untrusted checkout`, `unsupported pnpm-lock.yaml`, `pnpm not installed`, then the commands. All three at once →
    `untrusted checkout`; `--trusted` with a 6.0 lockfile and `AUDIT_PNPM_BIN=""` → `unsupported pnpm-lock.yaml (6.0)`.
  - No `--trusted` → `untrusted checkout`, the fake's record file absent. `AUDIT_PNPM_BIN=""` → `pnpm not installed`. A `node_modules/.bin/pnpm` in the repo is
    never used.
  - A second run over an existing `dependencies.json` → no pnpm start, same bytes.
  - No repo argument, no `--state`, an unknown flag → exit 2, usage on stderr.
  - Called through a symlink it still runs (as `cli.test.mjs` does for its siblings).
- [ ] **Step 2:** `node --test skills/audit/test/dependencies.test.mjs` → fails.
- [ ] **Step 3:** Implement, moving `findTool` first with `census.test.mjs` staying green.
- [ ] **Step 4:** `node --test skills/audit/test/dependencies.test.mjs skills/audit/test/census.test.mjs skills/audit/test/cli.test.mjs
  skills/audit/test/git-hardening.test.mjs skills/audit/test/module-graph.test.mjs` → all pass.
- [ ] **Step 5:** Commit `feat(audit): check dependencies with pnpm audit and pnpm outdated`.

### Task 4: Register the dimension

**Files:** Modify `skills/audit/{dimensions,census,scope,plan-facts,record,reconcile,dispatch,evidence-batch}.mjs`. Tests: the existing `census`, `scope`,
`plan-facts`, `record`, `reconcile`, `dispatch`, `next-plan`, `evidence`, `ledger`, `state`, `runjson`, `launch-record`, `render-report` files under
`skills/audit/test/`; `skills/improve/test/preflight.test.mjs`; `test/server/skill-bridge.test.ts:30`, `test/server/run-busy.test.ts:4`,
`test/server/meta.e2e.test.ts:21`, `test/server/launches.e2e.test.ts:16`, `test/server/rows.e2e.test.ts` (the all-not-applicable repo, `Array(8)`, and the cases
that say a run measured everything).

**Interfaces — Produces:** in `dimensions.mjs`, `SCRIPT_DIMENSIONS = ["dependencies"]` and `isScriptDim(dim) → boolean`; `DIMENSIONS` ends with
`"dependencies"`. A script dimension's `scope.json` entry has `ledger: false`, `shards: null`, empty buckets, `mode: "full"`, `inScope` the sorted manifest
list, and `reason` `quick tier` on the quick tier, `script-filed` on deep. Keeping `quick tier` matters: `record.mjs` and `evidence-batch.mjs` read the run's
tier from it.

- [ ] **Step 1: Write the failing tests.** Cases:
  - Existing tests: adding the name alone breaks 14 of them (run 2026-12-22 on a scratch copy): 3 in `census`, 4 in `scope`, 2 in `runjson`, 1 each in
    `dispatch`, `launch-record`, `render-report` and `state` under `skills/audit/test/`, and `preflightMeasure: a live run on the repo refuses…` in
    `skills/improve/test/preflight.test.mjs`. Lists of names gain `dependencies` last and fixtures gain its scope. An expectation changes only where nine
    dimensions is the reason; any other change is a bug in the implementation. `dispatch.test.mjs:115`'s loop over real templates runs over the dimensions that
    are not script ones.
  - Census: a repo with root `pnpm-lock.yaml` and three `package.json` files → `scope.dependencies.files` those three, sorted; without the lockfile, or with it
    only in a subfolder → `[]`.
  - Scope, both tiers and `--full`: the entry shape above. The other dimensions' entries are deep-equal to the same run without `dependencies`, on a census
    without `scope.dependencies`. Fixture: a delta run where a source file imports a `package.json` that did *not* change and that no other dimension has in
    scope, imports nothing else in scope and has no paired test, and that file's ledger entry names a run with no known baseline. A script dimension's files
    stay out of the edge universe (`allFiles`); with them in, that file turns up as a dependent.
  - `tpl` has a `dependencies` key; the other eight hashes equal the values before this change (pin them from the current `dimensions.md`).
  - Record: stats for the dimension are `readShare` 1, `read` and `inScope` the manifest count (3), `listed` 0, `changedNotRead` 0, `neverCovered` 0,
    `dispatched` and `oldestCoverage` null; no ledger entry is written for it; a run of only `dependencies` leaves `audits/coverage.json` untouched, absent or
    present.
  - `--full` with `dependencies` and one other dimension: `lastFull` is stamped, and `reconcile.mjs` routes an unshown prior as a full run does. A run of only
    `dependencies` is not a full run.
  - `/audit dependencies` alone on quick → `record.mjs` reads tier `quick`.
  - Dispatch: prints `skip dependencies script-filed`, writes no file for it, exits 0, with the dimension in `scope.json` and also when it is only in
    `manifest.json` (not checked). It adds the dimension to `dispatch-facts.json`'s `censusFiled` only when it is in `scope.json`.
  - Plan facts: `census_only` true. Next-plan preview of a deep run with `dependencies` and `docs` → `available`.
  - Evidence: a deep run with the dimension builds a batch that passes the existing evidence schema check.
- [ ] **Step 2:** Run the listed skill files → the new cases fail.
- [ ] **Step 3:** Implement. The header comment of `dimensions.mjs` says that `dimensions.md` covers every dimension but the script ones.
- [ ] **Step 4:** Run every `skills/audit/test/*.test.mjs` and `skills/improve/test/*.test.mjs` in one `node --test` (about 5 minutes, so in the background),
  and `pnpm exec jest test/server` with the env that `package.json` `test:app` sets → all pass. The worktree has no `node_modules` yet: run `pnpm install
  --frozen-lockfile` once first. Client tests carry their own lists and need no change.
- [ ] **Step 5:** Commit `feat(audit): add the script-only dependencies dimension`.

### Task 5: File, merge and keep the score on a failed check

**Files:** Modify `skills/audit/{census-findings,run-schema,state,runjson}.mjs`, `client/src/lib/findings.ts`, `client/src/views/Overview/GradeGrid.tsx`. Tests:
`census-findings`, `run-schema`, `state`, `runjson`, `grade` under `skills/audit/test/`; `test/client/findings.test.ts` (`verdictOf`) and
`test/client/overview.test.tsx`.

**Interfaces:**
- Consumes: `dependencies.json` (Task 3), `isScriptDim` (Task 4).
- Produces: `NOT_CHECKED_PREFIX = "not checked: "` and `isNotChecked(reason) → boolean` in `run-schema.mjs`, which stays a leaf module with no imports.
- Produces: `dimOfKey("deps:x")` and `dimOfKey("deps-behind")` → `dependencies`. `fileFindings` and `mergeFindings` take an optional `deps` input, the parsed
  `dependencies.json` or null; both CLI steps read it from `<state>/dependencies.json` when present.

- [ ] **Step 1: Write the failing tests.** Cases:
  - `file`: entries and `notCovered` of a `ran` file are appended after docs and tests; a `not-checked` file or no file files nothing; dimension not in
    `scope.dims` files nothing.
  - `merge`, for `deps:vite` and for `deps-behind`: new; same key → `still-open` with the prior's id and this run's text and severity; gone → `resolved` with
    the exact text of its kind; dimension not run → `carried-not-run`, reason `dimension not run`; `dependencies.json` missing while the dimension ran →
    `carried-unchanged`, `not re-checked — deps unavailable`; two priors with one key → the second `resolved`, `deps: duplicate of <id>`.
  - Docs and tests findings in the same merge are unchanged by the third source.
  - `isNotChecked`: `not checked: pnpm audit timed out` true; `not requested`, `no pnpm project at the audited root`, `""`, `undefined` false.
  - State: previous score 64, then a run skipping with `not checked: untrusted checkout` → the entry is deep-equal to before; no previous entry → still absent;
    skipping with `no pnpm project at the audited root` → `not-applicable`. `runjson` writes the `not checked: ` reason through unchanged, and the record
    validates.
  - Grade (a pin, passes at once): 1 Important and 4 Minors at `loc` 22,000 → penalty 4.82, score 67, C.
  - `verdictOf`: the three resolved texts → tile `Dependencies`, chip null, tone neutral; `not re-checked — deps unavailable` → the carried tile;
    `census-verified` unchanged.
  - Overview: with `dependencies` in the dimension list its header reads `deps`, its cell title still the full name.
- [ ] **Step 2:** Run the listed files → new cases fail. **Step 3:** Implement. **Step 4:** Run them again, plus `test/server/derive.test.ts` → pass.
- [ ] **Step 5:** Commit `feat(audit): file and merge dependency findings`.

### Task 6: `/improve dependencies`

**Files:** Modify `skills/improve/decide.mjs`, `skills/improve/references/specialists.md`, `skills/improve-round/SKILL.md`. Tests: `decide`, `loop-round`,
`skill-doc`, `preflight`, `request` under `skills/improve/test/`.

**Interfaces — Consumes:** `isScriptDim` from `../audit/dimensions.mjs` (already on the improve import allow-list).

- [ ] **Step 1: Write the tests.** The `--reusable` case and the specialists contract fail first. The rest pin behaviour that Tasks 4 and 5 already give and
  pass at once; if one fails, stop and look. Cases:
  - `decide --reusable --dim dependencies` on a record that is reusable for `docs` → `{"run":null}`, and `docs` still gets the file name.
  - `decide --dim dependencies --target 80` with score 85 and `readShare` 1 → `reached`; score 64 → not.
  - Newest record skipping the dimension with `not checked: …` → `decide` gives its existing failed outcome, not `reached` from the older record. `preflight`
    still accepts a loop on it afterwards.
  - `request` parses `dependencies to 80`, and `measure deep dependencies`.
  - The specialists contract test: `## dependencies` exists with the same four headings as its siblings.
- [ ] **Step 2:** `node --test 'skills/improve/test/*.test.mjs'` → the `--reusable` case and the specialists contract fail, nothing else.
- [ ] **Step 3:** Implement. The specialist section carries every bullet of the spec's *`/improve dependencies`* section. In `improve-round/SKILL.md` the trust
  row names both scripts, and step 1 says how a `not checked: ` skip ends the round: without `round.json`, naming the cause.
- [ ] **Step 4:** Same command → pass. **Step 5:** Commit `feat(improve): raise the dependencies score`.

### Task 7: The audit procedure and the docs

**Files:** Modify `skills/audit/SKILL.md`, `README.md`, `docs/subsystems/run-json.md`, `docs/subsystems/improve-json.md` and `docs/subsystems/coverage-json.md`
only where they list dimensions or reasons, `docs/design/mockups/00-mock-audit.md`. Tests: `skill-doc`, `contract-docs` under `skills/audit/test/` and
`skills/improve/test/`.

- [ ] **Step 1:** Add failing contract tests in the style of the existing ones: SKILL.md names `dependencies.mjs`, `--trusted` beside it, `script-filed`, both
  stop messages, the failed trace end on that stop, that the script runs only when the dimension was picked, and nine dimension names in every list of them
  (today at lines 31, 96 and 758); `run-json.md` names `deps:<package>`, `deps-behind`, the three resolved texts and `not checked: `.
- [ ] **Step 2:** Edit SKILL.md. It must say:
  - §Invocation and §0: nine names, `dependencies` last; `dependencies.json` in the state listing; a manifest dimension that is script-filed owns no `### <dim>`
    block, so a resume never waits for one.
  - §1: `dependencies.mjs` follows the same trust rule as the census. §2 table row: applicable when `scope.dependencies.files` is non-empty; when not, reason
    `no pnpm project at the audited root`, and naming it does not override.
  - §2, after `manifest.json` and before `scope.mjs`, only when `dependencies` was picked: the command, a Bash `timeout` of 300000 (the worst case is about 250
    s: the version call and then the other two, each with a retry), and what to do on `not checked`: leave it out of `--dims`, put `not checked: <cause>` in
    `skippedDims` and `dependencies not checked: <cause>` in *Not covered*. When nothing is left for `--dims`, stop: an empty `--dims` would mean every
    dimension. Stopping ends the trace as failed with the stop message as its reason (the existing rule for a halted run, so a Measure of only this dimension
    ends `failed` and says why), prints that message, writes no scope, report or record, and releases `$STATE`. The same holds, with the other message, when the
    dimension was the only one named and does not apply.
  - §3: `census-findings.mjs file` runs when `docs`, `tests` or `dependencies` runs; no auditor. §4 and §6: its keyed findings merge like the other two sources.
- [ ] **Step 3:** Edit README (nine dimensions, pnpm only, package names and versions go to the repo's configured registry, the plugin and the board are updated
  together), the subsystem docs, and three `00-mock-audit.md` rows tagged `deps`, with the tag's legend entry (that file links specs by practice, the one
  exception to the citation rule): State shows a ninth card, same component; Overview has a ninth column headed `deps`; the finding dialog has a verdict tile
  `Dependencies`, neutral, no chip. `improve-round/SKILL.md` and the header of `dimensions.mjs` were done in Tasks 6 and 4.
- [ ] **Step 4:** Run the four contract test files → pass. Grep the repo for `eight` and for the eight-name list: the only hits left are `dimensions.md` and the
  census's "eight sections".
- [ ] **Step 5:** Commit `docs(audit): describe the dependencies dimension`.

### Task 8: Verify for real

No feature code. Fix what this finds in the task that owns it, with a test.

- [ ] **Step 1:** Outside any repo's `audits/`, with a temp state directory and real pnpm: `dependencies.mjs --trusted` on audit-manager and on ixray. Expected,
  give or take new advisories: audit-manager has a critical dev vite as Important, `@testing-library/jest-dom` deprecated as Minor, about 19 grouped; ixray has
  production findings under `apps/api`. Check every `file:line` by opening it.
- [ ] **Step 2:** Same with `npm_config_registry=http://127.0.0.1:9`: status `not-checked`, a `pnpm … failed:` reason, under 3 minutes in all.
- [ ] **Step 3:** `/audit dependencies` end to end on a scratch clone of audit-manager with its own `AM_HOME`: report, `run.json` that validates, score near 63,
  `coverage.json` unchanged. Then once more with the bad registry: no record written.
- [ ] **Step 4:** `/ui-verify` on the board with that scratch `AM_HOME`: the State card, the run page tile `Dependencies`, Trends, the Run dialog option, and a
  repo with no `dependencies` measurement.
- [ ] **Step 5:** Write what was seen, and what was not checked, for the final report.
