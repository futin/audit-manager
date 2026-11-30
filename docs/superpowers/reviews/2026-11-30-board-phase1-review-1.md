## Verdict: REVISE

Review 1 of `docs/superpowers/plans/2026-11-30-board-phase1.md` (commit 4067685) against `docs/superpowers/specs/2026-11-30-board-phase1-design.md`,
the mock audit, the repo's `CLAUDE.md`, and the sibling repos guide-manager and backlog-manager. "plan:N" is a line of the plan; "spec:N" a line of the
spec.

## What this proposes

Thirteen tasks that build a local, read-only audit board. Task 1 adds a zero-dependency `skills/audit/register.mjs` and a sixth `/audit` step that
writes the audited folder into `~/.audit-manager/registry.json`. Tasks 2–6 scaffold a NestJS API that loads the skill's own ESM (`validateRun`,
`DIMENSIONS`, the registry functions) through a dynamic-import bridge, reads each registered folder's `audits/*.json` live, and serves rows, runs, the
markdown report, trends, board settings and registry removal under `/api`. Tasks 7–12 build the React/Vite client: shell and rail, a generic date
picker, and the Overview, Run, Trends and Settings views; Task 3 adds Docker, the `bin/` CLIs and docs, and Task 13 is a live run with `/ui-verify`.

## How the existing system works, per this document

The repo today is only the `/audit` plugin: `.mjs` scripts in `skills/audit/` tested with `node --test`, a root `package.json` with
`"type": "module"` and no dependencies, and a `CLAUDE.md` that forbids adding any. `/audit` writes a markdown report, a `run.json` record
(`audits/<date>[-N]-audit.json`, schema 1, checked by `validateRun` in `runjson.mjs`) and `audits/coverage.json` into the audited repo; SKILL.md §6
lists five commands ending with the ledger, and §0 re-runs the last one when a finished run is resumed. `DIMENSIONS` in `census.mjs:1408` fixes the
dimension order, and run.json's `date` is the UTC date while the filename carries the local one. guide-manager supplies the app layout, scripts,
Docker setup and bin scripts to copy; backlog-manager supplies the theme, the Display settings module and the font.

All plan sections could be paraphrased.

## Method and limits

Every Modify path, cited line and copied-from file was read in the repo or the sibling repos. Nothing was built or run: findings C1, C2 and I3 rest on
reading the toolchain's source and configuration, not on a failing run, and each says so. Process note: the first few lookups used plain shell reads
(`cat`, `ls`, `sed`, one `node -e` that printed the fixture) instead of `git show` and the Read tool; they were read-only and nothing was modified.

## Critical

