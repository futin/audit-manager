# CI and releases

Both are thin callers of [futin/release-kit](https://github.com/futin/release-kit) at `@v1`, the same callers backlog-manager runs. Design:
`docs/superpowers/specs/2026-12-01-ci-release-design.md`.

## The gate

`.github/workflows/ci.yml` runs on every PR into `main` (opened, synchronize, reopened, **edited**) and on every push to `main`. It reports four contexts:

| Context | What it checks |
|---|---|
| `ci / checks` | `pnpm typecheck`, `pnpm build`, `pnpm test` (both suites: the node skill tests and Jest) |
| `ci / pr-title` | the PR title is a Conventional Commit; on `feat` / `fix` / `perf` the body's `## What's new` section is not empty |
| `ci / skills` | nothing here — no `skills-command` is passed, because `pnpm test` already runs the skill suite; it reports green |
| `tests-sync / check` | PRs only (a push to `main` has no base to diff, so it reports green there). Installs and runs the plan's suites with coverage (`.tests-sync/plan.json`), then fails when a suite fails or a source the PR changed is below the plan's thresholds (lines 80, branches 70). Fix: add tests; `node skills/tests-sync/tools/tests-sync.mjs check --base origin/main --measure` reproduces it locally |

`## What's new` lives in `.github/pull_request_template.md`. To release a PR with nothing user-visible, write `None` (or `None — <reason>`) on its own line
in that section: the check passes and the release shows no notes for it.

The fourth context comes from a second release-kit caller job, `tests-sync`, which calls `tests-sync.yml@v1` (release-kit README §Adopting the tests-sync
gate) with `tool-ref` set to the PR's head sha, so a PR that changes `skills/tests-sync` is gated by its own version of the tool, and `measure: true`, so it
gates on numbers measured on the PR, not on the committed stamp.

**The tests-sync plan and stamp.** Measure mode, not the stamp, because release-kit's bump PRs (release-kit README §Bump PRs) change `package.json` and
`pnpm-lock.yaml`, both plan `config` files, and cannot re-stamp: in stamp mode each bump would fail the check and leave every source on `main` stale. So no
PR has to re-stamp. `.tests-sync/snapshot.json` stays as a record that `/tests-sync` (`measure --stamp`) refreshes when wanted; a stale one does not affect
the gate, and a conflict on it is resolved by re-stamping, never by hand. The plan's suites mirror `package.json`, and CI now runs them: the `skill`
suite's globs must match `test:skill`, and the `app` suite's env must match `test:app`. JSON takes no comment, so the rule lives here and in the skill;
change the script and the suite in the same commit. Each suite (and the plan's `setup`) is bounded by the plan's `timeoutMinutes`, 30 when unset as it is
here: a suite that runs past it is killed with its whole process tree and fails the check with `timed out after <N> min`.

**Enforced** on `main` by release-kit's `main-pr-only` ruleset, applied 2026-12-03 with `scripts/apply-repo-settings.sh futin/audit-manager`: changes land only
by PR, `ci / checks`, `ci / pr-title` and `ci / skills` must pass on a branch up to date with `main`, history stays linear, and `main` cannot be force-pushed or
deleted. `tests-sync / check` is **not** required — the ruleset is shared across release-kit callers and names only the three `ci / …` contexts — so a red stamp
does not block a merge or an auto-merge; read it before merging. The script also set the merge settings below, `allow_auto_merge` included, so
`gh pr merge --auto` waits for the three required checks. After release-kit changes its ruleset, re-run the script (`--dry-run` first): it finds `main-pr-only`
by name and updates it in place. Rulesets need GitHub Pro or a public repo; this one is public.

## Releases

`.github/workflows/release.yml` runs nightly at 04:17 UTC (off the hour: GitHub drops top-of-hour schedules) and on `workflow_dispatch`. In `rollup` mode a
run cuts **one** annotated `vX.Y.Z` tag and GitHub Release for every releasing PR merged since the last tag, bumped by the largest type among them, with
one notes section per scope. The tag message is the only place the version lives; `package.json` `version` is not read.

| PR title | While major = 0 | From 1.0.0 |
|---|---|---|
| `feat` | minor | minor |
| `fix`, `perf` | patch | patch |
| `!` after type or scope, or `BREAKING CHANGE: ` in the body | minor | major |

Any other type (`docs`, `chore`, `test`, `refactor`, `ci`, `build`) cuts nothing; a night with only those ends green with no tag.

## Re-running

- **The gate:** editing the PR title or body re-runs it (the `edited` trigger), so fixing a title or filling `## What's new` turns `ci / pr-title` green.
- **A release:** `gh workflow run release.yml -f sha=<commit on main>` (or the Actions tab). It is idempotent — a tag that already has its Release is left
  alone, a tag missing its Release only gets the Release — and releases every unreleased commit up to `sha`. No `sha` means the branch head.

## Baseline

Until a version tag exists the release workflow releases nothing and ends green with `no baseline tag`. Once, after the PR that adds the workflows is
merged, tag the `main` commit that carries them, push the tag, and dispatch once to create the baseline's Release:

```bash
git tag -a v0.1.0 <sha> -m "Baseline — versioning starts here" --cleanup=verbatim
```

```bash
git push origin v0.1.0
```

```bash
gh workflow run release.yml -R futin/audit-manager
```

The tag's subject is the release title the board's drawer shows.

## Repo settings

The merge settings from release-kit's `scripts/apply-repo-settings.sh`, without its ruleset call — for a repo that cannot take the ruleset (see
*Enforced*); `apply-repo-settings.sh` sets them along with it:

```bash
gh api -X PATCH repos/futin/audit-manager -F allow_squash_merge=true -F allow_merge_commit=false -F allow_rebase_merge=false -F delete_branch_on_merge=true -F allow_auto_merge=true -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY
```

Squash-only matters: the release reads one commit per PR on `main`.

## The board

`GET /api/releases` (`server/src/releases/`) reads this checkout's tags through release-kit's `createReleasesReader` — in Docker, the bind-mounted
checkout at `/app` with its `.git`. The rail's version chip is ui-kit's `VersionChip`, fed by ui-kit's `useWhatsNew`: `vX.Y.Z` on a tag, `vX.Y.Z+N` N commits
past it, a dot while a release newer than the last one you opened exists (`localStorage` key `am.releases.lastSeen`). Clicking it opens ui-kit's What's new
drawer. With no tag, or a failed read, there is no chip.

<!-- docs-sync:
  sources:
    - .github/
    - package.json
  kind: workflow
  verified: d8fa463fba7003a653d0a51f55e7abbaf593ed97
-->
