# Shared database foundation — design

Date: 2026-12-21. Status: draft for review. Follows `2026-12-18-audit-observability-design.md` (§2 "Storage", "Runtime and reliability") and lands before
that plan's PR B (Tasks 8–9, the read-only coverage API).

## 1. Intent

The Compose `db` service (PostgreSQL 17) was added as the store of one feature: audit evidence. Its schema check treats the whole `public` schema as
evidence-owned, so any other table stops ingestion; one `schema_version` row covers everything; there are no migrations (an older database is refused);
and the only connection pool is private to `IngestService`. Nothing else can use the database.

The user wants the database to become the board's long-term store: board-owned state now, and, in a later project, the run history that today piles up
as two files per run in every audited repo's `audits/` folder. Keeping all of that in files is wrong in the long run. This spec builds the foundation
those moves stand on and proves it with the first board-owned state, the board settings.

### Where this is going (context, not this spec)

Project 2, specced separately after this one lands: every run's report Markdown and run JSON go through the existing `AM_HOME/coverage/pending/` queue
into the database, and the board serves reports, history and trends from it. Each repo keeps only the current state the next run needs, in fixed files
overwritten each run (`audits/coverage.json` and an `audits/latest.json`). Skills keep running with the board and database stopped, because they never
need more than the last run. This spec must not make that harder.

## 2. Goals, non-goals, anti-goals

**Goals**

- Any server subsystem can own tables in the database without knowing about the others, and evolve them with forward-only migrations.
- Evidence keeps working exactly as today, its tables moved from `public` into an `evidence` schema by a migration that adopts existing databases.
- One shared connection module, so the next subsystem adds a contract, not a pool.
- Board settings live in the database (`board` schema), imported once from `settings.json`.
- Backup and restore documented for a database that now holds data existing nowhere else.

**Non-goals**

- Moving `registry.json`, `launches/`, `improve/` loop state or `audit-state/`: host processes (zero-dependency skills, the `/improve` driver) write and
  read them, sometimes with the board down, and cannot open PostgreSQL.
- Moving `audits/` history: project 2.
- A skill ever opening the database. Node has no built-in PostgreSQL client and `skills/` stay built-ins only; skills reach the database only through
  file packages (today) or, later and optionally, the board's HTTP API with the built-in `fetch`.
- An ORM, a query builder or a migration library.
- Down migrations.

**Anti-goals** (would make this a failure even if it works)

- A broken or newer schema in one subsystem disabling another (a bad `evidence` schema must not take settings down, and the reverse).
- The board failing to boot, or a legacy route failing, because the database is down or not configured.
- Any table dropped, recreated or altered outside a migration, or any data loss when adopting a v1 evidence database.
- Settings silently reverting to defaults after a successful save.

## 3. Constraints

