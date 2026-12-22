# `dependencies` — a script-only audit dimension for vulnerable, deprecated and outdated packages — Design

**Status:** draft, 2026-12-22. Branch `feat/dependencies-dimension`.

Items marked **(call)** were decided by the author, not by the user. They are the ones to check first.

## Why

The user asked for a dimension that checks whether dependencies are out of date. Nothing does today: `security` sees only whether a lockfile exists and the
manifest's age. Measured on 2026-12-22:

- audit-manager: 21 direct dependencies behind, most by a major. 15 advisories over 5 packages, 1 critical (vite 5.4.21), all in dev dependencies.
- ixray: 81 advisories, 5 critical and 41 high, some in production packages (`fastify` > `find-my-way`, `fast-uri`).

## Decisions made by the user

1. **Risk first.** Vulnerable and deprecated packages drive the score. Being merely behind is Minor.
2. **Script only.** A new dimension with its own score, filed by a script, with no auditor agent.

## Goals

1. `/audit`, `/audit dependencies` and `/audit deep dependencies` score `dependencies` 0–100 with the existing formula.
2. The same registry data on the same commit always gives the same findings and score.
3. A check that could not run is never a score, and never erases the last good one.
4. `/improve dependencies to <n>` can raise the score and can end `reached`.

**Non-goals:** npm, yarn or other ecosystems; reachability analysis; license checks; unused dependencies (`architecture` files those); a scheduled check;
release-age or maintenance scoring.

**Anti-goals:** a harmless major bump that sinks the score; an offline run that shows an A; a repo's code run without the user's trust; a change that
makes every repo's coverage ledger stale.

## Approaches

| | What | Trade-off |
|---|---|---|
| **A. Script only — picked** | A script runs pnpm and files keyed findings, as docs-sync and tests-sync do | No auditor tokens, repeatable; cannot judge reachability |
| B. Script plus auditor | The same, then an agent adjusts severity by reachability | Fewer false alarms; tokens every run, a score that wobbles, real risk may be waved through |
| C. Inside `security` | No new dimension | Smallest; no own score or `/improve` target, and it drops the `security` score |

A can grow into B later: the script's findings would become the auditor's input.

## Behaviour

### When it runs

`dependencies` is appended last to `DIMENSIONS`. A new `SCRIPT_DIMENSIONS = ["dependencies"]` beside it names the dimensions that never get an auditor.

The census gains `scope.dependencies.files`: when `pnpm-lock.yaml` exists at the audited directory's root, every `package.json` the walk lists, sorted;
otherwise
an empty list. This needs no network and no trust.

| Condition | Outcome |
|---|---|
| No `pnpm-lock.yaml` at the audited root | Skipped, reason `no pnpm-lock.yaml at the audited root`; recorded `not-applicable`. Naming the dimension does not override this |
| Applicable, and requested or picked by recon | The script runs |
| The script could not check | Skipped, reason `not checked: <cause>` (below) |

Recon picks it by default whenever it is applicable **(call)**.

### The script

New `skills/audit/dependencies.mjs`, zero-dependency, `isMain` and `parseCli` like its siblings:

    node dependencies.mjs <repo> --state <dir> [--trusted]

It runs after recon and before `scope.mjs`, and only when the dimension was picked, so an audit of other dimensions makes no network call. It is not part of the
census, whose tools already use most of its five-minute limit.

It runs these two at the same time, each with a 60 s limit, from the audited directory:

- `pnpm audit --json`
- `pnpm outdated -r --format json`

The binary comes from `AUDIT_PNPM_BIN` (a path, or `""` for not installed), then `PATH`, never the repo's `node_modules`: the rule knip and jscpd follow. On a
timeout it stops only the children it started. It writes `<state>/dependencies.json` and nothing in the repo:

- `{ "status": "ran", "pnpm": "<version>", "checkedAt": "<ISO>", "findings": [...], "notCovered": [...] }`
- `{ "status": "not-checked", "reason": "<cause>" }`

Exit 0 for both, 2 for bad usage.

**Trust.** pnpm can execute a checkout's `.pnpmfile.cjs` and can switch to the version its `packageManager` names. So pnpm runs only with `--trusted`, under the
rule SKILL.md step 1 already has for knip.

