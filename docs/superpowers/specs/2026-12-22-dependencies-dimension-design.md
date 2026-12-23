# `dependencies` — a script-only audit dimension for vulnerable, deprecated and outdated packages — Design

**Status:** reviewed once, 2026-12-22. Branch `feat/dependencies-dimension`.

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

**Anti-goals:** a harmless major bump that sinks the score; an offline run that shows an A; a repo's code run without the user's trust; a change that makes
every repo's coverage ledger stale.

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
otherwise an empty list. This needs no network and no trust.

| Condition | Outcome |
|---|---|
| That list is empty | Skipped, reason `no pnpm project at the audited root`; recorded `not-applicable`. Naming the dimension does not override this |
| Applicable, and requested or picked by recon | The script runs |
| The script could not check | Skipped, reason `not checked: <cause>` (*A check that could not run*, below) |

Recon picks it by default whenever it is applicable **(call)**.

### The script

New `skills/audit/dependencies.mjs`, zero-dependency, `isMain` and `parseCli` like its siblings:

    node dependencies.mjs <repo> --state <dir> [--trusted]

**Order.** It runs after recon has written `manifest.json` and before `scope.mjs`, and only when the dimension was picked, so an audit of other dimensions makes
no network call. It is not part of the census, whose tools already use most of its five-minute limit. A picked dimension stays in `manifest.json`'s `dimensions`
even when it could not be checked, so the resume identity never changes; it is only left out of `scope.mjs`'s `--dims`. A resumed run reuses an existing
`dependencies.json` and asks the registry nothing, so findings cannot change halfway through a run. A file left by another run is never reused: it cannot exist
without that run's manifest, and step 0 clears the state when the manifest does not match.

It first runs `pnpm --version` in the audited directory. That gives the version it records, and absorbs the switch to the repo's `packageManager` version, which
may download it. Then it runs these two at the same time, also from the audited directory. Each of the three has a 60 s limit:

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

**Three sources, each for what it is right about.** Checked against real pnpm 12.3.4 output:

| Source | Used for | Why not another |
|---|---|---|
| `pnpm audit --json` | Advisories, with version, paths and `dev` per installed version | |
| `pnpm-lock.yaml`, `importers` | Each workspace's direct dependencies: installed version, production or dev | `pnpm outdated -r` prints one row per package name, so a dev row overwrites a production row |
| `pnpm-lock.yaml`, `packages` | `deprecated:` on the installed version | `isDeprecated` from `pnpm outdated` is about the latest version only |
| `pnpm outdated -r --format json` | `latest` and `isDeprecated` by package name, nothing else | |

The lockfile is read with a small line scanner, no YAML library, for `lockfileVersion` 9.x. The file may hold several YAML documents (audit-manager's first one
holds only pnpm itself); a document with none of the dependency groups below is ignored, its `packages` too. Only `dependencies`, `optionalDependencies` and
`devDependencies` groups count; a git, tarball or `link:` version is neither behind nor deprecated. A scan of all five repos on the board worked.

**Success is parseable output, not the exit code.** pnpm exits 1 both when it finds something and when it fails. A result counts only when stdout parses and has
the expected shape: an object with an `advisories` object for audit, an object of package rows for outdated (`{}` means nothing behind).

**One retry.** A timeout or a failed command is tried once more after 5 s, so a short network problem does not end an unattended loop. Only that command is
retried. Output that parses but has the wrong shape is not.

| Cause | `reason` |
|---|---|
| No `--trusted` | `untrusted checkout` |
| No binary | `pnpm not installed` |
| Any command over 60 s | `pnpm --version timed out`, `pnpm audit timed out` or `pnpm outdated timed out` |
| Registry unreachable, or any other failure | `pnpm audit failed: <line>`, same for the other two |
| Parsed, but not the expected shape | `unrecognised pnpm <version> output` |
| Lockfile unreadable or not version 9.x | `unsupported pnpm-lock.yaml (<version or error>)` |

`<line>` is the first non-empty line of stderr, or of stdout when stderr is empty, at most 300 characters, with any `user:password@` removed from URLs: the
reason ends up in a committed report.

If any source fails, the whole dimension is not checked **(call)**: a partial check would score too high.

### Findings and severity

