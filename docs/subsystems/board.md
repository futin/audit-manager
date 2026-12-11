# Board — the audit board

The board is the app half of this repo: a NestJS API ([`server/`](../../server/src/)), a React/Vite client ([`client/`](../../client/src/)) and the types,
derivations and theme both of them import ([`shared/`](../../shared/)). It owns no audit data. Each request reads the registry (`registry.json` under
`AM_HOME`, default `~/.audit-manager`) and the `audits/` folder of every registered repo straight off disk, so there is no database, no ingest step and
nothing to sync (`docker-compose.yml` header; [board phase-1 spec](../superpowers/specs/2026-11-30-board-phase1-design.md) §2). The only files it writes are
`settings.json`, `registry.json` and the launch records under `launches/` in `AM_HOME`, and none of them into an audited repo. How to start it, the `.env`
keys and the tailnet command are in the [README § Board](../../README.md#board);
the record it reads is specified in [run-json.md](run-json.md); the views are drawn from the mocks in [`docs/design/mockups/`](../design/mockups/).

## Mechanism

### Two processes, one origin

`docker compose up` runs two containers from one dev image ([`Dockerfile`](../../Dockerfile)): `server` runs `pnpm run dev` (`nest start --watch`) on 4323,
and `client` runs `pnpm run dev:web` (Vite) on 5179. The source arrives through a bind mount, not the image, so a code change needs no rebuild. The client
calls relative `/api/...` URLs, and Vite's proxy ([`vite.config.ts`](../../vite.config.ts)) forwards them to `http://$API_HOST:$PORT`: the service name
`server` inside compose, `localhost:4323` on the host. After `pnpm run build`, the API serves the built bundle itself:
[`static.ts`](../../server/src/static.ts) registers `ServeStaticModule` only when `client/dist/index.html` exists, and excludes `/api/{*path}` so an unknown
API path is never answered with the SPA's `index.html`. Without a bundle the server logs a warning and serves the API alone.

[`main.ts`](../../server/src/main.ts) and every e2e suite call the same [`configureApp`](../../server/src/app.setup.ts): the Host guard first, then the
`api` global prefix, then the JSON body parser. Because the suites build the app the same way, what they assert is what the running server does.

### The skill bridge

The board does not copy the skill's logic; it imports it. [`skill.ts`](../../server/src/skill/skill.ts) loads seven of `skills/audit/`'s ESM modules once per
process and provides them as the global `SKILL` token: `validateRun` from `run-schema.mjs`, `DIMENSIONS` from `dimensions.mjs`, the registry functions from
`register.mjs`, `gradeDimension` / `overallOf` / `BANDS` from `grade.mjs`, which is the one place the score formula lives, and `parseReportName` from
`report-name.mjs`, the one report file-name grammar, and the `state` module from `state.mjs` (`regradeRun`, `applyRun`, `measuredAll`, `distinctRecords`,
`stateOf`, `stateAfter`, `validateState`), the one home of the repo-state rules, loaded after the four modules it imports, and the `launch-record.mjs`
module (as `launch`: `liveness`, `isRepoBusy`, the launch-record readers and writers). None of their import graphs reaches
the transcript, ledger, record or census code (a test reads the list out of `skill.ts`), so a failure there cannot stop the board from booting. The server
compiles to CommonJS, where a dynamic `import()` in a `.ts` file turns into `require()` and cannot load ESM under Jest, so the one real `import()` sits in
[`import-esm.cjs`](../../server/src/skill/import-esm.cjs), which neither compiler touches. The modules load one at a time because Jest's module linker fails
when two graphs sharing a module link concurrently. The repo root is found by walking up to `pnpm-workspace.yaml`, which works from both `server/src/` and
`dist/`.

The register functions are typed from the committed [`register.d.mts`](../../skills/audit/register.d.mts), generated from `register.mjs`'s JSDoc by
`pnpm types:skill`; a signature change in the skill then fails `pnpm typecheck` here rather than at request time. A test
([`skill-bridge.test.ts`](../../test/server/skill-bridge.test.ts)) checks the committed file is what the script generates. `grade.mjs` and the rest are
typed by hand in `skill.ts`.

### From registry to rows

[`RegistryService`](../../server/src/registry/registry.service.ts) is the only reader of `registry.json`, and reads it through the skill's own
`registryFile` / `readRegistry`. A missing file is an empty, readable registry; one that cannot be read comes back as `{ readable: false, cause }` with no
entries; the rows and registry routes pass that cause on, and the client shows it as a banner. Entries are kept in file order and a repeated path is
dropped, first one wins. Each entry gets an opaque row id, the first 12 hex characters of the SHA-256 of its path
([`row-id.ts`](../../server/src/registry/row-id.ts)): URLs carry that id, never a path.

[`readRow`](../../server/src/records/reader.ts) turns one entry into a row and is the only code that reads an audited repo. It lists `<path>/audits/` and
keeps names `parseReportName` accepts, the three shapes `<day>-audit`, `<day>-audit-N` and the older `<day>-N-audit`, each `.json` or `.md` (a name with a
number in both positions is none of them); anything that is not a
regular file (`lstat`, so a symlink is skipped) is ignored. Each `.json` is parsed, must have `schema: 1`, and must pass the skill's `validateRun` and, when it
carries a `state` block, `validateState`;
otherwise it lands in the row's `unreadable` list with its cause instead of failing the row. A record that passes both but still makes the skill throw when
it is regraded or folded once into an empty state lands there too, as `could not read the record — <message>`, so no record can fail the state fold at
request time and 500 `GET /api/rows` for every repo. A `.md` with no `.json` beside it only adds to `mdOnly`. Valid
records are sorted by `runId`, so the last is the latest run and the one before it the prior. A record's **run day** is the date in its filename, never
`run.date`; the record's own `repo` field is never compared with the entry's path (the spec's §5 explains both: `date` is UTC, and a record merged from
another machine carries another path). The row's `state` is `folder-not-found`, `no-run-record` or `ok`.

Parsed records are memoised by absolute path, keyed on `mtimeMs` and `size`, so a rewritten file is read again under the same key. The memo is bounded
by liveness, not by count: `readRows`, the full read behind the row list, drops every key it did not just read, so a deleted file or an unregistered repo
falls out on the next list and the memo never holds more than the live record count. A single `readRow` (run detail, run list, trends, report) never
prunes, and neither does a list over an unreadable registry. A count cap would thrash: a list reads every record in the same order, so past the cap each
read would evict the one the next list needs first.

A record the skill never scored (anything imported, anything written before scores existed) is scored in memory by
[`regrade`](../../server/src/records/regrade.ts), a thin call to the skill's `regradeRun` (which uses `grade.mjs`). A record with `overall.score` and a `score`
on every ran dimension is served
as written; anything else is regraded whole, and `regraded.printed` keeps the letter the record itself carried so the UI can say the markdown report prints
an older letter. The input is never mutated. The rules are in the [health-score spec](../superpowers/specs/2026-11-30-health-score-design.md).

### Rows, runs and trends

[`RowsService`](../../server/src/rows/rows.service.ts) builds every response from `readRow` output, fresh per request. The row list carries, per row, the newest
record's run id and open counts (the newest by `distinctRecords`, the record the state uses), the row's `repoState` (below), the run count, `mdOnly` and the
unreadable files. The per-row routes return the run list, the repo's state view, one run's full record with its prior run, and the `.md` report — always the
file beside the record's own `.json`, never `run.reportPath`, and only when it is a regular file. The run detail's `hasReport` comes from the same lookup, so
the Run page draws its Markdown report link only when the report route would serve the file.

The derived values both sides need live in [`shared/derive.ts`](../../shared/derive.ts), so server and client agree: which finding statuses count as open
(`openCounts` counts each open finding once by severity, however many dimensions it names), the tier and mode label of a run, and calendar-day helpers.

The repo state is read, never rebuilt by the board: [`repo-state.ts`](../../server/src/rows/repo-state.ts) shapes the skill's `stateOf` and `stateAfter`
(through a `RepoStateReader` over one row's records) and its `measuredAll`, and runs no git, so a state the skill had to fold keeps `changedSince` null. A row's
`repoState` carries the overall (with `heldBy`), one cell per dimension in `DIMENSIONS` order (grade, score, the measuring record's run day, depth,
`changedSince`, or why it does not apply, null when nobody requested it), what the newest record measured (its day, mode label and, unless it measured every
applicable dimension, which dimensions), the overall of the state after the record before it, and the difference. `GET rows/:id/state` returns the State view's
data: the overall with the mean of the measured scores, the basis (run count and first and last day), open counts from the newest record, a card per dimension
(with open counts for that dimension, tier, files in scope, read share and `buckets` — the newest record's importer and 15% sample counts for that
dimension, which the Run modal's Deep estimate reads, null when that record has none) and the newest five records as measurements, each with the
overall after it and its change from the record before, and the dimensions it measured (null, drawn as one "every dimension" chip, when it measured every
dimension applicable in the state after it). A row with no valid record answers with its row state and no `state`. The run detail adds `stateAfter`:
the overall of the state after that run, or null when the run measured every applicable dimension of it. Run days come from the measuring record's file
name, falling back to a run id's digits only when that record is gone.
Duplicate run ids are resolved by the skill's `distinctRecords`, the same rule `stateOf` applies, so the board and the skill agree on
which records count: the row summary, the state, the trends, the runs list, a run's detail (its `prior` included) and its report all read the newer file.

Three fields serve the Run and Trends views, all additive. `RunListItem.measured` (`{ dims, all }`) is the dimensions the record ran and scored, in the skill's
order, and whether it measured every dimension applicable in the state after it (the test behind `Measurement.dims === null`); the run picker's day list reads
it. `TrendColumn.inputTokens` is the record's auditor plus skeptic input tokens, null when it has no `cost` (an imported record); one shared helper computes it
and `Measurement.inputTokens`. `AgingItem` carries the finding's `evidence`, `failureScenario`, `verification`, `fix` and `cited`, each copied only when
present, so the Trends modal needs no second fetch.

[`buildTrends`](../../server/src/rows/trends.ts) is pure — no clock, no I/O. It picks runs by `last=N|all` or by a `from`/`to` pair of run days, builds one
column per run, and draws each column from the repo state after that run (`stateAfter`): a dimension that run did not measure shows its latest earlier
measurement, marked `carried`, from any earlier run, in range or not; a dimension the state holds as not applicable is marked so, with its reason; the column's
overall is the state's, not the run's. It also returns the up to ten longest-open findings of the newest picked run (by first-seen day, then severity). The
server never resolves a relative range: "last 30 days" is turned into `from`/`to` by the browser ([`range.ts`](../../client/src/lib/range.ts)), and the spec's
"one clock" rule (§5) makes the browser's local date the only "today". A malformed or inverted range is a 400.

### Settings, two kinds

Board settings — stale-after days, the Overview's default sort, the Trends default range — live server-side in `AM_HOME/settings.json`
([`SettingsService`](../../server/src/settings/settings.service.ts)). Their allowed values and defaults are one list in
[`shared/settings.ts`](../../shared/settings.ts), from which the `BoardSettings` type, the server's validation and the client's controls all derive. A
missing or invalid file reads as the defaults, an invalid field as its default with the others kept. A `PUT` rejects an unknown key or value with 400,
merges the rest over the current settings and writes through a temp file plus rename. The client ([`useBoardSettings`](../../client/src/hooks/useBoardSettings.tsx))
sends saves one at a time, each `PUT` only after the previous response is applied, so two quick changes reach the server in the order they were made and
the control ends on the file's value.

Display settings — theme, density, text size, content width — never reach the server. They live in the browser's `localStorage`
([`displaySettings.ts`](../../client/src/lib/displaySettings.ts)) so each device keeps its own, and
[`useDisplaySettings`](../../client/src/hooks/useDisplaySettings.tsx) applies them as attributes and a CSS variable on `<html>`; the palettes are tokens in
[`shared/theme.css`](../../shared/theme.css), imported by the client's stylesheet.

### Meta and releases

[`GET /api/meta`](../../server/src/meta/meta.controller.ts) hands the client what it must not hard-code: the projects root, the registry entry count, the
skill's dimension order and `grade.mjs`'s letter bands (the Overview legend and the Trends scale are drawn from them). The version chip does not come from
here. [`ReleasesService`](../../server/src/releases/releases.service.ts) reads this app's own release history from the annotated `vX.Y.Z` tags of its own
checkout, through release-kit's `createReleasesReader`; the checkout is `AM_RELEASES_ROOT` when set (the test seam), else found from the server's files. A
failed read is the empty shape, never an error status, and the client then shows no chip. The tags are cut by the release workflow
([ci.md](../workflows/ci.md)); the chip and the What's new drawer are ui-kit components fed by `useWhatsNew`.

### Run: launches and the run view

The Run button on a repo's State page starts an audit or an `/improve` loop in a session on this machine, and the board then draws that run as a box: on the
dimension's card for an Improve or a one-dimension Measure, and only under the State summary for a whole-repo or several-dimension Measure, which is one
session and one PR however many dimensions it audits (it still clears an older run's box from the cards it measures). The board starts nothing itself: it asks claude-agents-dashboard to spawn a session that types the command, and reads what the run writes back.
[`AgentsClient`](../../server/src/agents/agents.client.ts) is the one dashboard caller: reads (`/api/health`, `/api/configs`) time out after 3 s, a spawn
(`/api/spawn`) after 15 s, every call carries `AM_AGENTS_TOKEN` as a bearer token when one is set, and the repo's dashboard project is the entry of
`/api/configs`' `projects[]` whose `path` equals the registry path (its `dirName` is what a spawn names). Its settings come from the server's environment, which
compose passes through from `.env` ([README § Board](../../README.md#board)):

| Key | Default | Meaning |
|---|---|---|
| `AM_AGENTS_URL` | `http://host.docker.internal:4173` | The dashboard's API as the server container reaches it |
| `AM_AGENTS_PUBLIC_URL` | `http://localhost:4173` | The dashboard as the browser reaches it; a session's link is `<base>/?session=<id>` |
| `AM_AGENTS_TOKEN` | empty | Sent as `Authorization: Bearer`; from Docker the dashboard sees the board as a LAN peer and refuses writes without it |

The routes ([`LaunchesController`](../../server/src/launches/launches.controller.ts), [`AgentsController`](../../server/src/agents/agents.controller.ts)):

| Route | Answers | Errors |
|---|---|---|
| `POST /api/rows/:row/launches` | 200 `{ launchId }` | 400 a field outside its vocabulary; 404 unknown row; 409 with a code; 502 the dashboard refused the spawn |
| `GET /api/rows/:row/live` | 200 the run view `{ live, repo, dims, allowAutoMerge, busy }`: one `Box` for the repo and one per dimension; `busy` is `{ repo, dims, several }`, the wording for what holds the repo (below) | 404 unknown row |
| `POST /api/rows/:row/live/dismiss`, body `{ launchId }` or `{ loopId }` | 204 | 400; 404 unknown row or run; 409 `run-live` naming only that run ("<what> is still running: only a run that has stopped can be dismissed") when it is still live and not releasable, or a bare 409 when another writer holds the record's lock |
| `GET /api/agents/health` | 200 `{ reachable, spawnAvailable, desktopAvailable }`, all false when the dashboard did not answer; the permission ceiling stays server-side | none |

The launch body is `{ kind: 'measure' | 'improve', surface: 'dashboard' | 'desktop', model?, effort?, … }`, checked by
[`validateLaunchBody`](../../shared/launch.ts) against closed lists (`MODELS`, `EFFORTS`, the dimension names, the row's state). A Measure carries `dims` (null
for all, else a non-empty list of applicable dimensions), `depth` (`quick` or `deep`), `serial` and `full` (only with `deep`); an Improve carries `dim`
(applicable, scored, below 100), `target` (above the current score, at most 100) and `rounds` (1 to 5) and is Dashboard-only. A Desktop launch carries no model
or effort. The 409 codes are in [`shared/errors.ts`](../../shared/errors.ts), and the client branches on them: `run-live` (per dimension: "<what> is running on
this repo: one run per dimension (<dim>)"; for a whole-repo Measure, "a whole-repo run waits until nothing runs"; for a second several-dimension Measure, "one
audit of several dimensions at a time"), `agents-down`, `desktop-unavailable`, `project-unknown` and `permission-ceiling` (the dashboard's spawn ceiling is
below `auto`).

[`LaunchesService`](../../server/src/launches/launches.service.ts) creates a launch under a per-repo lock, so of two simultaneous requests the second sees
the first's record and gets `run-live`; two launches on different dimensions both go through. Under the lock it checks `isRepoBusy` for the launch's own
dimensions only (a whole-repo Measure claims every dimension), then, for a Measure of several dimensions or of the whole repo, that no live run already claims
more than one; then the dashboard's health and the project; writes `AM_HOME/launches/<launchId>.json` with `status: 'starting'` and the exact command (`/improve
measure [deep] [serial] [full] [<dims>] --launch <id>` or
`/improve <dim> to <target> max <rounds> --launch <id>`); then spawns outside the lock and records the `sessionId`. Only on a refusal — a non-2xx answer, or
a dashboard it could not reach — does it set `status: 'failed'` with the dashboard's reason and answer 502. When the 15 s spawn budget runs out, or the
dashboard answers 2xx with no session id (a desktop launch held in the app), the outcome is unknown and a session may exist, so it writes nothing more and
answers 200: the record stays `starting`, and the liveness windows below, or the skill's own `started`, decide what it becomes. The whole chain — health and
project (3 s each) then the spawn (15 s) — can take ~21 s, so the client waits up to `LAUNCH_TIMEOUT_MS` (30 s) for `POST /api/rows/:row/launches` rather
than the 15 s every other request gets. A launch record is schema 1,
owned by [`launch-record.mjs`](../../skills/audit/launch-record.mjs), which the server, the audit skill's trace and the `/improve` driver all write through:
each writer takes `<file>.lock` (an exclusive create; it waits up to 2 s, and breaks a lock older than 10 s that a dead writer left), re-reads the file,
writes it back by temp file plus rename and drops the lock, so writers in separate processes never interleave and drop each other's fields. A writer that
cannot get the lock writes nothing and gets `{ error }` (the trace warns; a dismissal answers 409). Each changes only its own fields and sets `updatedAt`. The board owns the create, `sessionId`, the board-side `failed` and `dismissedAt`; the skill owns `refused` / `started`,
`phase`, `loopId`, `beat`, `allowAutoMerge`, `outcome`, `reason` and `scored`. `status` only moves forward from `starting`.

**The run view** ([`run-view.ts`](../../server/src/launches/run-view.ts), [`run-box.ts`](../../shared/run-box.ts)) reads the repo's launch records and
`improve/*/loop.json` files of the repo, and pairs each record with its loop by `pairLoop` in `launch-record.mjs` — the loop its `loopId` names, else the
loop whose `launch` names the record — the one rule the one-run gate uses too, so a greyed Run and the 409 never disagree; a loop no record pairs with was
typed by hand. A dismissal names the run by `launchId`, or by `loopId`, which matches the loop's id or the record's own when its loop.json is missing. A file that does not parse, or has another
schema or foreign field types, is skipped and logged once. `toBox` is one pure function from record, loop and liveness to the box the client draws
([`RunBox.tsx`](../../client/src/views/State/RunBox.tsx), [`RunModal.tsx`](../../client/src/views/State/RunModal.tsx)); the client refetches the view every
5 s while it is live ([`useLiveRun`](../../client/src/hooks/useLiveRun.ts)), and once at once after the Run modal's launch is accepted. A launch the modal
could not confirm (an `ApiDownError`: timed out or unreachable) re-reads the run view once, and counts the launch as taken, showing no error, only when every
dimension it claimed is now in `busy.dims` and was free in the view the modal held before the POST (for a whole-repo Measure, when the view is live now and
was not before); other runs being live already is not enough, and with no view before (the read on open failed) the error shows. A greyed Run's hover
uses the view's `busy`, built by [`busyOf`](../../server/src/launches/run-busy.ts) from the live holders with the same words as the 409, and the client never
derives it from the boxes: `busy.repo` (non-null exactly when the view is live; "<whats> is|are running on this repo: a whole-repo run waits until nothing
runs", `A run` naming a live run the gate cannot name) greys the summary's Run; `busy.dims[dim]` (one entry per dimension a live run claims, in the board's
dimension order) greys that dimension's card only, so with `docs` improving the `tests` card's Run stays live; `busy.several` (non-null while a live run claims
more than one dimension) is the several-dimension refusal's message. The Run modal opens from a free card: it reads the view once at open (Run disabled until
it arrives; a failed read leaves Run enabled and the route decides), disables a busy dimension's chip in both pickers with `busy.dims[dim]` as its hover (a
picked Measure chip that turns busy stays enabled, so it can be unpicked) and
**All** while the view is live, and notes "<dims> <is|are> running on this repo, so <it|they> <is|are> greyed: one run per dimension." (neutral, Run enabled);
a Measure of several dimensions while `busy.several` is set shows that message in red with Run disabled. It opens Measure on the card's dimension and Improve
on the card's dimension if improvable, else the weakest improvable one that is not busy (none, with Run disabled, when all are busy); once the user has picked
in the Improve picker the modal never moves the pick, so a dimension that turns busy stays selected and disabled. A 409 `run-live` re-reads the view once,
redraws the pickers and notes from it, and shows the 409's message as the error. Unpicking the last Measure chip leaves it empty (Run disabled), never All. A
box shows the head ("Auditing · quick", "Improving · 2 of 3", "Reached 100",
"PR open · merge it", "Failed", "Lost"), the elapsed time, the steps (audit, PR, merge), a Session button, the PR buttons and the run's one-line `reason`. An
ended box stays until dismissed or until the next run on that dimension starts. The Session link is the dashboard's page for `loop.json` `step.session`, or
before the loop exists the launch's `sessionId`; on Desktop it is `claude://resume?session=<id>`. A dashboard
link opens in one named tab (`claude-agents-dashboard`), so a second click loads the next session there instead of stacking tabs; only a tab the board
opened itself is reused. On a loop the hover adds "To stop it, run:" and the loop's
`stopCommand` (an `abandon` command to type in a terminal; [improve-skill.md](improve-skill.md)). A Measure that ended `merged` reads "merged · pull to see it"
when the driver's fast-forward did not happen (`pulled: false`); an /improve loop's ended box shows the loop's `reason` whatever `pulled` says.

**Liveness** is `liveness` in [`launch-record.mjs`](../../skills/audit/launch-record.mjs), and it is the one place the server compares a file's time with its
own clock, because the board cannot see host pids. A run is live while its record is `starting` or `started` with no `outcome` and no `dismissedAt`, and its
paired `loop.json` (once one exists) has no `outcome` and a `beat` younger than 5 minutes; a loop without a `beat` is aged from its `startedAt`. A run past
its window is lost, and the box says "no word from the run for N min". The windows: a loop, 5 minutes; a Measure still auditing before its driver exists, and
an audit typed in a terminal (its trace record), 30 minutes, though past 5 minutes the box adds "no word" and a × so the owner can release the repo at once; a
Dashboard launch still `starting` with no loop, 10 minutes (a record still `starting` whose loop exists is judged by the loop); a Desktop launch still
`starting` is never lost (the session waits for the owner's go in the app). A run with an `outcome` is ended, never lost. A live launch record or a live
`loop.json`, however it was started, holds the dimensions it claims, so a loop typed in a terminal greys the board's Run buttons for its dimensions too. Runs on
disjoint dimensions may be live together, typed or from the board: the gate is one run per dimension, and the summary's whole-repo Run waits until nothing is
live. At most one Measure of several dimensions is live at a time from the board; typed ones can make two, and the summary shows the newest.
### The client

[`App.tsx`](../../client/src/App.tsx) is the shell: a side rail of rows, and one view chosen by the hash route ([`route.ts`](../../client/src/lib/route.ts)):
Overview, a repo's State page (`#/r/<row>`, its landing page), its Run page (`#/r/<row>/run`, the newest run, optionally a given run and finding), its Trends
page (optionally a range), and Settings. Any hash it cannot parse is the
Overview. The shell loads `/api/meta`, `/api/rows` and the board settings together, and refetches meta and rows on every route change and whenever the tab
becomes visible again, so a repo re-audited or registered elsewhere shows up without a reload. Until the board settings have loaded (a first load that
failed and recovered through a refresh rather than Retry), each refresh asks for them too. Every fetch takes a ticket and only the newest may write, so
a slow answer never overwrites a newer one; each fetch also aborts the one before it.
The State, Run and Trends views fetch their own state, run detail or trends through one hook,
[`useRowLoad`](../../client/src/hooks/useRowLoad.ts), keyed by row and run or range; a refreshed row list refetches them only when the row's run set
changes (its latest run id or run count), keeping the old answer on screen until the new one arrives.

[`api.ts`](../../client/src/lib/api.ts) separates two failures. A network error, or an empty or non-JSON 5xx (what Vite's proxy answers when the API
container is down), is `ApiDownError`, and the shell replaces the page with a Retry panel. Anything else is `ApiError` with the API's message and, on a 404,
its machine code from [`shared/errors.ts`](../../shared/errors.ts) (`no-such-repo`, `no-such-run`, `report-missing`); the client branches on the code,
never on the message text. Every request is abandoned after `REQUEST_TIMEOUT_MS` (15 s, headers and body together) as `ApiDownError` — except a launch,
which gets `LAUNCH_TIMEOUT_MS` (30 s) — so an API that
accepts the connection and then stalls still shows the Retry panel. A caller may pass an `AbortSignal`; aborting it rejects with an `AbortError`, never
`ApiDownError`, so a superseded request never shows the panel. The shell and `useRowLoad` abort their own superseded requests.

The State view ([`views/State/`](../../client/src/views/State/)) is a repo's landing page, and the side rail, the Overview rows and the Overview's grade grid
all open it. It draws a summary strip (overall, what the newest record measured, how many runs built the state, the oldest measurement, open counts), a card per
dimension (latest grade and score, age, files changed since and of how many in scope, ledger read share, open counts linking to the newest run, and the
`/audit <dim>` command to copy), and the newest five measurements linking to their Run pages. A dimension measured more than the Stale after setting ago is
ringed and tagged stale. The Overview is built from each row's `repoState` the same way: the overall and every dimension cell are the state's, a stale cell is
ringed, the row's pill counts its stale dimensions, the Stale dimensions KPI sums them across repos, and the Last measured and vs prior state columns read the
state's newest record and its change. The Run page's summary adds a link to the State when the run left part of its state to earlier runs (`stateAfter`).

The view switch sits inside an [`ErrorBoundary`](../../client/src/components/ErrorBoundary.tsx) keyed on the route: a page that throws while drawing is
replaced by a `This page could not be drawn: <message>` alert, the rail stays usable, and any navigation clears it.

Settings › Registered repos is the one place the board changes the registry: Remove calls `DELETE /api/registry/:id`, which removes every entry for that
row's path, and the shell reloads. The repo comes back on its next `/audit`, which registers it again.

#### Shared components

[`components/`](../../client/src/components/) holds the parts State, Run and Trends repeat, styled in `components.css`. `Tip` is the hover and focus tooltip:
its text sits in the DOM as `role="tooltip"`, the trigger names it with `aria-describedby`, and a non-interactive trigger is made focusable. A `float` Tip is
for a trigger inside a sideways scroller (Trends' bars, points and score tiles): on hover or focus its bubble is fixed to the viewport where the stylesheet
would put it, moved inside the viewport's edges and above the trigger when there is no room below, so the scroller cannot clip it. `StatTile` is a big
value over a small label, with an optional suffix, Tip (the label is then dotted) or link (the label ends in ` ›`). `GradeChip` and `ScoreBar` draw a letter
and a 6 px bar through `gradeClass`, so colours stay on the theme tokens; `GradeChip` can be outlined (`kept`: the score was carried, not measured).
`SeverityCounts` (`N C`, `N I`, `N M`, a zero outlined) and `SeverityChip` (one finding's severity) live in `Severity`. `LocationChip` is a mono `file:line`
with an optional ` @ <version>` for a cited file and a copy button that selects the path when the clipboard is unavailable (plain HTTP on the tailnet); it
never grows past its row, a long path ending in an ellipsis with the whole of it in the chip's title;
`copy.ts` holds that clipboard logic. `Tag` is a rounded label, `CodeText` renders a finding's text (backtick spans as code, `**bold**`) as React nodes from
`inlineMd`, never HTML, `Ledger` draws coverage as State's line or Run's cell, and `Segmented` is a group of toggle buttons with `aria-pressed` and optional
counts.
`RepoHeader` ([`RepoHeader.tsx`](../../client/src/components/RepoHeader.tsx)) is the header State, Run and Trends share: breadcrumb, name,
`path · scope`, an optional line slot and picker slot, and the State / Run / Trends segment.

#### Run

The Run page ([`views/Run/`](../../client/src/views/Run/)) fetches the run detail and the runs list together, keyed on row and run; the server already lists one entry per run
id, the record it opens, which ‹ ›, the picker and its presets read. Its header is the repo header with a picker slot holding ‹, the run
picker and ›; ‹ › are links to the neighbouring runs, and at either end a disabled button whose Tip says so. The run picker is the shared `DatePicker` in
single mode: a dot per run on a day (three at most), a day with one run opens it on click, a day with several lists them (newest first: time, what it measured,
grade, score) and stays open until a row is picked, and the chip shows the day, time, tier and short commit. Presets are Latest run and First run. Opening the
run already shown changes nothing. The date picker knows nothing about runs: the Run page passes it a "can this day be picked" predicate, a per-day count and
the rows for a day. The open value's day is outlined, not filled. The popover hangs from the chip's right edge and is moved back inside the viewport, 12 px from
its side, when that would put it past one. At ≤ 700 px the popover's left column (the day list, or Trends' presets) stacks above the grid, and ‹ chip ›
fit the header column: the chip drops its 292 px floor and its label ends in an ellipsis.

The summary is the run's overall as a big grade chip, then tiles: overall score (its Tip reads, in order, the regrade sentence, the cap, and otherwise "Average
of N dimensions"), state after run (only when `stateAfter` is set, linking to State), tier with the mode label (Tip: tier, incremental or full, dimensions that
ran full), source LOC, dimensions run of the skill's count, input tokens, prior run (a link) and the markdown report link, drawn only when `hasReport`. Times
are the runId's UTC stamp in the browser's local zone (`runTime`); an imported record's runId carries none and shows the day alone. Numbers over a thousand
print compact (`66.7K`, `17.3M`; a value that rounds to 1000.0K moves to M) through `compactNumber` in [`format.ts`](../../client/src/lib/format.ts).

The report card has one row per dimension in the skill's order, as grid cells under `display: contents` rows: score chip, number and bar, mode (`incremental`,
`full`, `quick`, `not in run`, `skipped`), the Changed, Importers and Re-check counts, the Ledger cell and Found. Mode and the three counts follow the record's
tier and per-dimension mode, a full mode reading `all` for Changed. A dimension not in the run (absent from `dims.run` and either not skipped or skipped as
`not requested`) shows the State's latest score under it with a link, or nothing when the state has none; only census skips read `skipped`. Found shows the
severity chips and, when the dimension has a finding, is a button that filters the list below to it. At ≤ 700 px Changed, Importers, Re-check and the line
under each name drop, and the card scrolls sideways within its pane.

#### Verdict and status

A finding's skeptic verdict is read from its `status` and its `verification` text by `verdictOf` ([`findings.ts`](../../client/src/lib/findings.ts)), the first
match winning, with the text trimmed and compared exactly as the skill writes it: status `refuted` is Refuted (`✕ refuted`, red); `census-verified` is
Census-verified; empty or `unverified` is Not verified; `re-checked by its auditor` is Re-checked by its auditor; text starting `not re-checked` is Not
re-checked; text starting `docs-sync` or `left docs scope` is Docs-sync; any other text is Closed when the finding is resolved (shown neutrally, never as a
refutation) and Upheld (`✓ upheld`, green) otherwise. Only Refuted, Census-verified, Not verified and Upheld draw a chip on a row; every verdict has a modal
tile. The row's status tag is short (`new`, `re-checked` for still open, `carried` for either carried status, `resolved`, `refuted`) and the modal's is long
(`new in this run`, `still open · re-checked`, `still open · file unchanged`, `still open · <reason>`, `resolved since last audit`, `refuted by skeptic`). A
finding's tab is its status for New, Resolved and Refuted, and Still open for every other status.

#### Findings list

The findings pane has a dimension filter (All, then each dimension with a finding), the status tabs with their counts under the filter, and the rows of the open
tab grouped Critical, Important, Minor in report order. The first tab with rows opens first. The Refuted tab also lists the auditor lines the skill could not
parse, last, tagged `unparsed`, under All dimensions only; a run with no findings but unparsed lines still shows the list. The filter belongs to RunView and
resets to All whenever another run loads; a Found click on the report card sets it, scrolls to the list and moves off a tab it leaves empty, where a filter
button keeps the tab. The pane writes each pick into the hash with `replaceState` and is keyed on the run alone, so a re-render that reads that write back keeps
the picked tab and row; real navigation is a `hashchange`, and a finding of this run in the URL sets filter All, that finding's tab and opens the modal,
whatever the filter was. A run's "Not covered (N)" bullets sit under the list in a collapsed section, each through `CodeText`.

#### Finding row

A finding row is a full-width button: severity chip, the claim, then its location chip, one tag per dimension, the status tag, the verdict chip, "first seen
<day>" and `›`. An unparsed line shows the `unparsed` tag and its text in mono. A `lead` slot before the severity chip is where Trends puts the age chip. Run
and Trends draw the same row. At ≤ 700 px the lead and severity chips take a line of their own and the claim spans the row beneath them; `›` stays on the
right.

#### Finding modal

The modal is one component for Run and Trends: a dialog over a scrim, focus taken on open and returned to the opener, Escape and a click on the scrim close it,
and ← and → step through the rows the list was opened from (as filtered), except inside a text field; the step buttons disable at the ends without losing
focus. The header carries severity, dimension tags, the long status, "N of M", ‹ › (Tips) and close. Below: the claim, a copyable location chip, four tiles
(severity, skeptic verdict, first seen, status in this run), then the Evidence, Failure scenario and Verification blocks, **Fix** and **Cited files** (location
chips with the first seven characters of each file's version) when the finding has them, all through `CodeText`, and the finding id. An unparsed line opens in a
plain form with its text and a note. On Run, opening a row writes the finding id into the hash; on Trends the modal state is local and the hash does not change.
At ≤ 700 px the panel is full-width with no side margin and its tiles wrap two to a row.

#### Trends

The Trends page ([`views/Trends/`](../../client/src/views/Trends/)) fetches the trends and the runs list, keyed on row and range, and its header picker is the
`DatePicker` in range mode (presets, dots per run day, no day after today). The summary is the newest column's overall as a big grade chip, then tiles: state
now (a link to State), change since the first scored run in range (`–` when the last column has no score or fewer than two do), runs over days (Tip: days with
several runs, how many measured every dimension), found, resolved, open now (Tip: by severity), oldest open (Tip: dimension, location, first seen) and input
tokens (a sum over the columns that carry a cost; the Tip says "k of N runs" when imported runs carry none).

"Dimensions across runs" is overall then one row per dimension in the skill's order, each with Now and Change, then Lines (default, not remembered) or Scores.
The name's second line is "measured by k of N runs", the reason for a not-applicable dimension, or "never measured". Lines draws a sparkline on a 40–100 scale
(a score below 40 sits at 40), a point per scored cell coloured by grade, an outlined small point where the state kept an older score, the newest point ringed,
each a Tip with the run's day, time, grade and score; then Low – high and Last measured (`before this range` when only carried cells score it). Scores draws
one tile per run, outlined where kept, and a not-applicable cell empty with its reason on hover; day headers group the columns and a time appears when a day has
several. The legend follows the mode, plus "N of M runs regraded with the current rule" and the markdown-report tail only when a shown run is regraded. At ≤
700 px the table scrolls sideways and the sparkline column narrows; at any width a day tick that would touch the one before it is hidden.

#### Trends open bars

Stacked open findings after each run: Critical at the base, Important, then Minor on top, each segment proportional to the tallest bar and never under 2 px for
a non-zero count, the total above, the day below (with the local time when the day has several runs) and the run's `+new` and `−resolved` under that. Each bar
has a Tip, and the chart carries an `aria-label` that reads every column. Minor is drawn in `--hairline2`: the mock's grey has no theme token and hairline2 is
the closest grey defined in every palette. The chart is a full-width pane above Open the longest; its columns share the pane's width, and when a column
would narrow under 52 px the bars, their days and their counts scroll sideways together.

#### Trends longest open

The up to ten longest-open findings of the newest picked run, oldest first seen first, as finding rows led by an age chip (`10 days open`). A row opens the
finding modal over Trends, walking this list; the modal state is local. "All N open ›" links to the newest column's Run page.

## Interfaces

- **`registry.json`** (`AM_HOME`, default `~/.audit-manager`). Written by the skill's `register.mjs` (each `/audit`, or by hand) and read here through the
  same module. Entries hold absolute host paths, which is why compose mounts the projects tree at its own host path. The board writes it only on Remove, and
  re-reads it just before writing so a concurrent `register.mjs` write is not clobbered. An unreadable registry makes Remove a 409 and leaves the file
  untouched.
- **An audited repo's `audits/` folder.** The board's input format is [run-json.md](run-json.md) schema 1, checked by the skill's `validateRun`; anything
  else is reported as unreadable per file, with its cause. The board reads `.json` records, counts `.md`-only reports, and serves a record's sibling `.md`
  as plain text. A repo outside `AM_PROJECTS_ROOT` is not mounted in compose and shows as folder not found.
- **The skill modules** (`run-schema.mjs`, `dimensions.mjs`, `register.mjs`, `grade.mjs`, `report-name.mjs`, `state.mjs`, `launch-record.mjs`) through
  [`skill.ts`](../../server/src/skill/skill.ts). Changing a `register.mjs` signature means rerunning `pnpm types:skill`; changing `DIMENSIONS` or `BANDS` reaches the client through `/api/meta` with no client edit.
- **The browser.** Everything is JSON under `/api` except the report route (`text/plain`); the run list, trends and aging items carry the fields named
  under Rows, runs and trends. The client imports `shared/` relatively, so `shared/` holds no
  Node imports. Display settings stay in the browser's `localStorage`; board settings go through `/api/settings`.
- **`AM_HOME/launches/`.** The launch records above, one file per run. The board creates them and writes its own fields; the skill and the driver write
  theirs. [`improve-json.md`](improve-json.md) specifies the `loop.json` the board reads next to them.
- **claude-agents-dashboard** (`AM_AGENTS_URL`), read for health and projects and written to once per launch, with a 3 s read and a 15 s spawn timeout. The
  Run button needs it running; without it the modal refuses with `agents-down` and offers the command to type by hand, and the boxes of existing runs still
  draw from disk.
- **The tailnet.** [`bin/tailnet.js`](../../bin/tailnet.js) (`pnpm run tailnet`) registers a `tailscale serve` that forwards the tailnet's port to
  `http://127.0.0.1:<AM_WEB_PORT>`, reading the port from the same `.env` compose reads, so the two cannot drift. The board is then addressed as
  `<node>.<tailnet>.ts.net`, which is why both the Host guard and Vite accept `*.ts.net`.
- **This checkout's git tags**, for `/api/releases` (the Dockerfile installs git for this).

## Invariants

- **The board never writes into an audited repo, and never runs `git` or `gh`.** Its only writes are `AM_HOME/launches/`, `settings.json` and
  `registry.json`, each by temp file plus rename.
  No server code path writes under a registered path; an e2e test runs every read route plus a Remove and
  asserts the repo's file listing is unchanged ([`registry.e2e.test.ts`](../../test/server/registry.e2e.test.ts)). Compose mounts `AM_PROJECTS_ROOT`
  read-only, and [`compose.test.ts`](../../test/compose.test.ts) asserts the `:ro`. `AM_HOME` is the one read-write mount, mounted as a directory because
  both writers save by temp file plus rename.
- **No URL parameter becomes a path.** Row and run ids are matched by equality against data read from the registry or `audits/`; an id like `..%2F..%2Fetc`
  is a 404, and a run id from another row is a 404 ([`rows.e2e.test.ts`](../../test/server/rows.e2e.test.ts)). The client never sends a path.
- **Symlinked records and reports are skipped**: a file in `audits/` is read only when `lstat` says it is a regular file, so a symlinked `.json` or `.md`
  cannot point the board outside the folder ([`reader.test.ts`](../../test/server/reader.test.ts), [`rows.e2e.test.ts`](../../test/server/rows.e2e.test.ts)).
- **Loopback only.** The API defaults to `HOST=127.0.0.1` and Vite to `WEB_HOST=127.0.0.1`; compose sets `0.0.0.0` only inside the containers and publishes
  both ports on `127.0.0.1` ([`compose.test.ts`](../../test/compose.test.ts), [`vite-proxy.test.ts`](../../test/vite-proxy.test.ts)). There is no
  authentication; the tailnet route is the only way in from another device.
- **Host guard on every route.** [`host-guard.ts`](../../server/src/host-guard.ts) runs before routing and body parsing and answers 403 to any `Host` that
  is not an IP literal, `localhost` / `*.localhost` or `*.ts.net`, the same rule Vite applies to the web port; loopback binding alone does not stop DNS
  rebinding (`app.setup.ts`). `ALLOWED_HOST_SUFFIX` and Vite's `allowedHosts` must change together. Tested, including that a foreign-Host `DELETE` or `PUT`
  leaves the files untouched ([`host-guard.e2e.test.ts`](../../test/server/host-guard.e2e.test.ts)).
- **Vite serves only `client/`, `shared/` and `node_modules`**, with `fs.strict` on, so the dev server cannot hand out the rest of the checkout
  ([`vite-fs.test.ts`](../../test/vite-fs.test.ts)).
- **Scores and the state come from the skill.** The board never reimplements the grade formula, the dimension order or the repo-state rules; it calls
  `grade.mjs` and `state.mjs` and reads `DIMENSIONS` and `BANDS` through the bridge, and it never runs git to refresh a state.
- **Run day is the filename's date, and the browser's date is the only "today".** The server computes nothing against its own clock,
  with one exception: the run view's liveness compares a launch record's or loop's `beat` and `startedAt` with the server's `now`, because the board cannot see
  host pids. Run days, trends and ages stay the browser's.
- **The client branches on error codes, not messages**, and on `ApiDownError` versus `ApiError` for an unreachable API versus the API's own error.

<!-- docs-sync:
  sources:
    - server/src/
    - client/src/
    - shared/
    - docker-compose.yml
    - skills/audit/launch-record.mjs
    - Dockerfile
  kind: subsystem
  verified: 84036a8bd295abe307e6c256df00614b002cceab
-->