**C1. plan:203-205 — the skill bridge cannot pass its own smoke test under the Jest setup the plan prescribes, so the plan halts at Task 2.**
The plan keeps `import()` alive by setting `module: node16` in `tsconfig.json` (plan:200-202) and copies guide-manager's Jest config (`preset:
'ts-jest'`, no ESM mode; `guide-manager/jest.config.ts:3-13`). ts-jest ignores the tsconfig's `module` on that path: with ESM mode off it forces
`module: CommonJS` for every file it compiles (`guide-manager/node_modules/ts-jest/dist/legacy/compiler/ts-compiler.js:139-146`, version 29.4.12, the
one guide-manager pins). Under CommonJS, TypeScript rewrites `await import(href)` into a `require()` call, which cannot load the skill's `.mjs` files
or a `file://` URL. `--experimental-vm-modules` (plan:204) does not help, because the `import()` is gone before Jest runs the code. The plan's own
stop rule ("If the smoke test below cannot pass under Jest 29, stop and report it", plan:205) then fires in Task 2 and every later task depends on
`SKILL`. guide-manager documents the same wall: its bin scripts are tested as subprocesses "because bin/ is ESM while the rest of the repo is
CommonJS" (`guide-manager/test/tailnet-script.test.ts:15-16`). Not run here; read from the source.
→ Decide the mechanism before Task 2 and prove it with a spike. One that fits the rest of the plan: keep the `import()` in a small file ts-jest does
not transform (a `.cjs`/`.js` helper exporting `(href) => import(href)`, shipped into `dist/` by Nest's `assets` or `allowJs`), and state how Jest
resolves the `.mjs` (guide-manager's `moduleFileExtensions` has no `mjs`, `jest.config.ts:12`). With that, `tsconfig.json` can stay guide-manager's
`commonjs`/`node`, which also removes C2.

**C2. plan:200 (with plan:193-194, 197-198) — `moduleResolution: node16` makes `tsc --noEmit` reject the `ui-kit` import the plan keeps.**
`typecheck` is `tsc --noEmit` over one tsconfig that includes `client/` (guide-manager's `tsconfig.json` `include`), and the plan removes
`"type": "module"` from the root `package.json` (plan:190), so client files are CommonJS-format to TypeScript — the plan says so itself (plan:201-202).
`ui-kit` declares `"type": "module"` and its `exports["."]` lists `types: ./dist/esm/index.d.ts` first
(`guide-manager/node_modules/ui-kit/package.json:6, 26-31`); `dist/esm/` has no `package.json` of its own, so those declarations are ESM. Under
`node16`, a CommonJS-format file importing an ESM-format module is error TS1479, and `skipLibCheck` does not cover it (the error is in the importing
file). `SideRail` imports `VersionChip` in Task 7 (plan:517-518), whose Step 4 runs `pnpm run typecheck` (plan:543) and expects PASS. guide-manager
does not hit this because it resolves with `moduleResolution: node`. Not run here; read from the two package manifests and TypeScript's node16 rules.
→ Keep guide-manager's `commonjs`/`node` tsconfig (possible once C1 no longer relies on `node16`), or give the server and the client separate
tsconfigs and say which one `typecheck` and `nest build` use.

## Important

**I1. plan:139-141 — the "unwritable home" test contradicts `readRegistry` as specified.** With `AM_HOME=<tmp>/file/home` where `<tmp>/file` is a
regular file, reading `registry.json` fails with ENOTDIR, not ENOENT. plan:99 sends every read error other than ENOENT to `{ unreadable: err.message }`,
so the CLI prints `registry.json could not be read — … — left unchanged`, never the `could not save registry.json — ` line the test asserts.
→ Make the home unwritable another way (an existing directory with mode `0o500`, skipped as root, as plan:324 does), or say that ENOTDIR reads as a
missing file.

**I2. plan:44-45 — Review Focus 1 names a case that has no route and no test.** "a finding id with `/`: each is a 404 with the spec's message … Test
in Task 6". No API route takes a finding id (plan:429-445); it exists only in the client hash (plan:504-506), Task 6's test covers row id and `runId`
only (plan:475-477), and Task 10 makes an unknown `findingId` fall back to the initial tab, not a 404 (plan:662). plan:29-30 repeats the claim that
URLs carry a finding id the server matches.
→ Drop the finding-id clause from Review Focus 1 and plan:29-30, or add the client case (a hash whose finding segment holds an encoded `/` selects
nothing and falls back) to `route.test.ts` and `run-view.test.tsx`.

**I3. plan:406 and plan:531-532 — setting `process.env.TZ` at the top of a Jest test file does not change the time zone.** Jest gives each test file
a copy of `process.env`; an assignment there does not reach Node's real environment, so `Date` keeps the machine's zone. The DST cases (Review Focus 4)
and `todayLocal(new Date(2026, 10, 30, 0, 30))` (plan:527) then discriminate only when the machine happens to sit in a matching zone, and not at all
in the UTC container. Not run here; this is Jest's documented sandbox behaviour as I know it.
→ Set the zone where it takes effect: `TZ=Europe/Berlin` in the `test:app` script or at the top of `jest.config.ts`/a `globalSetup`. Also note that
the October pair alone (plan:531) passes a local-midnight implementation that floors or rounds; the March pair (plan:407) is the one that fails it, so
Task 7's copy should carry it too.

**I4. plan:260 — "importing the module does not run `main`" cannot be written as a Jest import.** `bin/tailnet.js` is ESM (`bin/package.json`,
plan:191); a ts-jest CommonJS test cannot import it for the reason in C1, which is why guide-manager's suite spawns the CLI instead
(`guide-manager/test/tailnet-script.test.ts:15-16`).
→ State the case as a subprocess: `node -e "import('<abs>/bin/tailnet.js')"` exits 0 and prints nothing.

**I5. plan:313 — Task 4's `test/fixtures.ts` uses a type Task 5 produces.** `baseRun(): Run` is created in Task 4; `Run` is added to
`shared/types.ts` in Task 5 Step 3 (plan:410). ts-jest type-checks, so Task 4's suites fail on the unknown type.
→ Add `Run` (and `Finding`) to `shared/types.ts` in Task 4, or move `baseRun`/`runAt`/`makeRepo` to Task 5.

**I6. plan:177, 192-194 against plan:266 — Task 2 adds `dependencies` while `CLAUDE.md:3` still says "Never add a `dependencies` entry to
`package.json`".** The narrowing the spec orders (spec:57-59, 294-301) lands only in Task 3 Step 4, so Task 2's commit breaks a hard rule of the repo
it is committed to, and `CLAUDE.md:4` still names `npm test` after Task 2 changed it to pnpm.
→ Move the `CLAUDE.md` first-two-bullets replacement into Task 2, in the same commit as the `package.json` change.

**I7. plan:245 and plan:262 — `.env.example` documents `AM_HOME`, but compose never uses it.** The server service gets `HOME` and `AM_PROJECTS_ROOT`
only, and the mount is the fixed `${HOME}/.audit-manager` (plan:240-243). A user who sets `AM_HOME` in `.env` changes nothing in the container, and
host-side `register.mjs` reads its process environment, not `.env`. `test/compose.test.ts` pins the misleading key.
→ Either wire it (`${AM_HOME:-${HOME}/.audit-manager}` mounted on the same path and passed as `AM_HOME`) or drop it from `.env.example` and the test.

**I8. plan:717-736 — Trends has no behaviour or test for `no-run-record` and `folder-not-found` rows.** spec:210-211 says Run **and Trends** show the
Overview row text or "folder not found — <path>" in place of the page. Task 10 states and tests this for Run (plan:672-673, 692); Task 11 does not,
and for such a row the API returns `columns: []` (plan:443-444), which Task 11's test pins to "No runs in this range." (plan:736) — the wrong text.
→ Add the two states to Task 11's behaviour list and to `trends-view.test.tsx`.

**I9. plan:411 — records may lack `tier`, `overall`, `census`, `cost`, `buckets`, `summary`, but no task says what is drawn then.** `validateRun`
checks none of them (`skills/audit/runjson.mjs:27-47`). `Mode.tier` is typed `string` (plan:367) and `tierMode` builds `` `${tier} · ${label}` ``
(plan:370); the header prints tier and short commit (plan:681; `commit` may be null per `docs/run-json.md`); the facts print LOC and agents
(plan:666-667); the cards print buckets (plan:669-670). Only `overall.grade` null and `readShare` null have a stated fallback. An implementer must
guess, and the natural code throws on `run.census.loc`.
→ State one fallback per absent field (for example `–`, or the fact/line omitted) and add one test with a record stripped to the checked fields.

**I10. Fixtures that do not discriminate (checklist item 6).** Each of these passes for the wrong implementation:
- plan:681 — "run day from `runDay`, not `date`", but the base fixture's `date` is `2026-11-29`
  (`skills/audit/test/fixture-report/run.json`) and the expected header is `29 Nov`. → Use `runDay: '2026-11-30'` and expect `30 Nov`.
- plan:766-768 — Review Focus 5: the select snaps back to `14 days`, which is both the default and the saved value. → Load saved `staleDays: 30`,
  choose 60, fail, expect `30 days`.
- plan:319-320 — Review Focus 3 says the first duplicate wins; "duplicate path → one entry" does not say which. → Give the two entries different
  `scope`/`name` and assert the first one's.
- plan:218 — `PORT=4323` equals the default, so a config that ignores `PORT` passes. → Use another port, e.g. 4999.
- plan:466-467 — two rows, "each with one record": nothing asserted differs between them, so a reader that serves one folder for both passes.
  → Give the records different overall grades and assert each row's.
- plan:621 — `across 2 repos` equals the `2 with a run record` count. → Make the two numbers differ.

**I11. plan:208, plan:210 and plan:789 — host-side runs bind every interface, against a spec anti-goal.** spec:37: "The board is reachable off this
machine other than through the user's own `pnpm run tailnet`" is failure even if it works. The plan copies `host: true` for Vite and guide-manager's
`main.ts` shape, which calls `app.listen(PORT)` with no host (`guide-manager/server/src/main.ts:13`); compose's loopback publish covers only the
container case. Task 2 Step 4 (`pnpm run start`, plan:223-224) and Task 13 Step 2 (`pnpm run dev` + `dev:web`, plan:789) run on the host, where an
unauthenticated API with `DELETE /registry/:id` then listens on the LAN.
→ Bind `127.0.0.1` by default in `main.ts` and `vite.config.ts`, with an env override that compose sets to the wildcard for the two containers; add
the default to `vite-proxy.test.ts`.

## Minor

- plan:80 — "guide-manager's layout" for `test/server/`, `test/client/`, `test/bin/`: guide-manager's `test/` is flat. Say it is this repo's choice.
- plan:185 — `REPO_ROOT` "from `__dirname`": the depth differs between `server/src/skill` and `dist/server/src/skill`. guide-manager walks up to a
  marker file for this reason (`guide-manager/server/src/render/assets.controller.ts:19-31`); name that.
- plan:403 — reason `full (requested)`: the skill writes `requested` (`skills/audit/scope.mjs:220`, `docs/run-json.md` `mode` row).
- plan:514 — "the content-width class": backlog-manager sets `data-width` on the root (`backlog-manager/client/src/hooks/useSettings.tsx:58`), and its
  copied CSS keys on that attribute.
- plan:510-513 — backlog-manager clamps `fontScale` to 80–130 (`client/src/lib/settings.ts:243, 408`); the plan's "not in `FONT_SCALES` → 100" is a
  deliberate difference worth one word, since the task says "backlog-manager's display subset".
- plan:517-518 — `VersionChip` requires `label`, `dot` and `onClick` (`ui-kit/dist/esm/releases/VersionChip.d.ts:1-9`) and ui-kit's stylesheet; the
  plan gives only the version. Say what `dot` and `onClick` are with no releases feature.
- plan:492 — `client/src/main.tsx` is listed under Create in Task 7 but exists since Task 2. plan:71 names `components/Shell/*`, which no task creates.
  `hooks/useApi.ts` and `lib/format.ts` (plan:493-494) are created with no stated interface.
- plan:149-153 — the skill-doc cases assert literal phrases in prose that wraps at 160 columns; a wrap inside `step 6's fifth and sixth` or the
  registry phrase fails the test. Also `record.mjs" <repo> --state "$STATE"` matches the dry-run command in §6 item 2 as well as the ledger in item 5;
  say "the last occurrence".
- plan:358 — ` (+K more)` has no test. plan:664 — "a picked day opens the newest run of that day" has no test. Picker `min`/`max` and ↑/↓ have none.
  plan:614-617 never exercises the open-Important or name tie-breaks.
- plan:665 — "` · one-letter bump applied` sub-line" against the test's `one-letter bump applied` (plan:682) and the mock (`Run.dc.html:102`).
- plan:97-99 — which cause wins for `{"schema":2}` with no `repos` is not stated.
- plan:786-788 — "and one missing folder": `register.mjs` refuses a path that does not exist (plan:111), so say "register, then delete the folder".
- plan:251 — the volume name `audit-manager_…` assumes the checkout directory is `audit-manager`; this worktree is `audit-manager-board-spec`.
- plan:269-271 — README gains a Board section, but its existing Install block (no `--sparse`) and Develop line ("`npm test` … No dependencies") stay
  and become wrong.
- plan:252-253 — spec:303 says "git source with sparse paths" while spec:61 says `marketplace.json` keeps `"source": "./"`; the plan follows spec:61
  and says so. Fine; the spec line is the one to fix.
- plan:39 — the commit trailer hard-codes a model name; the executing model may differ.

## Checklist summary

1. Coverage — every spec §10 case maps to a task. Gaps: Trends states for non-`ok` rows (I8); rendering of absent optional fields (I9).
2. Values — copy strings and messages match the spec. Exceptions: I1 (test expects the wrong warning), plan:403 and plan:665 (Minor).
3. Reality — cited paths and lines exist (`SKILL.md:96-97, 678-679, 703`, `skill-doc.test.mjs:21-29`, `census.mjs:1408`, `docs/run-json.md:4, 18`,
   `Run.dc.html:103`); Create paths do not exist yet. False statements: plan:80, plan:514, plan:44 (I2).
4. Interfaces — consistent apart from I5.
5. Order — I5, I6; and C1 blocks Tasks 4–13.
6. Tests — I3, I4, I10; Review Focus 1 partly untested (I2).
7. Conventions — "behaviour, not literal code" is followed; no line exceeds 160 columns.

## Rulings

| id | outcome | evidence |
|---|---|---|
| 1-C1 | FIX | ts-jest forces CommonJS (`ts-jest/dist/legacy/compiler/ts-compiler.js:139-146`); bridge's one `import()` moves to `server/src/skill/import-esm.cjs`, loaded by absolute `require`; smoke test is the spike gate. |
| 1-C2 | FIX | ui-kit is `"type":"module"`, ESM types first → TS1479 under `node16`; tsconfig stays guide-manager's `commonjs`/`node`. |
| 1-I1 | FIX | Path under a regular file fails the read (ENOTDIR); test now uses a `0o500` home, root skipped. |
| 1-I2 | FIX | No API route takes a finding id; clause dropped from Review Focus 1. |
| 1-I3 | FIX | Jest sandboxes `process.env`; `TZ=Europe/Berlin` set in `test:app`, zone asserted; March pair and late-evening `todayLocal` added. |
| 1-I4 | FIX | `bin/` is ESM; import check becomes a `node --input-type=module` subprocess. |
| 1-I5 | FIX | `Run`/`Finding` now produced in Task 4, where `test/fixtures.ts` first uses them. |
| 1-I6 | FIX | CLAUDE.md two-bullet replacement moved into Task 2's commit (first `dependencies`). |
| 1-I7 | FIX | Wired: compose mounts `${AM_HOME:-${HOME}/.audit-manager}` at the same path and passes `AM_HOME`; compose test pins it. |
| 1-I8 | FIX | Task 11 states and tests `no-run-record` / `folder-not-found` before the empty-range text. |
| 1-I9 | FIX | One fallback per absent optional field (Task 5 tier/overall, Task 10 commit/census/cost/buckets/summary) plus a stripped-record test. |
| 1-I10 | FIX | Fixtures discriminate: runDay 30 Nov vs date 29 Nov; saved 30 → 60 fails → 30; duplicate keeps first scope/name; `PORT=4999`; rows B vs D; 4 rows / 3 with record / across 2. |
| 1-I11 | FIX | spec anti-goal (spec:37); `main.ts` and `vite.config.ts` bind `127.0.0.1` unless `HOST`/`WEB_HOST`; compose sets both to `0.0.0.0`; vite test asserts default. |
| 1-M plan:80 | FIX | "this repo's choice". |
| 1-M plan:185 | FIX | `REPO_ROOT` walks up to `pnpm-workspace.yaml` (in C1's edit). |
| 1-M plan:403 | FIX | reason `requested` (`skills/audit/scope.mjs:220`). |
| 1-M plan:514 | FIX | `data-width` attribute. |
| 1-M plan:510-513 | FIX | `fontScale` difference from BM's 80–130 clamp named. |
| 1-M plan:517-518 | FIX | `VersionChip` `label`/`dot`/`onClick` and ui-kit stylesheet stated. |
| 1-M plan:492 | FIX | `main.tsx` is Modify in Task 7; `components/Shell/*`, `useApi.ts`, `format.ts` dropped from the file lists. |
| 1-M plan:149-153 | FIX | skill-doc matching collapses whitespace and uses the last ledger occurrence. |
| 1-M plan:665 | FIX | Copy `one-letter bump applied`, matching the test and `Run.dc.html:102`. |
| 1-M plan:97-99 | FIX | Check order object → schema → `repos`; schema cause wins. |
| 1-M plan:786-788 | FIX | Task 13 registers, then deletes the folder. |
| 1-M plan:251 | FIX | compose `name: audit-manager` fixes the volume prefix. |
| 1-M plan:269-271 | FIX | README Install and Develop lines updated too. |
| 1-M plan:358, 664, 614-617 | DECLINE | Extra coverage for `(+K more)`, same-day pick, picker min/max/arrows and sort tie-breaks; behaviour is stated, tests left to the implementer. |
| 1-M plan:252-253 | DECLINE | Plan follows spec:61; the stale spec:303 line is a spec nit, not a plan defect. |
| 1-M plan:39 | DECLINE | Trailer comes from the session's attribution rule; the executor updates it if its model differs. |
