# Audit board — phase 1 (read-only)

Date: 2026-11-30 · Status: approved (autopilot, after review rounds 1–2) · Branch: `docs/board-phase1-spec`
Mocks: [`docs/design/mockups/`](../../design/mockups/) (the current design; phase 1 as locked is `e227db3:docs/superpowers/specs/2026-11-30-board-phase1-mockups/`) — read [`00-mock-audit.md`](../../design/mockups/00-mock-audit.md)
first; it lists every place this spec overrides a mock. Canvas: https://claude.ai/artifact/73RHR3qiY4fdzt16HzYzbD.

## 1. Intent

`/audit` now writes a machine-readable record of every run (`audits/<date>-audit[-N].json`, run.json schema 1, [`docs/subsystems/run-json.md`](../../subsystems/run-json.md))
beside the markdown report, in every repo it audits. Today the only way to see how a repo stands, or how it moved, is to open markdown files one by one,
repo by repo. The board puts every audited repo on one local page: where each stands now, what one run found, and how a repo's grades and open findings
moved across runs.

It is the first of several phases. Later phases add a live view of a running `/audit` session, triage (accept, dismiss, re-grade findings), and a ticket
destination per repo (local backlog, Jira, GitHub). Phase 1 builds only what those need underneath — a registry of audited repos and a reader of run
records — plus the read-only views on top. It is shaped like the user's other local boards (guide-manager, backlog-manager) so the same habits, ports
scheme, Docker setup and look carry over.

### Goals

- One registry of audited repos, written by `/audit` itself, so a repo appears on the board after its first audit with no manual step.
- Four views, as mocked: **Overview** (every repo), **Run** (one audit of one repo), **Trends** (one repo across runs), **Settings**.
- A generic date picker (single date and range) with no audit knowledge in it, so it can later move into `ui-kit` unchanged.
- The look and Display settings of backlog-manager.

### Non-goals (phase 1)

- Triage, ticket creation, any write to a finding. Findings are shown, never changed.
- Live session view or starting an audit from the board.
- Charting markdown-only reports (written before run.json existed). They are counted, not parsed.
- A database. Nothing is ingested or cached on disk.
- Reading `audits/coverage.json`. run.json's `buckets` carry everything the Run view shows about coverage.

### Anti-goals — failure even if it works

- **The board writes into an audited repo.** The projects folder is mounted read-only and the server holds no code path that writes under it.
- **The board is reachable off this machine** other than through the user's own `pnpm run tailnet`. Every published port binds `127.0.0.1`.
- **The board takes a path from the client and reads it.** Every file it reads is derived from a registry entry; URLs carry opaque ids only.
- **`/audit` fails or slows because the board is down or missing.** Registration is a local file write that warns and moves on.
- **The date picker learns about runs**, grades or anything audit-specific.

## 2. Approaches

| | How | Trades off |
|---|---|---|
| **A. Registry + live read (picked)** | `/audit` registers its repo in `~/.audit-manager/registry.json`; a Nest API reads the registry and each repo's run records on every request; a React/Vite client draws them. | No sync step, no stale copy, no database. Costs a few file reads per request — tens of small JSON files, well inside budget. Needs the projects folder mounted into the container. |
| B. Ingest into Mongo | `/audit` (or a watcher) pushes each run into a database the board queries. | Fast queries, history survives a deleted repo — but a second copy that drifts, a database to run, and an ingest step that can fail after the audit succeeded. Earns its keep only once triage writes state, which is a later phase. |
| C. Static site from `/audit` | `/audit` renders an HTML board after each run. | No server — but one repo at a time, no cross-repo Overview without a separate generator, and every later phase (triage, live session) needs a server anyway. |

The user picked A. It is guide-manager's architecture: each repo holds its own reports; the manager only reads them through a registry.

## 3. Constraints

- **Stack** as the other boards: NestJS API (`server/`), React + Vite client (`client/`), shared types and theme (`shared/`), pnpm, TypeScript, Jest,
  Docker Compose. Mirror guide-manager's layout and scripts (`dev`, `dev:web`, `build`, `test`, `typecheck`, `docker:up/down/sync`, `tailnet`,
  `plugin:sync`) minus everything Mongo.