Each advisory row carries `dev` and is judged by its own flag: `dev` false is production. A deprecated direct dependency is production when any workspace lists
it outside `devDependencies`. Optional dependencies count as production.

| Case | Production | Dev-only |
|---|---|---|
| Critical advisory | Critical | Important |
| High advisory, or a severity this script does not know | Important | Minor |
| Moderate, low or info advisory | Minor | Minor |
| Deprecated direct dependency | Important | Minor |
| Merely behind | one grouped Minor for the repo | same finding |

- **One finding per package**, key `deps:<package>`, whatever the number of advisories, workspaces or installed versions. Its severity is the worst across its
  judged rows. Example: `semver` with a critical advisory on a dev row (Important) and a moderate one on a production row (Minor) is Important. The suffix
  `(dev-only)` appears only when every row behind the finding is dev. A package both vulnerable and deprecated is one finding.
- **Deprecated** means the lockfile marks the installed version, or `isDeprecated` says the latest one is. In the first case an upgrade clears it. In the second
  only replacing or removing the package does, and the claim says `deprecated, no supported version`.
- **Deprecated transitive packages** are not findings, because the repo cannot act on them directly. `notCovered` gives their count **(call)**.
- **One grouped finding**, key `deps-behind`, for direct dependencies whose lockfile version is lower than `latest` and that have no finding of their own. Why
  grouped: at about 0.45 penalty per Minor here, one each would put audit-manager near 42 (E) instead of about 63 (C).
- Installed versions always come from the lockfile, never from `node_modules`, so a fresh or stale install gives the same result.
- A person accepts a vulnerability with pnpm's own `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`, which `pnpm audit` honours. There is no second ignore
  list, and no way to accept a deprecation in this version **(call)**.

**Where a finding points.** At the `package.json` that declares the direct dependency, on that dependency's line. For a transitive package it is the direct
parent from the first path after sorting. pnpm writes a workspace in a path as its directory with `/` replaced by `__` (`apps__api>fastify>find-my-way`), and
the root as `.`. A path that matches no manifest points at the root `package.json:1`. The grouped finding points at the root `package.json:1`.

**Text.** One claim form per case; `<versions>` are the installed versions behind the finding, lowest first, joined by `, `:

| Case | Claim |
|---|---|
| Vulnerable | `<pkg> <versions> has known vulnerabilities: <counts>` |
| Deprecated, a supported version exists | `<pkg> <versions> is deprecated` |
| Deprecated at latest too | `<pkg> <versions> is deprecated, no supported version` |
| Both | the vulnerable claim, then `; also deprecated` or `; also deprecated, no supported version` |
| Behind | `<n> direct dependencies are behind their latest version (<sizes>)`, or `1 direct dependency is behind its latest version (<sizes>)` |

`<counts>` and `<sizes>` name only what is not zero, in the order critical, high, moderate, low, info (an unknown severity keeps its own name, after high) and
major, minor, patch. The first four claims end in ` (dev-only)` when that applies. "Has known vulnerabilities" stays plural for one advisory. On audit-manager's
real data:

    Important | package.json:<line> | vite 5.4.21 has known vulnerabilities: 1 critical, 1 high, 6 moderate, 1 low (dev-only)
      evidence: deps: GHSA-p4f5-76q4-ffq7 (critical), … (+4 more); patched in >=6.4.6; via @vitejs/plugin-react, vite
    Minor | package.json:<line> | @testing-library/jest-dom 6.10.0 is deprecated (dev-only)
      evidence: deps: deprecated: Incorrect minor release with breaking changes …; latest 8.0.0
    Minor | package.json:1 | 19 direct dependencies are behind their latest version (18 major, 1 patch)
      evidence: deps: @fontsource/hanken-grotesk 5.3.0 → 5.3.1, @nestjs/cli 11.0.24 → 12.0.15, … (+9 more)

