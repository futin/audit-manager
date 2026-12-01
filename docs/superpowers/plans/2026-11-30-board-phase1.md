# Audit board phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local, read-only board (NestJS API + React/Vite client) that shows every repo `/audit` registered: Overview, one run, trends across runs,
and Settings, plus the `register.mjs` step that puts a repo on it.

**Architecture:** `/audit` upserts its folder into `~/.audit-manager/registry.json` through a zero-dep `skills/audit/register.mjs`. The Nest server reads
the registry and each entry's `audits/*.json` run records live on every request, validating with the skill's own `validateRun`, and serves derived rows,
runs and trends under `/api`. The client draws the four mocked views with backlog-manager's theme and Display settings and a generic DatePicker.

**Tech Stack:** Node ≥22 (Docker `node:24-slim`), pnpm, TypeScript ^5.9, NestJS 11 (`@nestjs/common/core/config/platform-express/serve-static`),
React 18.3 + Vite 5.4, Jest 29 + ts-jest + Testing Library 16 + supertest, Docker Compose. No database, no router library, no chart library.

**Spec:** [`docs/superpowers/specs/2026-11-30-board-phase1-design.md`](../specs/2026-11-30-board-phase1-design.md). Mocks:
[`docs/design/mockups/`](../../design/mockups/) (the current design; phase 1 as locked is `e227db3:docs/superpowers/specs/2026-11-30-board-phase1-mockups/`) — read `00-mock-audit.md` first; where a mock and the spec disagree, the
spec wins. Executors read the spec section each task names; this plan does not repeat the spec's copy where the task cites the section.

**How to read this plan (override of the writing-plans template):** tasks specify behaviour, signatures, exact values and exact test *cases* — never
literal code. Test cases are written as `name — input → expected`; write the test code yourself. Where you disagree with a decision here, say so in
your task report instead of silently diverging. The plan's length is a soft budget; no rule below may be dropped to shorten it.

## Global Constraints

- `skills/audit/` stays zero-dependency Node ESM (built-ins only); its tests stay `node --test`. Nothing under `skills/` imports an app dependency.
- App dependencies go in the root `package.json` only; they are used by `server/`, `client/`, `shared/`, `bin/` and `test/`.
- Every CLI (`register.mjs`, `bin/*.js`) resolves `process.argv[1]` through `fs.realpathSync` before comparing with `import.meta.url`.
- The server never writes under a registered repo and never reads a path that came from the client; URLs carry the opaque row id, a `runId` and a
  finding id only, each matched against data the server read itself.
- Registry and board settings writes are atomic: temp file in the same directory + `rename`.
- `AM_HOME` overrides `~/.audit-manager` everywhere (register.mjs, server, tests).
- Ports: web **5179** (`AM_WEB_PORT`), API **4323** (`AM_API_PORT`), host side only, bound to `127.0.0.1` in compose;
  host-side runs bind `127.0.0.1` by default too (`HOST`/`WEB_HOST`).
- Dimension order is the skill's `DIMENSIONS` (`skills/audit/census.mjs:1408`): architecture, fe-be, db, runtime, tests, docs, bugs, security. Imported,
  never retyped; the client gets it from `GET /api/meta`.
- The UI never says "delta". Text from a run record is rendered as text, never as HTML.
- Run day = the record **filename's** leading `YYYY-MM-DD`; run.json's `date` is never used. Records sort by `runId`.
- Every "today" is the browser's local date; the server never computes against its own clock.
- Authored prose wraps at 160 columns; commit bodies at 72. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never
  `git add -A`; add files by path.

## Review Focus

1. **Crafted URL params** — `GET /api/rows/..%2F..%2Fetc/runs`, a `runId` of `../../x`: each is a 404 with the spec's message and no file outside a
   registered `audits/` folder is opened. Test in Task 6. (No API route takes a finding id; the client matches it against the loaded run.)
2. **Odd entries in `audits/`** — a directory named `2026-11-30-audit.json`, a symlink named like a record, a `.json` that is `null` or an array: no
   crash; non-regular files (by `lstat`) are ignored, not counted; `null`/array JSON is unreadable with cause `run.json is not an object`. Test in Task 5.
3. **A hand-edited registry with two entries for one path** — one row, the first entry wins; Remove drops every entry with that path. Tests in Tasks 1
   and 4.