- **The skill stays zero-dependency.** `skills/audit/` keeps using Node built-ins only, and its tests keep running under `node --test`. App
  dependencies live in the root `package.json` and are used only by `server/`, `client/`, `shared/` and `bin/`. The project CLAUDE.md's
  "never add a `dependencies` entry" rule is narrowed to say exactly this, and its test line updated (`pnpm test` runs both suites).
- **Plugin install must not copy the app.** The plugin CLI honours no ignore file; a `"./"` source would copy `node_modules` into the plugin cache.
  Adopt guide-manager's answer: the committed `marketplace.json` keeps `"source": "./"`; the user installs from GitHub with a sparse checkout —
  `claude plugin marketplace add futin/audit-manager --sparse .claude-plugin skills docs` (as guide-manager's README line 89; `docs` because
  SKILL.md §6 points at `docs/subsystems/run-json.md`) — and `bin/plugin-sync.js` (`pnpm run plugin:sync`) reinstalls. Read guide-manager's `bin/plugin-sync.js`
  header for why. Every new `bin/` CLI (plugin sync, tailnet) follows CLAUDE.md's rule: resolve `process.argv[1]` through `fs.realpathSync` before
  comparing with `import.meta.url` — guide-manager's copy uses `resolve()`, so change that line when copying.
- **Ports**, host side only, loopback, overridable in `.env`: web `AM_WEB_PORT` default **5179**, API `AM_API_PORT` default **4323** (guide-manager
  holds 5175/4321, backlog-manager 5177/4322).
- **Mounts** (compose `server` service), each landing on its own host path so registry paths mean the same inside the container:
  `~/.audit-manager` read-write (settings, and Remove), and `AM_PROJECTS_ROOT` (default `~/Documents/custom-projects`) **read-only**. A registered
  repo outside that folder shows as "folder not found" — the same rule as guide-manager's guide root.
- **No auth**, as the other local boards; safety comes from the loopback binds and the read-only mount.
- Authored prose wraps at 160 columns.

## 4. Registry and registration

### `~/.audit-manager/registry.json`

```
{ "schema": 1,
  "repos": [ { "path": "/Users/…/claude-agents-dashboard", "scope": ".", "name": "claude-agents-dashboard",
               "registeredAt": "2026-11-12T…", "updatedAt": "2026-11-29T…" },
             { "path": "/Users/…/brickwright/apps/web", "scope": "apps/web", "name": "brickwright › apps/web", … } ] }
```

- **One entry per audited folder**, keyed by `path` = run.json's `repo` exactly as written: the absolute path `/audit` censused, which for a scoped
  run is already the package folder (`runjson.mjs` takes `manifest.repo`; the report goes to `<repo>/audits/`). Records always live in
  `<path>/audits/` — the only folder the skill writes (`census.mjs` `AUDITS_DIR`). Reports a user moved elsewhere (backlog-manager keeps its history
  in `docs/audits/`) are not read: such a repo shows `no-run-record` until its next `/audit` writes `audits/` again. *(My call, from the builder
  check: the code, not a git-root-plus-scope model, decides the shape, so nothing needs migrating.)*
- `scope` is run.json's `scope`, kept for the label only. `name` is the basename of the repo root (`path` with `scope` stripped from its end) and,
  when `scope` ≠ `.`, ` › <scope>` appended — so a whole-repo audit and a package audit of the same repo are two entries, two rows, side by side.
- A missing file reads as an empty registry. A file that is not JSON, or whose `schema` is not 1, is **unreadable**: no writer touches it —
  `register.mjs` warns and exits 0 without writing, the server shows the §8 banner and disables Remove — so a damaged file is never replaced by one
  that has lost every other entry. Writes are atomic (temp file + rename in the same directory).
