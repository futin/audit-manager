# CI + releases and the What's new drawer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** release-kit's PR gate and nightly rollup releases for audit-manager, and a rail version chip (from git tags) that opens ui-kit's What's new drawer.

**Architecture:** Two thin workflow callers of `futin/release-kit@v1`, a Nest `ReleasesModule` serving `GET /api/releases` through release-kit's
`createReleasesReader`, and ui-kit's `useWhatsNew` + `ReleasesDrawer` wired in the client shell, as backlog-manager (BM) does.

**Tech Stack:** GitHub Actions (reusable workflows), NestJS 11, React 18, Jest + supertest + Testing Library, `release-kit` v1.4.0, `ui-kit` v0.4.0.

**Spec:** `docs/superpowers/specs/2026-12-01-ci-release-design.md`

**This plan gives behaviour, signatures and exact test cases, not literal code** (user's standing rule): where a step shows no body, write it; disagree with
the plan when the code says otherwise and say why in the commit.

## Global Constraints

- Authored prose wraps at 160 columns; commit bodies at 72. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Nothing under `skills/` imports app dependencies (`release-kit` is an app dependency, root `package.json` only).
- Workflow job id is `ci` / `release`, no job sets `name:`; `kit-ref: v1` equals the `@v1` on `uses:`.
- No ruleset, no `apply-repo-settings.sh` run, no tag push, no repo-settings PATCH in this branch — those are post-merge, user-approved steps (spec §Decided).
- The board never writes: `/api/releases` only reads this checkout's tags.
- `ReleasesResponse` comes from `release-kit` on the server and `ui-kit` on the client; never redeclared in `shared/types.ts`.
- Tests: `pnpm test` (both suites), `pnpm typecheck`, `pnpm build` must all be green at the end of every task.

## Review Focus

1. A checkout with no annotated `vX.Y.Z` tag (today's state until the baseline) → `/api/releases` answers the empty shape, the rail shows no chip, nothing
   else in the rail foot changes.
2. `/api/releases` failing (network error / 500) → no chip, no crash, rest of the shell renders.
3. HEAD past the newest tag → chip reads `vX.Y.Z+N`, not `vX.Y.Z`.
4. Server started inside a linked worktree (`.git` is a file) → reader still finds the repo root (release-kit's `findRepoRoot` handles the file case).
5. Escape with the drawer open closes the drawer only; focus returns to the chip.

---

### Task 1: `GET /api/releases`

**Files:**
- Modify: `package.json` (add `"release-kit": "github:futin/release-kit#v1.4.0"` to `dependencies`), `pnpm-lock.yaml` (via `pnpm install`)
- Create: `server/src/releases/releases.service.ts`, `server/src/releases/releases.controller.ts`, `server/src/releases/releases.module.ts`
- Modify: `server/src/app.module.ts` (import `ReleasesModule` before `...clientDistModules()`)
- Test: `test/server/releases.e2e.test.ts`

**Interfaces:**
- Produces: `GET /api/releases` → `ReleasesResponse` (`{ current: { version: string; ahead: number } | null; releases: Release[] }`, release-kit's shape).
- Produces: `export function releasesRoot(): string | null` — `process.env.AM_RELEASES_ROOT || findRepoRoot(__dirname)` (release-kit's `findRepoRoot`, NOT the
  private one in `server/src/skill/skill.ts`). Read per call, so tests set the env after boot.
- Controller is `@Controller('releases')` (the global `api` prefix is set in `server/src/app.setup.ts:15`).
- Service builds one reader: `createReleasesReader({ root: releasesRoot })` with release-kit's default git port (10 s bound). This app has no git runner
  of its own, so no port is passed. Doc comment on the service names the spec and says why the memo is the kit's.

- [ ] **Step 1: Write failing tests** in `test/server/releases.e2e.test.ts`, booting with `bootApp` from `test/fixtures.ts` and setting
  `process.env.AM_RELEASES_ROOT` per test (restore in `afterEach`). Fixture repos: `mkdtempSync` git repos, every git call with
  `-c user.name=t -c user.email=t@t`, tags made with `git tag -a <v> <sha> -m <msg> --cleanup=verbatim`. Cases:
  - `a folder that is not a checkout answers the empty shape` → `{ current: null, releases: [] }`.
  - `a checkout with commits and no tags answers the empty shape`.
  - `a lightweight v9.9.9 tag is not a release` → empty shape.
  - `baseline only, HEAD on it` → `current` `{ version: '3.4.5', ahead: 0 }`, `releases.length` 1, `releases[0].version` `'3.4.5'`.
  - `two commits past the newest tag` → `current.ahead` 2 (Review Focus 3).
  - `a linked worktree (.git is a file) reads the main checkout's tags` → `git worktree add` from the fixture, one commit in the worktree, point
    `AM_RELEASES_ROOT` at it → `current` `{ version: '3.4.5', ahead: 1 }` (Review Focus 4).
  - `releasesRoot() with the env unset is this checkout's root` → equals the repo root found by walking up for `.git` (dir or file) from the test file,
    so the private `pnpm-workspace.yaml` finder would only pass by coincidence of layout; and release-kit's `findRepoRoot` on an `mkdtemp` dir with no
    `.git` above it answers `null`.
  Fixture tags use versions the real repo will not carry: baseline `v3.4.5`, later `v3.5.0` — never `0.1.0`.
- [ ] **Step 2: Run** `pnpm exec jest test/server/releases.e2e.test.ts` → FAIL (404 / module not found).
- [ ] **Step 3: Add the dependency** (`pnpm add github:futin/release-kit#v1.4.0`), then implement the three files and register the module.
- [ ] **Step 4: Run** the file again → PASS; then `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(server): serve this checkout's releases` (stage the five server files, the test, `package.json`, `pnpm-lock.yaml`).

### Task 2: Version chip opens the What's new drawer

**Files:**
- Modify: `client/src/App.tsx` (shell: `useWhatsNew`, render drawer beside `<SideRail>`, not inside it)
- Modify: `client/src/components/SideRail.tsx:66-70` (chip from a new `releases` prop; drop `noop` and the `meta.version` label)
- Create: `client/src/components/ReleasesDrawer.tsx` (thin wrapper: `narrow` from ui-kit's `useMediaQuery('(max-width: 700px)')`, ui-kit owns Escape)
- Modify: `shared/types.ts:86` (`Meta` loses `version`), `server/src/meta/meta.controller.ts` (stop reading `package.json`), `test/server/meta.e2e.test.ts`
  (drop the version assertion; rename the case to `reports projects root and the eight dimensions in order`), and the typed `Meta` literals carrying
  `version` in `test/client/{app-shell,overview,run-view,settings-view,trends-view}.test.tsx`; the `getByText('v0.1.0')` assertion at
  `test/client/app-shell.test.tsx:66` is removed (the chip now comes from `/api/releases`)
- Test: `test/client/app-shell.test.tsx` (extend `mockApi` to answer `/api/releases`; add cases)

**Interfaces:**
- Consumes: `GET /api/releases` (Task 1).
- Produces: `SideRail` prop `releases?: { label: string; dot: boolean; onOpen: () => void } | null`; chip renders only when it is set.
- Storage key: `const RELEASES_LAST_SEEN_KEY = 'am.releases.lastSeen'` in `App.tsx`, passed to `useWhatsNew({ storageKey })`.
- Grep first: if anything other than `SideRail` reads `meta.version` (`grep -rn 'meta.version\|\.version' client/src server/src test`), keep `Meta.version` and
  say so in the commit; at plan time `SideRail.tsx:68` is the only reader.

- [ ] **Step 1: Write failing tests** in `test/client/app-shell.test.tsx` (default `mockApi` answers `/api/releases` with an empty shape unless a case
  passes one; clear `localStorage` in `beforeEach`). Cases:
  (ui-kit's `VersionChip` names its button `What's new — <label>`, plus `, new release` when the dot shows — `ui-kit/src/releases/VersionChip.tsx:20`.)
  - `no release yet: no version chip, registry line unchanged` → no button named `/^What's new/`; `registry · 3 repos` present (Review Focus 1).
  - `releases read fails: no chip, shell still renders` → `/api/releases` rejects; rows and `registry · 3 repos` render (Review Focus 2).
  - `chip shows the tag version with commits ahead` → `current: { version: '0.2.0', ahead: 3 }`, one release `0.2.0` → button named
    `What's new — v0.2.0+3`.
  - `chip on the tag shows no +N` → `ahead: 0` → button named `What's new — v0.2.0`.
  - `clicking the chip opens the What's new drawer with the release` → dialog named `What's new` appears and contains the release's title.
  - `Escape closes the drawer and focus returns to the chip` → `chip.focus()`, click, `keyDown(document, { key: 'Escape' })` → dialog gone and
    `expect(chip).toHaveFocus()` (Review Focus 5; `fireEvent.click` does not focus, user-event is not installed).
  - `first visit seeds last-seen and shows no dot; a newer release shows the dot` → seed `localStorage['am.releases.lastSeen'] = '0.1.0'` with newest
    `0.2.0` → button named `What's new — v0.2.0, new release`; with no stored key and newest `0.2.0` → `What's new — v0.2.0` and the key is then
    `'0.2.0'`.
  Use release fixtures with `formatReleaseDate`-safe ISO dates; read ui-kit `src/types.ts` for the `Release` fields.
- [ ] **Step 2: Run** `pnpm exec jest test/client/app-shell.test.tsx` → new cases FAIL.
- [ ] **Step 3: Implement** the wrapper, the `SideRail` prop and the shell wiring; drop `Meta.version` (server, shared type, meta test).
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`, `pnpm build` → all green.
- [ ] **Step 5: Commit** `feat(board): version chip opens What's new`.

### Task 3: CI and release workflows, PR template, docs

**Files:**
- Create: `.github/workflows/ci.yml` — BM's `ci.yml` shape (triggers `opened, synchronize, reopened, edited` on PRs into `main` + push to `main`,
  `permissions: contents: read`, BM's concurrency block), `uses: futin/release-kit/.github/workflows/ci-node.yml@v1`, `with: require-notes: true`,
  `kit-ref: v1`, `check-commands` = `pnpm typecheck`, `pnpm build`, `pnpm test` (one per line). Header comment: required contexts, no ruleset (private repo,
  spec §Non-goals), `ci / skills` runs nothing.
- Create: `.github/workflows/release.yml` — copy of BM's `release.yml` (schedule `17 4 * * *`, `workflow_dispatch` input `sha`, `contents: write` +
  `pull-requests: read`, `concurrency: { group: release, cancel-in-progress: false }`, `mode: rollup`, `kit-ref: v1`); comments re-pointed at
  `docs/workflows/ci.md`.
- Create: `.github/pull_request_template.md` — BM's template adapted: scopes `board, server, skill, bin, docs`; `## What's new` directly above
  `## Why this shape`; groups **Server / Client / Skill / Docs**; verification line `pnpm test` · `pnpm typecheck` · `pnpm build`; drop BM-only optional
  sections (Jira/GitHub API facts, plugin:sync wording becomes `pnpm run plugin:sync` after a `skills/` change).
- Create: `docs/workflows/ci.md` — the gate (three contexts, `require-notes`, `None` opt-out), why no ruleset, releases (title → bump table from release-kit
  README, rollup nightly 04:17 UTC), re-running (the gate re-runs on `edited`; a release re-runs by dispatch with `sha`, idempotent), baseline (the exact `git tag -a v0.1.0 <sha> -m "Baseline — versioning starts here"
  --cleanup=verbatim` + push + dispatch), repo settings (the seven fields from the spec), the chip/drawer and `/api/releases`. Wrap at 160.
- Modify: `Dockerfile:16` comment — the API now shells out to git for `/api/releases` (that is why git and `safe.directory` matter to it too).
- Modify: `docs/design/mockups/00-mock-audit.md` — add spec key `CR` = this spec, and rows: `CR | all | rail version chip | "v0.1.0" | label from git tags
  via ui-kit chipLabel (vX.Y.Z, or vX.Y.Z+N past the tag), unseen-release dot, absent with no tag / failed read; click opens ui-kit's What's new drawer
  (no board — ui-kit markup)`.
- Modify: `CLAUDE.md` — one line: CI/release are release-kit callers, see `docs/workflows/ci.md`; PR titles are Conventional Commits.

- [ ] **Step 1: Validate YAML:** run `python3 -c 'import yaml,sys;[yaml.safe_load(open(f)) for f in sys.argv[1:]]'
  .github/workflows/*.yml` → exits 0 (skip with a note if PyYAML is missing). Diff each against BM's: `diff ../backlog-manager/.github/workflows/release.yml
  .github/workflows/release.yml` → only comment lines differ.
- [ ] **Step 2: Run** `pnpm test` → green (docs-only change otherwise).
- [ ] **Step 3: Commit** `ci: add release-kit gate and nightly releases`.

### Task 4: `/ui-verify`

- [ ] Run `/ui-verify` against `docs/design/mockups/Main.dc.html` (rail foot) with the dev stack, in three states: no tag (no chip), a temporary local
  annotated tag on HEAD in the worktree (chip `v0.1.0`, drawer opens, Escape closes, phone width ≤ 700 px drawer goes full-width), and one commit past it
  (`+1`). Delete the temporary tag afterwards (`git tag -d`, local only — never pushed). Fix defects on the branch.

## Review round 1 additions (folded into the tasks above at execution)

- Task 2 also tests: `/api/releases` answering 500 → no chip; the status dot still renders with no chip; `current` `0.2.0` with newest release `0.3.0`
  (label from `current`, dot from newest); the drawer shows the fixture title `feat(board): version chip` as ui-kit's `displayTitle` renders it; the
  seed and the dot are two separate cases.
- The `00-mock-audit.md` row moves from Task 3 to Task 2's commit (`.claude/rules/design.md`: audit rows land with the design change).
- Task 3: in `release.yml` the comment to re-point is BM's `docs/superpowers/specs/2026-10-16-release-versioning-design.md` reference; `ci.yml` may differ
  from BM's in `check-commands` and comments only; check job ids, no `name:`, `kit-ref` = `uses:` ref by eye.
- Task 4: the temporary tag is `v0.0.9` (never the real baseline's `v0.1.0`; tags are shared with the main checkout), the `+1` state tags `HEAD~1`, and
  the tag is deleted afterwards.
- Spec's "CI-only setup, find out on the first PR run" is post-plan: it happens when the PR opens.