**Privacy.** The two commands send package names and versions to the registry the repo is configured for. README says so.

**Success is parseable output, not the exit code.** pnpm exits 1 both when it finds something and when it fails. A result counts only when stdout parses and has
the expected shape: an object with an `advisories` object for audit, an object of package rows for outdated (`{}` means nothing behind).

| Cause | `reason` |
|---|---|
| No `--trusted` | `untrusted checkout` |
| No binary | `pnpm not installed` |
| Either command over 60 s | `pnpm audit timed out` / `pnpm outdated timed out` |
| Registry unreachable, or any other failure | `pnpm audit failed: <first error line, max 300 characters>`, same for outdated |
| Parsed, but not the expected shape | `unrecognised pnpm <version> output` |

If either command fails, the whole dimension is not checked **(call)**: half a check would score too high.

### Findings and severity

Advisory findings carry `dev`. A package counts as production when any of its advisory findings has `dev` false. Optional dependencies count as production.

| Case | Production | Dev-only |
|---|---|---|
| Critical advisory | Critical | Important |
| High advisory, or a severity this script does not know | Important | Minor |
| Moderate, low or info advisory | Minor | Minor |
| Deprecated (`isDeprecated`) | Important | Minor |
| Merely behind | one grouped Minor for the repo | same finding |

- **One finding per package**, key `deps:<package>`, whatever the number of advisories or installed versions. Its severity is the worst across its rows, each
  row judged with its own `dev` flag. A package both vulnerable and deprecated is one finding.
- **One grouped finding**, key `deps-behind`, for direct dependencies whose installed version is not the latest and that have no finding of their own.
  Why grouped: at about 0.45 penalty per Minor here, one each would put audit-manager near 42 (E) instead of 66 (C).
- `pnpm outdated` omits `current` when `node_modules` is missing. The installed version is then `wanted`, which is the lockfile's. So a fresh worktree gives the
  same result as an installed one.
- `pnpm outdated` covers direct dependencies only, so a deprecated transitive package is not reported. `notCovered` says so.
- A person accepts a risk with pnpm's own `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`, which `pnpm audit` honours. There is no second ignore list.

**Where a finding points.** At the `package.json` that declares the direct dependency, on that dependency's line. For a transitive package it is the direct
parent
from the first path after sorting. pnpm writes a workspace in a path as its directory with `/` replaced by `__` (`apps__api>fastify>find-my-way`), and the root
as
`.`. A path that matches no manifest points at the root `package.json:1`. The grouped finding points at the root `package.json:1`.

**Text**, on audit-manager's real data:

    Important | package.json:<line> | vite 5.4.21 has known vulnerabilities: 1 critical, 1 high, 6 moderate, 1 low (dev-only)
      evidence: deps: GHSA-p4f5-76q4-ffq7 (critical), … ; patched in >=6.4.6; via vite, @vitejs/plugin-react
    Minor | package.json:1 | 20 direct dependencies are behind their latest version (19 major, 1 patch)
      evidence: deps: @nestjs/core 11.2.12 → 12.7.4, react 18.3.1 → 19.3.1, … (+10 more)

Every evidence line starts `deps: `. Lists are sorted, show at most 5 advisories (worst first), 3 parents and 10 packages, then `(+N more)`. `patched in` quotes
the range of the worst advisory; `no patch yet` when there is none.

### Merging with the prior report

`census-findings.mjs` gets a third keyed source, `deps`, reading `<state>/dependencies.json`. Keys starting `deps:` and the key `deps-behind` belong to the
`dependencies` dimension. The existing merge rules apply: same key → `still-open`, no longer filed → `resolved`, dimension not run → `carried-not-run`.

Resolved texts: `deps: no longer vulnerable or deprecated`, `deps: no direct dependency behind`, `deps: duplicate of <id>`. The board's `verdictOf` gets the
prefix `deps:` with the tile label `Dependencies`. `docs/subsystems/run-json.md` lists the new keys and texts.

### Coverage and the score