- `AM_HOME` overrides `~/.audit-manager` (tests, and the container's `HOME` trick guide-manager uses).

### `skills/audit/register.mjs`

Zero-dep Node ESM in the skill folder, beside the other `$CLAUDE_SKILL_DIR/*.mjs` scripts; exports pure functions (load, upsert, remove, save) and a CLI.

- `register.mjs --repo <path> --scope <scope>` upserts the entry for `path`: adds it if new, refreshes `scope` and `name`, sets `updatedAt`, keeps
  `registeredAt`. `--scope` defaults to `.`. `--repo` is resolved to an absolute path with `fs.realpathSync` (a relative or symlinked path registers
  the same entry); a path that does not exist is a warning, not an entry. Like every CLI here, it resolves `process.argv[1]` through
  `fs.realpathSync` before comparing with `import.meta.url`.
  Idempotent. Also the manual way to register a repo that has only markdown-only reports (that is how the mock's guide-manager row exists).
- `register.mjs --remove --repo <path>` drops that entry — matched by the realpath when the folder still resolves, else by the literal absolute
  path, so a deleted folder's entry can still be removed; exits 0 with a warning when it was not registered.
- Every failure prints one warning line to stderr and **exits 0**. Registration never fails an audit.

### `/audit` step 6

SKILL.md §6 gains a sixth command after the ledger: `node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>`, values from run.json.
§0's resume rule for a finished run ("run step 6's last command (`record.mjs` …)") becomes "run the ledger and registration commands (step 6's
fifth and sixth)", so a run resumed after its report still registers.
§6's sentence "the report, its run.json and the ledger are the only files you write in the audited repo" stays true — the registry is outside the repo;
the sentence gains "plus the board's registry entry in `~/.audit-manager/`". `skill-doc.test.mjs` gets a case asserting the step is present.

### Remove from the board

Settings → Registered repos → Remove calls the API, which removes the entry with the same semantics as `--remove`. Two writers (host-side
`register.mjs`, the server in its container) both do read-modify-write with an atomic rename; a race loses at most one registration, which that repo's
next `/audit` restores. Accepted for phase 1. The server must not delete or rewrite any other entry while doing so.

## 5. Reading run records

The server reads live on every request; nothing persists. It may memoise a parsed file by path + mtime + size in memory (builder's call).

For each registry entry (a **board row**):

- **Folder**: `<path>` must exist inside the container. Missing → row state `folder-not-found`; nothing else is read.
- **Run records**: `<path>/audits/*-audit.json` whose name matches `YYYY-MM-DD(-N)?-audit(-N)?.json`: SKILL.md
  §6 writes a same-day re-run as `2026-11-30-audit-2.json`, `merge-ledger.mjs` moves a merged-in pair to `2026-11-30-2-audit.json`, and both exist
  on disk. Each is parsed and checked with the skill's own `validateRun` (exported by `skills/audit/runjson.mjs`; import it, don't copy it). A
  file that fails is **unreadable**: skipped, counted, and its cause kept for a tooltip. A schema other than 1 is unreadable with cause `schema N — board
  knows 1`. The record's `repo` is **not** compared with
  the entry's `path`: a record merged in from another machine, or a moved folder, carries another absolute path and is still this folder's run. The
  folder a record sits in decides its row.
- **Markdown-only reports**: `.md` files matching the same pattern in the same folder with no sibling `.json`. Counted, never parsed.
- **Order**: by `runId`, whose leading `YYYYMMDDTHHMMSS` is the run's start in UTC — strict, and right even after a two-machine merge moved a pair to
  the next free `-N`. The newest valid record is the row's **latest run**; the one before it is its **prior run**.
- **Run day**: the date in the **filename** (its leading `YYYY-MM-DD`), which `/audit` takes from the local date. run.json's `date` is
  written in UTC (`scope.mjs` uses `toISOString`), so a run just after local midnight carries the previous day there; the board never uses `date`.
  Run day drives every run date the board shows, the run picker's pickable days, stale and "Last 30 days". *(My call, from the builder check.)*
  A finding's `firstSeen` is shown and aged as stored, though it is that UTC `date` (`runjson.mjs` `runFinding`) — at most a day off, accepted.
- **One clock**: everything relative to today — stale, "Last 30 days", aging ages, "Today" in the date picker — uses the **browser's** local date.
  The server never computes against its own clock: the client resolves "Last 30 days" and calendar ranges to a `from`/`to` pair of run days;
  "Last N runs" and "All runs" go to the API as a run count (`last=N`, `last=all`), which needs no clock.
- **Row id**: an opaque stable id derived from `path` (e.g. a short hash). URLs use it. The client never sends a path.

### Derived values (one definition, used everywhere)

- **Open findings** of a run: findings with status `new`, `still-open`, `carried-unchanged` or `carried-not-run`, each counted **once** by severity.
  (Not the sum of `dimensions[d].C/I/M`, which counts a multi-dimension finding in each dimension and leaves out `carried-not-run`.)
- **Mode label** of a run: `incremental` when every dimension in `mode` is `delta`; `full` when every one is `full`; else `incremental` with the
  `full` dimensions named, e.g. "security ran full — census unavailable for security". Per dimension: `delta` → `incremental`, `full` → `full`.
  The UI never says "delta". On the **quick** tier (every dimension `full`, reason `quick tier`) there is no mode label: "tier · mode" reads `quick`
  alone, as the mock's lookout row. A run with no dimension in `mode` has no mode label either.
- **Dimension order**: the skill's `DIMENSIONS` (`census.mjs`) — architecture, fe-be, db, runtime, tests, docs, bugs, security. Import it; every
  view that lists dimensions (Overview columns, Run cards, Trends rows) uses it.
- **Stale**: the latest run's run day is more than `staleDays` (Settings) before today, in the browser's local date.
- **Grade order** for sorting, worst first: F, D, C, B, A, then no grade; ties by open Critical, then open Important, then name.

## 6. Views

All views share the rail (mocks): brand, **Overview** with a count pill of board rows, the board rows nested under it (overall grade letter, name, a
red "N Crit" pill when the latest run has open Criticals), **Settings**, and a footer with the app version and "registry · N repos". Throughout
the views, "repo" means a registry entry, which is a board row: N is the entry count, so a scoped audit counts as one more repo.
The rail list follows the Overview sort. The page runs full height like backlog-manager.

### Overview — `Main.dc.html`

- Header: title, subtitle "N repos registered · M with a run record · newest audit <date>", sort segment **Worst first / Newest run / Name**
  (initial value from Settings; changing it here does not save it).
- KPIs: **Repos audited** M / N (sub-line names rows with no run record, or "all audited"); **Open Critical** total (sub-line names the rows);
  **Open Important** total ("across K repos"); **Stale audits** count ("last run over <staleDays> days ago").
- **Grades by repo** grid, one line per board row: name (the entry's `name`, so `brickwright › apps/web` for a scoped one) and a `stale` tag;
  overall grade; one grade cell per dimension in the dimension order (§5; `–` for not run); open C · I · M; last run date with "tier · mode"; vs
  prior ("↑ D → C", "↓ B → C", "= B", or "first record" when there is no prior run record).
- Rows in state `no-run-record` (registered, zero valid records) sort last and read "registered · K markdown-only reports, no run record — shows
  here after its next /audit", or with K = 0 "registered · no run record — shows here after its next /audit". `folder-not-found` rows sort after
  them and read "folder not found — <path>". A row with unreadable records shows a small "N unreadable" pill.
- Legend under the grid as mocked. Clicking a row opens that row's latest run.
- Empty registry: one empty state — "No repos yet. A repo appears here after its first /audit."

### Run — `Run.dc.html`

Route carries row id, `runId` and optionally a finding id (selects that finding and its tab). Without a `runId`, the latest.

- Header: crumb `Overview / name`, name, path · scope, `<date> · <tier> · <short commit>`, then the **run picker** (generic picker, single mode)
  and the **Run / Trends** segment. Picker presets: Latest run, Previous run, First run (each with its date as hint). Days with a run record are
  pickable, all others disabled. A day with two runs opens the newest of that day.
- Facts strip: Overall grade (`–` when `overall.grade` is null; + "one-letter bump applied" when `overall.bump`); mode label; LOC
  (`census.loc.source` source · `total` total, or `total` total alone when `source` is null); dimensions "R run · S skipped"; `cost.agents` agents;
  prior run date (link to it) or "first record"; **Markdown report** — opens the run's `.md` as plain text in a new tab. The API serves the file
  beside the record with the same name and `.md` for `.json`; it never reads `reportPath`. Missing → 404 "This run's markdown report is missing."
- Report card: one card per dimension in `dims.run`, in the dimension order (§5) — grade (`–` when null), name, mode label, `summary` (no line when
  absent), C · I · M, "read P% of S" (`readShare`, `inScope`; when `readShare` is null the line reads "no coverage ledger"), and the buckets line
  "X changed · Y importers · Z re-checked" (`changed`, `dependents`, `sample`) or, for a full dimension, "full run — <reason>".
  One muted card per `dims.skipped` entry with its reason. Then the line "Not in this run: …" naming dimensions in neither list, **without a reason**
  (run.json has none); no line when that list is empty. The legend line under the cards as mocked.
- Findings: tabs **New / Still open / Resolved / Refuted** with counts. Still open = `still-open` + `carried-unchanged` + `carried-not-run`, each row
  tagged "re-checked", "carried — file unchanged" or "carried — <reason>". Refuted also lists `unparsed` lines after the findings, tagged
  `unparsed`, with no severity; they count in the tab but not in "R refuted". Within a tab, rows group by severity, Critical first, in report order.
  Each row: severity, claim, `file:line`, dimensions, status tag.
- Selecting a row shows the detail panel: severity, dimensions, status, claim, `file:line`, Evidence, Failure scenario, Verification, Fix (when
  present), first seen, cited files. Text is shown as text — never rendered as HTML.
- Initial tab: the first of New, Still open, Resolved, Refuted with any entries, and its first row selected. An empty tab reads "None." A run with
  no findings at all reads "No findings in this run." in place of tabs and detail.
- `notCovered` bullets as a "Not covered" section (inline markdown: code spans and bold only).
- A `no-run-record` row: Run and Trends show the Overview row text ("registered · … — shows here after its next /audit") in place of the page.
  A `folder-not-found` row: "folder not found — <path>". A `runId` that does not exist: "No such run." with a link to the latest.

### Trends — `Trends.dc.html`

Route carries row id and a range (preset id, or from/to dates). Default range from Settings.

- Header as Run, with the **range picker** (generic picker, range mode) in the picker slot. Presets: Last 5 runs, Last 10 runs, Last 30 days, All
  runs. Subtitle: "X of Y run records shown · K older audits are markdown-only and can't be charted" (second clause only when K > 0; append
  "· U unreadable" when U > 0).
- **Grades across runs** matrix: one column per run in range, oldest left, headed "<date> · <tier>"; rows overall then the eight dimensions. A dimension
  that did not run in a run shows the last earlier grade in range **outlined** (carried); with none earlier, `–`. Legend as mocked.
- **Open findings per run**: stacked bars Critical / Important / Minor per run (open as defined in §5), total above each bar. Under it, for the newest run
  in range: "+N new · −M resolved · R refuted".
- **Open the longest**: open findings of the newest run in range, oldest `firstSeen` first, top 10. Each: age in days ("1 day", "N days", from
  `firstSeen` to today), severity, dimensions, "since <firstSeen>", status tag as on Run, claim, `file:line`. Selecting one opens it on the
  Run view (finding id in the route).
- Fewer than two runs in range: matrix and bars still draw; the aging list still works. No run in range: "No runs in this range." in place of the
  three sections, with the picker still in the header. No open finding in the newest run: the aging list reads "None."

### Settings — `Settings.dc.html`

Subtitle as mocked. Three panes:

- **Display** (this browser only): Theme, Density (Comfortable / Compact), Text size (90 / 100 / 110 / 120 %), Content width (Fixed / Full). Copy
  backlog-manager's implementation — its theme set (`daylight`, `midnight`, `graphite`, `amber`, `nightshift`), `shared/theme.css` tokens, and the
  `localStorage` settings module — under the key `audit-manager.settings`. Applies instantly.
- **Board** (`~/.audit-manager/settings.json`, via the API): Stale after (7 / 14 / 30 / 60 days, default 14); Overview sort (Worst first / Newest
  run / Name, default Worst first); Trends range (Last 5 runs / Last 10 runs / Last 30 days / All runs, default Last 5 runs); Projects folder shown
  read-only with "mounted read-only · change in .env, then restart". Saves on change, atomically like the registry. A missing or invalid
  file reads as defaults; unknown values fall back per field.
- **Registered repos**: one row per registry entry: name, folder (with a "folder not found" pill when missing), **Remove**. Remove asks
  for confirmation inline, then calls the API; the repo leaves the rail and Overview at once. Note under the table as mocked.

### Date picker — `Pickers.dc.html`

One component, `client/src/components/DatePicker/`, imports nothing from the app (only React and theme tokens), so it can move to `ui-kit` as is.

- Props (names are the builder's): `mode` (`single` | `range`); `value`; `onChange`; `presets` (label, value, optional hint); a "can this day be
  picked" predicate; optional min / max; the chip label. Week starts Monday.
- A chip (≈250 px) opens a popover: presets on the left, a one-month calendar on the right with month navigation, opening on the month of the current
  value. Today is marked.
- Single: clicking a pickable day or a preset picks and closes; days the predicate rejects are disabled. Range: a preset applies and closes at once;
  a calendar range is two clicks on **any** days within min / max (no day is disabled, as the mock), shows its length in the footer ("12 Nov – 29 Nov
  · 18 days"), and needs **Apply**; **Cancel** and Esc discard. In range mode the predicate only gates Apply: disabled when the range holds no day it
  accepts. Run and Trends both pass "has a run record".
- Keyboard: arrows move by day / week, PageUp / PageDown by month, Enter picks, Esc closes. Focus returns to the chip on close.
- No marked days, no dots, nothing that knows about runs.

## 7. API

All under `/api`, JSON unless stated. Every `:id` is a row id (§5), which is also the registry entry's id; no route accepts a path.

| Route | Returns |
|---|---|
| `GET /meta` | app version, projects root, registry entry count |
| `GET /rows` | every board row: id, name, path, scope, state (`ok`, `no-run-record`, `folder-not-found`), latest-run summary (runId, date, tier, mode label, overall, per-dimension grades, open C/I/M), prior overall grade, run count, markdown-only count, unreadable records `[{ file, cause }]` |
| `GET /rows/:id/runs` | the row's valid runs, oldest first: runId, date, tier, overall, open C/I/M — enough for picker and Trends header |
| `GET /rows/:id/runs/:runId` | the full run record, plus prior runId and the derived open counts |
| `GET /rows/:id/runs/:runId/report` | the run's `.md`, `text/plain; charset=utf-8` |
| `GET /rows/:id/trends?from=&to=` or `?last=N\|all` | for a range of run days (client-resolved, §5 One clock) or the N newest runs: per-run columns (date, tier, overall, per-dimension grade or carried), open C/I/M per run, the newest run's new/resolved/refuted counts, the aging list |
| `GET /settings`, `PUT /settings` | board settings; `PUT` validates every field and rejects unknown values with 400; a failed write is 500 `{ "message": "Could not save settings.json — <cause>" }` |
| `GET /registry`, `DELETE /registry/:id` | `{ readable, cause?, entries }` with a folder-found flag per entry; `DELETE` on an unreadable registry is 409 `{ "message": "registry.json could not be read — <cause>" }`, a failed write 500 `{ "message": "Could not save registry.json — <cause>" }`. `GET /rows` carries the same `readable` / `cause` for the banner |

A row that does not exist is a 404 `{ "message": "No such repo." }`; a run, 404 `{ "message": "No such run." }`. The client shows the message in place.

## 8. Errors and edge states

| State | Shown |
|---|---|
| Registry missing / empty | Overview empty state; rail shows Overview and Settings only |
| Registry unreadable JSON | same as empty, plus a banner "registry.json could not be read — <cause>"; Remove disabled |
| Repo folder not mounted / deleted | row state `folder-not-found` in rail, Overview, Settings |
| Run record fails validation | skipped; "N unreadable" pill on the row and in the Trends subtitle, cause in a tooltip |
| Only markdown-only reports | `no-run-record` row, as the mock's guide-manager row |
| Entry's `audits/` folder gone | that row is `no-run-record` |
| API down | one state in place of the page: "The board API is not reachable." and a **Retry** button |

## 9. Repo changes outside the app

- `docs/subsystems/run-json.md`: "Phase 2 (the board) reads only this file and `audits/coverage.json`" becomes "The board reads only this file (and the
  registry)". The board's validation rule (schema ≠ 1 → unreadable) is stated there. The `date` row is corrected to what the code writes: the
  run's **UTC** date. Changing `scope.mjs` to write the local date is out of scope (old records would keep UTC; the board does not need it).
- `skills/audit/SKILL.md` §6 step 6, its sentence about written files, and §0's finished-run resume line (§4 above).
- `CLAUDE.md` — its first two lines are replaced by these (the rest stays), and the new top-level folders and ports are added below them:

  ```
  - `skills/audit/` scripts are zero-dependency Node ESM (built-ins only), and so is anything the skill runs. App dependencies (server, client,
    shared, bin) live in the root `package.json`; nothing under `skills/` may import them.
  - Tests: `pnpm test` runs both suites — `node --test` over `skills/audit/test/*.test.mjs` (fixture repos built in tmpdirs via
    `skills/audit/test/helpers.mjs`) and Jest for `server/` and `client/`.
  ```
- `README.md`: running the board (`docker compose up`, `.env` keys, `pnpm run tailnet`), manual `register.mjs` usage, plugin sync.
- `.claude-plugin/marketplace.json`: git source with sparse paths (§3). `plugin.json` version bump is the builder's call.

## 10. Testing

- **Skill** (`node --test`): `register.mjs` — upsert new entry, scoped entry gets name `root › scope`, whole-repo and scoped entries of one repo
  stay two entries, idempotent re-run keeps `registeredAt`, remove existing,
  remove missing (warn, exit 0), remove a deleted folder's entry by its literal path, unreadable registry file and `schema: 2` file (warn, exit 0, file
  byte-identical after), unwritable home (warn,
  exit 0, no throw), relative and symlinked `--repo` give one entry, `AM_HOME` honoured. `skill-doc.test.mjs`: §6 step 6 present, §0's finished-run
  line runs it too.
- **Server** (Jest, fixture repos built in tmpdirs, the skill's `test/fixture-report/run.json` as the base record): a whole-repo and a scoped entry
  of one repo give two rows; latest / prior follow `runId` even when `-N` order disagrees; run day comes from the filename when `date` is a day
  earlier (UTC); open counts count a two-dimension finding once and include `carried-not-run`; mode label for all-delta, all-full, mixed and quick;
  markdown-only count ignores `.md` with a sibling `.json`; schema 2 file → unreadable with cause; a record whose `repo` is another machine's path
  still counts for the folder it sits in; report route serves the sibling `.md` and 404s when it is missing; folder missing → `folder-not-found`;
  carried grades in trends (dimension skipped in the middle run carries the earlier grade,
  first-run gap is `–`); `last=5` returns the five newest runs when a day holds two; same-day `-audit-2.json` and merged `-2-audit.json`
  records both read; aging order; settings defaults and per-field fallback; `PUT /settings` rejects unknown values; `DELETE
  /registry/:id` removes only that entry; no route reads a path outside registered folders (an id that is not a row → 404).
- **Client** (Jest + Testing Library): stale, "Last 30 days" and aging day counts against a mocked browser date; DatePicker — single picks on
  click, disabled days not pickable by click or keyboard in single mode, range endpoints on any day, range needs Apply,
  Apply disabled on an empty range, presets apply at once, Esc discards, focus returns to the chip; sort segment orders rows as specified with
  no-record and folder-not-found rows last; finding tabs route statuses as in §6; detail text renders as text, not HTML.
- **Visual**: the implementation plan ends with `/ui-verify` against the mocks in this folder, `00-mock-audit.md` taken into account.

## 11. Left to the builder

- Module and component structure inside `server/` and `client/`; state management; routing library (guide-manager's choice is the default).
- How the server imports `validateRun` from the ESM skill script into the Nest build.
- Memoisation of parsed run records.
- Whether `ui-kit` (as guide-manager pins it) supplies anything usable now, e.g. its `VersionChip` for the rail footer.
- Exact response shapes, within §7's fields.
- Charts are plain SVG/CSS as mocked; no chart library is needed.
