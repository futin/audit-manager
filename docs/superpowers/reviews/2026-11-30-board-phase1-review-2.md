## Verdict: APPROVE WITH FIXES

Narrow re-check of `docs/superpowers/plans/2026-11-30-board-phase1.md` after commit 3c09ba9 ("docs: address plan review 1"). Scope: the lines that
diff changed, plus what they must stay consistent with. No Critical findings. Two Important findings, both about the changed lines leaving the
implementer to guess; the rest is Minor.

## Critical

None.

## Important

### I1. CSS imports have no home under Jest, and the new "import ui-kit's stylesheet" does not say where

- Plan lines 541-542 (changed): `SideRail` footer uses ui-kit `VersionChip` and says "import ui-kit's stylesheet", without naming the file that
  imports it.
- Plan lines 214-217: `jest.config.ts` is "guide-manager's" plus `cjs`/`mjs` in `moduleFileExtensions`. guide-manager's config
  (`guide-manager/jest.config.ts:3-16`) has no `moduleNameMapper` and no transform for `.css`.
- guide-manager gets away with that because its only CSS imports sit in the entry file, which no test loads:
  `guide-manager/client/src/main.tsx` imports `ui-kit/styles.css` and then `./styles.css`; `SideRail.tsx` imports only `VersionChip` from `ui-kit`.
- If the implementer puts `import 'ui-kit/styles.css'` in `SideRail.tsx`, `test/client/app-shell.test.tsx` (plan line 561) fails with a syntax
  error on the CSS file. The same root cause sits in lines the diff did not touch but that depend on this config: Task 8 says the DatePicker imports
  "React and its own CSS only" (line 594), and Tasks 9-12 each create a per-view `.css` file (lines 625, 667, 738, 785).