- `skills/` are zero-dependency Node ESM; `skills/audit/evidence-schema.mjs` is a leaf with no imports that both the host and the server load (the server
  through `server/src/skill/skill.ts`, from the repo's own `skills/audit/`, so server and contract always ship together).
- Server tests run against PGlite behind the `Sql` interface (`server/src/coverage/sql.ts`); every statement must run on both PGlite and PostgreSQL 17.
- The server never waits on the database to boot; with `AM_PG_URL` unset (server on the host without Compose) database features report
  `not-configured` and nothing else breaks.
- `db` has no published port; only the server reaches it.
- PR B readers are not written yet; they will be written against the outcome of this spec.

## 4. Approaches

Considered for "board state into PostgreSQL":

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Shared foundation; board-only state (settings now, future board features) in the database; host-owned files stay files | Database becomes required for that state and needs backups; host-shared state does not move | **Picked** |
| B | Board owns all state; skills read and write registry and launches through the board API | One source of truth, but no audit runs with the board down, breaking the trace's never-block rule and the evidence queue's premise | Rejected |
| C | Files stay the source of truth, database holds rebuildable copies | Database stays optional, but nothing actually moves — not what was asked | Rejected |

Considered for how subsystems share one database:

| | Approach | Verdict |
|---|---|---|
| 1 | One PostgreSQL schema per subsystem, each with its own version table and migrations | **Picked**: isolation by namespace, checks scoped per schema, `pg_dump -n` per subsystem |
| 2 | Table-name prefixes in `public` with one global migrations table | Rejected: one global version couples subsystems; checks must pattern-match names |
| 3 | One database per subsystem in the same server | Rejected: a pool per database, no cross-subsystem joins (project 2's history will join evidence runs) |

The user picked A (with the later direction toward project 2) and the per-schema shape on 2026-12-21.

## 5. Design

### 5.1 Subsystem contract

A subsystem is described by a contract object the server registers:

- `name` — the PostgreSQL schema name (`evidence`, `board`), lowercase identifier.
- `version` — the current version, an integer ≥ 1.
- `migrations` — an ordered list where entry *n* (1-based) takes the schema from version *n − 1* to *n*; entry 1 creates the schema from nothing.
  Forward-only. An entry is either a list of SQL statements or a function `(sql: Sql) => Promise<void>` run inside the migration's transaction (for
  seeding, e.g. the settings import, §5.6). Evidence's entries stay statement lists, since `evidence-schema.mjs` has no imports.
- `expectedColumns()` — the stored shape at `version` (table → `[column, information_schema data_type, nullable]` in order), version table included, as
  `evidence-schema.mjs` already provides.
- optional `adopt` — detection of a pre-foundation layout this subsystem can claim (only evidence has one, §5.4).
- optional `check` — an extra condition verified on every pass while the schema is present (only evidence has one: the state of `public`, §5.4).

Each schema has its own one-row `<name>.schema_version` table. The runner issues `CREATE SCHEMA` and writes the version row; migration 1 creates the table
with the others, as `schemaStatements()` does today. Statements use schema-qualified names (`evidence.files`); nothing relies on `search_path`.

The evidence contract stays in `skills/audit/evidence-schema.mjs` (the host validates packages with it). It gains the schema name, qualified DDL, and a
migration list. `SCHEMA_VERSION` becomes 2; `PACKAGE_SCHEMA` does not change — packages carry no schema names.

**The package digest must not move** (call made after the builder check). `digestInput` (`evidence-schema.mjs`) hashes `schema: SCHEMA_VERSION`, and
`runs.facts_digest` stores that hash: bumping the version would reject every pending v1 package as `digest-mismatch` and turn a re-staged stored run from
"unchanged" into "conflict". The digest instead hashes a separate constant for the batch table shapes (`BATCH_SHAPE = 1`, emitted under the same `schema`
key so today's digests stay byte-identical), bumped only when a batch table's columns change. Moving tables between PostgreSQL schemas never changes it. A
test pins a v1 package's digest across the bump.

**Migration list rule.** `migrations.length === version`, always. Evidence's list has two entries: 1 creates the v1 tables inside `evidence`, 2 is empty
(v2's shapes equal v1's; the version marks the move, which `adopt` makes, so no database ever rests at `evidence` version 1). A fresh database runs both;
adoption (§5.4) writes 2 directly. The board contract lives in the server (`server/src/` — exact file the builder's call), since no host code touches it.

### 5.2 Shared database module

A Nest `DbModule` replaces the pool inside `IngestService`:

- Reads `AM_PG_URL`; unset → every subsystem is `not-configured` and no connection is made.
- Owns one `pg` pool (small, e.g. max 4; `application_name: audit-manager`) and exposes the existing `Sql` interface. Tests inject a PGlite `Sql`.
- Holds the registered contracts and a per-subsystem status: `not-configured | unavailable | unsupported-schema | ready`, with the same "log once per
  change" behaviour the ingester has today. The coverage routes PR B adds read evidence's status from here.
- Never blocks boot. In the background it connects and brings every subsystem to its version (§5.3), retrying while the database is unavailable at the
  ingester's existing interval.
- Consumers ask the module for a subsystem's `Sql` only when that subsystem is `ready`; otherwise they get its status.

### 5.3 Bringing a subsystem to its version

Per subsystem, in its own transaction, under a transaction-scoped advisory lock keyed by the subsystem name (two server processes never migrate the same
schema at once):

1. Schema absent → three outcomes, for a subsystem with `adopt`: the pre-foundation layout matches exactly → adopt it (§5.4); a pre-foundation layout
   is present but does not match → `unsupported-schema`, nothing created; none is present → run migrations 1…`version`, then write the version row. A
   subsystem without `adopt` always takes the last path.
2. Schema present, no version table, or a version table without exactly one row → `unsupported-schema`.
3. Stored version newer than the contract → `unsupported-schema` ("update the board"); nothing changed.
4. Stored version older → run the missing migrations in order and update the row, all in the one transaction; any failure rolls back and leaves the
   subsystem `unsupported-schema` with the failing step named.
5. Version equal → compare the schema's own tables with `expectedColumns()`; any difference → `unsupported-schema`.
6. After step 4 or 5, run the subsystem's `check` if it has one, in the same transaction; a failure → `unsupported-schema` with its message.

**After `ready`.** The tick keeps running at the same interval for the life of the server and re-runs this check per subsystem, so a database that
goes away turns every subsystem `unavailable` and back. Any error in the check that is not a `SchemaError` means `unavailable`, as today; connection and
SQL errors are not told apart. Only this check sets a subsystem's status: a consumer whose own query fails does not change it (it would flap with the
next good tick). A failed ingest scan leaves its packages pending and is logged once per distinct message until a scan succeeds; the next tick scans
again. A `PUT /settings` whose write throws for any reason answers 503 `unavailable` and leaves the in-memory copy unchanged.

`unsupported-schema` is not sticky: the check runs again on every retry tick, so a repaired or restored database recovers without a restart (the status is
still logged once per change).

Only tables inside the subsystem's schema are examined. Tables in `public` or other schemas are ignored, except by `adopt` and `check`. A failure in one
subsystem never changes another's status. Nothing is ever dropped or recreated to recover, as today.

### 5.4 Adopting the v1 evidence database

A database created before this spec holds evidence v1 in `public` (`public.schema_version` = 1 and the eleven batch tables plus `rounds`). Evidence's
`adopt` matches when the `evidence` schema is absent and `public` holds exactly the v1 shape (checked against a frozen copy of v1's
`expectedColumns()`). Then, in one transaction: create schema `evidence`; `ALTER TABLE … SET SCHEMA evidence` for every v1 table, `public.schema_version`
included (constraints, indexes and foreign keys move with them; data untouched); set `evidence.schema_version` to 2; and create the guard below.

**Downgrade guard** (call made after the builder check). After adoption, and also when a fresh database is created, `public` keeps one table: a
`public.schema_version` holding `2`. Evidence owns it: its migration 1 and its `adopt` each create it in their own transaction, with v1's version-table
shape (`"version" integer NOT NULL CHECK ("version" >= 1)`, one row), when it is absent. A pre-foundation server finds it, reads "newer than this server's 1"
and refuses with its existing "update the board" message, instead of creating fresh v1 tables in an empty `public` and splitting the data. The foundation
ignores this table except in `adopt` and `check` (a `public.schema_version` of 2 with no other `public` tables is the expected state, not a v1 layout).
Downgrading is otherwise unsupported; README says so.

`public` holding anything else (tables not in v1, a different shape, a version ≠ 1) → evidence is `unsupported-schema` with a message naming what was
found; nothing moves. While `evidence` exists, its `check` (§5.3 step 6) looks at `public` on every pass: any table besides the guard, or a guard not
holding exactly one row of 2, → `unsupported-schema` ("public holds pre-foundation tables"); no guard and nothing else → the guard is recreated and
evidence stays `ready` (the state after restoring a `-n evidence` dump into an empty database, §5.7). This catches a pre-foundation dump restored with
`pg_restore --clean` into a foundation database. README tells the user to restore such a dump only into an empty database (a fresh `db` volume), then start the
board, which adopts it. A `public` holding nothing, or only the guard, is not an adoption: evidence is created fresh in its schema.

The v1 → v2 migration therefore has no statements of its own beyond the move; v2's table shapes equal v1's. Fresh databases go straight to v2.

### 5.5 Evidence ingester and readers

- `IngestService` takes its `Sql` from `DbModule` and stops creating a pool; it scans only while evidence is `ready` (packages keep waiting otherwise,
  as today).
- Every statement (inserts, selects and updates) uses qualified table names from the contract.
- `ensureSchema` in `server/src/coverage/schema.ts` is replaced by §5.3; `SchemaError` keeps its `unsupported-schema` code.
- PR B readers (not yet written) query `evidence.*` and read status from `DbModule`. The audit-observability plan's Task 9 text is updated to say so.

### 5.6 Board settings in the database

`board` schema, version 1: one table holding the settings (shape the builder's call: one row of typed columns, or key/value; values validated by the
existing `BOARD_SETTING_VALUES` either way).

- **Import.** When `board` is first brought to version 1 and `AM_HOME/settings.json` exists, its valid fields (the existing per-field rules) are
  written in the same transaction, and after commit the file is renamed to `settings.json.imported` (kept, never read again). Version 1's migration
  always seeds one row (defaults, overlaid by the file's valid fields); an empty, unreadable or wholly invalid file therefore leaves defaults and is
  still renamed. Whenever `board` turns `ready` (every boot and every recovery) and `settings.json` still exists beside an existing row, the rename is
  retried and the file's contents ignored: an existing row is never overwritten by the file.
- **Reads.** `SettingsService` keeps an in-memory copy, loaded when `board` becomes `ready` and updated on every successful save. `get()` stays
  synchronous and returns that copy, or the defaults before the first load. That window is short when the database is up, but it is signalled, never
  silent: `GET /settings` keeps its body and adds the header `X-Settings-Source: database` or `defaults` (`database` once loaded, even if the database later
  goes away; `PUT` sends it too); the Board pane shows the notice below while it reads `defaults`; and `LaunchesService` (which reads `firmReadPct`) logs one
  warning per launch started on defaults. With `AM_PG_URL` unset an existing `settings.json` is not read (README says so).
- **Writes.** `PUT /settings` validates the patch as today, then updates only the patched fields of the stored row (never a merge over the
  in-memory copy, which may still be defaults) and answers with the row as stored, which also refreshes the copy. An empty patch `{}` writes nothing and
  answers the stored row. A `board` schema at version 1 with no settings row (someone deleted it) is repaired, not refused: the load, and a `PUT` that
  finds no row, seed it by the import rule above (defaults overlaid by the file, if one is still there) before going on, and log one warning. With `board` not
  ready it answers 503 with the typed code (`not-configured`, `unavailable`, `unsupported-schema`) and a one-line message; nothing is written to a file. There
  is deliberately no file fallback with `AM_PG_URL` unset (two stores for one setting would drift); the board's supported run is Compose. Server tests that save
  settings inject a PGlite `Sql`, as the evidence tests already do.
- **Board UI.** Exact copy (call made after review; one string each, no variants):
  - Board pane label (`BoardPane.tsx`, was `settings.json`): `database`.
  - Settings subtitle (`SettingsView.tsx`, was "Display saves in this browser · Board and repos save in ~/.audit-manager/ · nothing is written into a
    repo"): `Display saves in this browser · Board saves in the database · repos save in ~/.audit-manager/ · nothing is written into a repo`, the path
    still in mono.
  - Notice while `X-Settings-Source: defaults`: `Showing defaults — settings have not loaded from the database.` One line at the bottom of the Board
    pane, just above the existing `st-error` line, with the existing muted small text style (`xs muted`) and `role="status"`. Absent otherwise, and gone
    after a successful save.
  - 503 messages, sent by the server as the body's `message` beside its `code`, and shown as received in the pane's existing error line on a failed save,
    which keeps the controls' previous values. They are the only save failures besides today's 400s: the 500 `Could not save settings.json — …` goes away
    with the file. `not-configured` → `Settings can't be saved: no database is
    configured (AM_PG_URL is unset).`; `unavailable` → `Settings can't be saved: the database is unavailable. Try again shortly.`;
    `unsupported-schema` → `Settings can't be saved: the database schema is not one this board supports.`

  No other layout change; no canvas round needed, but the label, the subtitle and the notice (which the mock does not draw) differ from
  `docs/design/mockups/Settings.dc.html`, so the branch adds `shared-db` rows for all three to `docs/design/mockups/00-mock-audit.md`
  (`.claude/rules/design.md`).
- `settings.json` is no longer written by the server. `GET /settings` keeps its response shape.

### 5.7 Operations and docs

- `docker-compose.yml`: no service change; the `AM_HOME` mount comment stops naming `settings.json` as what the server writes there (the mount stays
  read-write for the import's rename and `coverage/`). `AM_PG_URL` and the password handling stay as they are.
- README: the backup section covers the whole database (`pg_dump -Fc`, both schemas), states that settings now exist only there, and shows a
  per-subsystem dump (`-n evidence`). `CLAUDE.md`'s audit-evidence bullet becomes a database bullet: one database, one schema per subsystem, the server is
  the only client.
- `docs/subsystems/coverage-json.md` and other contract docs are unaffected unless they name table locations; the builder checks.

## 6. Tests

Behaviour each must prove (Jest on PGlite unless noted):

- Fresh database: both schemas created at their versions; `public` holds only the guard row (2).
- A pre-foundation `ensureSchema` (v1 code, kept as a test fixture) run against an adopted or fresh database refuses as newer and creates nothing.
- A v1 package staged before the bump ingests after it, and re-staging a stored run still reads "unchanged" (digest pinned).
- A subsystem left `unsupported-schema`, then repaired in place, turns `ready` on the next tick without a restart.
- Adoption: a database built with v1's statements in `public`, holding one ingested run, comes up with evidence v2, every row present in `evidence.*`,
  `public` holding only the guard row (2); foreign keys still enforced.
- `public` with an extra table (or v1 with one column changed) → evidence `unsupported-schema`, nothing moved, board still `ready`.
- Newer stored version in one schema → that subsystem `unsupported-schema`, the other `ready`.
- Migration failure mid-way → rolled back, version row unchanged.
- A table added in another schema (e.g. `other.x`) does not affect evidence or board.
- Two `DbModule`s bringing the same database up concurrently → one migrates, the other sees `ready` (real `db` service, in the Compose smoke).
- Settings: import from a valid file, from a partly invalid file, idempotent on a second boot; file renamed; `PUT` persists across a restart; `PUT` with
  board not ready → 503 with the code; `GET` before first load → defaults.
- `AM_PG_URL` unset: server boots, legacy routes and `GET /settings` work, `PUT /settings` → 503 `not-configured`.
- Existing evidence suites pass with qualified names; `test/coverage-ingest-smoke.mjs` passes and gains an adoption case (a v1 dump restored, then the
  new server started). To pass at all the smoke needs every query that names an evidence table qualified (→ `evidence.`: the
  counts, the fingerprint, the `shards JOIN issues` query and the final `runs` count), and `ingesterInTransaction` matches `application_name =
  'audit-manager-ingest'` (→ the shared pool's `audit-manager`).
- An old dump restored with `--clean` into a foundation database → evidence `unsupported-schema`, board `ready`.
- A `-n evidence` dump restored into an empty database → guard recreated, evidence `ready`.
- Settings: `PUT {}` answers the stored row and writes nothing; a deleted settings row is seeded again on load and on `PUT`; a `PUT` whose write throws →
  503 `unavailable` with the copy unchanged.
- Settings: a `PUT` of one field while the copy is still defaults leaves every other stored field unchanged; `GET` answers `X-Settings-Source:
  defaults` before the first load and `database` after.

## 7. Calls made after the builder check

Review these while reading: the digest constant `BATCH_SHAPE` (§5.1), the two-entry evidence migration list (§5.1), non-sticky `unsupported-schema`
(§5.3), the `public.schema_version = 2` downgrade guard (§5.4), seeding and rename rules for the settings import, and no file fallback for settings
without a database (§5.6).

## 8. Left to the builder

- File layout of `DbModule`, the board contract and the migration runner; pool size within reason.
- The settings table shape (§5.6).
- Wording of log lines (user-facing copy is fixed in §5.6).
- Whether `schema.ts` is rewritten in place or replaced by a new module.
