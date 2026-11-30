# audit-manager

Claude Code plugin that holds the `/audit` skill: a whole-repo weakness audit (architecture, FE/BE seams, DB, tests, docs drift, bugs, security) that
writes one severity-ranked report with `file:line` evidence and an A–F grade per dimension.

Deep runs are incremental: a per-repo coverage ledger records which files each dimension's auditor actually read, so the next run audits only changed
files, their dependents and a rotating ~15% sample of the rest. `/audit deep full` ignores the ledger.

## Install

```
claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs
claude plugin install audit-manager@audit-manager-marketplace
```

## What it writes in the audited repo

| File | What |
|---|---|
| `audits/<date>[-N]-audit.md` | The report, rendered from the run record |
| `audits/<date>[-N]-audit.json` | The machine-readable run record (`run.json`, contract in [docs/run-json.md](docs/run-json.md)) |
| `audits/coverage.json` | The coverage ledger: per file × dimension, the content version audited, tier, run and template hash |

## Layout

- `skills/audit/` — `SKILL.md`, `references/` (auditor templates), zero-dependency Node scripts, `test/`
- `server/`, `client/`, `shared/` — the board (NestJS API, React/Vite UI, shared types and theme); `bin/` — its CLIs; `test/` — its Jest suites
- `docs/` — design (`DESIGN.md`), the original build plan (`PLAN.md`), the `run.json` contract

## Board

A local, read-only board over the audits of every registered repo. Start it and open http://localhost:5179:

```bash
docker compose up
```

Optional settings go in `.env` (copy `.env.example`; every key is commented with its default):

| Key | Meaning |
|---|---|
| `AM_WEB_PORT` | Host port of the web UI (default 5179); also the tailnet port |
| `AM_API_PORT` | Host port of the API (default 4323) |
| `AM_PROJECTS_ROOT` | Tree mounted read-only into the server so registered repos resolve (default `~/Documents/custom-projects`) |
| `AM_HOME` | Registry and board settings folder (default `~/.audit-manager`) |

Both ports are published on `127.0.0.1` only. To reach the board from a phone on your tailnet, run `pnpm run tailnet` (`status` and `down` are the other
subcommands); it serves the same port number over Tailscale.

A repo appears on the board once it is registered. `/audit` registers the repo it audits; to do it by hand:

```bash
node skills/audit/register.mjs --repo <path> [--scope <scope>]
node skills/audit/register.mjs --remove --repo <path>
```

Install the plugin from GitHub with the sparse command above, and after editing `skills/` or `docs/` push and run `pnpm run plugin:sync` to reinstall it.

## Develop

`pnpm install`, then `pnpm test` — it runs the skill suite (`node --test` over `skills/audit/test/`) and the app suites (Jest over `test/`).