4. **Day arithmetic across a DST change** — day counts are computed on `YYYY-MM-DD` strings as UTC midnights, so `daysBetween('2026-10-20',
   '2026-10-30')` is 10 in any time zone (Europe's clocks change on 25 Oct 2026). Test in Task 7.
5. **A failed board-settings save** — `PUT /settings` 500: the control snaps back to the last saved value and the pane shows the API's message
   ("Could not save settings.json — <cause>"); nothing else on the page changes. Test in Task 12.

## File map

```
skills/audit/register.mjs                 Task 1   registry load/upsert/remove/save + CLI
skills/audit/test/register.test.mjs       Task 1
skills/audit/SKILL.md, test/skill-doc.test.mjs   Task 1 (modify)
package.json, pnpm-workspace.yaml, tsconfig.json, nest-cli.json, tsconfig.build.json, jest.config.ts, vite.config.ts   Task 2
client/index.html, client/src/main.tsx    Task 2 (stub), Task 7 (real)
server/src/{main.ts,app.module.ts,app.setup.ts,static.ts}   Task 2
server/src/skill/skill.ts                 Task 2   the bridge to the skill's ESM
shared/types.ts                           Task 2 (types), extended by Tasks 4–6
Dockerfile, docker-compose.yml, .env.example, .gitignore, bin/{package.json,plugin-sync.js,tailnet.js}   Task 3
CLAUDE.md, README.md, docs/subsystems/run-json.md    Task 3 (modify)
server/src/registry/*, server/src/settings/*, server/src/meta/*   Task 4
server/src/records/{reader.ts}, shared/derive.ts   Task 5
server/src/rows/*                         Task 6
client/src/{App.tsx,styles.css,lib/*,hooks/*,components/{SideRail,ApiDown,Banner}.tsx}, shared/theme.css   Task 7
client/src/components/DatePicker/*        Task 8
client/src/views/Overview/*               Task 9
client/src/views/Run/*                    Task 10
client/src/views/Trends/*                 Task 11
client/src/views/Settings/*               Task 12
test/server/*.test.ts, test/client/*.test.tsx, test/fixtures.ts, test/*.test.ts   per task
```

Tests for the app live in a root `test/` folder (this repo's choice; guide-manager's `test/` is flat): `test/server/`, `test/client/`, `test/bin/`,
`test/fixtures.ts`.

---

### Task 1: `register.mjs` and `/audit` step 6

Spec §4 (Registry and registration, `/audit` step 6), §10 Skill.

**Files:**
- Create: `skills/audit/register.mjs`, `skills/audit/test/register.test.mjs`
- Modify: `skills/audit/SKILL.md` (§0 finished-run line at :96-97; §6 sentence at :678-679 and the numbered list ending at item 5, :703), 
  `skills/audit/test/skill-doc.test.mjs` (add cases)

**Interfaces:**
- Produces (all exported from `skills/audit/register.mjs`; the server loads them in Task 4):
  - `SCHEMA = 1`
  - `registryFile(env = process.env): string` → `<env.AM_HOME || ~/.audit-manager>/registry.json`
  - `readRegistry(file: string): { registry } | { unreadable: string }` — missing file → `{ registry: { schema: 1, repos: [] } }`. Causes, exactly:
    `invalid JSON` (parse error, or JSON that is not a plain object, or `repos` not an array), `schema <N> — expected 1` (`<N>` is the stored value
    as `String()` gives it). Read errors other than ENOENT → `{ unreadable: err.message }`. Checked in order object → schema → `repos`, so
    `{"schema":2}` with no `repos` gives the schema cause.
  - `entryName(path: string, scope: string): string` — `basename(root)` where root is `path` minus a trailing `/<scope>` when `scope` ≠ `.` and
    `path` ends with it, else `path`; plus `` ` › ${scope}` `` when `scope` ≠ `.`.
  - `upsertEntry(registry, { path, scope }, now: Date): registry` — pure, returns a new object. Matching entry (same `path`): refreshes `scope`,
    `name`, `updatedAt`, keeps `registeredAt`, and drops later entries with the same `path`. New: appended with `registeredAt = updatedAt =
    now.toISOString()`.
  - `removeEntry(registry, path: string): { registry, removed: boolean }` — drops **every** entry whose `path` equals `path`.
  - `saveRegistry(file: string, registry): void` — `mkdir -p` the directory, write `JSON.stringify(registry, null, 2) + "\n"` to
    `<dir>/.registry.json.<pid>.tmp`, `rename` over `file`. Throws on failure (callers turn it into a warning).
  - `main(argv: string[], env = process.env): number` — always returns 0.
- CLI: `register.mjs --repo <path> [--scope <scope>]`; `register.mjs --remove --repo <path>`. Every warning is one stderr line starting
  `register.mjs: `. Exact warnings:
  - `register.mjs: <abs path> does not exist — not registered`
  - `register.mjs: registry.json could not be read — <cause> — left unchanged`
  - `register.mjs: <abs path> is not registered`
  - `register.mjs: could not save registry.json — <err.message>`
  - `register.mjs: usage: register.mjs --repo <path> [--scope <scope>] | --remove --repo <path>` (missing `--repo`)
- `--repo` resolution: `fs.realpathSync(path.resolve(repo))`; on ENOENT for upsert → the "does not exist" warning; for `--remove` fall back to
  `path.resolve(repo)` (the literal absolute path).

- [ ] **Step 1: Write the failing tests** in `register.test.mjs` (tmpdirs via `fs.mkdtempSync`; CLI cases spawn `process.execPath register.mjs` with
  `env: { ...process.env, AM_HOME: <tmp home> }` and assert exit code, stderr and the registry file):
  - `entryName` — (`/a/claude-agents-dashboard`, `.`) → `claude-agents-dashboard`; (`/a/brickwright/apps/web`, `apps/web`) → `brickwright › apps/web`;
    (`/a/moved-web`, `apps/web`) → `moved-web › apps/web`.
  - `upsert new` — CLI `--repo <tmp>/repo-a` on an empty home → registry `{schema:1, repos:[one entry]}`, `path` = realpath of repo-a, `scope` `.`,
    `name` `repo-a`, `registeredAt === updatedAt`, ISO strings.
  - `scoped entry name` — create `<tmp>/brick/apps/web`; `--repo <tmp>/brick/apps/web --scope apps/web` → name `brick › apps/web`.
  - `whole-repo and scoped stay two entries` — register `<tmp>/brick` (scope `.`) then `<tmp>/brick/apps/web` (scope `apps/web`) → 2 entries.
  - `idempotent re-run keeps registeredAt` — `upsertEntry` twice with `now` = 2026-11-12T10:00:00Z then 2026-11-29T10:00:00Z → one entry,
    `registeredAt` `2026-11-12T10:00:00.000Z`, `updatedAt` `2026-11-29T10:00:00.000Z`.
  - `upsert collapses duplicate paths` — registry with two entries of path P and one of Q; upsert P → entries P (first one's `registeredAt`) and Q.
  - `remove existing` — register then `--remove --repo` same path → `repos: []`, exit 0, empty stderr.
  - `remove missing` — `--remove --repo <tmp>/never` → exit 0, stderr `register.mjs: <abs> is not registered`, file unchanged (or absent).
  - `remove a deleted folder by literal path` — register `<tmp>/gone`, `rmSync` it, `--remove --repo <tmp>/gone` → entry gone. (Use a tmp path
    with no symlinks in it, or compare with the realpath recorded at register time; on macOS `/var` → `/private/var`, so build the tmp root with
    `fs.realpathSync(os.tmpdir())`.)
  - `remove drops every duplicate` — `removeEntry` on a registry with P twice → `removed: true`, zero P entries.
  - `nonexistent --repo is a warning, not an entry` — exit 0, stderr "does not exist — not registered", no file written.
  - `unreadable registry stays byte-identical` — file `{not json` → exit 0, stderr `register.mjs: registry.json could not be read — invalid JSON —
    left unchanged`, bytes identical after. Same with `{"schema":2,"repos":[]}` → cause `schema 2 — expected 1`, bytes identical.
  - `unwritable home` — `AM_HOME` = an existing empty directory chmod `0o500` (skip when running as root) → exit 0, stderr starts
    `register.mjs: could not save registry.json — `, no throw. (A path under a regular file would fail the *read* with ENOTDIR instead.)
  - `relative and symlinked --repo give one entry` — register `<tmp>/repo-b` by `cwd`-relative `repo-b` (spawn with `cwd: <tmp>`), then through a
    symlink `<tmp>/link-b → repo-b` → one entry whose `path` is the realpath.
  - `AM_HOME honoured` — the file lands at `<AM_HOME>/registry.json`; `registryFile({ AM_HOME: "/x" })` → `/x/registry.json`;
    `registryFile({})` → `<os.homedir()>/.audit-manager/registry.json`.
  - `argv through a symlink still runs main` — symlink `<tmp>/r.mjs → register.mjs`, spawn the symlink with `--repo` → entry written.
  - `atomic write leaves no temp file` — after a save, the home dir holds only `registry.json`.
- [ ] **Step 2: Add skill-doc cases** to `skill-doc.test.mjs` (use its `section()` helper; collapse whitespace runs to one space before matching,
  since the prose wraps at 160 columns; "after the ledger command" means after the **last** occurrence of `record.mjs" <repo> --state "$STATE"`):
  - `§6 registers the repo after the ledger` — `section("6. Write the report")` contains
    `node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>`, and that text sits after the `record.mjs" <repo> --state "$STATE"` (ledger)
    command.
  - `§0's finished-run resume runs ledger and registration` — `section("0. Run state")` contains `step 6's fifth and sixth`.
  - `§6 names the registry as the one write outside the repo` — §6 contains `plus the board's registry entry in \`~/.audit-manager/\``.
  - Add `register.mjs` to the script list of the existing "SKILL.md names every script" test (`skill-doc.test.mjs:21-29`).
- [ ] **Step 3: Run** `node --test skills/audit/test/register.test.mjs skills/audit/test/skill-doc.test.mjs` — expected FAIL (module missing, text
  missing).
- [ ] **Step 4: Implement `register.mjs`** per Interfaces. Header comment points at the spec §4. Argument parsing with `node:util` `parseArgs`.
  Every `main` path catches and warns; nothing throws out of `main`.
- [ ] **Step 5: Edit SKILL.md**:
  - §6: add item **6. Register the repo with the board:** `node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>` — values from
    run.json's `repo` and `scope`; warns and exits 0 on any failure, never blocks the run; one sentence that it writes
    `~/.audit-manager/registry.json` (or `$AM_HOME`), outside the repo.
  - §6 sentence at :678-679 becomes "…are the only files you write in the audited repo, plus the board's registry entry in `~/.audit-manager/`."
  - §0 line at :97: "run step 6's last command (`record.mjs` without `--dry-run`; it writes the same entries again)" becomes "run the ledger and
    registration commands (step 6's fifth and sixth; the ledger writes the same entries again)".
- [ ] **Step 6: Run** `npm test` (whole skill suite) — expected PASS, no other test changed.
- [ ] **Step 7: Commit** `feat(audit): register each audited folder with the board` — files: `skills/audit/register.mjs`,
  `skills/audit/test/register.test.mjs`, `skills/audit/SKILL.md`, `skills/audit/test/skill-doc.test.mjs`.

---

### Task 2: App scaffold and the skill bridge

Spec §3 (Stack, The skill stays zero-dependency), §11 (how the server imports `validateRun`).

**Files:**
- Modify: `package.json` (root)
- Create: `pnpm-workspace.yaml`, `pnpm-lock.yaml` (generated), `tsconfig.json`, `tsconfig.build.json`, `nest-cli.json`, `jest.config.ts`,
  `vite.config.ts`, `client/index.html`, `client/src/main.tsx` (stub that renders "audit-manager"), `server/src/main.ts`, `server/src/app.module.ts`,
  `server/src/app.setup.ts`, `server/src/static.ts`, `server/src/skill/skill.ts`, `server/src/skill/import-esm.cjs`, `shared/types.ts`,
  `test/server/skill-bridge.test.ts`, `test/vite-proxy.test.ts`
- Modify: `CLAUDE.md` — replace its first two bullets with the exact block in spec §9 (the two bullets in the code fence, unindented), in this task's
  commit, since this task adds the first `dependencies`. Task 3 adds the rest of the CLAUDE.md changes.

**Interfaces:**
- Produces:
  - `server/src/skill/skill.ts`: `REPO_ROOT: string` (repo root, from `__dirname`); `type Skill = { validateRun(run: unknown): string[];
    DIMENSIONS: readonly string[]; register: RegisterModule }` where `RegisterModule` types Task 1's exports; `loadSkill(): Promise<Skill>`
    (memoised); `SKILL` Nest injection token and `SkillModule` (global, async provider calling `loadSkill`).
  - `shared/types.ts`: starts with `Grade = 'A'|'B'|'C'|'D'|'F'`, `Counts = { C: number; I: number; M: number }`; later tasks add their types here.
- `package.json` decisions:
  - **Remove `"type": "module"`.** Nest compiles to CommonJS `.js` in `dist/`; under `"type": "module"` Node would load those as ESM and fail.
    The skill's files are `.mjs` and unaffected. `bin/` gets its own `{"type":"module"}` in Task 3, as guide-manager's.
  - Dependencies and devDependencies: guide-manager's set (see its `package.json`) minus Mongo/mongoose and minus anything only its guide renderer
    uses; plus `@fontsource/hanken-grotesk ^5.3.0` (backlog-manager's font). Keep `ui-kit github:futin/ui-kit#v0.4.0` (its `VersionChip` goes in the
    rail footer).
  - Scripts: `build`, `build:server` (`nest build`), `build:client` (`vite build`), `start` (`node dist/server/src/main.js` — match `nest build`'s
    real output path), `dev` (`nest start --watch --no-shell`), `dev:web` (`vite`), `test` (`pnpm run test:skill && pnpm run test:app`),
    `test:skill` (`node --test 'skills/audit/test/*.test.mjs'`), `test:app` (`TZ=Europe/Berlin NODE_OPTIONS=--experimental-vm-modules jest`), `typecheck`
    (`tsc --noEmit`), `docker:up`, `docker:down`, `docker:sync`, `tailnet`, `plugin:sync` — the last four filled in Task 3.
  - `engines.node` `>=22`; `packageManager` pnpm as guide-manager pins it.
- `tsconfig.json`: guide-manager's, unchanged (`module: commonjs`, `moduleResolution: node`). Do not switch to `node16`: ts-jest forces
  CommonJS anyway (`ts-jest/dist/legacy/compiler/ts-compiler.js:139-146`), and under `node16` `tsc` rejects the ESM-typed `ui-kit` import (TS1479).
- **The bridge:** a dynamic `import()` written in a `.ts` file becomes `require()` in both `tsc` and ts-jest output, and `require()` cannot load the
  skill's ESM under Jest. So the one `import()` lives in `server/src/skill/import-esm.cjs`, a one-line CommonJS module exporting
  `(url) => import(url)`. A `.cjs` file is neither compiled by `tsc` nor transformed by ts-jest, so its `import()` survives in both. `skill.ts`
  loads it with `require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs'))` — an absolute path, so the same file serves `src` under Jest and
  `dist` at runtime with no asset copy — then imports `skills/audit/runjson.mjs`, `census.mjs` (`DIMENSIONS`) and `register.mjs` by
  `pathToFileURL(...).href`. `REPO_ROOT` walks up from `__dirname` to the folder holding `pnpm-workspace.yaml` (the depth differs between `src` and
  `dist`; guide-manager's `server/src/render/assets.controller.ts:19-31` does the same with its marker). In Jest the `import()` needs
  `--experimental-vm-modules` (set in `test:app`); add `cjs` and `mjs` to `moduleFileExtensions`; neither may match `transform`.
  **Spike this first:** Step 1's smoke test is the gate. If it cannot pass under Jest 29, stop and report it — do not copy `validateRun`.
- `jest.config.ts`: guide-manager's, plus `moduleNameMapper` `{ '\\.css$': '<rootDir>/test/style-stub.cjs' }` — create that one-line
  `module.exports = {}` here: guide-manager's config has no CSS handling, and Tasks 8–12 import their own `.css` from component files (preset ts-jest,
  `testEnvironment: 'node'`, `testMatch` `<rootDir>/test/**/*.test.ts(x)`, `setupFiles:
  ['reflect-metadata']`); component suites use the `@jest-environment jsdom` docblock.
- `vite.config.ts`: root `client`, server port `WEB_PORT || 5179`, `host: process.env.WEB_HOST || '127.0.0.1'` (spec anti-goal: never reachable
  off this machine except through `pnpm run tailnet`; compose sets `WEB_HOST=0.0.0.0` inside the container), `allowedHosts: ['.ts.net']`, proxy `/api` →
  `` `http://${process.env.API_HOST || 'localhost'}:${process.env.PORT || 4323}` ``. `build.outDir` `dist` inside `client/`.
- `server/src/main.ts`: guide-manager's shape, but `app.listen(PORT, process.env.HOST || '127.0.0.1')` (compose sets `HOST=0.0.0.0` in the container);
  `PORT` default **4323**; logs `audit-manager listening on http://localhost:<port>`. `app.setup.ts` sets
  the global prefix `api` (excluding nothing else; there are no non-API routes besides the static client). `static.ts`: guide-manager's
  `clientDistModules()` conditional ServeStaticModule pointed at `client/dist`.

- [ ] **Step 1: Write failing tests**
  - `test/server/skill-bridge.test.ts`: `loadSkill()` resolves; `DIMENSIONS` deep-equals the eight names in order; `validateRun` of the skill's
    `skills/audit/test/fixture-report/run.json` → `[]`; `validateRun({ ...fixture, schema: 2 })` → array containing `schema must be 1, got 2`;
    `register.entryName('/a/b/apps/web', 'apps/web')` → `b › apps/web`; calling `loadSkill()` twice returns the same object.
  - `test/vite-proxy.test.ts` (copy guide-manager's approach): with `API_HOST=server PORT=4999` the `/api` proxy target is `http://server:4999`;
    with neither, `http://localhost:4323`; dev server port 5179; dev server host `127.0.0.1` by default, `0.0.0.0` with `WEB_HOST=0.0.0.0`.
- [ ] **Step 2: Run** `pnpm install && pnpm run test:app` — expected FAIL (modules missing).
- [ ] **Step 3: Create the scaffold files** per Interfaces; `pnpm install` writes the lockfile. `pnpm-workspace.yaml` copies guide-manager's
  `allowBuilds` (esbuild).
- [ ] **Step 4: Run** `pnpm test` (both suites), `pnpm run typecheck`, `pnpm run build` — expected all PASS. Then `pnpm run start` in the
  background with `AM_HOME=<tmp>` (record the pid): the log line `audit-manager listening on http://localhost:4323` appears; stop it by that pid.
- [ ] **Step 5: Commit** `feat(board): scaffold the Nest + Vite app and bridge to the skill` — every file above plus `pnpm-lock.yaml`.

---

### Task 3: Docker, bin scripts and repo docs

Spec §3 (Plugin install, Ports, Mounts), §9.

**Files:**
- Create: `Dockerfile`, `docker-compose.yml`, `.env.example`, `.dockerignore`, `bin/package.json`, `bin/plugin-sync.js`, `bin/tailnet.js`,
  `test/bin/plugin-sync.test.ts`, `test/bin/tailnet-script.test.ts`, `test/compose.test.ts`
- Modify: `.gitignore`, `package.json` (scripts), `CLAUDE.md`, `README.md`, `docs/subsystems/run-json.md`

**Interfaces:**
- `Dockerfile`: guide-manager's (`node:24-slim`, procps + git, corepack pnpm, `pnpm install --frozen-lockfile`).
- `docker-compose.yml`: top-level `name: audit-manager` (fixes the volume prefix whatever the checkout folder is called). Services `server`
  (`pnpm run dev`, `PORT: '4323'`, `HOST: 0.0.0.0`, `CI: 'true'`, `HOME: ${HOME}`, `AM_HOME: ${AM_HOME:-${HOME}/.audit-manager}`,
  `AM_PROJECTS_ROOT`) and `client` (`pnpm run dev:web`, `API_HOST: server`, `PORT: '4323'`, `WEB_PORT: '5179'`, `WEB_HOST: 0.0.0.0`). Ports
  `127.0.0.1:${AM_API_PORT:-4323}:4323` and `127.0.0.1:${AM_WEB_PORT:-5179}:5179`. Server volumes: the repo (as guide-manager's), named
  `node_modules` and pnpm-store volumes, `${AM_HOME:-${HOME}/.audit-manager}` mounted at the same path (rw) and
  `${AM_PROJECTS_ROOT:-${HOME}/Documents/custom-projects}:` the same path `:ro`. No Mongo. Volume names prefixed `audit-manager-`. Comment block
  at the top in guide-manager's style, rewritten for this stack.
- `.env.example`: `AM_WEB_PORT`, `AM_API_PORT`, `AM_PROJECTS_ROOT`, `AM_HOME`, each commented, defaults shown commented out.
- `bin/plugin-sync.js`: guide-manager's, with `GM_` → `AM_`, plugin/marketplace names `audit-manager` / `audit-manager-marketplace`, published paths
  `.claude-plugin skills docs`, and its main guard changed to `fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)` (falling back to
  `resolve()` when realpath throws). Script `plugin:sync` → `node bin/plugin-sync.js`.
- `bin/tailnet.js`: guide-manager's with `GM_WEB_PORT` → `AM_WEB_PORT`, default 5179, same realpath main guard (guide-manager's tailnet runs `main`
  unconditionally — add the guard). Script `tailnet` → `node bin/tailnet.js`.
- `docker:sync` removes volume `audit-manager_audit-manager-node-modules`.
- `.claude-plugin/marketplace.json` is **not** changed: it keeps `"source": "./"` (spec §3); the sparse install is the README's command.
  `plugin.json` version → `0.2.0`.
- `.gitignore` adds `dist/`, `client/dist/`, `.env`, `*.tsbuildinfo`, `.idea/`.

- [ ] **Step 1: Write failing tests**
  - `test/bin/plugin-sync.test.ts` (adapt guide-manager's `test/plugin-sync.test.ts`): `--published-paths` prints `.claude-plugin skills docs`;
    `--dry-run` with `AM_PLUGIN_REPO=<tmp>` names `audit-manager@audit-manager-marketplace`; run through a symlink to the script still prints.
  - `test/bin/tailnet-script.test.ts` (adapt guide-manager's): `--dry-run` uses port 5179 by default and `AM_WEB_PORT=6000` from env; through a
    symlink still runs; importing the module does not run `main` — a subprocess check (`bin/` is ESM, so Jest cannot import it; spawn
    `node --input-type=module -e "await import('<abs>/bin/tailnet.js')"` → exit 0, empty stdout), as guide-manager tests its CLIs by spawning.
  - `test/compose.test.ts`: parse `docker-compose.yml` as text — every `ports:` entry starts `'127.0.0.1:`; the projects mount line ends `:ro`; no
    `mongo` service; `.env.example` names `AM_WEB_PORT`, `AM_API_PORT`, `AM_PROJECTS_ROOT`, `AM_HOME`; the server service passes `AM_HOME` and
    mounts `${AM_HOME:-${HOME}/.audit-manager}`; `HOST: 0.0.0.0` and `WEB_HOST: 0.0.0.0` appear only inside the compose services.
- [ ] **Step 2: Run** `pnpm run test:app` — expected FAIL.
- [ ] **Step 3: Create the files** per Interfaces.
- [ ] **Step 4: Docs.**
  - `CLAUDE.md` (first two bullets already replaced in Task 2). Add bullets: the
    folders (`server/` Nest API, `client/` React/Vite, `shared/` types + theme, `bin/` CLIs, `test/` Jest suites), the ports (web 5179, API 4323,
    host side via `AM_WEB_PORT`/`AM_API_PORT`), and "the board never writes into an audited repo".
  - `README.md`: a "Board" section — `docker compose up` then http://localhost:5179; `.env` keys; `pnpm run tailnet`; manual registration
    `node skills/audit/register.mjs --repo <path> [--scope <scope>]` and `--remove`; plugin install
    `claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs` and `pnpm run plugin:sync`. The existing Install block
    gets the same `--sparse` command, and the Develop line becomes `pnpm install`, `pnpm test` (skill + app suites) — "No dependencies" goes.
  - `docs/subsystems/run-json.md:4`: "Phase 2 (the board) reads only this file and `audits/coverage.json`." → "The board reads only this file (and the
    registry, `~/.audit-manager/registry.json`); it treats a record whose `schema` is not 1, or that fails `validateRun`, as unreadable."
  - `docs/subsystems/run-json.md:18` `date` row: "Local date of the run." → "UTC date of the run (`toISOString`); a run just after local midnight carries the
    previous day. The report filename carries the local date."
- [ ] **Step 5: Run** `pnpm test`, `docker compose config -q` (when Docker is available; else note it unverified) — expected PASS.
- [ ] **Step 6: Commit** `feat(board): docker stack, bin scripts and docs` — files above by path.

---

### Task 4: Registry, settings and meta API

Spec §4 (Remove from the board), §6 Settings (Board pane), §7 (`/meta`, `/settings`, `/registry`), §8.

**Files:**
- Create: `server/src/registry/{registry.service.ts,registry.controller.ts,registry.module.ts,row-id.ts}`,
  `server/src/settings/{settings.service.ts,settings.controller.ts,settings.module.ts}`, `server/src/meta/{meta.controller.ts,meta.module.ts}`,
  `server/src/paths.ts`, `test/fixtures.ts`, `test/server/registry.e2e.test.ts`, `test/server/settings.e2e.test.ts`, `test/server/meta.e2e.test.ts`
- Modify: `server/src/app.module.ts`, `shared/types.ts`

**Interfaces:**
- Consumes: `SKILL` / `Skill` (Task 2) — `skill.register.readRegistry`, `removeEntry`, `saveRegistry`, `registryFile`.
- Produces:
  - `shared/types.ts`: `Run` and `Finding` from `docs/subsystems/run-json.md` (optional fields optional: a valid record may lack `tier`, `overall`,
    `census`, `cost`, `buckets`, `summary`, `fix`; `commit` may be null) — here, not in Task 5, because `test/fixtures.ts` below uses `Run`.
  - `server/src/paths.ts`: `amHome(env = process.env): string`, `projectsRoot(env): string` (`AM_PROJECTS_ROOT` or `~/Documents/custom-projects`).
  - `row-id.ts`: `rowId(path: string): string` = first 12 hex chars of sha256 of `path`.
  - `RegistryService.read(): RegistryRead` where `RegistryRead = { readable: true; entries: RegistryEntry[] } | { readable: false; cause: string;
    entries: [] }`. `RegistryEntry = { id, path, scope, name, registeredAt, updatedAt }`. Entries keep file order; a later entry with a `path`
    already seen is dropped (first wins).
  - `RegistryService.remove(id): void` — throws Nest exceptions: 409 `{ message: "registry.json could not be read — <cause>" }`, 404
    `{ message: "No such repo." }`, 500 `{ message: "Could not save registry.json — <err.message>" }`. Re-reads the file just before writing;
    removes by the entry's `path` with `removeEntry` (every duplicate goes); every other entry is written back unchanged.
  - `SettingsService.get(): BoardSettings`, `SettingsService.update(patch: unknown): BoardSettings`.
    `BoardSettings = { staleDays: 7|14|30|60; overviewSort: 'worst'|'newest'|'name'; trendsRange: 'last5'|'last10'|'last30d'|'all' }`,
    defaults `{ staleDays: 14, overviewSort: 'worst', trendsRange: 'last5' }`, file `<amHome>/settings.json`. Missing/invalid file → defaults; an
    invalid field → that field's default, the others kept. `update` rejects a non-object body, an unknown key, or a value outside the field's set
    with 400 `{ message: "Unknown value for <key>: <JSON value>" }` (unknown key: `Unknown setting: <key>`); merges into the current settings and
    writes atomically; a write failure → 500 `{ message: "Could not save settings.json — <err.message>" }`.
  - Routes: `GET /api/meta` → `Meta = { version, projectsRoot, registryCount, dimensions }` (`version` from root `package.json`, `registryCount` =
    deduped entries, 0 when unreadable, `dimensions` = `skill.DIMENSIONS`); `GET /api/settings`, `PUT /api/settings`; `GET /api/registry` →
    `RegistryView = { readable, cause?, entries: (RegistryEntry & { folderFound: boolean })[] }`; `DELETE /api/registry/:id` → 204.
  - `test/fixtures.ts`: `makeHome(): string` (tmp `AM_HOME`, realpath'd); `writeRegistry(home, entries | raw string)`; `makeRepo(root, name, records:
    { file: string; run?: object; raw?: string }[], mdFiles?: string[]): string` (creates `<root>/<name>/audits/…`, returns the realpath);
    `baseRun(): Run` (deep clone of `skills/audit/test/fixture-report/run.json`); `runAt(runId, overrides?)` (base run with that `runId` and
    findings re-ided); `strippedRun(): Run` — only what `validateRun` checks: `schema` 1, a `runId`, `date`, `dims { run: ['fe-be'], skipped: [] }`,
    `dimensions: {}`, one finding `{ id, status: 'new', severity: 'Minor', dimensions: ['fe-be'] }` (no `firstSeen`); no `repo`, `commit`, `tier`,
    `mode`, `overall`, `census`, `cost`, `buckets`, `summary`, `unparsed`, `notCovered`. `bootApp(env)`: creates the Nest app with `AM_HOME`/`AM_PROJECTS_ROOT`
    set, listening on `127.0.0.1` (copy guide-manager's
    `test/listen-loopback.ts`).

- [ ] **Step 1: Write failing e2e tests** (supertest against `bootApp`):
  - registry: missing file → `{ readable: true, entries: [] }`; two entries → both, ids = `rowId(path)`, `folderFound` true for a made folder, false
    for a missing one; `{not json` → `{ readable: false, cause: "invalid JSON", entries: [] }`; `schema: 2` → cause `schema 2 — expected 1`;
    duplicate path → one entry, carrying the first entry's `scope` and `name` (the two duplicates differ in both).
  - `DELETE /registry/:id removes only that entry` — three entries A, B, C, where A carries an extra field `note: "keep"` → delete B → 204; the
    file holds A (with `note`) then C.
  - `DELETE` unknown id → 404 `No such repo.`; on `{not json` → 409 `registry.json could not be read — invalid JSON` and the file is byte-identical;
    with `AM_HOME` made read-only (`chmod 0o500`, skip when running as root) → 500 message starting `Could not save registry.json — `.
  - `DELETE` with a duplicated path → both copies gone.
  - settings: missing → defaults; `{"staleDays":30,"overviewSort":"bogus"}` → `{ staleDays: 30, overviewSort: 'worst', trendsRange: 'last5' }`;
    `PUT {"staleDays":60}` → 200 with 60 and file contains 60; `PUT {"staleDays":15}` → 400 `Unknown value for staleDays: 15`;
    `PUT {"colour":"red"}` → 400 `Unknown setting: colour`; `PUT` with unwritable home → 500 starting `Could not save settings.json — `.
  - meta: `version` equals root `package.json` version; `dimensions` the eight in order; `registryCount` 2 for two entries, 0 for unreadable;
    `projectsRoot` echoes `AM_PROJECTS_ROOT`.
- [ ] **Step 2: Run** `pnpm run test:app -- test/server` — expected FAIL.
- [ ] **Step 3: Implement** the services, controllers and modules per Interfaces; register them in `app.module.ts` (with `ConfigModule` as
  guide-manager's). Atomic settings write mirrors `saveRegistry` (temp `.settings.json.<pid>.tmp` + rename).
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): registry, settings and meta API`.

---

### Task 5: Run-record reader and derived values

Spec §5 (all), §8 rows on records.

**Files:**
- Create: `server/src/records/reader.ts`, `shared/derive.ts`, `test/server/reader.test.ts`, `test/server/derive.test.ts`
- Modify: `shared/types.ts`

**Interfaces:**
- Consumes: `Skill` (Task 2), `RegistryEntry` (Task 4).
- Produces:
  - `RECORD_RE = /^(\d{4}-\d{2}-\d{2})(?:-\d+)?-audit(?:-\d+)?\.(json|md)$/` (in `reader.ts`).
  - `readRow(entry: RegistryEntry, skill: Skill): RowData` where `RowData = { entry, state: 'ok'|'no-run-record'|'folder-not-found', runs: RunRecord[]
    (sorted by runId ascending), unreadable: { file: string; cause: string }[], mdOnly: number }` and `RunRecord = { file: string /* basename */;
    runDay: string; run: Run }`. Behaviour:
    - `entry.path` not an existing directory → `folder-not-found`, nothing else read.
    - `<path>/audits` missing → `no-run-record`, zero counts.
    - List `audits/` once; consider names matching `RECORD_RE`; `lstat` each and ignore anything that is not a regular file (directories, symlinks).
    - `.json`: `JSON.parse` failure → cause `invalid JSON`; a value that is not a plain object → `run.json is not an object`; `schema` ≠ 1 →
      `schema <N> — board knows 1`; else `validateRun` errors → first error, plus ` (+K more)` when K > 0. Unreadable files are listed by basename,
      sorted by name.
    - `.md` with no sibling `.json` of the same stem → `mdOnly += 1` (an unreadable `.json` sibling still counts as a sibling).
    - The record's `repo` is never compared with `entry.path`.
    - `state` = `ok` when at least one valid record, else `no-run-record`.
    - Memoise parsed records by `path + mtimeMs + size` (a module-level `Map`); a test proves a rewritten file is re-read.
  - `shared/derive.ts` (pure, no Node imports, used by server and client):
    - `openCounts(findings): Counts` — statuses `new`, `still-open`, `carried-unchanged`, `carried-not-run`, one count per finding by severity.
    - `modeOf(run, order: readonly string[]): Mode` where
      `Mode = { tier: string | null; label: 'incremental'|'full'|null; fullDims: { dim: string; reason?: string }[] }`. Rules:
      `label` null when `tier === 'quick'` or `mode` has no keys; `full` when every dimension in `mode` is `full`; else `incremental`, with
      `fullDims` = the `full` ones in `order` (the server passes `DIMENSIONS`).
    - `tierMode(m: Mode): string` — `quick` → `quick`; else `` `${tier} · ${label}` `` (`deep · incremental`, `deep · full`), or `tier` alone when
      `label` is null.
    - `modeNote(m: Mode): string` — `fullDims` as `<dim> ran full — <reason>` (or `<dim> ran full` when no reason) joined by `; `; `''` when
      `label` is not `incremental`.
    - `GRADE_ORDER = ['F', 'D', 'C', 'B', 'A']` and `gradeIndex(g: string | null | undefined): number` — its index, `-1` for null or an unknown
      letter. Task 9 sorts "worst first" by index with `-1` placed after `A`, and compares prior/latest by index with `-1` below `F`.
    - `daysBetween(a: string, b: string): number` — `YYYY-MM-DD` strings parsed as UTC midnights; `(b - a) / 86_400_000`, integer.
    - `addDays(day: string, n: number): string`.

- [ ] **Step 1: Write failing tests**
  - `reader.test.ts` (fixtures from Task 4's `test/fixtures.ts`, the skill's fixture run as base):
    - `latest and prior follow runId, not -N order` — files `2026-11-30-audit.json` runId `20261130T150000-aaaaaaa` and `2026-11-30-audit-2.json`
      runId `20261130T090000-bbbbbbb` → `runs` order bbbbbbb, aaaaaaa (latest = the `-audit.json` one).
    - `same-day -audit-2 and merged -2-audit both read` — `2026-11-30-audit-2.json` and `2026-11-30-2-audit.json` with distinct runIds → 2 runs.
    - `run day from filename` — file `2026-11-30-audit.json` whose `date` is `2026-11-29` → `runDay` `2026-11-30`.
    - `schema 2 is unreadable with cause` — `{...base, schema: 2}` → `unreadable: [{ file: '2026-11-28-audit.json', cause: 'schema 2 — board knows 1' }]`,
      not in `runs`.
    - `invalid JSON / null / array` → causes `invalid JSON`, `run.json is not an object`, `run.json is not an object`.
    - `validateRun failure` — a finding with status `open` → cause starts `finding 1 (` and contains `status "open"`.
    - `another machine's repo path still counts` — `repo: '/Users/other/x'` → in `runs`.
    - `markdown-only count ignores .md with a sibling .json` — `2026-11-20-audit.md` (alone), `2026-11-29-audit.md` + `.json` → `mdOnly` 1;
      `notes.md` and `2026-11-20-audit.txt` ignored.
    - `folder missing → folder-not-found`; `path is a regular file → folder-not-found`; `audits/ missing → no-run-record`; `only md files →
      no-run-record with mdOnly 2`.
    - `non-regular files ignored` — a directory `2026-11-30-audit.json/` and a symlink `2026-11-29-audit.json → ../elsewhere.json` → neither in
      `runs` nor `unreadable`.
    - `memo re-reads a changed file` — read, rewrite the file with another `overall.grade` and a bumped mtime (`fs.utimesSync`), read → new grade.
  - `derive.test.ts`:
    - `open counts count a two-dimension finding once and include carried-not-run` — base fixture with the `carried-unchanged` finding's
      `dimensions` set to `["docs","runtime"]` → `{ C: 0, I: 1, M: 5 }`. Base fixture unchanged → `{ C: 0, I: 1, M: 5 }` too; a run whose only
      findings are `resolved` and `refuted` → `{ C: 0, I: 0, M: 0 }`.
    - `mode labels` — base fixture (`fe-be`, `runtime`, `docs` delta; `security` full, reason `census unavailable for security`, tier deep) →
      `label: 'incremental'`, `tierMode` `deep · incremental`, `modeNote` `security ran full — census unavailable for security`; all four delta →
      `incremental`, note `''`; all four full (reason `requested`) → `deep · full`, note `''`; tier `quick` with all full / reason
      `quick tier` → `label: null`, `tierMode` `quick`; `mode: {}` on deep → `label: null`, `tierMode` `deep`; two full dims `db`, `security`
      listed in `mode` in order security, db → note names `db` first (DIMENSIONS order).
    - `daysBetween across DST` — the suite runs under `TZ=Europe/Berlin` (set in the `test:app` script, Task 2: Jest sandboxes `process.env`, so
      setting it inside a test file does not change the zone); assert `Intl.DateTimeFormat().resolvedOptions().timeZone === 'Europe/Berlin'`, then
      `('2026-10-20','2026-10-30')` → 10, `('2026-03-25','2026-04-01')` → 7, `('2026-11-30','2026-11-30')` → 0, `addDays('2026-10-24', 2)` →
      `2026-10-26`, `addDays('2026-03-01', -1)` → `2026-02-28`.
    - `stripped record` — `modeOf(strippedRun(), DIMENSIONS)` → `{ tier: null, label: null, fullDims: [] }`, `tierMode` → `–`, `openCounts` →
      `{ C: 0, I: 0, M: 1 }`; `readRow` on a folder holding only that record → state `ok`, no unreadable.
- [ ] **Step 2: Run** `pnpm run test:app -- test/server/reader.test.ts test/server/derive.test.ts` — expected FAIL.
- [ ] **Step 3: Implement** `reader.ts` and `shared/derive.ts` per Interfaces; add `Mode` and `RunRecord` to `shared/types.ts` (`Run` and `Finding`
  come from Task 4). Absent optional fields (`validateRun`, `skills/audit/runjson.mjs:27-47`, checks only schema, runId, date, dims, dimensions,
  findings' id/status/severity/dimensions): `tier` missing → `Mode.tier` null and `tierMode` returns the label alone, or `–` with no label;
  `mode` missing → treated as `{}`; `overall` missing → `{ grade: null, bump: false }`; `unparsed`/`notCovered` missing → `[]`;
  `dimensions[d]` missing for a dimension in `dims.run` → grade null, `readShare` null; a finding's `firstSeen` missing → the run's `runDay`.
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): read run records and derive open counts and mode`.

---

### Task 6: Rows, runs, report and trends API

Spec §5 (Derived values), §6 (what each view needs), §7 (rows, runs, report, trends), §8.

**Files:**
- Create: `server/src/rows/{rows.service.ts,rows.controller.ts,rows.module.ts,trends.ts}`, `test/server/rows.e2e.test.ts`,
  `test/server/trends.test.ts`
- Modify: `server/src/app.module.ts`, `shared/types.ts`

**Interfaces:**
- Consumes: `RegistryService.read()` (Task 4), `readRow`, `openCounts`, `modeOf` (Task 5), `SKILL`.
- Produces (types in `shared/types.ts`):
  - `GET /api/rows` → `RowsResponse = { registry: { readable: boolean; cause?: string }; rows: RowSummary[] }` in registry order. `RowSummary = { id,
    name, path, scope, state, latest: LatestSummary | null, hasPrior: boolean, priorGrade: string | null, runCount, mdOnly, unreadable }`;
    `LatestSummary = { runId, runDay, mode: Mode, overall: { grade: string | null; bump: boolean }, grades: Record<string, string | null>
    (every DIMENSIONS key; null when not in `dims.run`), open: Counts }`.
  - `GET /api/rows/:id/runs` → `RunListItem[]` oldest first: `{ runId, runDay, tier, overall: { grade, bump }, open: Counts }`.
  - `GET /api/rows/:id/runs/:runId` → `RunDetail = { run: Run; runDay; file; prior: { runId; runDay } | null; open: Counts; mode: Mode }`.
  - `GET /api/rows/:id/runs/:runId/report` → the `.md` beside the record's file (`file` with `.json` → `.md`), `Content-Type: text/plain;
    charset=utf-8`; missing → 404 `{ message: "This run's markdown report is missing." }`. Never reads `run.reportPath`.
  - `GET /api/rows/:id/trends?last=N|all` or `?from=YYYY-MM-DD&to=YYYY-MM-DD` → `TrendsResponse = { total: number /* valid runs */; mdOnly;
    unreadable: number; columns: TrendColumn[]; newest: { new: number; resolved: number; refuted: number } | null; aging: AgingItem[] }`.
    `TrendColumn = { runId, runDay, tier, overall: string | null, grades: Record<string, { grade: string | null; carried: boolean }>, open: Counts }`.
    `AgingItem = { id, runId, severity, dimensions, status, reason?, claim, file, line, firstSeen }`.
    Validation: `last` must be a positive integer or `all`; `from`/`to` must both be `YYYY-MM-DD` and `from <= to`; exactly one form; otherwise 400
    `{ message: "Bad range." }`.
  - A row id that is not a current entry → 404 `No such repo.`; a row in `folder-not-found` or `no-run-record` → `runs` `[]`, run routes 404
    `No such run.`, trends with `columns: []`. A `runId` not among the row's valid runs → 404 `No such run.`. Matching is equality against data read
    from disk; params are never joined into a path.
- `trends.ts` (pure): `buildTrends(runs: RunRecord[], range, dims: readonly string[], mdOnly, unreadable): TrendsResponse`.
  - Range selection: `last=N` → the N newest runs by runId (`all` → every run); `from/to` → runs whose `runDay` is within, inclusive. Columns oldest
    first.
  - Carried grade: for each dimension, a run whose `dims.run` includes it gives `{ grade: dimensions[d].grade ?? null, carried: false }`; otherwise
    the most recent earlier column's **non-carried** grade in range `{ grade, carried: true }`; none earlier → `{ grade: null, carried: false }`.
  - `newest`: counts of status `new`, `resolved`, `refuted` in the newest column's findings (unparsed lines excluded); `null` with no columns.
  - `aging`: open findings (Task 5 statuses) of the newest column, sorted by `firstSeen` ascending, ties by severity (Critical first) then report
    order, top 10.

- [ ] **Step 1: Write failing tests**
  - `trends.test.ts`:
    - `carried grade` — three runs r1 (fe-be C), r2 (fe-be not run), r3 (fe-be B) → fe-be cells `C` (false), `C` (true), `B` (false); a dimension
      first run only in r3 → r1, r2 `{ null, false }`.
    - `last=5 counts runs, not days` — seven runs over six days with two on 2026-11-29 → `last=5` gives the five newest runIds, both 29 Nov runs
      included.
    - `from/to inclusive` — runs on 11-01, 11-15, 11-30, `from=2026-11-15&to=2026-11-30` → two columns.
    - `aging order` — newest run's open findings with `firstSeen` 2026-11-27, 2026-11-20, 2026-11-27 (Critical) → order 11-20, 11-27 Critical,
      11-27 other; resolved/refuted excluded; 12 open findings → 10 items.
    - `newest counts` — base fixture as the newest → `{ new: 3, resolved: 2, refuted: 1 }`.
  - `rows.e2e.test.ts` (registry + repos in tmpdirs):
    - `a whole-repo and a scoped entry give two rows` — entries `<root>/brick` scope `.` (record with overall `B`) and `<root>/brick/apps/web`
      scope `apps/web` (record with overall `D`) → two rows named `brick` (`B`) and `brick › apps/web` (`D`), distinct ids.
    - `row summary` — base fixture as the only record → `latest.grades` `{ architecture: null, 'fe-be': 'C', db: null, runtime: 'B', tests: null,
      docs: 'B', bugs: null, security: 'A' }`, `open` `{ C: 0, I: 1, M: 5 }`, `overall` `{ grade: 'B', bump: true }`, `hasPrior` false, `runCount` 1.
    - `prior grade` — two records, older overall `D` → `hasPrior` true, `priorGrade` `D`.
    - states — missing folder row → `folder-not-found`, `latest` null; md-only row → `no-run-record` with `mdOnly`; unreadable listed.
    - `report route` — serves the sibling `.md` bytes with `text/plain; charset=utf-8`; deleting the `.md` → 404 with the exact message; a record
      whose `reportPath` names another file still serves the sibling.
    - `run detail` — `prior` names the previous runId and runDay; `open` as above; `mode.label` `incremental`.
    - `stripped record` — a row whose only record is `strippedRun()`: `GET /api/rows` 200 with `latest.overall` `{ grade: null, bump: false }`,
      every grade null, `mode.label` null; run detail 200; trends 200 with one aging item whose `firstSeen` is the run's `runDay`.
    - `bad params never read outside` — `GET /api/rows/..%2F..%2Fetc/runs` → 404 `No such repo.`; `/api/rows/<id>/runs/..%2F..%2Fx` → 404
      `No such run.`; `/api/rows/<id>/runs/<runId>/report` for a runId that exists in another row → 404 `No such run.`; trends `?last=0`,
      `?last=x`, `?from=2026-11-30` alone, `?from=2026-12-01&to=2026-11-01` → 400 `Bad range.`
    - `unreadable registry` → `GET /rows` `{ registry: { readable: false, cause: 'invalid JSON' }, rows: [] }`.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run** `pnpm test` and `pnpm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): rows, runs, report and trends API`.

---

### Task 7: Client shell — theme, Display settings, routing, rail, API-down

Spec §6 (rail, Display pane behaviour), §8 (API down, registry banner). Mock: `Main.dc.html` (rail, shell), `Settings.dc.html` (Display pane look is
built in Task 12; the settings module is here).

**Files:**
- Create: `shared/theme.css` (copy of backlog-manager's `shared/theme.css`, whole), `client/src/styles.css`, `client/src/App.tsx`,
  `client/src/lib/{api.ts,route.ts,dates.ts,displaySettings.ts}`, `client/src/hooks/{useDisplaySettings.tsx,useBoardSettings.tsx}`,
  `client/src/components/{SideRail.tsx,ApiDown.tsx,Banner.tsx}`, `test/client/{route.test.ts,dates.test.ts,display-settings.test.ts,
  app-shell.test.tsx}`
- Modify: `client/src/main.tsx` (Task 2's stub becomes the real entry)

**Interfaces:**
- Consumes: API shapes from Tasks 4–6 (`Meta`, `RowsResponse`, `BoardSettings`), `daysBetween`, `addDays` from `shared/derive.ts`.
- Produces:
  - `lib/api.ts`: `getJson<T>(path): Promise<T>`, `sendJson<T>(method, path, body?): Promise<T>`; a network failure or a non-JSON 5xx from the proxy
    throws `ApiDownError`; an API error with `{ message }` throws `ApiError(status, message)`.
  - `lib/route.ts`: `type Route = { view: 'overview' } | { view: 'settings' } | { view: 'run'; rowId; runId?: string; findingId?: string } |
    { view: 'trends'; rowId; range?: RangeValue }`, `RangeValue = { preset: 'last5'|'last10'|'last30d'|'all' } | { from: string; to: string }`;
    `parseRoute(hash: string): Route`, `routeHref(route: Route): string`. Hashes: `#/`, `#/settings`, `#/r/<rowId>`, `#/r/<rowId>/run/<runId>`,
    `#/r/<rowId>/run/<runId>/f/<findingId>`, `#/r/<rowId>/trends`, `…/trends?range=last10`, `…/trends?from=2026-11-12&to=2026-11-29`. Segments are
    `encodeURIComponent`-ed; anything unparseable → overview. `useRoute()` hook in the same file listens to `hashchange`.
  - `lib/dates.ts`: `todayLocal(now = new Date()): string` (local `YYYY-MM-DD`), `isStale(runDay, staleDays, today): boolean` (`daysBetween >
    staleDays`), `last30(today): { from; to }` (`from = addDays(today, -29)`), `ageLabel(days): string` (`1 day`, otherwise `<n> days`),
    `formatDay(day, today): string` (`27 Nov`; `27 Nov 2025` when the year differs from today's).
  - `lib/displaySettings.ts`: backlog-manager's display subset — `THEMES` (its five, same ids/labels/hints), `DENSITIES`, `FONT_SCALES =
    [90, 100, 110, 120]`, `CONTENT_WIDTHS`, `DisplaySettings = { theme; density; fontScale; contentWidth }`, `DEFAULT_DISPLAY = { theme: 'daylight',
    density: 'comfortable', fontScale: 100, contentWidth: 'fixed' }`, `STORAGE_KEY = 'audit-manager.settings'`, `clampDisplay(raw: unknown)`
    (unknown values per field → default; `fontScale` not in `FONT_SCALES` → 100 — deliberately stricter than backlog-manager's 80–130 clamp),
    `loadDisplay()/saveDisplay()` (localStorage in try/catch).
  - `useDisplaySettings()` applies `data-theme`, `data-density`, `--font-scale` and `data-width` to `document.documentElement` the way
    backlog-manager's `useSettings.tsx` does; changes apply instantly.
  - `useBoardSettings()` — GET/PUT `/api/settings`, exposes `{ settings, save(patch): Promise<void>, error: string | null }`.
  - `SideRail` — brand, **Overview** with count pill (row count), rows nested (overall grade letter, name, red `N Crit` pill when `latest.open.C >
    0`), **Settings**, footer: ui-kit `VersionChip` (`label` = `v<meta.version>`, `dot` false, `onClick` a no-op — there is no releases
    feature; ui-kit's stylesheet is imported once in `client/src/main.tsx`, before `./styles.css`) and `registry · N repos`. Row order = Overview's current sort
    (prop).
  - `ApiDown` — "The board API is not reachable." and a **Retry** button that re-runs the failed load.
  - `Banner` — `registry.json could not be read — <cause>` when `rows.registry.readable` is false.
  - `App.tsx` — loads `/api/meta`, `/api/rows`, `/api/settings` once (and again on Retry and after a Remove), holds the Overview sort (initial value
    from settings), renders rail + the routed view; views are placeholders until Tasks 9–12.

- [ ] **Step 1: Write failing tests**
  - `route.test.ts` — round-trips for each hash above; a finding id `F-20261129T101500-f791402-1` survives; `#/r/` (no id) → overview; `#/nonsense` →
    overview; `#/r/abc/trends?range=bogus` → trends with no range.
  - `dates.test.ts` (mocked browser date: pass `now`/`today` explicitly; `todayLocal(new Date(2026, 10, 30, 0, 30))` → `2026-11-30`):
    - stale: `isStale('2026-11-15', 14, '2026-11-30')` → true (15 days); `isStale('2026-11-16', 14, '2026-11-30')` → false (14 days).
    - `last30('2026-11-30')` → `{ from: '2026-11-01', to: '2026-11-30' }`; `last30('2026-03-01')` → `{ from: '2026-01-31', to: '2026-03-01' }`.
    - `ageLabel(1)` → `1 day`; `ageLabel(10)` → `10 days`; `ageLabel(0)` → `0 days`.
    - DST (Review Focus 4), under the suite's `TZ=Europe/Berlin`: `daysBetween('2026-10-20','2026-10-30')` → 10, `('2026-03-25','2026-04-01')` → 7;
      `todayLocal(new Date(2026, 9, 25, 23, 30))` → `2026-10-25`.
    - `formatDay('2026-11-27','2026-11-30')` → `27 Nov`; `formatDay('2025-11-27','2026-11-30')` → `27 Nov 2025`.
  - `display-settings.test.ts` — `clampDisplay({ theme: 'bogus', density: 'compact', fontScale: 95 })` → `{ theme: 'daylight', density: 'compact',
    fontScale: 100, contentWidth: 'fixed' }`; THEMES ids `['daylight','midnight','graphite','amber','nightshift']`; a throwing `localStorage`
    → `loadDisplay()` returns defaults.
  - `app-shell.test.tsx` (jsdom, `fetch` mocked): rows load → rail lists names and a `2 Crit` pill for a row with `open.C = 2`, footer
    `registry · 3 repos`; `fetch` rejecting → "The board API is not reachable." and Retry re-fetches and renders the rail; unreadable registry →
    banner text `registry.json could not be read — invalid JSON`; empty rows → rail shows Overview and Settings only.
- [ ] **Step 2: Run** `pnpm run test:app -- test/client` — expected FAIL.
- [ ] **Step 3: Implement** per Interfaces. `styles.css` imports `../../shared/theme.css` and carries backlog-manager's density / font-scale /
  content-width rules plus the rail; `main.tsx` imports the four Hanken Grotesk weights as backlog-manager's does.
- [ ] **Step 4: Run** `pnpm test`, `pnpm run typecheck` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): client shell, theme and routing`.

---

### Task 8: DatePicker

Spec §6 Date picker. Mock: `Pickers.dc.html` (+ `html/Pickers.html`).

**Files:**
- Create: `client/src/components/DatePicker/{DatePicker.tsx,calendar.ts,DatePicker.css,index.ts}`, `test/client/date-picker.test.tsx`,
  `test/client/date-picker-imports.test.ts`

**Interfaces:**
- Produces (`index.ts` re-exports):
  - `DatePicker` props: `mode: 'single' | 'range'`; `value: string | { from: string; to: string } | null` (days as `YYYY-MM-DD`); `onChange(change:
    { kind: 'preset'; id: string } | { kind: 'day'; day: string } | { kind: 'range'; from: string; to: string }): void`; `presets: { id: string;
    label: string; hint?: string }[]`; `isSelectable?: (day: string) => boolean` (default: all); `min?: string`; `max?: string`; `label: string`
    (chip text); `today?: string` (default: browser local date); `activePresetId?: string` (highlights a preset).
  - `calendar.ts` (pure): `monthGrid(year, month): string[][]` (6 rows × 7 days, Monday first, days outside the month included), `shiftDay(day, n)`,
    `shiftMonth(day, n)` (clamps the day of month), `rangeLength(from, to)` (inclusive), `formatRange(from, to)` → `12 Nov – 29 Nov · 18 days`.
- Behaviour (spec §6): chip ≈250 px opens a popover: presets left, one-month calendar right with prev/next month, opening on the month of `value`
  (range: of `from`; null: of `today`); today marked. Single: click a selectable day or a preset → `onChange` and close; non-selectable days are
  `disabled` (`aria-disabled` + no click). Range: preset → `onChange` and close at once; calendar → first click sets start, second sets end (any days
  within `min`/`max`, earlier second click swaps), footer shows `formatRange`, **Apply** enabled only when the range holds at least one day
  `isSelectable` accepts, **Cancel** and Esc discard. Keyboard on the grid: ←/→ one day, ↑/↓ one week, PageUp/PageDown one month, Enter picks (single)
  or sets an endpoint (range), Esc closes; on close focus returns to the chip. Grid cells are buttons with `aria-label` = the full date.
- Imports: React and its own CSS only (CSS uses theme tokens like `var(--...)` from `shared/theme.css`). No import from `client/src/lib`, `shared/`
  or any view.

- [ ] **Step 1: Write failing tests** (`date-picker.test.tsx`, jsdom, `today="2026-11-30"`):
  - `opens on the value's month` — value `2026-10-14` → heading `October 2026`; Monday is the first column header.
  - `single picks on click` — click 27 Nov → `onChange({ kind: 'day', day: '2026-11-27' })`, popover closed.
  - `disabled days not pickable by click or keyboard` — `isSelectable` accepts only 27 and 29 Nov: clicking 28 → no call; focus 27, ArrowRight,
    Enter → no call; ArrowRight again (29), Enter → `{ kind: 'day', day: '2026-11-29' }`.
  - `PageDown moves a month` — focus 30 Nov, PageDown → focus on 30 Dec (heading `December 2026`); PageUp twice → 30 Oct.
  - `preset applies at once` — single and range: click preset `last5` → `{ kind: 'preset', id: 'last5' }`, closed.
  - `range endpoints on any day` — range mode with `isSelectable` accepting only 20 Nov: click 12 Nov then 29 Nov (neither selectable) → footer
    `12 Nov – 29 Nov · 18 days`, Apply enabled; Apply → `{ kind: 'range', from: '2026-11-12', to: '2026-11-29' }`.
  - `Apply disabled on an empty range` — same picker, click 21 Nov then 25 Nov → Apply disabled.
  - `range needs Apply` — two clicks alone → no `onChange`.
  - `Esc discards and focus returns to the chip` — open, click one endpoint, Esc → no `onChange`, popover gone, `document.activeElement` is the chip;
    reopen → no endpoint selected.
  - `Cancel discards` — same with the Cancel button.
  - `today is marked` — the 30 Nov cell has `aria-current="date"`.
  - `date-picker-imports.test.ts` — read every file in `components/DatePicker/`: no import specifier other than `react`, `react/…` and `./…`.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** to match `Pickers.dc.html` (open it; layout, chip, preset list, footer).
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): generic date picker`.

---

### Task 9: Overview

Spec §6 Overview, §5 (Grade order, Stale), §8. Mock: `Main.dc.html` (+ `html/Main.html`); `00-mock-audit.md` rows for Main.

**Files:**
- Create: `client/src/views/Overview/{OverviewView.tsx,Kpis.tsx,GradeGrid.tsx,Overview.css}`, `client/src/lib/rows.ts`,
  `test/client/sort-rows.test.ts`, `test/client/overview.test.tsx`
- Modify: `client/src/App.tsx` (route `overview` → `OverviewView`; rail order from `sortRows`)

**Interfaces:**
- Consumes: `RowsResponse`, `Meta`, `BoardSettings` (Task 7 hooks), `tierMode` (Task 5), `isStale`, `formatDay`, `todayLocal` (Task 7).
- Produces: `lib/rows.ts` — `type OverviewSort = 'worst' | 'newest' | 'name'`; `sortRows(rows: RowSummary[], sort): RowSummary[]` — groups in
  order: `ok` rows, then `no-run-record`, then `folder-not-found`; within the last two groups by name. Within `ok`: `worst` → grade F, D, C, B, A, then
  no grade (null/unknown), ties open C desc, open I desc, name asc; `newest` → latest `runId` desc, ties name; `name` → name asc
  (`localeCompare`). `vsPrior(row): { text: string; dir: 'up' | 'down' | 'eq' | 'first' }` — no prior → `first record`; better grade → `↑ D → C`;
  worse → `↓ B → C`; same → `= B`; a null grade shows `–` and ranks below F.

- [ ] **Step 1: Write failing tests**
  - `sort-rows.test.ts` — rows: `alpha` (B, C0 I1), `beta` (F), `gamma` (B, C1), `delta` (null grade), `eps` (no-run-record), `zeta`
    (folder-not-found), `aaa` (no-run-record) → `worst`: beta, gamma, alpha, delta, aaa, eps, zeta. `name`: alpha, beta, delta, gamma, aaa, eps,
    zeta. `newest` with runIds alpha `20261129T…`, beta `20261130T…`, gamma `20261101T…`, delta `20261120T…` → beta, alpha, delta, gamma, aaa, eps,
    zeta. `vsPrior` cases: (C, prior D) → `↑ D → C` up; (C, prior B) → `↓ B → C` down; (B, B) → `= B` eq; no prior → `first record`.
  - `overview.test.tsx` (jsdom, data passed as props or mocked fetch; today `2026-11-30`, staleDays 14):
    - fixture: four rows — three `ok` (two with open Importants, one with none) and one `no-run-record`.
    - subtitle `4 repos registered · 3 with a run record · newest audit 29 Nov`.
    - KPIs: `Repos audited` `3 / 4` with sub-line naming the no-record row; all audited → `all audited`; `Open Critical` total and the names of rows
      with Criticals; `Open Important` total with `across 2 repos`; `Stale audits` count with `last run over 14 days ago`.
    - grid columns are the eight dimensions in `meta.dimensions` order; a dimension not run shows `–`; a scoped row reads `brick › apps/web`; a run
      on 2026-11-10 shows the `stale` tag; tier/mode cell `deep · incremental`; quick-tier row `quick`.
    - no-run-record row text with K = 2: `registered · 2 markdown-only reports, no run record — shows here after its next /audit`; K = 0:
      `registered · no run record — shows here after its next /audit`; folder-not-found: `folder not found — /x/gone`; a row with 1 unreadable
      shows `1 unreadable` with the cause in its `title`.
    - changing the sort segment reorders rows and the rail and does not call `PUT /api/settings`.
    - clicking a row sets `location.hash` to `#/r/<id>`.
    - empty registry → `No repos yet. A repo appears here after its first /audit.`
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** to match `Main.dc.html` (header, KPI cards, grid, legend) with the spec's differences from `00-mock-audit.md`.
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): overview`.

---

### Task 10: Run view

Spec §6 Run, §7 run routes, §8. Mock: `Run.dc.html` (+ `html/Run.html`); `00-mock-audit.md` rows for Run.

**Files:**
- Create: `client/src/views/Run/{RunView.tsx,RepoHeader.tsx,Facts.tsx,ReportCards.tsx,Findings.tsx,FindingDetail.tsx,Run.css}`,
  `client/src/lib/findings.ts`, `client/src/lib/inlineMd.tsx`, `test/client/findings.test.ts`, `test/client/run-view.test.tsx`,
  `test/client/inline-md.test.tsx`
- Modify: `client/src/App.tsx`

**Interfaces:**
- Consumes: `RunDetail`, `RunListItem[]`, `RowSummary` (Task 6/7), `DatePicker` (Task 8), `tierMode`, `modeNote`, `modeOf` (Task 5), `formatDay`,
  `routeHref` (Task 7).
- Produces:
  - `RepoHeader` (shared with Trends): crumb `Overview / <name>`, name, `<path> · <scope>`, a line slot, a picker slot, and the **Run / Trends**
    segment linking `#/r/<id>/run/<runId>` and `#/r/<id>/trends`.
  - `lib/findings.ts`: `type Tab = 'new' | 'open' | 'resolved' | 'refuted'`; `tabOf(status): Tab` (`new` → new; `still-open`, `carried-unchanged`,
    `carried-not-run` → open; `resolved`; `refuted`); `statusTag(f): string` (`still-open` → `re-checked`, `carried-unchanged` →
    `carried — file unchanged`, `carried-not-run` → `carried — <reason>`, others → the status); `tabRows(run, tab): Row[]` where unparsed lines are
    appended to `refuted` as `{ kind: 'unparsed', text }`; rows grouped by severity Critical, Important, Minor, report order inside;
    `tabCounts(run): Record<Tab, number>` (refuted includes unparsed); `initialTab(run): Tab | null` (first non-empty of new, open, resolved, refuted;
    null when all empty).
  - `inlineMd(text): ReactNode[]` — `` `code` `` → `<code>`, `**bold**` → `<strong>`, everything else plain text nodes; no HTML parsing.

- Behaviour beyond the spec's copy:
  - Route without `runId` → the latest run. A `findingId` selects that finding and its tab; an unknown `findingId` falls back to the initial tab.
  - Run picker: `DatePicker` single, value = this run's run day, presets `latest` / `previous` / `first` with their run days as hints (`previous`
    omitted when there is one run), `isSelectable` = day has a run in `/runs`. A picked day opens the newest run of that day.
  - Absent optional fields (a valid record may lack them): `commit` null → header omits that segment; `census` missing → LOC `–`; `cost` missing
    → agents `–`; `buckets` missing → the coverage line reads `no coverage ledger` and the buckets line is omitted; `summary` missing → no
    summary line; `tier` missing → header omits the tier segment; `overall` and the rest per Task 5.
  - Facts: Overall (`–` when null; `one-letter bump applied` sub-line when `bump`), mode (`tierMode` bold + `modeNote` sub-line, as the mock's
    fact at `Run.dc.html:103`), LOC (`<source> source · <total> total` formatted with thousands separators, or `<total> total`), dimensions
    `<R> run · <S> skipped`, `<agents> agents`, prior run (link with its date) or `first record`, **Markdown report** link
    `/api/rows/<id>/runs/<runId>/report` with `target="_blank" rel="noopener"`.
  - Report cards: in `meta.dimensions` order for `dims.run`; coverage line `read <round(readShare*100)>% of <inScope>` or `no coverage ledger` when
    `readShare` is null; buckets line `<changed> changed · <dependents> importers · <sample> re-checked` for delta, `full run — <reason>` for full.
    Muted cards for `dims.skipped` with reason. Then `Not in this run: a, b, c` (no reason) when non-empty.
  - States: `no-run-record` → the Overview row text; `folder-not-found` → `folder not found — <path>`; API 404 `No such run.` → that text and a link
    `Latest run` to `#/r/<id>`; `No such repo.` → that text.

- [ ] **Step 1: Write failing tests**
  - `findings.test.ts` on the base fixture: `tabCounts` → `{ new: 3, open: 3, resolved: 2, refuted: 2 }` (1 refuted finding + 1 unparsed);
    `statusTag` of the carried-not-run finding → `carried — auditor at line cap`; `tabRows(run,'new')` order: the Important finding first, then the
    two Minors in report order; `tabRows(run,'refuted')` last item is `{ kind: 'unparsed', text: 'bugs | server/lib/usage.ts | no line number in
    this auditor line' }`; `initialTab` → `new`; a run with only resolved findings → `resolved`; no findings and no unparsed → null.
  - `run-view.test.tsx` (jsdom, fetch mocked with the base fixture as `RunDetail`, `meta.dimensions` the eight):
    - header `30 Nov · deep · f791402` with `RunDetail.runDay` `2026-11-30` while the record's `date` stays `2026-11-29` (run day from `runDay`,
      not `date`), crumb `Overview / claude-agents-dashboard`.
    - `strippedRun()` (Task 4) as `RunDetail.run`, `runDay` `2026-11-30` → renders without throwing: header `30 Nov` (no tier, no commit
      segment), Overall `–`, LOC `–`, agents `–`, the fe-be card `no coverage ledger` with grade `–`.
    - facts: `B` with `one-letter bump applied`; `deep · incremental` and `security ran full — census unavailable for security`;
      `66,683 source · 189,949 total`; `4 run · 1 skipped`; `9 agents`; `first record` when `prior` is null; report link href.
    - cards in order fe-be, runtime, docs, security; security card `no coverage ledger`; fe-be card `read 40% of 300`; skipped card `db` with
      `no datastore in scope`; line `Not in this run: architecture, tests, bugs`; that line absent when every dimension ran or was skipped.
    - initial tab New with its first row selected; tab labels carry counts `New 3`, `Still open 3`, `Resolved 2`, `Refuted 2`; empty tab shows
      `None.`; a run with no findings and no unparsed shows `No findings in this run.` and no tabs.
    - `detail renders text, not HTML` — a finding whose `claim` is `<img src=x onerror=alert(1)>` and `evidence` `<b>x</b>` → the panel's text
      contains those literal strings and the DOM has no `img` or `b` element from them.
    - route with `findingId` of the resolved finding → Resolved tab active, that finding in the panel.
    - run picker: days 27 and 29 Nov selectable when `/runs` lists them, 28 disabled.
    - states: 404 `No such run.` → text + `Latest run` link; `no-run-record` row → the registered text; folder-not-found → `folder not found — <path>`.
  - `inline-md.test.tsx` — ``"run `pnpm test` **now** <script>"`` → one `code`, one `strong`, and the literal text `<script>`; no `script` element.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** to match `Run.dc.html`, with the `00-mock-audit.md` differences (security card, Not-in-this-run without reason, Markdown
  report as plain text, unparsed in Refuted).
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): run view`.

---

### Task 11: Trends view

Spec §6 Trends, §7 trends route. Mock: `Trends.dc.html` (+ `html/Trends.html`); `00-mock-audit.md` row for Trends.

**Files:**
- Create: `client/src/views/Trends/{TrendsView.tsx,GradeMatrix.tsx,OpenBars.tsx,AgingList.tsx,Trends.css}`, `client/src/lib/range.ts`,
  `test/client/range.test.ts`, `test/client/trends-view.test.tsx`
- Modify: `client/src/App.tsx`

**Interfaces:**
- Consumes: `TrendsResponse`, `RunListItem[]` (Task 6), `RepoHeader` (Task 10), `DatePicker` (Task 8), `last30`, `ageLabel`, `daysBetween`,
  `todayLocal`, `formatDay` (Tasks 5, 7), `statusTag` (Task 10), `routeHref`.
- Produces: `lib/range.ts` — `RANGE_PRESETS = [{ id: 'last5', label: 'Last 5 runs' }, { id: 'last10', label: 'Last 10 runs' }, { id: 'last30d',
  label: 'Last 30 days' }, { id: 'all', label: 'All runs' }]`; `rangeQuery(range: RangeValue, today: string): string` — `last5` → `last=5`,
  `last10` → `last=10`, `all` → `last=all`, `last30d` → `from=<today-29>&to=<today>`, `{from,to}` → `from=…&to=…`.
- Behaviour beyond the spec's copy:
  - Range: route range, else Board setting `trendsRange`. Picker label: the preset's label, or `formatRange` text for a custom range.
  - Subtitle: `<shown> of <total> run records shown`, then ` · <K> older audits are markdown-only and can't be charted` when `mdOnly > 0`, then
    ` · <U> unreadable` when `unreadable > 0`.
  - Matrix: columns headed `<formatDay(runDay)> · <tier>`; rows `overall` then `meta.dimensions`; carried cells outlined (a CSS class + `title`
    "carried from an earlier run"); null → `–`.
  - Bars: plain SVG or CSS, stacked C/I/M with the total above; under them `+<new> new · −<resolved> resolved · <refuted> refuted`.
  - Aging: age = `daysBetween(firstSeen, today)` through `ageLabel`; clicking an item goes to `#/r/<id>/run/<runId>/f/<findingId>`.
  - States (spec: Run and Trends): a `no-run-record` row → the Overview row text in place of the page; `folder-not-found` → `folder not found —
    <path>`. Decided from the row's `state`, before the `columns: []` empty-range text.

- [ ] **Step 1: Write failing tests**
  - `range.test.ts` — `rangeQuery({ preset: 'last30d' }, '2026-11-30')` → `from=2026-11-01&to=2026-11-30`; `last5` → `last=5`; `all` →
    `last=all`; `{ from: '2026-11-12', to: '2026-11-29' }` → `from=2026-11-12&to=2026-11-29`.
  - `trends-view.test.tsx` (jsdom, today `2026-11-30`, fetch mocked):
    - default range from settings `last10` → fetch URL contains `last=10`; route `?range=last30d` → `from=2026-11-01&to=2026-11-30`.
    - subtitle `3 of 7 run records shown · 2 older audits are markdown-only and can't be charted · 1 unreadable`; with `mdOnly` 0 and
      `unreadable` 0 → `3 of 7 run records shown`.
    - matrix: three columns oldest left; a carried cell has the carried class; a null cell `–`; row labels overall then the eight dimensions.
    - bar totals `6`, `4`, `2` for open `{1,2,3}`, `{0,1,3}`, `{0,0,2}`; line `+3 new · −2 resolved · 1 refuted`.
    - aging: item with `firstSeen` `2026-11-29` reads `1 day`; `2026-11-20` reads `10 days`; click → hash `#/r/<id>/run/<runId>/f/<findingId>`.
    - `no-run-record` row (K = 2) → `registered · 2 markdown-only reports, no run record — shows here after its next /audit`, not
      `No runs in this range.`; `folder-not-found` row → `folder not found — /x/gone`.
    - `columns: []` on an `ok` row → `No runs in this range.` and the picker still present; open-free newest run → aging `None.`; one column →
      matrix and bars draw.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** to match `Trends.dc.html`.
- [ ] **Step 4: Run** `pnpm test` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): trends view`.

---

### Task 12: Settings view

Spec §6 Settings, §7 settings and registry routes, §8. Mock: `Settings.dc.html` (+ `html/Settings.html`); `00-mock-audit.md` rows for Settings.

**Files:**
- Create: `client/src/views/Settings/{SettingsView.tsx,DisplayPane.tsx,BoardPane.tsx,ReposPane.tsx,Settings.css}`, `test/client/settings-view.test.tsx`
- Modify: `client/src/App.tsx`

**Interfaces:**
- Consumes: `useDisplaySettings`, `THEMES`, `FONT_SCALES` (Task 7), `useBoardSettings` (Task 7), `RegistryView` (Task 4), `Meta.projectsRoot`.
- Behaviour beyond the spec's copy:
  - Display pane: theme cards (five, BM labels), Density Comfortable / Compact, Text size 90 / 100 / 110 / 120 %, Content width Fixed / Full;
    applies instantly; persisted under `audit-manager.settings`.
  - Board pane: Stale after `7 days`/`14 days`/`30 days`/`60 days`; Overview sort `Worst first`/`Newest run`/`Name`; Trends range from
    `RANGE_PRESETS`; Projects folder (from `/api/meta`) read-only with `mounted read-only · change in .env, then restart`. Each change → `PUT` with
    that one field. On error the control returns to the last saved value and the pane shows the API's message (Review Focus 5).
  - Registered repos: one row per entry (name, folder, `folder not found` pill when `folderFound` false), **Remove** → inline confirm (`Remove` /
    `Cancel`) → `DELETE /api/registry/:id` → the app reloads rows (the repo leaves rail and Overview). Remove disabled (with the banner) when the
    registry is unreadable. A failed DELETE shows its message on that row.

- [ ] **Step 1: Write failing tests** (`settings-view.test.tsx`, jsdom, fetch mocked):
  - theme card `Graphite` click → `document.documentElement.dataset.theme === 'graphite'` and localStorage `audit-manager.settings` holds it.
  - Stale after options exactly `7 days, 14 days, 30 days, 60 days`, `14 days` selected by default; choosing `30 days` sends `PUT /api/settings`
    body `{"staleDays":30}`.
  - saved `staleDays: 30`; choose `60 days`; `PUT` answering 500 `{ message: 'Could not save settings.json — EACCES' }` → select back on
    `30 days` (the saved value, not the default), message shown in the Board pane.
  - Projects folder shows `meta.projectsRoot` and `mounted read-only · change in .env, then restart`; it is not an input.
  - Remove: first click shows the confirm, `Cancel` hides it without a request; confirm → `DELETE /api/registry/<id>` then rows refetched.
  - an entry with `folderFound: false` shows `folder not found`; a scoped entry shows `brick › apps/web`.
  - unreadable registry → Remove buttons disabled.
- [ ] **Step 2: Run** — expected FAIL.
- [ ] **Step 3: Implement** to match `Settings.dc.html` (three panes, note under the repos table as mocked).
- [ ] **Step 4: Run** `pnpm test`, `pnpm run typecheck`, `pnpm run build` — expected PASS.
- [ ] **Step 5: Commit** `feat(board): settings view`.

---

### Task 13: Live run and `/ui-verify`

Spec §10 Visual. Mocks: all five `.dc.html` files and `00-mock-audit.md`.

**Files:** fixes only, on whatever files the check flags.

- [ ] **Step 1: Seed fixture data** in a scratch `AM_HOME` (never the user's `~/.audit-manager`): register three tmp repos with `register.mjs` —
  one with three run records built from the skill fixture (distinct runIds and days, one skipped dimension in the middle run, one with a Critical),
  one scoped entry, one md-only — and one missing folder (register it, then delete the folder: `register.mjs` refuses a missing path).
  Long names (≥40 chars) and a 4-digit open count in one row, to check overflow.
- [ ] **Step 2: Start** `AM_HOME=<scratch> pnpm run dev` and `pnpm run dev:web` in the background, recording each pid; open
  http://localhost:5179 in the built-in browser.
- [ ] **Step 3: Run `/ui-verify`** against `docs/design/mockups/` (Main, Run, Trends, Settings, Pickers),
  with `00-mock-audit.md` as the list of intended differences; check each of the five themes once on Overview.
- [ ] **Step 4: Fix** each defect it reports on the branch, re-run the affected tests and `pnpm test`.
- [ ] **Step 5: Stop** the two servers by their recorded pids. Commit fixes as `fix(board): match the mocks` (files by path).