Every evidence line starts `deps: `. The deprecation message is the lockfile's, cut at 200 characters; for a finding that is both, that part follows the
advisory part after `; `. When only the latest version is marked there is no message, and the part reads `deprecated: latest <version> is deprecated`.
Advisories sort by severity, worst first, then by advisory id; packages and parents sort by name in code-unit order. Lists show at most 5 advisories, 3 parents
and 10 packages, then `(+N more)`. `patched in` quotes the range every advisory shares, or the highest when each has one `>=<version>` range. Otherwise it
quotes the first advisory that has a range and names it: `patched in <range> for <advisory id> only`, with `part of` before the id when pnpm gives no patched
range for another of that advisory's vulnerable ranges. When pnpm gives none at all it says `patched version unknown`, not "no patch": pnpm infers that range
and sometimes cannot.

Other fixed texts: the *Not covered* lines `dependencies: <n> deprecated transitive packages not filed` (singular `1 deprecated transitive package`) and
`dependencies not checked: <cause>`, and the stop message `Nothing to audit: dependencies not checked: <cause>. No report written.` (for a repo where the
dimension does not apply, `Nothing to audit: dependencies: <reason>. No report written.`).

### Merging with the prior report

`census-findings.mjs` gets a third keyed source, `deps`, reading `<state>/dependencies.json`. Keys starting `deps:` and the key `deps-behind` belong to the
`dependencies` dimension. The existing merge rules apply: same key → `still-open`, no longer filed → `resolved`, dimension not run → `carried-not-run`.

Resolved texts: `deps: no longer vulnerable or deprecated`, `deps: no direct dependency behind`, `deps: duplicate of <id>`. The board's `verdictOf` gets the
prefix `deps:` with the tile label `Dependencies`. `docs/subsystems/run-json.md` lists the new keys and texts.

### Coverage and the score

- `scope.mjs` gives a script dimension no buckets, no shards and no ledger entries, on either tier. `full` and `serial` change nothing for it.
- `dispatch.mjs` prints `skip dependencies script-filed` without needing a flag, before it looks for the dimension in `scope.json` or in the template file. The
  evidence plan marks it census-only.
- `readShare` is 1, with `read` and `inScope` the number of manifests, because pnpm checks all of them. Without this the score would be provisional forever, and
  `/improve` could never end `reached`. This keeps both copies of the provisional rule unchanged **(call)**.
- The tests for "was this a full run" in `record.mjs` and `reconcile.mjs` ignore script dimensions, so `/audit deep full` still counts as full.
- Its manifests stay out of the edge graph `scope.mjs` builds from every dimension's files, so other dimensions' buckets do not change.
- Grading is unchanged. The dimension joins the overall mean and the "lowest + 15" cap like any other.

**`dimensions.md` does not change.** Each ledger entry stores a hash over the severity rubric, so editing even the rubric's "all eight dimensions" sentence
would make every repo's coverage stale and force a full re-read. The dimension has no template section. Code that copies a section skips it; code that hashes
one does not, because a missing section already hashes without an error and the next-plan preview needs an entry for every dimension. SKILL.md describes the
dimension.

### A check that could not run

Today every skip except `not requested` is recorded as `not-applicable`, which would replace the last good score and make `/improve` refuse. So:

- `run-schema.mjs` recognises the prefix `not checked: `. `state.mjs` treats it like `not requested`: the previous entry stays as it was.
- Prior findings are `carried-not-run`.
- The report shows `—` for the dimension and names the cause in *Not covered*.
- **Nothing left to audit.** When `dependencies` was the only dimension and it was skipped, the run says why and stops: no `scope.mjs`, no report, no run
  record. An empty `--dims` means every dimension today, and a record with no score would become the newest one and stop other loops from reusing theirs. A
  Measure of only `dependencies` ends `failed` with the same reason.

### `/improve dependencies`

- **No reuse.** The registry changes while the repo does not, so `decide.mjs --reusable` answers `{"run":null}` for a script dimension.
- **A check that could not run, after the retry, ends the loop `failed`** with the cause as its reason. Rounds already merged stay merged, and starting the loop
  again continues from there. No new stop reason **(call)**.
- **A new `## dependencies` section in `specialists.md`** with its four headings; *Skill* says there is none, only pnpm. Fix order for a vulnerable or
  deprecated package:
  1. Update inside the declared range.
  2. Raise the direct dependency to the lowest version that is patched and not deprecated.
  3. For a vulnerable transitive package no parent update fixes, add a pnpm override in `pnpm-workspace.yaml`.
  4. No such version exists → `skipped`, with that reason. Replacing a package is a person's decision.
