# CI + releases, and the What's new drawer — design

Date: 2026-12-01 · Status: draft · Size: small change (short design)

## Intent

Give audit-manager the same CI gate and release pipeline backlog-manager (BM) runs, so every PR is checked and every `feat`/`fix`/`perf` merge ends up in a
versioned GitHub Release — and make the rail's version chip open the same What's new drawer BM shows, so a user can see what changed.

## Goals

- PRs into `main` run release-kit's gate: `ci / checks`, `ci / pr-title` (Conventional Commits title, `## What's new` required on feat/fix/perf),
  `ci / skills`.
- A nightly rollup release (04:17 UTC, like BM) plus on-demand `workflow_dispatch`, tagging `vX.Y.Z` and publishing a GitHub Release.
- The rail chip shows the version from git tags, not `package.json`: ui-kit's `chipLabel` — `vX.Y.Z` when HEAD is on the nearest reachable tag,
  `vX.Y.Z+N` when HEAD is N commits past it (the usual state on `main` between nightly rollups). It carries BM's unseen-release dot, and clicking it
  opens ui-kit's `ReleasesDrawer`.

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
- **Repo settings** — the `settings` array of release-kit's `scripts/apply-repo-settings.sh` applied by hand with one `gh api -X PATCH repos/futin/audit-manager`
  (`allow_squash_merge=true`, `allow_merge_commit=false`, `allow_rebase_merge=false`, `delete_branch_on_merge=true`, `allow_auto_merge=true`,
  `squash_merge_commit_title=PR_TITLE`, `squash_merge_commit_message=PR_BODY`), without the script's ruleset call. Asked before running.
- **Baseline tag** — after merge, on the `main` commit (the squash of this PR) that carries the release workflow, exactly as release-kit's README and BM's `v0.1.0`:
  `git tag -a v0.1.0 <sha> -m "Baseline — versioning starts here" --cleanup=verbatim`, then `git push origin v0.1.0`, then one `workflow_dispatch` to
  create its Release. The tag subject is the release title the drawer shows. Asked before pushing.
- **Server** — `release-kit` dependency pinned to the tag BM uses (`v1.4.0`); a `ReleasesModule` with `GET /api/releases` built on
  `createReleasesReader`, rooted at this server's own checkout (`AM_RELEASES_ROOT` test seam, else release-kit's `findRepoRoot(__dirname)` — not the private `findRepoRoot` in `server/src/skill/skill.ts`, which keys on `pnpm-workspace.yaml` and throws). Compose
  already bind-mounts the checkout (with `.git`) at `/app`.
- **Client** — `useWhatsNew({ storageKey })` in the shell; the chip's label and dot come from it; click → `show()`; drawer rendered by the shell, not inside
  the rail (BM's reason: a transformed ancestor breaks `position: fixed`). Escape is left to ui-kit's drawer: this app has no dialog stack to conflict with.
- **Shared types** — `ReleasesResponse` from release-kit on the server and ui-kit on the client, not redeclared.
- **`ci / skills`** — no `skills-command` is passed, so it reports green without running; the skill suite runs inside `ci / checks` via `pnpm test`.

## Left to the builder

- Storage key name (e.g. `am.releases.lastSeen`).
- Whether `/api/meta` keeps `version` (the chip stops using it); drop it if nothing else reads it.
- `narrow` for the drawer: ui-kit's `useMediaQuery` at BM's 700 px breakpoint, since this app has no narrow hook.
- Rail foot with no chip data — no tag yet, a failed `/api/releases` read, or a checkout without `.git`: no chip, the status dot and registry count unchanged.
- Docs: a short `docs/workflows/ci.md` (gate, releases, re-running, baseline, why no ruleset) and `00-mock-audit.md` rows for every spec-over-mock difference: the drawer is ui-kit's, and the rail chip's label comes from tags (`+N`), carries the unseen dot and is absent with no chip data. Update the `Dockerfile` comment that says the API never shells out to git.
- CI-only setup the suites need — find out on the first PR run (fixture commits already pass their own git identity).
