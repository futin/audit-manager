# audit-manager

Claude Code plugin that holds the `/audit` skill: a whole-repo weakness audit (architecture, FE/BE seams, DB, tests, docs drift, bugs, security) that
writes one severity-ranked report with `file:line` evidence and an A–F grade per dimension.

Deep runs are incremental: a per-repo coverage ledger records which files each dimension's auditor actually read, so the next run audits only changed
files, their dependents and a rotating ~15% sample of the rest. `/audit deep full` ignores the ledger.

## Install

```
/plugin marketplace add futin/audit-manager
/plugin install audit-manager@audit-manager-marketplace
```

## What it writes in the audited repo

| File | What |
|---|---|
| `audits/<date>[-N]-audit.md` | The report, rendered from the run record |
| `audits/<date>[-N]-audit.json` | The machine-readable run record (`run.json`, contract in [docs/run-json.md](docs/run-json.md)) |
| `audits/coverage.json` | The coverage ledger: per file × dimension, the content version audited, tier, run and template hash |

## Layout

- `skills/audit/` — `SKILL.md`, `references/` (auditor templates), zero-dependency Node scripts, `test/`
- `docs/` — design (`DESIGN.md`), the original build plan (`PLAN.md`), the `run.json` contract

## Develop

`npm test` runs `node --test` over `skills/audit/test/`. No dependencies.
