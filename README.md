# audit-manager

Code-health grades for every repo you work on. Claude Code skills audit a codebase across eight dimensions and write a severity-ranked report with
`file:line` evidence; a local board gathers every audited repo's grades, open findings and trend in one place, so you can see at a glance which repo needs
attention and whether it is getting better or worse.

![Board overview: each repo's overall grade, per-dimension grades, open findings and change since its prior state](docs/images/overview.png)

<sub>The board's overview, shown with demo data.</sub>

Claude Code plugin that holds five skills. `/audit` is a whole-repo weakness audit (architecture, FE/BE seams, DB, runtime, tests, docs drift, bugs, security)
that writes one severity-ranked report with `file:line` evidence and a 0–100 score with an A–F letter per dimension. `/docs-sync` keeps reference docs in line
with the code by each doc's provenance stamp, against `docs/.docs-sync.yml`. `/tests-sync` measures test coverage per source file and stamps it in a committed
snapshot; CI gates each PR on coverage measured on that PR. `/fe-arch` reviews a frontend's architecture — module boundaries, layer leaks,
cross-feature imports — and files only what names a
concrete cost. `/improve` raises one dimension's grade unattended: a detached driver runs audit, fix, PR and squash-merge rounds until the target score is
reached or a stop rule fires.

Deep runs are incremental: a per-repo coverage ledger records which files each dimension's auditor actually read, so the next run audits only changed
files, their dependents and a rotating ~15% sample of the rest. `/audit deep full` ignores the ledger.

## Install

```
claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs agents
claude plugin install audit-manager@audit-manager-marketplace
```

## What it writes in the audited repo

| File | What |
|---|---|
| `audits/<date>-audit[-N].md` | The report, rendered from the run record |
| `audits/<date>-audit[-N].json` | The machine-readable run record (`run.json`, contract in [docs/subsystems/run-json.md](docs/subsystems/run-json.md)) |
| `audits/coverage.json` | The coverage ledger: per file × dimension, the content version audited, tier, run and template hash (contract in [docs/subsystems/coverage-json.md](docs/subsystems/coverage-json.md)) |

## Layout

- `agents/` — `auditor.md`, the agent `/audit` dispatches its auditors as
- `skills/audit/` — `SKILL.md`, `references/` (auditor templates), zero-dependency Node scripts, `test/`
- `skills/docs-sync/` — `SKILL.md`, `references/`, `tools/provenance.mjs` (the zero-dependency checker), `tools/md-links.mjs` (the markdown-link parser
  the checker and `/audit` share) and their tests
- `skills/tests-sync/` — `SKILL.md`, `tools/` (the zero-dependency coverage checker: `measure`, `check`) and `test/`
- `skills/fe-arch/` — `SKILL.md`, `references/` (42 upstream rules, verbatim), `UPSTREAM.md`, `tools/fe-metrics.mjs` (zero-dependency) and `test/`
- `skills/improve/` — `SKILL.md`, `loop.mjs` (the driver, no model) and its zero-dependency helpers, `references/specialists.md` and `test/`;
  `skills/improve-round/` — `SKILL.md`, the headless round session
- `server/`, `client/`, `shared/` — the board (NestJS API, React/Vite UI, shared types and theme); `bin/` — its CLIs; `test/` — its Jest suites
- `docs/` — the `run.json` / `improve.json` / `coverage.json` formats (`subsystems/`), CI and releases (`workflows/ci.md`) and the UI mocks (`design/`)

## Board

A local board over the audits of every registered repo: it reads them, and can start a run from the State page. It needs Docker.
Start it and open http://localhost:5179:

```bash
docker compose up
```

Optional settings go in `.env` (copy `.env.example`; every key is commented with its default):

| Key | Meaning |
|---|---|
| `AM_WEB_PORT` | Host port of the web UI (default 5179); also the tailnet port |
| `AM_API_PORT` | Host port of the API (default 4323) |
| `AM_PROJECTS_ROOT` | Tree mounted read-only into the server so registered repos resolve (default `~/Documents/custom-projects`) |
| `AM_HOME` | Registry, board settings, run state and unfinished audits' state folder (default `~/.audit-manager`); ended runs older than 30 days are pruned when a loop starts |
| `AM_AGENTS_URL` | claude-agents-dashboard's API as the server reaches it (default `http://host.docker.internal:4173`) |
| `AM_AGENTS_PUBLIC_URL` | The dashboard as your browser reaches it, for the Session links (default `http://localhost:4173`) |
| `AM_AGENTS_TOKEN` | The dashboard's token, sent as a bearer token on every call; from Docker the dashboard refuses writes without it |
| `AM_PG_PASSWORD` | Password of the evidence database (default: a fixed development one); set it before the first `docker compose up`, because PostgreSQL keeps the password it was created with in its volume |

A `db` service (PostgreSQL, volume `audit-manager-pg`, no published port) holds the audit evidence the skill stages under `AM_HOME/coverage/`; the server
ingests it in the background and never waits on it to boot.

The State page's Run button starts an audit or an `/improve` loop in a session on this machine, and needs claude-agents-dashboard running (the three
`AM_AGENTS_*` keys point at it); without it the modal offers the command to type by hand. A run draws as a box on its dimension's card, and the box's Session
hover shows the `stopCommand` that stops a loop from a terminal. The board writes only into `AM_HOME` (launch records, settings, the registry), never into an
audited repo.

