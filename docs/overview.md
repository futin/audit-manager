# audit-manager — overview

audit-manager is two things in one repo. The Claude Code plugin under `skills/` holds five skills: `/audit` (`skills/audit/`) audits a whole repo across fixed
dimensions and writes a severity-ranked report, a machine-readable run record and a coverage ledger into that repo's `audits/` folder; `/docs-sync`
(`skills/docs-sync/`) keeps reference docs in line with the code by each doc's provenance stamp, against `docs/.docs-sync.yml`; `/tests-sync`
(`skills/tests-sync/`) measures test coverage per source file and stamps it in the measured repo's `.tests-sync/` (`/audit` never writes it); `/fe-arch`
(`skills/fe-arch/`) reviews a frontend's architecture read-only, from a measurement and 42 vendored rules; `/improve` (`skills/improve/`, with the headless
`skills/improve-round/`) raises one dimension's grade through unattended audit-fix-PR rounds. The board under
`server/`, `client/` and `shared/` is a local web app that charts those records across every repo the skill has audited and can start a run, through a
session that types the command; it never writes into an audited repo. The two meet only through files on disk and seven skill modules the board imports;
neither calls the other. Install, run and develop commands are in the [README](../README.md).

## Map

- [subsystems/audit-skill.md](subsystems/audit-skill.md) — the `/audit` pipeline: census, scope, auditor fan-out, prior findings, grading, record, render,
  ledger, registration, and the side tools (seed, merge, legacy import).
- [subsystems/improve-skill.md](subsystems/improve-skill.md) — the `/improve` loop: preflight, the detached driver, headless rounds, PRs and merges, stop
  rules and specialists.
- [subsystems/improve-json.md](subsystems/improve-json.md) — `loop.json`, `round-<n>.json`, `ci-fix-r<n>.json` and `measure.json` schema 1, the improve loop's state
  files.
- [subsystems/board.md](subsystems/board.md) — the board: the Nest API, the React client, the skill bridge, settings, runs started from the State page,
  releases and the security invariants that keep it out of the audited repos and loopback-only.
- [subsystems/run-json.md](subsystems/run-json.md) — `run.json` schema 1, the per-run record the skill writes and the board reads.
- [subsystems/coverage-json.md](subsystems/coverage-json.md) — `coverage.json` schema 1, the ledger that makes deep runs incremental; only the skill reads it.
- [workflows/ci.md](workflows/ci.md) — the CI gate and the release workflow, both release-kit callers.

Not tracked here: [DESIGN.md](DESIGN.md) (the skill's design spec and its decisions), [PLAN.md](PLAN.md) (the original build plan),
`docs/superpowers/` (per-feature specs, plans and reviews) and [`docs/design/mockups/`](design/mockups/) (the board's UI mocks). They record decisions;
the docs above describe what the code does now.

## Architecture

```
  audited repo                       ~/.audit-manager (AM_HOME)
  └── audits/                        ├── registry.json  ◄── register.mjs (skill) · Remove (board)
      ├── <date>-audit[-N].md        ├── settings.json  ◄── board only
      │                              └── launches/      ◄── board · trace.mjs (skill) · /improve driver
      ├── <date>-audit[-N].json  ◄── runjson.mjs
      └── coverage.json          ◄── record.mjs
            │                                  │
            └──────────── read by ─────────────┴──► board (server/ → client/)
```

- **The skill owns every audit file.** A run writes exactly three files in the audited repo's `audits/` folder; outside it, under `AM_HOME`, it writes the
  registry entry and, unless it is a round of an `/improve` loop, its launch record in `launches/` (the trace). The
  orchestrating model makes the judgment calls; the zero-dependency `.mjs` scripts do everything deterministic. See
  [audit-skill.md](subsystems/audit-skill.md).
- **The board owns no audit data.** Every request reads the registry and each registered repo's `audits/` folder straight off disk. It writes only its own
  `settings.json`, the launch records of the runs it starts (`launches/`) and, on Remove, `registry.json`, all under `AM_HOME`;
  compose mounts the projects tree read-only. See [board.md](subsystems/board.md).
- **The board shows the repo's state, not its newest run.** A run may measure only some dimensions, so each record carries a `state` block: every dimension's
  latest measurement plus one overall (`skills/audit/state.mjs`, [run-json.md](subsystems/run-json.md)). A repo's landing page, the Overview and the Trends
  grid read it; the Run page still shows one run as it was.
- **The run record is the contract between them.** [run-json.md](subsystems/run-json.md) is the schema; the board validates every record with the skill's
  own `validateRun` rather than a copy. The coverage ledger is the skill's alone — the board never reads it.
- **The board imports the skill, never the other way round.** [`server/src/skill/skill.ts`](../server/src/skill/skill.ts) loads `run-schema.mjs`,
  `dimensions.mjs`, `register.mjs`, `grade.mjs`, `report-name.mjs`, `state.mjs` and `launch-record.mjs`, so the record check, the dimension order, the
  registry format, the score formula, the report file-name grammar, the repo-state rules and the launch record each have one home.
  Nothing under `skills/` imports the app's dependencies.
- **The audit skill imports from the docs-sync skill beside it.** `census.mjs` loads `snapshot()` from
  [`skills/docs-sync/tools/provenance.mjs`](../skills/docs-sync/tools/provenance.mjs), so a repo's docs are measured by the same checker `/docs-sync`
  reports with; a missing checker only costs the docs section its plan. `census.mjs` and `scope.mjs` also import the one markdown-link parser,
  [`skills/docs-sync/tools/md-links.mjs`](../skills/docs-sync/tools/md-links.mjs), statically — it lives in docs-sync because docs-sync also ships
  standalone and must stay self-contained — so a missing docs-sync folder breaks the audit loudly rather than degrading it.
- **tests-sync is the tests specialist.** It runs a repo's own suites and commits a per-file coverage stamp, keyed by git blob so it survives squash merges, and
  gates PRs on it ([`skills/tests-sync/`](../skills/tests-sync/SKILL.md)). `/audit` reads that stamp for its tests section (or, under `/improve`, a fresh
  `tests-sync measure --json` file passed as `census.mjs --tests-coverage`) and files one Minor per source file that is not covered; the two also
  share the test-path rules in [`skills/audit/test-paths.mjs`](../skills/audit/test-paths.mjs). Runner detection stays in the census, and tests-sync's
  bootstrap reads it through the census CLI.
- **/improve drives /audit, one way.** `skills/improve/` imports a fixed set of eleven `skills/audit/` modules (grade, dimensions, run-schema, report-name,
  cli, git, identity, register, launch-record, reconcile-land, state); nothing under `skills/audit/` imports it, and a module-graph test holds both. It
  never writes `audits/` itself: each round's audit is a headless `/audit` session whose files are committed unedited.
  See [improve-skill.md](subsystems/improve-skill.md).
- **The plugin ships only the skills.** The published paths are `.claude-plugin`, `skills` and `docs` ([`bin/plugin-sync.js`](../bin/plugin-sync.js)); the
  board stays in the checkout. `docs` ships because the skill's instructions point at the record schema at runtime.

<!-- docs-sync:
  sources:
    - .claude-plugin/
    - bin/plugin-sync.js
    - docker-compose.yml
    - server/src/skill/skill.ts
    - skills/audit/SKILL.md
  kind: overview
  verified: e267bcd0b3f5a8b6fed5d119cc6d6b628f9e9761
-->
