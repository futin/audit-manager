# audit-manager

Code-health grades for every repo you work on. Claude Code skills audit a codebase across nine dimensions and write a severity-ranked report with
`file:line` evidence; a local board gathers every audited repo's grades, open findings and trend in one place, so you can see at a glance which repo needs
attention and whether it is getting better or worse.

![Board overview: each repo's overall grade, per-dimension grades, open findings and change since its prior state](docs/images/overview.png)

<sub>The board's overview, shown with demo data.</sub>

Claude Code plugin that holds six skills. `/audit` is a whole-repo weakness audit (architecture, FE/BE seams, DB, runtime, tests, docs drift, bugs,
security, dependencies) that writes one severity-ranked report with `file:line` evidence and a 0–100 score with an A–F letter per dimension.
`/docs-sync` keeps reference docs in line
with the code by each doc's provenance stamp, against `docs/.docs-sync.yml`. `/tests-sync` measures test coverage per source file and stamps it in a committed
snapshot; CI gates each PR on coverage measured on that PR. `/fe-arch` reviews a frontend's architecture — module boundaries, layer leaks,
cross-feature imports — and files only what names a
concrete cost. `/improve` raises one dimension's grade unattended: a detached driver runs audit, fix, PR and squash-merge rounds until the target score is
reached or a stop rule fires. `/recurring` reads closed issues and merged fixes on GitHub, names the problems that came back after a fix, checks which are
still in the code, and offers to file one issue for each.

Deep runs are incremental: a per-repo coverage ledger records which files each dimension's auditor actually read. The next run takes the changed
files and (not for `architecture`, `fe-be` and `security`) their dependents first, then files not read yet or last read under other audit instructions or
by a quick run, then a rotating ~15% sample of the rest. Each dimension has a read budget of 36,000 lines a run; what does not fit is deferred to a later
run and named in the report. `/audit deep full` puts every file up for reading again under the same budget, and the ledger keeps the still valid reads of
the files it defers.

`/audit deep paired` sends one auditor instead of two where a shard of one of `architecture`, `fe-be` and `bugs` lists the same or nearly the same files as a
shard of another, so those files are read once. It is off by default until a comparison run shows that it finds as much.

The `dependencies` dimension covers pnpm repos only (a `pnpm-lock.yaml` at the audited root) and uses no agent: a script runs `pnpm audit` and `pnpm outdated`
and files the vulnerable, deprecated and outdated packages. **Both commands send the repo's package names and versions to the registry it is configured for**,
and they run only when the dimension is part of the audit and the checkout is trusted. When the check cannot run, the last score stands.

## Install

```
claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs agents
claude plugin install audit-manager@audit-manager-marketplace
```

Update the plugin and the board together: a board older than the plugin rejects a run record that names a dimension it does not know, and the evidence of a
run with paired auditors (it stays in `coverage/rejected/` under the audit-manager home).

## What it writes in the audited repo

| File | What |
|---|---|
| `audits/<date>-audit[-N].md` | The report, rendered from the run record |
| `audits/<date>-audit[-N].json` | The machine-readable run record (`run.json`, contract in [docs/subsystems/run-json.md](docs/subsystems/run-json.md)) |
| `audits/coverage.json` | The coverage ledger: per file × dimension, the content version audited, tier, run and template hash (contract in [docs/subsystems/coverage-json.md](docs/subsystems/coverage-json.md)) |

On a trusted checkout, `/audit` compares the audited commit with the default branch of the git remote at two points:

- **At the start of every audit**, before it scans the repo. When the checkout lacks commits of that branch, it asks whether to stop, so you can update the
  checkout, or to audit this commit anyway. It goes on by itself when nobody can answer, and the report says what the commit lacks. Nothing is fetched here.
- **Before findings are filed to the backlog.** Commits the checkout lacks are fetched now, which adds objects under `.git/objects` and changes no branch, tag,
  remote-tracking ref, index or file.

On an untrusted checkout it does not contact the git remote, and the report says that the freshness was not checked.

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
| `AM_HOME` | Registry, run state, unfinished audits' state folder and `tailnet.json`, the ports `pnpm run tailnet` registered (default `~/.audit-manager`); ended runs older than 30 days are pruned when a loop starts, and a sweep, run when an audit cleans up, a loop starts or `evidence.mjs status` runs, removes what audits left there: next-run previews older than 30 days, interrupted evidence staging older than an hour, recovery journals older than 30 days that cannot be applied to their checkout as it stands, claim files whose run is gone, and the run state of dead audits whose checkout was deleted |
| `AM_AGENTS_URL` | claude-agents-dashboard's API as the server reaches it (default `http://host.docker.internal:4173`) |
| `AM_AGENTS_PUBLIC_URL` | The dashboard as your browser reaches it, for the Session links (default `http://localhost:4173`) |
| `AM_AGENTS_TOKEN` | The dashboard's token, sent as a bearer token on every call; from Docker the dashboard refuses writes without it |
| `AM_TAILNET_LOGIN` | The one Tailscale login (`you@example.com`) that may Run, change Settings and remove repos over the tailnet (default: nobody) |
| `AM_PG_PASSWORD` | Password of the database that holds the audit evidence and the board settings (default: a fixed development one); set it before the first `docker compose up`, because PostgreSQL keeps the password it was created with in its volume |

A `db` service (PostgreSQL, volume `audit-manager-pg`, no published port) holds the server's database, one schema for each use: `evidence` for the audit
evidence the skill stages under `AM_HOME/coverage/`, which the server ingests in the background, and `board` for the board settings. Only the server connects
to the database, and the server never waits on the database to boot. `public` has to stay empty apart from the guard table `schema_version`: a view, materialized view or foreign table
there, an extension's included, counts as a table, and any other table makes the server refuse the evidence schema.

The board settings are stored only in the database. When the server first creates the `board` schema, it imports the valid fields of `AM_HOME/settings.json`
and renames the file to `settings.json.imported`. Without `AM_PG_URL` the board shows the default settings, cannot save, and does not read an existing file.

### Coverage

What the auditors of deep audits read, line by line. It fills from the first deep audit after the `db` service is up; earlier audits have no evidence.

- **Coverage** (tab): how much of the code the last 10 deep audits read, counted at each file's current version, so a file changed since it was read counts as
  unread again. When their evidence is too much to read at once, the oldest are left out and the page says how many. It shows the days of
  the first and the last of those audits, and has no run picker.
  Below the totals: each dimension's share, what the next deep audit would read, and the files, least read first, with filters for missing evidence, files stuck
  unread, and files given out again unchanged.
- **Run › Reads** (from a run's reads tile): the same for one audit, with its plan per dimension and shard against what was read, repeats, tokens, retries and
  verification.
- **One file** (a file in either list): every line with its read count and a tint, never-read lines hatched; `?` marks a line whose reads are not known because
  an auditor left no transcript or an audit has no evidence. Select lines to list who read them.
- **Next run** (from either page): the saved preview of the next deep audit, with the command that checks it.

Without evidence for every shard the numbers are lower bounds and read “≥”. The code on the one-file page comes from the audited commit in the repo, and only
when it is exactly what the auditors read. When the server has none to show (the repo is not mounted, or the commit is gone), choose the repo folder, or the
file, on your own machine: the browser compares it with the version that was read, shows it only on a match, and sends nothing to the server. The picker needs
`localhost` or HTTPS.

### Audit evidence

Every deep `/audit` records what each auditor actually read. Its last step stages one package, `AM_HOME/coverage/pending/run-<evidenceId>/`; the
server's ingester applies it in one transaction every 5 s and then removes it. Audits never need the board: with the board
stopped, or the server run without Compose (`AM_PG_URL` unset), packages wait in `pending/` and are ingested once the stack is up. Quick, imported and
`--dry-run` runs publish nothing.

- **What is kept.** Per run: the inventory, each dimension's scheduling decision per file, shards and their assignments, each auditor and skeptic attempt
  (role, accepted or not, token usage) and every tool call's file fragments as 1-based line ranges. Never transcripts, commands, tool output, source,
  prompts, credentials or absolute paths; directories are `0700`, files `0600`. A numbered `Read` counts as observed; `cat`, `nl`, `head`, `tail` and `sed`
  output in Bash counts as inferred, and covers nothing when it holds fewer lines than the command should have printed; a grep hit or filtered output is
  search and covers nothing. A shard whose auditor left no accepted transcript is recorded as missing evidence, never as zero reads.
- **What is removed.** Once an hour, while the board runs, the server deletes the detailed evidence of a repo's deep audits past its newest 50, and of a repo
  that has been off the board for 30 days in a row (registering it again within them keeps its evidence). A repo and scope registered as its own row has its own
  50. Everything under **What is kept** goes, except the audit's own line with the time it was removed and which rounds of which loop it was; the board says of
  such an audit that its evidence was removed. It does not come back, not even when its package is staged again. `audits/` is never touched: reports, grades and
  `audits/coverage.json` stay. An empty or unreadable `registry.json` removes nothing for being off the board. One pass removes at most 20 audits, so a long
  history takes a few hours to come down. PostgreSQL reuses the freed space for later audits but does not shrink its files; to give it back to the disk, run
  `docker compose exec db vacuumdb -U audit_manager -d audit_manager --full` (it locks each table while it works). To keep older evidence, dump it first
  (**Backup**).
- **Machine-local.** The history lives in this machine's volume only. Another machine's copy of a repo, or a moved checkout, has no linked history.
  The scheduler, the grades and `audits/coverage.json` never read the database: losing it loses detail and resets the board settings, never a score or the next
  run's plan.
- **Next-run preview.** After writing the ledger the run saves what the next ordinary deep audit of the same dimensions would schedule
  (`AM_HOME/coverage/previews/<evidenceId>.json`): same census, checkout and new ledger, never `--full`. It is a snapshot. It does not predict
  reads or cost. The audit's summary ends with the command that re-plans it from scratch, with no agent, database or board, run from the project root:

  ```bash
  node "$AUDIT/verify-preview.mjs" . --evidence <evidenceId>
  ```

  `$AUDIT` is the installed audit skill directory (the summary prints it expanded). Exit 0 agrees, 1 differs (the first 20 paths are listed; `--json` gives
  all), 2 cannot say: the checkout, ledger or templates moved since the audit (`stale`), no preview was saved, or it was older than 30 days and swept.
- **Status and recovery.** `node skills/audit/evidence.mjs status [<evidenceId>]` lists what is pending, rejected or awaiting recovery. A package the
  ingester refuses moves to `coverage/rejected/<name>/` with a `reason.json` and is never deleted; move the directory back into `pending/` to retry
  it. When the ledger write failed, the summary names `evidence.mjs recover-ledger <evidenceId> --repo <repo>`, which finishes the write later; an
  interrupted publication resumes by re-running `record.mjs` on the same state, and `evidence.mjs abandon` gives up a run that refuses to resume or whose
  staging keeps failing. A recovery stays possible while its checkout exists, a report there carries the run and `audits/coverage.json` has not moved on;
  otherwise `status` says which of the three failed. The sweep, which `status` runs too, judges the same three on the checkout as it stands at that moment and
  removes a journal that fails one once it is more than 30 days old, even if it could have been made to apply again. So do these within the 30 days: switch
  back to the branch that has the report and its ledger, and restore an `audits/coverage.json` that is missing or damaged (conflict markers, a cut-off save),
  which counts as moved on. A journal that cannot be read is never swept: `status` names its folder. While the checkout exists and the ledger has not moved
  on, neither is one whose report may be a file in `audits/` that cannot be read or parsed: repair that file, then recover.
- **Cleanup.** `node "$AUDIT/sweep.mjs" --dry-run` shows what the automatic sweep would remove from `AM_HOME` and why it keeps the rest; without `--dry-run`
  it removes it. Run state whose evidence publication was started and has not settled (its `publication.json` is there and does not say `settled`) is
  listed as `unpublished` and never deleted. A run killed before it reached publication has none, so once its checkout is gone it is removed with its state.
  The files in `AM_HOME/claims/` go once their run's state is gone and their owner is dead; a claim whose owner is live or cannot be verified stays.
- **Backup.** A dump covers the whole database, both schemas; the board settings exist nowhere else. It is also the way to keep evidence that the server would
  remove (**What is removed**): restore it into a database of its own to look at it, because a board running over it removes the same audits again. Stop the board and start only the database
  (`docker compose stop`, then `docker compose up -d --wait db`). The first command dumps, the second restores; after either, start the board again
  (`docker compose up -d`):

  ```bash
  docker compose exec -T db pg_dump -U audit_manager -d audit_manager -Fc > audit-manager.dump
  docker compose exec -T db pg_restore -U audit_manager -d audit_manager --clean --if-exists --single-transaction < audit-manager.dump
  ```

  `--single-transaction` also keeps a server that is still running from recreating the guard table in the middle of a restore. To dump one schema, add
  `-n evidence` to `pg_dump`; restore that dump into an empty database, and the board adds `board` with default settings.

  A dump made by an older version of the board, with its tables in `public`, restores only into an empty database. Run `docker compose down`, then
  `docker volume rm audit-manager_audit-manager-pg` (this discards the current evidence and settings), `docker compose up -d --wait db`, restore, and start
  the board (`docker compose up -d`), which moves the tables into `evidence`.

  Downgrading is not supported. An older server still boots against the newer database, but it refuses it as newer, so it ingests nothing and packages wait in
  `pending/`, and it shows default settings. Settings saved there go to a new `settings.json`, which the newer board does not read: once its database is ready
  it renames that file over the earlier `settings.json.imported` copy.
- **Troubleshooting.** Packages stay in `pending/`: the server or `db` is down, `AM_PG_URL` is unset, or an `upgrade-…` package waits for its run. A schema
  error in the server log names its subsystem (`evidence database: …` or `board database: …`): that schema was made by a newer version, is damaged or could not
  be migrated, or `public` holds more than the guard. The database is left as it is. Only that subsystem stops (`evidence` ingests nothing, `board` saves no
  settings) and the other keeps working. The server cannot log in after you set `AM_PG_PASSWORD`: the volume keeps the password it was created with, so set it
  back or remove the `audit-manager-pg` volume (losing the history and the board settings).
- **Coverage API.** Read-only, per board row and audit run, under `/api/rows/<rowId>/coverage/<runId>`: the summary (no suffix), `/files`, `/file` (one file,
  its line counts and audited commit), `/file/source` (that commit's bytes) and `/next` (what the next audit would schedule). `?last=<n>` (up to 50 deep
  audits, those that share stored evidence counted once) or
  `?loop=<id>` widens the summary, the files and a file to several runs. One request reads at most 200,000 evidence rows, because it holds them all in memory
  and its time grows with them. Past that it answers `range-too-large` with no numbers, and `tooLarge` gives the limit, the rows counted before counting
  stopped, the runs selected and `fit`: how many of the newest selected runs are within the limit. For a `?last=` range `?last=<fit>` answers; for a loop it
  is only a count, because `last` selects other runs than a loop's rounds. How many fit depends on each run's size. `/file` with a key that names no file
  version stays a 404, and `/file/source` is never refused for size.
  Every one of them but `/file/source` also carries `snapshot` when it has numbers, a text that is the same exactly while the evidence behind the answer is.
  Two pages with different ones are not of one list: start again from the first. A list whose `snapshot` is not the summary's was counted from other evidence.
  `/coverage/current`, with `/files`, `/file` and `/file/source` below it, answers for the last 10 deep audits together and takes no run, `last` or `loop`
  (each is a 400). Past the 200,000 rows it does not refuse: it adds up the newest audits that fit and says in `leftOut` how many older ones it left out. A
  file version only those hold is a 404 there. Only when not even the newest audit with evidence fits does it answer `range-too-large`.
- **Coverage answers.** `busy`, `unavailable` and `not-configured` are HTTP 503. The others are HTTP 200, with no numbers for the run asked about; with
  `versions=all`, a range or a loop whose newest run is `missing`, `pending`, `rejected` or `removed` still counts its other runs.
  - `not-configured`: the server has no `AM_PG_URL`. Set it and restart, or run the Compose stack.
  - `unavailable`: the database cannot be reached. Start it (`docker compose up -d db`); the server reconnects on its own.
  - `busy`: the database was slow, reading a file's source took too long, or too many coverage requests ran at once. Retry shortly.
  - `unsupported-schema`: the database was made by a newer version of the board, is damaged, could not be migrated, or `public` holds more than the guard;
    the server log says which (see **Troubleshooting** above). Nothing is changed. Update the board if it is newer; if it is damaged, restore a dump
    (**Backup**).
  - `missing`: the run has no stored evidence, for example a quick run, an imported one or one from before evidence was captured.
  - `pending`: the run's package still waits in `coverage/pending/`. It is normally ingested within seconds; if it stays, see **Troubleshooting**.
  - `rejected`: the ingester refused the run's package. The `code` and `reason.json` say why (**Status and recovery**).
  - `removed`: the run's evidence was stored and has been deleted to save space (**What is removed**); `removedAt` on the summary, on `/next` and on
    `/coverage/current` says when. In a range, `runs.missing` names such a run with the same state and time.
  - `range-too-large`: ask for fewer runs, `?last=<fit>` where the range was a `?last=` one. With `fit` 0 that route cannot answer for this run: the run
    alone is over the limit, or, on `/next`, the run together with the later run's plan is.

The State page's Run button starts an audit or an `/improve` loop in a session on this machine, and needs claude-agents-dashboard running (the three
`AM_AGENTS_*` keys point at it); without it the modal offers the command to type by hand. A run draws as a box on its dimension's card, and the box's Session
hover shows the `stopCommand` that stops a loop from a terminal. The server writes files only under `AM_HOME`: launch records, `registry.json` (when
you remove a repo), `coverage/` (ingested packages are removed, refused ones moved to `rejected/`) and the one rename of an imported `settings.json`. Settings
themselves go to the database. The board never writes into an audited repo.

Both ports are published on `127.0.0.1` only. To reach the board from a phone on your tailnet, run `pnpm run tailnet` (`status` and `down` are the other
subcommands); it serves the same port number over Tailscale. Over the tailnet the board is read-only — Run, Settings changes and repo removal answer 403
there and work only on this machine. To allow them for yourself, set `AM_TAILNET_LOGIN` to your Tailscale login in `.env` and run `docker compose up -d server`;
everyone else on the tailnet stays read-only. Any device signed in to Tailscale as you can then start agent sessions on this machine. A write sent by a page on
another origin, another localhost port included, is refused with 403; a script needs no `Origin` header.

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

Developing the board needs Node 24.9 or newer and pnpm (the version pinned in `package.json` `packageManager`). The skills themselves need only Node: their
scripts are zero-dependency. What each folder holds, and the rules for changing it, are in [CLAUDE.md](CLAUDE.md).

`pnpm install`, then `pnpm test` — it runs the skill suite (`node --test` over `skills/audit/test/`, `skills/docs-sync/tools/`, `skills/tests-sync/test/`,
`skills/fe-arch/test/`, `skills/improve/test/` and `skills/recurring/test/`) and the app suites (Jest over `test/`).
Three checks of the coverage API and the database behind it are run by hand, never by CI:

- `node test/coverage-benchmark.mjs`: speed and memory on seeded data against real PostgreSQL. It needs Docker, with about 2 GB of memory free for its
  containers, and up to 1.6 GB more on the host for the server.
- `pnpm run build:server && node test/coverage-worker-smoke.mjs`: the built worker threads answer every coverage route as the in-process code does.
- `node test/coverage-ingest-smoke.mjs`: evidence packages go from the host through the real Docker mount into the database, and a server killed halfway
  leaves no partial run. It also covers the move of a version 1 database into the `evidence` schema, the import of `settings.json`, and dump and restore. Run
  it after changing any of those. It needs Docker, and uses its own Compose project and a temporary `AM_HOME`.

One check of the Markdown reader is run by hand too: `node test/github-markdown-check.mjs` asks GitHub's renderer again for the links and anchors in
`skills/docs-sync/tools/test/github-cases.mjs`. It needs the network and a logged-in `gh`.

After changing an exported signature in `skills/audit/register.mjs`, run `pnpm types:skill` to regenerate the committed `register.d.mts` the board's
types come from; a Jest test fails while the two differ.

Every PR into `main` runs CI: typecheck, build and both suites (a docs-, audits- or skills-only PR runs a scoped subset,
unless it changes a skill script the app uses), a Conventional Commits title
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
    - skills/audit/freshness.mjs
    - skills/audit/import-legacy.mjs
    - skills/audit/evidence.mjs
    - skills/audit/sweep.mjs
    - skills/audit/verify-preview.mjs
    - server/src/coverage/
    - client/src/views/Coverage/
    - server/src/db/
    - server/src/settings/
  kind: readme
  verified: 117a3ee60fa68d65bc2a86bdd4c73a088e4b945f
-->