Both ports are published on `127.0.0.1` only. To reach the board from a phone on your tailnet, run `pnpm run tailnet` (`status` and `down` are the other
subcommands); it serves the same port number over Tailscale. Over the tailnet the board is read-only — Run, Settings changes and repo removal answer 403
there and work only on this machine.

A repo appears on the board once it is registered. `/audit` registers the repo it audits (a linked git worktree registers as its main checkout); to do it
by hand (a folder under the OS temp dir is refused while `AM_HOME` is unset):

```bash
node skills/audit/register.mjs --repo <path> [--scope <scope>]
node skills/audit/register.mjs --remove --repo <path>
```

Install the plugin from GitHub with the sparse command above, and after editing `skills/`, `agents/` or `docs/` push and run `pnpm run plugin:sync` to reinstall it.

### Import older audits

Reports written before run records existed are markdown only, so the board counts them but charts nothing. `import-legacy.mjs` turns each
`audits/<date>-audit[-N].md` (the legacy `<date>-N-audit.md` is read too) into a run record beside it, oldest first, carrying finding ids and first-seen dates along the chain. Dry run first — it
prints, per report, the `.json` it would write, the grades, the finding counts and any warning (card counts that differ from the parsed findings,
unparsed lines), and writes nothing. Run the import before the repo's next `/audit`, or the imported history will not join the new record's ids:

```bash
node skills/audit/import-legacy.mjs --repo <path> [--repo <path> …]
```

Then write the records:

```bash
node skills/audit/import-legacy.mjs --repo <path> [--repo <path> …] --write [--no-register]
```

`--write` also registers each repo with the board (scope `.`, same registry and `AM_HOME` as `register.mjs`, and like it a linked worktree registers
its main checkout); `--no-register` skips that. An existing
`.json` is never overwritten — it is skipped and read as the next report's predecessor — so the command is safe to re-run. A report that cannot be
converted stops its repo's chain there (exit 1) and the error names the file. Record fields are documented under `imported` in
[docs/subsystems/run-json.md](docs/subsystems/run-json.md).

## Develop

Needs Node 22 or newer and pnpm (the version pinned in `package.json` `packageManager`). The skills themselves need only Node: their scripts are
zero-dependency.

`pnpm install`, then `pnpm test` — it runs the skill suite (`node --test` over `skills/audit/test/`, `skills/docs-sync/tools/`, `skills/tests-sync/test/`,
`skills/fe-arch/test/` and `skills/improve/test/`) and the app suites (Jest over `test/`).
After changing an exported signature in `skills/audit/register.mjs`, run `pnpm types:skill` to regenerate the committed `register.d.mts` the board's
types come from; a Jest test fails while the two differ.

Every PR into `main` runs CI: typecheck, build and both suites (a docs-, audits- or skills-only PR runs a scoped subset), a Conventional Commits title
check and the tests-sync coverage gate. Merged `feat` / `fix` /
`perf` PRs ship in a nightly release. Details, including the PR body rules: [docs/workflows/ci.md](docs/workflows/ci.md).

## License

[MIT](LICENSE)

<!-- docs-sync:
  sources:
    - .claude-plugin/
    - docker-compose.yml
    - .env.example
    - package.json
    - bin/
    - skills/audit/register.mjs
    - skills/audit/import-legacy.mjs
  kind: readme
  verified: 68e47eeead2fd71a624f208cfeda757e85270556
-->