- Fix: state in Task 7 that `ui-kit/styles.css` is imported in `client/src/main.tsx`, before `./styles.css` (as guide-manager's entry does). In
  Task 2's `jest.config.ts` bullet add a `.css` stub (`moduleNameMapper` for `\.css$`), or state that component CSS is pulled in only through
  `styles.css`/`main.tsx` and never imported by a component file.

### I2. "Absent optional fields" is incomplete against `validateRun`, the fixture is ambiguous, and the server side has no test

- Plan lines 311-312 (changed) list what a valid record may lack: `tier`, `overall`, `census`, `cost`, `buckets`, `summary`, `fix`, `commit` null.
  `validateRun` (`skills/audit/runjson.mjs:27-47`) checks only `schema`, `runId`, `date`, `dims.run`, `dims.skipped`, `dimensions` (an object),
  and per finding `id`, `status`, `severity`, `dimensions`, `reason`. So a valid record may also lack `mode`, `unparsed`, `notCovered`, an entry
  in `dimensions` for a dimension in `dims.run`, and a finding's `firstSeen`, `file`, `line`, `claim`, `cited`.
- Plan lines 430-432 (changed) define behaviour for a missing `tier` and a missing `overall` only. `modeOf` (line 385-388: "`mode` has no keys")
  does not say what a missing `mode` gives, and `Mode.tier` is typed `string` (line 386) while `tier` may be absent. No case in `derive.test.ts`,
  `reader.test.ts`, `trends.test.ts` or `rows.e2e.test.ts` uses such a record, so the server path (`GET /rows`, `/runs`, `/trends`) is unpinned: one
  stripped record can turn the whole Overview into a 500.
- Plan lines 711-712 (changed): the client test fixture is "only the fields `validateRun` checks" and then lists `commit` null and seven absent
  fields. The two descriptions differ (`validateRun` does not check `commit`; `mode`, `unparsed`, `notCovered` are absent too under the first
  reading). `RunDetail.mode` and `open` are server-derived, so the mocked payload hides the gap. Line 692 says "`tier`/`overall` per Task 5", but
  Task 5 covers only `tierMode`: the Run header segment `<date> · <tier> · <commit>` and the Trends column head `<date> · <tier>` have no stated
  form when `tier` is missing.
- Fix: in Task 4 make the list match `validateRun` (add `mode` → `{}`, `unparsed` → `[]`, `notCovered` → `[]`, missing `dimensions[d]` → grade
  null). In Task 5 add a `derive.test.ts` case on a stripped record (`modeOf` → `label: null`, `tierMode` → `–`, `openCounts` works) and in Task 6
  a `rows.e2e` case (row summary `overall { grade: null, bump: false }`, 200 on `/rows`, `/runs`, `/trends`). In Task 10 spell the fixture out
  field by field and say the header omits the tier segment when `tier` is missing.

## Minor

- Lines 29-30 vs 45-46: the Global Constraint still says URLs carry "a finding id ... each matched against data the server read itself", while the
  rewritten Review Focus 1 says no API route takes a finding id. Reword the constraint (the finding id lives in the client hash only).
- Lines 62-68 (File map): `server/src/skill/import-esm.cjs` (new in Task 2, line 183) is missing, and `CLAUDE.md` is listed under Task 3 only
  although Task 2 now edits it (lines 185-186).
- Line 206: the cited range is `ts-compiler.js:139-146`; the function `fixupCompilerOptionsForModuleKind` starts at line 138 and the CommonJS
  branch ends at 147 in the installed copy (`guide-manager/node_modules/ts-jest/dist/legacy/compiler/ts-compiler.js:138-147`). The claim itself
  holds.
- Lines 230-231: "copy guide-manager's approach" — guide-manager's `test/vite-proxy.test.ts` imports the config once, statically, and has no
  env-varied case. The four env cases here need the config re-imported per case (`jest.isolateModules` after setting `process.env`). Say so.
- Lines 220 and 231: the proxy default stays `http://localhost:4323` while the API now binds `127.0.0.1` only (line 221). It works on Node >= 20
  (address-family fallback), but `127.0.0.1` as the default would not depend on it.
- Lines 261-262 vs 274-275: the main guard is described as `fs.realpathSync(process.argv[1]) === ...` with a `resolve()` fallback. Under the new
  subprocess check (`node --input-type=module -e "await import(...)"`) `process.argv[1]` is undefined, so both calls throw and the import exits
  non-zero. The guard needs the `process.argv[1] &&` test first, as `skills/audit/runjson.mjs:188` has it. The test will catch it; the Interfaces
  text should say it.
- Line 278: "`HOST: 0.0.0.0` and `WEB_HOST: 0.0.0.0` appear only inside the compose services" does not say what is asserted. Suggested wording:
  the `server` service sets `HOST: 0.0.0.0`, the `client` service sets `WEB_HOST: 0.0.0.0`, and neither string appears in `.env.example` or in
  `package.json` scripts.
- Lines 643-651: the Overview fixture is "four rows", but the same test list needs a `folder-not-found` row, two `no-run-record` rows (K = 2 and
  K = 0), a quick-tier row, a scoped row and a stale row. Say that the subtitle and KPI cases use the four-row fixture and the other cases their
  own rows; otherwise the subtitle count `4` cannot hold.
- Lines 743 and 756-757: Task 11 now shows the Overview row text for a `no-run-record` row, but its Consumes list has no `RowSummary` (it needs
  `state`, `mdOnly`, `path`), and no task produces a named helper for that text. Three views (Tasks 9, 10, 11) must print the same copy; name one
  function in `client/src/lib/rows.ts` (Task 9) and consume it in Tasks 10 and 11.
- Lines 185-186: the CLAUDE.md edit is in Task 2's Files list but in none of its steps; Step 3 ("Create the scaffold files") is the natural place
  to name it.

## Checked and found correct (changed lines)

- Lines 142-143: an `AM_HOME` under a regular file fails the read with ENOTDIR, which line 101 maps to "unreadable"; a `0o500` directory reaches
  the save path. Consistent with the Interfaces.
- Lines 150-151: `record.mjs" <repo> --state "$STATE"` occurs twice in SKILL.md §6 (`skills/audit/SKILL.md:692` with `--dry-run`, `:703` the
  ledger), so "the last occurrence" is the right anchor.
- Lines 205-206: guide-manager's tsconfig is `module: commonjs`, `moduleResolution: node` (`guide-manager/tsconfig.json:3,6`); ui-kit is
  `"type": "module"` with ESM-typed exports (`guide-manager/node_modules/ui-kit/package.json:6,26-31`).
- Lines 212-213: guide-manager's `findRepoRoot` walks up from `__dirname` to marker files (`guide-manager/server/src/render/assets.controller.ts:18-31`).
- Lines 218-221: `bin/tailnet.js` serves `http://127.0.0.1:<port>` (`guide-manager/bin/tailnet.js:104`), so a loopback-only Vite bind still works
  with `pnpm run tailnet`; guide-manager's `main.ts` calls `app.listen(PORT)` with no host (`guide-manager/server/src/main.ts:13`), so the stated
  difference is real.
- Line 81: guide-manager's `test/` is flat, and `test/listen-loopback.ts` exists.
- Line 422: `requested` is the documented full-run reason (`docs/run-json.md:21`).
- Lines 535 and 537: backlog-manager clamps `fontScale` to 80-130 (`backlog-manager/client/src/lib/settings.ts:243,408`) and stamps `data-width`
  (`backlog-manager/client/src/hooks/useSettings.tsx:58`).
- Lines 541-542: `VersionChip` takes `label`, `dot`, `onClick` (`guide-manager/node_modules/ui-kit/dist/esm/releases/VersionChip.d.ts:1-9`);
  `ui-kit/styles.css` is an export (`ui-kit/package.json:37`).
- Lines 555-556: EU clocks change on 29 Mar 2026 and 25 Oct 2026, so both ranges cross a change; the March case is the one that fails a
  floor-of-local-midnights implementation.
- Lines 287-288: README has the Install block and the "No dependencies" Develop line the plan edits (`README.md:11-14,31`).
- Lines 185-186: CLAUDE.md's first two bullets are the ones spec §9 replaces (`CLAUDE.md:3-4`); doing it in Task 2 keeps the commit that adds
  `dependencies` consistent with the rule.
- Review Focus 1 (lines 45-46) still has its test in Task 6 (lines 496-498); Review Focus 5 now has a discriminating value (saved 30, default 14,
  line 804-805).

## Rulings

| id | outcome | evidence |
|---|---|---|
| 2-I1 | FIX | `guide-manager/jest.config.ts:3-16` has no CSS mapping; Task 2 adds a `\.css$` → `test/style-stub.cjs` mapper; ui-kit's stylesheet is imported once in `client/src/main.tsx`. |
| 2-I2 | FIX | `skills/audit/runjson.mjs:27-47` checks neither `mode`, `unparsed`, `notCovered`, `dimensions[d]` nor `firstSeen`; Task 5 lists a default for each, Task 4 defines `strippedRun()` field by field, and `derive`/`reader`, `rows.e2e` and `run-view` each test it; a missing `tier` drops the header segment. |

Minor findings stay as written; none fixed in this round.
