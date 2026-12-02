# Board — the read-only audit board

The board is the app half of this repo: a NestJS API ([`server/`](../../server/src/)), a React/Vite client ([`client/`](../../client/src/)) and the types,
derivations and theme both of them import ([`shared/`](../../shared/)). It owns no audit data. Each request reads the registry (`registry.json` under
`AM_HOME`, default `~/.audit-manager`) and the `audits/` folder of every registered repo straight off disk, so there is no database, no ingest step and
nothing to sync (`docker-compose.yml` header; [board phase-1 spec](../superpowers/specs/2026-11-30-board-phase1-design.md) §2). The only files it writes are
`settings.json` and `registry.json` in `AM_HOME`. How to start it, the `.env` keys and the tailnet command are in the [README § Board](../../README.md#board);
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

The board does not copy the skill's logic; it imports it. [`skill.ts`](../../server/src/skill/skill.ts) loads five of `skills/audit/`'s ESM modules once
per process and provides them as the global `SKILL` token: `validateRun` from `run-schema.mjs`, `DIMENSIONS` from `dimensions.mjs`, the registry functions
from `register.mjs`, `gradeDimension` / `overallOf` / `BANDS` from `grade.mjs`, which is the one place the score formula lives, and `parseReportName` from
`report-name.mjs`, the one report file-name grammar. None of their import graphs reaches the transcript, ledger, record or census code (a test reads the
list out of `skill.ts`), so a failure there cannot stop the board from booting. The server compiles to
CommonJS, where a dynamic `import()` in a `.ts` file turns into `require()` and cannot load ESM under Jest, so the one real `import()` sits in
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
regular file (`lstat`, so a symlink is skipped) is ignored. Each `.json` is parsed, must have `schema: 1`, and must pass the skill's `validateRun`;
otherwise it lands in the row's `unreadable` list with its cause instead of failing the row. A `.md` with no `.json` beside it only adds to `mdOnly`. Valid
records are sorted by `runId`, so the last is the latest run and the one before it the prior. A record's **run day** is the date in its filename, never
`run.date`; the record's own `repo` field is never compared with the entry's path (the spec's §5 explains both: `date` is UTC, and a record merged from
another machine carries another path). The row's `state` is `folder-not-found`, `no-run-record` or `ok`.

Parsed records are memoised by absolute path, keyed on `mtimeMs` and `size`, so a rewritten file is read again under the same key. The memo is bounded
by liveness, not by count: `readRows`, the full read behind the row list, drops every key it did not just read, so a deleted file or an unregistered repo
falls out on the next list and the memo never holds more than the live record count. A single `readRow` (run detail, run list, trends, report) never
prunes, and neither does a list over an unreadable registry. A count cap would thrash: a list reads every record in the same order, so past the cap each
read would evict the one the next list needs first.

A record the skill never scored (anything imported, anything written before scores existed) is scored in memory by
[`regrade`](../../server/src/records/regrade.ts) with the skill's `grade.mjs`. A record with `overall.score` and a `score` on every ran dimension is served
as written; anything else is regraded whole, and `regraded.printed` keeps the letter the record itself carried so the UI can say the markdown report prints
an older letter. The input is never mutated. The rules are in the [health-score spec](../superpowers/specs/2026-11-30-health-score-design.md).

### Rows, runs and trends

[`RowsService`](../../server/src/rows/rows.service.ts) builds every response from `readRow` output, fresh per request. The row list carries, per row, the
latest run's summary (overall, a grade per dimension in the skill's `DIMENSIONS` order, open counts, mode), the prior run's grade and score, the run count,
`mdOnly` and the unreadable files. The per-row routes return the run list, one run's full record with its prior run, and the `.md` report — always the file
beside the record's own `.json`, never `run.reportPath`, and only when it is a regular file. The run detail's `hasReport` comes from the same lookup, so
the Run page draws its Markdown report link only when the report route would serve the file.

The derived values both sides need live in [`shared/derive.ts`](../../shared/derive.ts), so server and client agree: which finding statuses count as open
(`openCounts` counts each open finding once by severity, however many dimensions it names), the tier and mode label of a run, and calendar-day helpers.

[`buildTrends`](../../server/src/rows/trends.ts) is pure — no clock, no I/O. It picks runs by `last=N|all` or by a `from`/`to` pair of run days, builds one
column per run, and for a dimension a run did not cover carries the most recent real cell from inside the range, marked `carried`. It also returns the up to
ten longest-open findings of the newest picked run (by first-seen day, then severity). The server never resolves a relative range: "last 30 days" is turned
into `from`/`to` by the browser ([`range.ts`](../../client/src/lib/range.ts)), and the spec's "one clock" rule (§5) makes the browser's local date the only
"today". A malformed or inverted range is a 400.

### Settings, two kinds

Board settings — stale-after days, the Overview's default sort, the Trends default range — live server-side in `AM_HOME/settings.json`
([`SettingsService`](../../server/src/settings/settings.service.ts)). Their allowed values and defaults are one list in
[`shared/settings.ts`](../../shared/settings.ts), from which the `BoardSettings` type, the server's validation and the client's controls all derive. A
missing or invalid file reads as the defaults, an invalid field as its default with the others kept. A `PUT` rejects an unknown key or value with 400,
merges the rest over the current settings and writes through a temp file plus rename.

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

