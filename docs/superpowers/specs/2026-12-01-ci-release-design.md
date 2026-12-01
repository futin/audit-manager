# CI + releases, and the What's new drawer — design

Date: 2026-12-01 · Status: draft · Size: small change (short design)

## Intent

Give audit-manager the same CI gate and release pipeline backlog-manager (BM) runs, so every PR is checked and every `feat`/`fix`/`perf` merge ends up in a
versioned GitHub Release — and make the rail's version chip open the same What's new drawer BM shows, so a user can see what changed.

## Goals

- PRs into `main` run release-kit's gate: `ci / checks`, `ci / pr-title` (Conventional Commits title, `## What's new` required on feat/fix/perf),
  `ci / skills`.
- A nightly rollup release (04:17 UTC, like BM) plus on-demand `workflow_dispatch`, tagging `vX.Y.Z` and publishing a GitHub Release.
- The rail chip shows the version from the newest tag (not `package.json`), carries BM's unseen-release dot, and clicking it opens ui-kit's
  `ReleasesDrawer`.

## Non-goals

- No `main-pr-only` ruleset: the repo is private and rulesets need GitHub Pro or a public repo (API answered 403). Checks run and show on PRs but are not
  enforced. Revisit if the repo goes public.
- No BM-style scoped CI (`ci-scope.mjs`): audit-manager's suite is small; the gate runs everything.
- No new canvas mock: the drawer's markup is ui-kit's, shared by every app.

## Anti-goals

- Copying release logic into this repo. Reading tags, notes rendering, drawer markup and the dot all stay in release-kit / ui-kit.
- The board writing anything: `/api/releases` only reads this checkout's own tags.

## Approaches

1. **Thin callers of release-kit + ui-kit, as BM does (picked).** Two workflow callers, `release-kit` dependency for the server reader, ui-kit's
   `useWhatsNew` + `ReleasesDrawer` on the client. Every fix in the kits reaches this app by a version bump.
2. Hand-rolled workflows and a local drawer. Rejected: duplicates what the kits exist to share, and drifts from BM.
3. Per-PR release on merge (release-kit's default mode). Rejected by the user in favour of BM's nightly rollup.

## Decided

- **CI** — `.github/workflows/ci.yml` calling `futin/release-kit/.github/workflows/ci-node.yml@v1`, job id `ci`, no `name:`, triggers incl. `edited`,
  `require-notes: true`, `check-commands`: `pnpm typecheck`, `pnpm build`, `pnpm test`.
- **Release** — `.github/workflows/release.yml` identical in shape to BM's (schedule `17 4 * * *`, dispatch with `sha`, `contents: write` +
  `pull-requests: read`, `concurrency: release` not cancelled, `mode: rollup`, `kit-ref: v1`).
- **PR template** — `.github/pull_request_template.md` modelled on BM's, with `## What's new` directly above `## Why this shape`, adapted to this repo's
  folders and test commands.
- **Repo settings** — squash-only merge applied by hand with `gh` (not `apply-repo-settings.sh`, which also creates the ruleset). Asked before running.
- **Baseline tag** — annotated `v0.1.0` on the `main` merge commit that carries the release workflow, pushed after merge, then one dispatch to create its
  Release. Asked before pushing.
- **Server** — `release-kit` dependency pinned to the tag BM uses (`v1.4.0`); a `ReleasesModule` with `GET /api/releases` built on
  `createReleasesReader`, rooted at this server's own checkout (`AM_RELEASES_ROOT` test seam, else `findRepoRoot` from the server's own files). Compose
  already bind-mounts the checkout (with `.git`) at `/app`.
- **Client** — `useWhatsNew({ storageKey })` in the shell; the chip's label and dot come from it; click → `show()`; drawer rendered by the shell, not inside
  the rail (BM's reason: a transformed ancestor breaks `position: fixed`). Escape is left to ui-kit's drawer: this app has no dialog stack to conflict with.
- **Shared types** — `ReleasesResponse` from ui-kit, not redeclared.

## Left to the builder

- Storage key name (e.g. `am.releases.lastSeen`).
- Whether `/api/meta` keeps `version` (the chip stops using it); drop it if nothing else reads it.
- `narrow` for the drawer: ui-kit's `useMediaQuery` at BM's 700 px breakpoint, since this app has no narrow hook.
- Rail foot when no tag exists yet (before the baseline): no chip, the status dot and registry count unchanged.
- Docs: a short `docs/workflows/ci.md` (gate, releases, re-running, baseline, why no ruleset) and a `00-mock-audit.md` row noting the drawer is ui-kit's.
- CI-only setup the suites need (e.g. a git identity for the skill tests' fixture repos) — find out on the first PR run.