- **Major upgrades** happen only when a fix needs one, and the round's checks must pass. The grouped finding gets minor and patch updates only; majors in it are
  left for a person **(call)**. It is `addressed` when the round updated at least one of its packages, else `skipped`. Alone it costs about half a point of
  penalty, so a high target is still reachable.
- **Critical findings stay with a person.** The round skill never fixes a Critical, and this does not change that. Only a critical advisory in a production
  package is affected.
- The round's trust answer covers `dependencies.mjs` too: it passes `--trusted` to both scripts.
- Never add an `ignoreGhsas` entry to raise the score.
- *Done check:* `pnpm install --frozen-lockfile` succeeds, and a fresh `dependencies.mjs` run, into a new state directory, no longer files the fixed keys. When
  that run could not check, the fix is unproven: the round ends without `round.json`, naming the cause, and the loop ends `failed` as above.

### Board

The server reads `DIMENSIONS` from the skill, so the card, trends and Run options appear without new views, and the State grid wraps by itself. The Overview
table heads the column `deps`, as it shortens `architecture` to `arch`. The mocks show eight cards and no such verdict; `00-mock-audit.md` gets three rows: a
ninth card of the same kind, a ninth Overview column headed `deps`, and the verdict tile `Dependencies` (no row chip, neutral tone, like `Docs-sync` and
`Tests-sync`). Effects to expect:

- Until a repo's next full measure, the dimension shows as not measured, and older full runs no longer count as covering every dimension. A pnpm repo that can
  never be checked (untrusted, or no pnpm on that machine) stays that way: its runs list the dimensions they measured instead of saying "every". That is
  accurate, so it is accepted **(call)**.
- The score can change with no commit, when an advisory is published. The card's date is the only sign.
- State validation rejects a dimension it does not know, so an older board treats new records as invalid. Update the plugin and the board together.

## Tests

All use a fake pnpm through `AUDIT_PNPM_BIN` and never the network. Fixtures are trimmed copies of real pnpm 12.3.4 output. Cases:

- **Severity:** every row of the table; a package with one production and one dev row; a package both vulnerable and deprecated; an unknown severity.
- **Grouping:** a vulnerable package is absent from the grouped finding; nothing behind gives no grouped finding; `current` present, missing or stale gives one
  result.
- **Lockfile:** several documents, quoted names, peer suffixes, git and `link:` versions, an unsupported version; a package that is production in one workspace
  and dev in another counts as production; deprecated installed version with a good latest, and deprecated latest.
- **Location:** direct, transitive, workspace path, and a path that matches no manifest.
- **Not checked:** each row of the cause table, including exit 1 with valid JSON (counts as ran) and exit 1 with an error (does not); a first failure followed
  by a good retry counts as ran.
- **Trust and network:** no pnpm process starts without `--trusted`, or when the dimension was not picked.
- **Run flow:** a not-checked dimension beside others leaves their scope and dispatch intact; alone it writes no record; a resume does not call pnpm again.
- **State:** a `not checked: ` skip keeps the previous score; `not-applicable` still replaces it.
- **Merge:** new, still-open, resolved and carried-not-run for both key kinds.
- **Score:** `/improve` ends `reached` at the target with `readShare` 1; `--reusable` prints `{"run":null}`.
- **Ledger:** the template hashes of the eight existing dimensions are unchanged; a deep run with `dependencies` still gets an `available` next-plan preview;
  `deep full` still counts as full.
- **Board:** `verdictOf` on each new text.

By hand before merge: `/audit dependencies` on audit-manager and on ixray (a workspace with production advisories), and once with the network off.

## Docs

`README.md` (nine dimensions, pnpm only, what is sent to the registry), `docs/subsystems/run-json.md`, `docs/subsystems/improve-json.md` if it lists dimensions,
SKILL.md's dimension table, fixed order, step list and what it says of `manifest.json` and `--dims`, `skills/improve-round/SKILL.md`, `skills/improve/SKILL.md`
if it lists dimensions, and the header comment of `skills/audit/dimensions.mjs`.

## Left to the builder

Function names and file splits, the evidence plan's reason code for a script dimension, how SKILL.md words the new step, and the fixture layout.