### The client

[`App.tsx`](../../client/src/App.tsx) is the shell: a side rail of rows, and one view chosen by the hash route ([`route.ts`](../../client/src/lib/route.ts)):
Overview, a repo's Run page (optionally a given run and finding), its Trends page (optionally a range), and Settings. Any hash it cannot parse is the
Overview. The shell loads `/api/meta`, `/api/rows` and the board settings together, and refetches meta and rows on every route change and whenever the tab
becomes visible again, so a repo re-audited or registered elsewhere shows up without a reload. Until the board settings have loaded (a first load that
failed and recovered through a refresh rather than Retry), each refresh asks for them too. Every fetch takes a ticket and only the newest may write, so
a slow answer never overwrites a newer one; each fetch also aborts the one before it.
The Run and Trends views fetch their own run detail or trends, keyed by row and run or range; a refreshed row
list refetches them only when the row's run set changes (its latest run id or run count), keeping the old answer on screen until the new one arrives.
The Run page's findings pane writes each pick into the hash with `replaceState` and is keyed on the run alone, so a re-render that reads that write back
keeps the picked tab and row, while navigation to another finding selects it.

[`api.ts`](../../client/src/lib/api.ts) separates two failures. A network error, or an empty or non-JSON 5xx (what Vite's proxy answers when the API
container is down), is `ApiDownError`, and the shell replaces the page with a Retry panel. Anything else is `ApiError` with the API's message and, on a 404,
its machine code from [`shared/errors.ts`](../../shared/errors.ts) (`no-such-repo`, `no-such-run`, `report-missing`); the client branches on the code,
never on the message text. Every request is abandoned after `REQUEST_TIMEOUT_MS` (15 s, headers and body together) as `ApiDownError`, so an API that
accepts the connection and then stalls still shows the Retry panel. A caller may pass an `AbortSignal`; aborting it rejects with an `AbortError`, never
`ApiDownError`, so a superseded request never shows the panel. The shell and the Run and Trends views abort their own superseded requests.

The view switch sits inside an [`ErrorBoundary`](../../client/src/components/ErrorBoundary.tsx) keyed on the route: a page that throws while drawing is
replaced by a `This page could not be drawn: <message>` alert, the rail stays usable, and any navigation clears it.

Settings › Registered repos is the one place the board changes the registry: Remove calls `DELETE /api/registry/:id`, which removes every entry for that
row's path, and the shell reloads. The repo comes back on its next `/audit`, which registers it again.

## Interfaces

- **`registry.json`** (`AM_HOME`, default `~/.audit-manager`). Written by the skill's `register.mjs` (each `/audit`, or by hand) and read here through the
  same module. Entries hold absolute host paths, which is why compose mounts the projects tree at its own host path. The board writes it only on Remove, and
  re-reads it just before writing so a concurrent `register.mjs` write is not clobbered. An unreadable registry makes Remove a 409 and leaves the file
  untouched.
- **An audited repo's `audits/` folder.** The board's input format is [run-json.md](run-json.md) schema 1, checked by the skill's `validateRun`; anything
  else is reported as unreadable per file, with its cause. The board reads `.json` records, counts `.md`-only reports, and serves a record's sibling `.md`
  as plain text. A repo outside `AM_PROJECTS_ROOT` is not mounted in compose and shows as folder not found.
- **The skill modules** (`run-schema.mjs`, `dimensions.mjs`, `register.mjs`, `grade.mjs`, `report-name.mjs`) through
  [`skill.ts`](../../server/src/skill/skill.ts). Changing a `register.mjs` signature means rerunning `pnpm types:skill`; changing `DIMENSIONS` or `BANDS` reaches the client through `/api/meta` with no client edit.
- **The browser.** Everything is JSON under `/api` except the report route (`text/plain`). The client imports `shared/` relatively, so `shared/` holds no
  Node imports. Display settings stay in the browser's `localStorage`; board settings go through `/api/settings`.
- **The tailnet.** [`bin/tailnet.js`](../../bin/tailnet.js) (`pnpm run tailnet`) registers a `tailscale serve` that forwards the tailnet's port to
  `http://127.0.0.1:<AM_WEB_PORT>`, reading the port from the same `.env` compose reads, so the two cannot drift. The board is then addressed as
  `<node>.<tailnet>.ts.net`, which is why both the Host guard and Vite accept `*.ts.net`.
- **This checkout's git tags**, for `/api/releases` (the Dockerfile installs git for this).

## Invariants

- **The board never writes into an audited repo.** No server code path writes under a registered path; an e2e test runs every read route plus a Remove and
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
- **Scores come from the skill.** The board never reimplements the grade formula or the dimension order; it calls `grade.mjs` and reads `DIMENSIONS` and
  `BANDS` through the bridge.
- **Run day is the filename's date, and the browser's date is the only "today".** The server computes nothing against its own clock.
- **The client branches on error codes, not messages**, and on `ApiDownError` versus `ApiError` for an unreachable API versus the API's own error.

<!-- docs-sync:
  sources:
    - server/src/
    - client/src/
    - shared/
    - docker-compose.yml
    - Dockerfile
  kind: subsystem
  verified: 0251161cdd33ae88e26372d6d4b0bb9eae672a75
-->