- `scope.mjs` gives a script dimension no buckets, no shards and no ledger entries, on either tier. `full` and `serial` change nothing for it.
- `dispatch.mjs` prints `skip dependencies script-filed` without needing a flag. The evidence plan marks it census-only.
- `readShare` is 1, with `read` and `inScope` the number of manifests, because pnpm checks all of them. Without this the score would be provisional forever, and
  `/improve` could never end `reached`. This keeps both copies of the provisional rule unchanged **(call)**.
- Grading is unchanged. The dimension joins the overall mean and the "lowest + 15" cap like any other.

**`dimensions.md` does not change.** Each ledger entry stores a hash over the severity rubric, so editing even the rubric's "all eight dimensions" sentence
would
make every repo's coverage stale and force a full re-read. The dimension has no template section, and code that hashes or copies a section skips
`SCRIPT_DIMENSIONS`. SKILL.md describes the dimension instead.

### A check that could not run

Today every skip except `not requested` is recorded as `not-applicable`, which would replace the last good score and make `/improve` refuse. So:

- `run-schema.mjs` recognises the prefix `not checked: `. `state.mjs` treats it like `not requested`: the previous entry stays as it was.
- Prior findings are `carried-not-run`.
- The report shows `—` for the dimension and names the cause in *Not covered*.

### `/improve dependencies`

- **No reuse.** The registry changes while the repo does not, so `decide.mjs --reusable` answers `null` for a script dimension.
- **A new `## dependencies` section in `specialists.md`** with its four headings. Fix order for a vulnerable or deprecated package:
  1. Update inside the declared range.
  2. Raise the direct dependency to the lowest version that fixes it.
  3. For a transitive package no parent update fixes, add a pnpm override in `pnpm-workspace.yaml`.
  4. No patch exists → `skipped`, with that reason.
- **Major upgrades** happen only when a fix needs one, and the round's checks must pass. The grouped finding gets minor and patch updates only; majors in it are
  left for a person **(call)**. That finding may therefore stay open. Alone it costs about half a point of penalty, so a high target is still reachable.
- **Critical findings stay with a person.** The round skill never fixes a Critical, and this does not change that. Only a critical advisory in a production
  package
  is affected.
- Never add an `ignoreGhsas` entry to raise the score.
- *Done check:* `pnpm install --frozen-lockfile` succeeds, and a fresh `dependencies.mjs` run no longer files the fixed keys.

### Board

The server reads `DIMENSIONS` from the skill, so the card, trends and Run options appear without new views, and the State grid wraps by itself. The mocks show
eight
cards; `00-mock-audit.md` gets one row saying a ninth uses the same card. Two effects to expect:

- Until a repo's next full measure, the dimension shows as not measured, and older full runs no longer count as covering every dimension.
- The score can change with no commit, when an advisory is published. The card's date is the only sign.

## Tests

All use a fake pnpm through `AUDIT_PNPM_BIN` and never the network. Fixtures are trimmed copies of real pnpm 12.3.4 output. Cases:

- **Severity:** every row of the table; a package with one production and one dev row; a package both vulnerable and deprecated; an unknown severity.
- **Grouping:** a vulnerable package is absent from the grouped finding; nothing behind gives no grouped finding; `current` missing falls back to `wanted`.
- **Location:** direct, transitive, workspace path, and a path that matches no manifest.
- **Not checked:** each row of the cause table, including exit 1 with valid JSON (counts as ran) and exit 1 with an error (does not).
- **Trust and network:** no pnpm process starts without `--trusted`, or when the dimension was not picked.
- **State:** a `not checked: ` skip keeps the previous score; `not-applicable` still replaces it.
- **Merge:** new, still-open, resolved and carried-not-run for both key kinds.
- **Score:** `/improve` ends `reached` at the target with `readShare` 1; `--reusable` prints `null`.
- **Ledger:** the template hashes of the eight existing dimensions are unchanged.
- **Board:** `verdictOf` on each new text.

By hand before merge: `/audit dependencies` on audit-manager and on ixray (a workspace with production advisories), and once with the network off.

## Docs

`README.md` (nine dimensions, pnpm only, what is sent to the registry), `docs/subsystems/run-json.md`, `docs/subsystems/improve-json.md` if it lists dimensions,
and SKILL.md's dimension table, fixed order and step list.

## Left to the builder

Function names and file splits, the evidence plan's reason code for a script dimension, how SKILL.md words the new step, and the fixture layout.
