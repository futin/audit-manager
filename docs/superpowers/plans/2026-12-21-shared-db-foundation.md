# Shared Database Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Any server subsystem can own versioned tables in the one PostgreSQL database; audit evidence moves into its own schema with no data lost, and the
board settings become the first board-owned state stored there.

**Architecture:** A global Nest `DbModule` owns one pool and a list of registered subsystems. A small runner brings each subsystem's PostgreSQL schema to its
version in one transaction (create, adopt, migrate, verify). `IngestService` and `SettingsService` register a subsystem and ask `DbService` for its `Sql`, which
they get only while that subsystem is `ready`.

**Tech Stack:** NestJS, `pg`, PostgreSQL 17, PGlite under Jest, `node --test` for `skills/`, React for the board.

**Spec:** `docs/superpowers/specs/2026-12-21-shared-db-foundation-design.md` (cited below as §n). Read it with your task; where the two disagree the spec wins,
except for the points under "Calls made in this plan".

**This plan gives behaviour, signatures and exact test cases, not function bodies.** That overrides the writing-plans template. If a signature turns out wrong
for the code you find, change it and say so in the task report. Sizes are soft; never drop a rule to be shorter.

## Global Constraints

- Nothing under `skills/` imports an app dependency; `skills/audit/evidence-schema.mjs` keeps zero imports, built-ins included.
- Every SQL statement runs on both PGlite and PostgreSQL 17, names its table with its schema, and binds values. Nothing relies on `search_path`.
- The server never awaits the database before it listens. With `AM_PG_URL` unset no connection is opened.
- One subsystem's failure never changes another's status. No table is dropped, recreated or altered outside a migration or the adoption.
- `pg` is loaded lazily, inside the function that opens the pool: `test/fixtures.ts` pulls `AppModule` into jsdom suites, where a top-level import throws.
- User-facing copy is fixed in §5.6: copy it character for character.
- Prose wraps at 160 columns, commit bodies at 72. Code and lasting docs never cite `docs/superpowers/`.
- Run only the suites a task names, never the whole `pnpm test`. Jest: `pnpm run test:app --runInBand --runTestsByPath <files>`.
- Commit on this branch with `git -c user.name=futin commit`, ending in `Co-Authored-By: Claude Code <noreply@anthropic.com>`. No push.

## Calls made in this plan

- **The column comparison (§5.3 step 5) and `check` also run after a create, an adoption and a migration**, in the same transaction, so a migration that
  produces the wrong shape rolls back instead of being found on the next tick.
- **A subsystem is published as `ready` only after its `onReady` hook resolves.** Settings load there, so a ready `board` always has a loaded copy. A hook that
  throws makes this pass `unavailable`, and the next tick runs it again.
- **`IngestService` keeps its own interval and calls `db.check('evidence')` before each scan.** The call joins a check already running, so the two timers
  usually cost one check, and a scan still always follows a schema check, as today.
- **Settings are one row of typed columns.** The board re-reads settings on its normal refresh for as long as it is showing defaults (Review Focus 1).

## Review Focus

1. The board is opened in the seconds before the server has loaded settings: the next refresh must pick up the saved values and drop the notice, without a page
  reload and without overwriting a save in flight. → Task 5
2. The settings row holds a value outside the allowed set (edited by hand): that field reads as its default, the others are kept, and saving works. → Task 4
3. Two saves of different fields arrive together: both are stored and the in-memory copy equals the stored row. → Task 4
4. The database goes away after settings loaded: `GET` keeps answering the saved values, `PUT` answers 503, and saving works again once it is back, without a
  restart. → Task 4
5. `settings.json` cannot be renamed (read-only home): settings are still imported and served, with one warning, and the file never overwrites the row. → Task 4

## Files

| File | Change | Responsibility |
|---|---|---|
| `server/src/db/sql.ts` | Move from `server/src/coverage/sql.ts` | the `Sql` interface and its two adapters |
| `server/src/db/subsystem.ts` | Create | `Subsystem`, `SchemaError`, the runner `bringUp` |
| `server/src/db/db.service.ts`, `server/src/db/db.module.ts` | Create | the pool, registrations, statuses, the tick |
| `server/src/coverage/evidence-db.ts` | Create | the evidence `Subsystem`: adoption, `public` check, frozen v1 shape |
| `server/src/coverage/schema.ts` | Delete | replaced by the runner |
| `server/src/coverage/ingest.ts`, `ingest.module.ts` | Modify | takes `Sql` from `DbService`, qualified names |
| `server/src/settings/board-db.ts` | Create | the board `Subsystem`, the row's reads and writes, the file import |
| `server/src/settings/settings.service.ts`, `settings.controller.ts` | Modify | in-memory copy, async save, source header |
| `server/src/launches/launches.service.ts`, `server/src/app.module.ts`, `server/src/skill/skill.ts` | Modify | warning on defaults; `DbModule`; contract type |
| `skills/audit/evidence-schema.mjs` | Modify | schema name, qualified DDL, migrations, `BATCH_SHAPE` |
| `shared/errors.ts`, `shared/settings.ts` | Modify | database codes; the source header's name and values |
| `client/src/lib/api.ts`, `hooks/useBoardSettings.tsx`, `App.tsx`, `views/Settings/{BoardPane,SettingsView}.tsx` | Modify | source, notice, copy |
| `test/evidence-v1/{v1.json,ensure-schema.ts}`, `test/db.ts` | Create | frozen v1 database and code; PGlite helpers |
| `test/server/{db-subsystem,db-service,evidence-db}.test.ts`, `skills/audit/test/evidence-schema.test.mjs` | Create | suites |
| `test/fixtures.ts`, `test/server/{coverage-ingest.test,settings.e2e.test,host-guard.e2e.test,launches.e2e.test}.ts`, `test/client/{api,board-settings-hook,settings-view,app-shell}.test.ts(x)` | Modify | suites |
| `test/coverage-ingest-smoke.mjs` | Modify | qualified names, adoption, two servers |
| `docker-compose.yml`, `.env.example`, `README.md`, `CLAUDE.md`, `docs/design/mockups/00-mock-audit.md`, `docs/superpowers/plans/2026-12-18-audit-observability.md` | Modify | docs |

---

### Task 1: The migration runner

**Files:** Move `server/src/coverage/sql.ts` → `server/src/db/sql.ts` (`git mv`; fix its importers and its comment, which names only evidence). Create
`server/src/db/subsystem.ts`, `test/db.ts`, `test/server/db-subsystem.test.ts`.

**Interfaces — Produces:**

```ts
// server/src/db/subsystem.ts
export type Migration = readonly string[] | ((sql: Sql) => Promise<void>);
export type Columns = Record<string, [string, string, boolean][]>; // table → [column, information_schema data_type, nullable], in order
export type Subsystem = {
  name: string;                                // the PostgreSQL schema
  version: number;                             // === migrations.length
  migrations: readonly Migration[];
  expectedColumns(): Columns;                  // schema_version included
  adopt?(sql: Sql): Promise<boolean>;          // schema absent only: true = moved in at `version`, false = nothing to adopt, SchemaError = refuse
  check?(sql: Sql): Promise<void>;             // throws SchemaError
};
export class SchemaError extends Error { readonly code = 'unsupported-schema' }  // moved from coverage/schema.ts, same message prefix
export function bringUp(sql: Sql, s: Subsystem): Promise<'created' | 'adopted' | 'migrated' | 'ready'>;
export function columnsOf(sql: Sql, schema: string): Promise<Columns>;

// test/db.ts — never imported by test/fixtures.ts (PGlite does not load under jsdom)
export function resetDb(db: PGlite): Promise<void>;  // drops every non-system schema and recreates an empty public
```

`bringUp` follows §5.3 steps 1–6 in one `sql.tx`, whose first statement is `SELECT pg_advisory_xact_lock(hashtext($1))` with `audit-manager:<name>`. It throws a
plain `Error` before touching the database when `migrations.length !== version` or `name` does not match `/^[a-z][a-z0-9_]*$/` (the name is spliced into SQL).
Leave `coverage/schema.ts` in place, importing `SchemaError` from its new home and re-exporting it; Task 3 deletes it.

- [ ] **Step 1: Install.** `pnpm install --frozen-lockfile` in this worktree. Expected: exit 0, no lockfile change.
- [ ] **Step 2: Write the failing tests** on PGlite with two toy subsystems, `alpha` (version 1) and `beta` (version 2: creates `beta.items`, then adds a
  column), each asserting stored tables and version rows:
  - an empty database: `alpha` → `created`, version row 1; a second call → `ready` and changes nothing; `beta` → `created` at 2 with both migrations applied.
  - `beta` stored at 1 with a row in `items` → `migrated`, version 2, the row kept.
  - a function migration runs inside the transaction: it inserts a row, a later migration throws, and neither the row nor the schema exists afterwards.
  - a failing second migration on a stored version 1 → `SchemaError` whose message contains `beta` and `migration 2`; version still 1, no new column.
  - a stored version 3 against `beta`'s 2 → `SchemaError` containing `newer` and `update the board`; nothing changed.
  - refusals, each a `SchemaError` that leaves the tables as they were: the schema exists without `schema_version`; `schema_version` holds 0 rows; it holds 2
    rows; an extra table in the schema (named in the message); a column's type changed (table named).
  - a table `other.x` and a table `public.y` exist → `alpha` is created and stays `ready`.
  - `adopt` returning true skips the migrations, returning false runs them, throwing `SchemaError` creates nothing; it is not called when the schema exists.
  - `check` runs after create, adoption, migration and on an equal version; when it throws after a create, the schema does not exist.
  - migrations of the wrong length, and the name `Bad-Name`, throw a plain `Error` and issue no query (use a `Sql` that records calls).
  - an adapter error (`tx` rejects with `new Error('ECONNREFUSED')`) is rethrown as it is, not as `SchemaError`.
- [ ] **Step 3: Run** `test/server/db-subsystem.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement** the runner.
- [ ] **Step 5: Run** `test/server/db-subsystem.test.ts test/server/coverage-ingest.test.ts`. Expected: PASS, the ingest suite changed only in its import path.
- [ ] **Step 6: Commit** `feat(server): add the per-subsystem migration runner`.

### Task 2: `DbModule`

**Files:** Create `server/src/db/db.service.ts`, `server/src/db/db.module.ts`, `test/server/db-service.test.ts`. Modify `server/src/app.module.ts`,
`shared/errors.ts`, `test/fixtures.ts`.

**Interfaces — Consumes:** Task 1. **Produces:**

```ts
export type DbStatus = 'not-configured' | 'unavailable' | 'unsupported-schema' | 'ready';
export type DbLog = { log(message: string): void; warn(message: string): void; error(message: string): void };
export type DbDeps = { env?: NodeJS.ProcessEnv; makeSql?: (url: string) => Sql; intervalMs?: number; log?: DbLog };
export const DB_DEPS: symbol;
export const CHECK_INTERVAL_MS = 5_000;
@Injectable() export class DbService {              // DbModule is @Global and provides DB_DEPS as {}
  register(s: Subsystem, opts?: { onReady?: (sql: Sql) => Promise<void> }): void; // from a consumer's onModuleInit; a duplicate name throws
  status(name: string): DbStatus;                   // an unregistered name throws, here and in check and sql
  check(name: string): Promise<DbStatus>;           // one pass; joins one already running for that name; never rejects for a database failure
  sql(name: string): Sql | null;                    // non-null only while that subsystem is ready
  names(): string[];                                // registered subsystems, in order
}
// test/fixtures.ts
bootApp(env: { AM_HOME: string; AM_PROJECTS_ROOT?: string; db?: Sql; waitForDb?: boolean })
// shared/errors.ts, added to ERROR_CODES
dbNotConfigured: 'not-configured', dbUnavailable: 'unavailable', dbUnsupportedSchema: 'unsupported-schema'
```

`onApplicationBootstrap` opens the pool (max 4, `application_name: 'audit-manager'`, `connectionTimeoutMillis: 5_000`, an `error` listener that only warns, as
in today's `defaultSql`), starts an unref'd interval and a first pass, and returns without waiting. Each pass checks every subsystem on its own, side by side.
`onReady` runs on each change to `ready`, not on every pass. Before its first pass ends, a configured subsystem is `unavailable`, which is not logged. Statuses
are logged when they differ from the last one logged, so a failed first pass warns once: `ready` as log, `unavailable` as warn, `unsupported-schema` as error.
The pool closes in `onApplicationShutdown`, after consumers' `onModuleDestroy`, so a scan in flight can finish.

`bootApp` overrides `DB_DEPS`: without `db`, `{ env: {} }`, so a developer's `AM_PG_URL` never reaches a test; with `db`, an unused URL and `makeSql: () => db`,
and it waits for `check` of each registered subsystem unless `waitForDb` is false. It also saves, clears and restores `AM_PG_URL`, which `IngestService` still
reads until Task 3.

- [ ] **Step 1: Write the failing tests**, constructing `DbService` directly with two toy subsystems:
  - `AM_PG_URL` unset: both `not-configured`, `makeSql` never called, `sql()` null, `check` resolves `not-configured`, one log line in all.
  - bootstrap against a closed loopback port returns in under 100 ms with the status already `unavailable`; the first pass gives `unavailable` and logs exactly
    one warning; a second pass logs none; one `makeSql` call.
  - PGlite: both `ready` after a pass, and `sql('alpha')` runs a query.
  - `alpha` stored at a newer version: `alpha` `unsupported-schema`, `beta` `ready`; and the same with the two swapped.
  - not sticky: that version row repaired in place, the next `check('alpha')` gives `ready` without a new service, and `sql('alpha')` is non-null again.
  - a `Sql` that fails, works, then fails: statuses follow; `sql()` is null while down; each change is logged once.
  - `onReady`: called once across three good passes; called again after `unavailable` → `ready`; `status` is not `ready` while it is pending; when it throws the
    status is `unavailable`, and the next pass calls it again and gives `ready`.
  - two `check('alpha')` calls at once run one transaction (count `tx`); a hanging check of `alpha` does not hold up `check('beta')`.
  - registering `alpha` twice throws; `status('nope')` throws.
  - `onApplicationShutdown` waits for a running pass, stops the timer and calls `end` once.
  - `bootApp({ AM_HOME })` boots and `GET /api/rows` answers 200 with `process.env.AM_PG_URL` set to a closed port before the call, and the variable is back
    after `close()`.
- [ ] **Step 2: Run** `test/server/db-service.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement**, and import `DbModule` in `AppModule`.
- [ ] **Step 4: Run** `test/server/db-service.test.ts test/server/settings.e2e.test.ts test/client/app-shell.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): add the shared database module`.

### Task 3: Evidence in its own schema

**Files:** Create `test/evidence-v1/v1.json`, `test/evidence-v1/ensure-schema.ts`, `server/src/coverage/evidence-db.ts`, `test/server/evidence-db.test.ts`,
`skills/audit/test/evidence-schema.test.mjs`. Modify `skills/audit/evidence-schema.mjs`, `server/src/skill/skill.ts` (the `EvidenceSchemaModule` type),
`server/src/coverage/{ingest,ingest.module}.ts`, `test/server/coverage-ingest.test.ts`. Delete `server/src/coverage/schema.ts`.

**Interfaces — Consumes:** Tasks 1–2. **Produces:**

```ts
// skills/audit/evidence-schema.mjs
EVIDENCE_SCHEMA = "evidence"; SCHEMA_VERSION = 2; BATCH_SHAPE = 1;
qualified(table) → "evidence.<table>"
MIGRATIONS: readonly [readonly string[], readonly []]     // replaces schemaStatements()
// server/src/coverage/evidence-db.ts
export const V1_COLUMNS: Columns;                          // a literal, not derived from the live contract
export function evidenceSubsystem(c: EvidenceSchemaModule): Subsystem;
export function loadContract(): Promise<EvidenceSchemaModule>;   // moved from coverage/schema.ts
// server/src/coverage/ingest.ts
export type IngestDeps = { env?: NodeJS.ProcessEnv; now?: () => Date; intervalMs?: number; log?: Log };
constructor(db: DbService, @Inject(SKILL) skill: Skill, @Optional() @Inject(INGEST_DEPS) deps?: IngestDeps)
scan(sql, home, opts)                                      // no longer checks the schema
```

- [ ] **Step 1: Freeze v1 before changing anything.** From the contract as it stands (`SCHEMA_VERSION` 1), write `test/evidence-v1/v1.json` with `statements`
  (`schemaStatements()` verbatim), `columns` (`expectedColumns()`), `batch`, `projectKey` and `rows`. `batch` is one valid batch with at least one row in each
  of the ten child tables; `rows` are the literal SQL inserts today's ingester produces for it (so `runs.facts_digest` is the real version 1 digest of that
  batch), plus version row 1 and one `rounds` row. Copy today's `ensureSchema` into `ensure-schema.ts` as `ensureSchemaV1(sql)`, reading `v1.json` instead of
  the live contract. Note in each file that it is history and is never updated.
- [ ] **Step 2: Write the failing contract tests** (`node --test`):
  - `digestInput` is unmoved. SHA-256 of `digestInput(kind, "kkkkkkkk", facts)`, taken from version 1's code:
    - `run`, facts = `validateBatch({ runs: [{ e: "11111111-1111-4111-8111-111111111111", run_id: "2026-12-01-1", scope: ".", commit_sha: "abc123", dirty:
      false, git_mode: "git", captured_at: "2026-12-01T09:30:00.000Z" }], files: [{ file_id: 1, path: "src/a.js", lines: 10 }] }).rows` →
      `b96c247c16eb606e6082a2b2c2ca75b7609f3d9bfbdd872a424608a01a1752db`
    - `round`, facts = `{ loop_id: "loop-1", n: 1, e: <the same id>, reused: false, final: true, session_id: null }` →
      `c08389e21a1250fa2f045a20c301f3b026c0655596c323ad0f3df3e810b74464`
  - `SCHEMA_VERSION` is 2, `PACKAGE_SCHEMA` 1, `BATCH_SHAPE` 1, `MIGRATIONS.length === SCHEMA_VERSION`, `MIGRATIONS[1]` empty.
  - every `CREATE TABLE`, `REFERENCES` and index `ON` in `MIGRATIONS[0]` names `evidence.` or `public.schema_version`, and no statement creates a schema.
  - `evidence-schema.mjs` has no `import`.
- [ ] **Step 3: Write the failing adoption tests** (PGlite, through `bringUp(sql, evidenceSubsystem(contract))` unless `DbService` is named):
  - fresh: `created`; `evidence.schema_version` is 2; the only table in `public` is `schema_version`, one row, 2.
  - adoption: a database built from `v1.json` → `adopted`; for every table the rows read from `evidence.<table>` equal those read from `public.<table>` before;
    `public` holds only the guard at 2; the seven named indexes are in `evidence`; inserting a `files` row for an unknown run fails with SQLSTATE 23503.
  - a second pass → `ready`. `V1_COLUMNS` equals `v1.json`'s `columns`.
  - refused, nothing moved and no `evidence` schema: v1 plus a table `public.notes` (named in the message); v1 with `files.lines` changed to `text`; v1 with
    version 3; v1 with an empty version table; `public.schema_version` alone holding 1. Assert for the first case that a toy `board` subsystem is `ready` in the
    same `DbService`.
  - `public` holding only the guard at 2, no `evidence` → `created`.
  - `ensureSchemaV1` against a fresh and against an adopted database rejects with `newer` and leaves the table list unchanged.
  - with `evidence` present: v1's tables back in `public` → `SchemaError` containing `public holds pre-foundation tables`; guard at 1 → the same; guard with two
    rows → the same; guard missing and `public` empty → `ready` with the guard back at 2.
- [ ] **Step 4: Rework `coverage-ingest.test.ts`.** Setup becomes `bringUp` with the evidence subsystem; helper SQL names `evidence.<table>`. The runner's
  refusals now live in Task 1's suite, so keep here only what is about evidence. Every `ingestOne`, `scan` and round-link case keeps its name and assertions,
  except "newer schema refuses", which moves to the service below. `IngestService` cases, over a real `DbService`:
  - `AM_PG_URL` unset: idle, the package byte-identical.
  - database down: bootstrap under 100 ms, `db.status('evidence')` is `unavailable` after each of two ticks, packages untouched.
  - ready: the queue is ingested on its own ticks.
  - evidence at a newer version: status `unsupported-schema`, the queue untouched.
  - a v1 package waiting while the database holds v1 (built from `v1.json`): one tick adopts and ingests it; the run already stored there is unharmed, and
    staging `v1.json`'s own `batch` again under its `projectKey` reads `unchanged`.
  - scans that fail with A (a linked `pending/`), A, B (a linked `coverage/`), A: two log lines, one per message. After a scan that succeeds, A again logs a
    third; `db.status('evidence')` stays `ready` throughout.
- [ ] **Step 5: Run** `node --test skills/audit/test/evidence-schema.test.mjs` and the two Jest suites. Expected: FAIL (`BATCH_SHAPE`, `evidence-db` missing).
- [ ] **Step 6: Implement the contract.** Migration 1 holds the v1 tables inside `evidence` (version table first) and the guard in `public` with §5.4's exact
  shape, created and filled only when absent. `digestInput` emits `schema: BATCH_SHAPE`. Rewrite the header comment: a stored-shape change bumps
  `SCHEMA_VERSION` and appends a migration; `BATCH_SHAPE` moves only when a batch table's columns change, because it is hashed into every stored digest.
- [ ] **Step 7: Implement `evidence-db.ts`** per §5.4. `adopt` issues its own `CREATE SCHEMA`.
- [ ] **Step 8: Switch the ingester.** `onModuleInit` registers the subsystem; `tick` awaits `db.check('evidence')`, then scans with `db.sql('evidence')`.
  Remove its pool, `makeSql`, `status` and `setStatus`; keep `AM_INGEST_TEST_DELAY_MS`; `onModuleDestroy` still awaits the running tick. Qualify every statement
  through the contract. `loadContract` moves to `evidence-db.ts` and stays the default of `ingestOne` and `scan`. Delete `schema.ts`.
- [ ] **Step 9: Run** `node --test skills/audit/test/evidence-schema.test.mjs skills/audit/test/evidence-package.test.mjs skills/audit/test/evidence.test.mjs
  skills/audit/test/observability.test.mjs skills/audit/test/module-graph.test.mjs`, then Jest on
  `test/server/{evidence-db,coverage-ingest,db-service,skill-bridge}.test.ts`, then `pnpm run build:server`. Expected: PASS. `grep -rnE "(FROM|INTO|UPDATE|JOIN)
  (runs|rounds)\b" server/src` finds nothing.
- [ ] **Step 10: Commit** `feat(server): move audit evidence into its own database schema`.

### Task 4: Board settings in the database

**Files:** Create `server/src/settings/board-db.ts`. Modify `server/src/settings/{settings.service,settings.controller}.ts`, `shared/settings.ts`,
`server/src/launches/launches.service.ts`, `test/server/{settings,host-guard,launches}.e2e.test.ts`.

**Interfaces — Consumes:** Tasks 1–2, and Task 3's `v1.json` in one test. **Produces:**

```ts
// shared/settings.ts
export const SETTINGS_SOURCE_HEADER = 'X-Settings-Source';
export type SettingsSource = 'database' | 'defaults';
// server/src/settings/settings.service.ts
get(): BoardSettings; source(): SettingsSource; update(patch: unknown): Promise<BoardSettings>;
// server/src/settings/board-db.ts
export function boardSubsystem(): Subsystem;
```

`board` version 1 is `board.schema_version` and `board.settings`: `id integer` primary key checked to be 1, `stale_days integer`, `firm_read_pct integer`,
`overview_sort text`, `trends_range text`, all not null. Allowed values stay in `BOARD_SETTING_VALUES`, not in SQL checks, so a new option needs no migration.
Migration 1 is a function: it creates both tables and seeds the row by the import rule. `onReady` loads the row (seeding a missing one, with one warning) and
then renames a remaining `settings.json` to `settings.json.imported`; a failed rename is one warning and never fails the hook. Saves run one at a time, in
arrival order, each in one transaction: update only the patched columns, seed first when the row is missing, return the stored row.

- [ ] **Step 1: Write the failing tests.** One PGlite per suite, `resetDb` between tests, `bootApp({ AM_HOME, db })`. Today's validation and round-trip cases
  stay, now against the database; the file-based and `Could not save settings.json` cases go. Add:
  - import: `{ staleDays: 30, firmReadPct: 90, overviewSort: 'name', trendsRange: 'all' }` → `GET` answers exactly that; `settings.json` is gone and
    `settings.json.imported` has the same bytes; `X-Settings-Source: database`.
  - import, partly invalid: `{ staleDays: 30, overviewSort: 'bogus' }` → `{ staleDays: 30, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' }`.
  - import of `[1,`, `null` and `42`: defaults, and the file is still renamed.
  - second boot on the same database with a new `settings.json` saying `staleDays: 7`: the stored 30 stays and the file is renamed.
  - unrenamable file (Review Focus 5; skipped as root): `settings.json` in a home at mode 0500 → `GET` answers the imported values, one warning, `board`
    `ready`; after chmod back and a second boot with the file now saying `staleDays: 7`, the stored value stays and the file is renamed.
  - `PUT { staleDays: 60 }`, close, boot again on the same database: `GET` answers 60, and no `settings.json` was written.
  - `PUT {}` after the row's `staleDays` was changed to 60 by direct SQL answers 60, and the row's `xmin` is unchanged by the `PUT`.
  - before the first load, with a stored row of `staleDays` 30 and `trendsRange` `all` (`waitForDb: false`, a `Sql` whose `tx` waits on a gate): `GET` answers
    defaults with `X-Settings-Source: defaults`; `PUT` answers 503 `unavailable`; with the gate open and a pass done, `GET` answers 30 and `all` with
    `database`.
  - only patched fields are written: the stored row is changed by direct SQL to `staleDays` 30 and `firmReadPct` 90 after boot, so the copy is out of date; `PUT
    { trendsRange: 'all' }` answers and stores 30, 90, `worst`, `all`, and the answer carries `X-Settings-Source: database`.
  - deleted row: after `DELETE FROM board.settings`, `PUT { staleDays: 7 }` → 200, defaults with 7, one warning; deleted again, a new boot with a
    `settings.json` saying `firmReadPct: 90` seeds `staleDays` 14 and `firmReadPct` 90, with one warning.
  - Review Focus 2: `stale_days` set to 21 and `trends_range` to `all` by SQL, then a boot → `staleDays` 14 and `trendsRange` `all`; `PUT { staleDays: 7 }` →
    200.
  - Review Focus 3: `PUT { staleDays: 60 }` and `PUT { trendsRange: 'all' }` sent together → both stored, and `GET` equals the stored row.
  - Review Focus 4, with a `Sql` that can be told to fail: after a load of `staleDays` 30, down and one pass → `GET` answers 30 with `database`; `PUT` → 503; up
    again and one pass → `PUT` 200.
  - a `PUT` whose write throws while the status is `ready` → 503, code `unavailable`, `GET` unchanged, `db.status('board')` still `ready`.
  - the three 503 bodies equal `{ message, code }` with §5.6's exact messages: no `db`; a failing `Sql`; `board.schema_version` at 99. An invalid patch answers
    400 in the first case too.
  - `AM_PG_URL` unset: `GET /api/settings` answers defaults with `defaults` even with a `settings.json` present, which stays untouched; `/api/rows` answers 200.
  - evidence `unsupported-schema` (a stray `public.notes` beside v1's tables): settings still load and save.
  - `host-guard`: boot with `db`; the refused writes leave `registry.json` and the settings row unchanged; the local `PUT` answers 200 and `GET` answers 60.
  - `launches`: with `db` and `firmReadPct` saved as 90 through `PUT`, an Improve's command contains `read 90` and no warning is logged; without `db` it
    contains `read 80` and exactly one warning is logged for that launch.
- [ ] **Step 2: Run** the three suites. Expected: FAIL (no header, 200 where 503 is expected).
- [ ] **Step 3: Implement.** `SettingsService` registers `board` in `onModuleInit`. The controller sets the header on both routes. `LaunchesService` warns once
  the launch record is written. In `shared/settings.ts` the defaults' comment stops naming `settings.json`.
- [ ] **Step 4: Run** the three suites and `test/server/db-service.test.ts`, then `pnpm run build:server`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): store the board settings in the database`.

### Task 5: The Settings page

**Mock:** `docs/design/mockups/Settings.dc.html` (render: `docs/design/mockups/html/`). Layout stays as drawn; only the label, the subtitle and the notice
differ.

**Files:** Modify `client/src/lib/api.ts`, `client/src/hooks/useBoardSettings.tsx`, `client/src/App.tsx`,
`client/src/views/Settings/{BoardPane,SettingsView}.tsx`, `docs/design/mockups/00-mock-audit.md`,
`test/client/{api.test.ts,board-settings-hook.test.tsx,settings-view.test.tsx,app-shell.test.tsx}`.

**Interfaces — Consumes:** `SETTINGS_SOURCE_HEADER`, `SettingsSource`. **Produces:** `SendOpts.onHeaders?: (headers: Headers) => void`, called once for a 2xx
whose body parsed (`getJson` accepts `SendOpts`); `useBoardSettings()` also returns `source: SettingsSource | null`. Anything but `defaults` in the header reads
as `database`.

- [ ] **Step 1: Write the failing tests.** In `settings-view` and `app-shell` the mocked `headers.get` answers
  `application/json` whatever it is asked: make it look at the name. The mocks in `api` and `board-settings-hook` have no `headers`: add them. Each answers the
  settings source for `/api/settings`.
  - api: `onHeaders` gets the headers of a 200, and is not called for a 500 or for a 200 with a non-JSON body.
  - pane: the label reads `database` and `settings.json` appears nowhere; the subtitle's text is exactly `Display saves in this browser · Board saves in the
    database · repos save in ~/.audit-manager/ · nothing is written into a repo`, with `~/.audit-manager/` in a `mono` element.
  - notice: with source `defaults`, `Showing defaults — settings have not loaded from the database.` is in a `role="status"` element with class `xs muted`, the
    last line of the pane; after a failed save it sits directly above the `st-error` line; after a successful save (header `database`) it is gone; with source
    `database`, and while settings are still loading, it is absent.
  - failed save: a 503 with each of §5.6's three messages shows that message in the error line, and the select keeps its previous value. These replace the
    `Could not save settings.json — EACCES` strings.
  - Review Focus 1, app shell: first settings `GET` answers defaults with `defaults`; when the tab becomes visible again a second `GET` answers `staleDays` 60
    with `database`; the page uses 60 and a third refresh reads no settings.
  - Review Focus 1, hook: with source `defaults`, a `load` that started before or during a pending save and answers after it does not replace the saved values.
- [ ] **Step 2: Run** the four suites. Expected: FAIL.
- [ ] **Step 3: Implement.** In `App.tsx` a refresh skips the settings only once they are loaded and their source is `database`; update the two comments that
  explain that rule, and the ones in `SettingsView.tsx` and `useBoardSettings.tsx` that still call the settings a file. `load` drops its answer when a save was
  pending at its start or began since.
- [ ] **Step 4: Add the three `shared-db` rows** (label, subtitle, notice) to `00-mock-audit.md`, and `shared-db` to its list of specs.
- [ ] **Step 5: Run** the four suites and `test/client/overview.test.tsx`, then `pnpm run build:client`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(client): show where the board settings come from`.

### Task 6: The Docker smoke

**Files:** Modify `test/coverage-ingest-smoke.mjs`. **Consumes:** `test/evidence-v1/v1.json`, `dist/server/src/db/*` in the server container.

- [ ] **Step 1: Qualify** every query that names an evidence table, and match `application_name = 'audit-manager'` in `ingesterInTransaction`. The pool now has
  other connections, but only an open ingest transaction stays `idle in transaction`.
- [ ] **Step 2: Adoption case, before the server first starts.** Start `db` alone; in a scratch database run `v1.json`'s statements and rows; `pg_dump -Fc` it;
  `pg_restore` that into the still empty `audit_manager`. Once the server is up, assert that v1's run is in `evidence.runs` with every child row,
  `evidence.schema_version` is 2, and `public` holds only `schema_version` = 2. The final run count goes from three to four.
- [ ] **Step 3: Two servers, fresh database.** In the server container, against a new database `am_pair`, one Node process builds two `DbService`s with their
  own pools, both registering the real evidence and board subsystems, and starts them together. Assert that all four statuses are `ready`, each `schema_version`
  has one row and `board.settings` has one row. Give that process a temporary `AM_HOME`, so it cannot rename the smoke home's `settings.json`.
- [ ] **Step 4: Settings and restores.** Write a `settings.json` with `staleDays` 30 into the smoke home before the server starts; assert the API answers 30
  with `X-Settings-Source: database` and that the file is now `settings.json.imported` on the host. After the existing whole-database round trip, restore a `-n
  evidence` dump into an empty database, bring it up as in step 3, and assert evidence `ready` with the guard back at 2. Last of all, `pg_restore --clean
  --if-exists` the v1 dump into `audit_manager` with the server running: within two ticks evidence is `unsupported-schema` in the server log, and `PUT
  /api/settings` still answers 200.
- [ ] **Step 5: Run** `node test/coverage-ingest-smoke.mjs` (several minutes; run it in the background). Expected: `# pass`, exit 0, and `docker ps -a` shows no
  `am-smoke-` container. Exit 3 means Docker is not running: report the task as unverified, not as passed.
- [ ] **Step 6: Update** the script's header comment and commit `test(server): prove adoption and concurrent start on real PostgreSQL`.

### Task 7: Docs

**Files:** Modify `docker-compose.yml`, `README.md`, `CLAUDE.md`, `.env.example`, `docs/superpowers/plans/2026-12-18-audit-observability.md`.

- [ ] **Step 1: `docker-compose.yml`**, comments only. The header stops saying the database holds evidence only and that losing it loses no more than detail: it
  also holds the board settings. The `AM_HOME` mount comment stops naming `settings.json` as written there; the mount stays read-write for the import's rename,
  launch records, the registry and `coverage/`. The `AM_PG_URL` comment says "the server's connection", and the `db` service's own comment names both uses.
- [ ] **Step 2: `README.md`.**
  - The `AM_HOME` row and the "writes only into `AM_HOME`" sentence stop listing settings; the `AM_PG_PASSWORD` row and the `db` paragraph cover both uses.
  - Settings: stored only in the database, imported once from `settings.json` (kept as `settings.json.imported`); without `AM_PG_URL` the board shows defaults,
    cannot save, and does not read an existing file.
  - Backup covers the whole database, says settings exist nowhere else, and adds the `-n evidence` dump. A dump from before this change restores only into an
    empty database (a fresh `db` volume), which the board then adopts. Downgrading is not supported: an older server refuses the database.
  - "Machine-local": losing the database also resets the board settings. "Troubleshooting": the schema error names its subsystem and the other keeps working.
- [ ] **Step 3: `CLAUDE.md`.** The "Audit evidence" bullet becomes a database bullet: one PostgreSQL database, one schema per subsystem (`evidence`, `board`),
  each versioned with forward-only migrations through `server/src/db/`; the server is its only client and nothing under `skills/` opens it; deep runs stage
  packages under `AM_HOME/coverage/pending/`; server tests use PGlite; the smoke is the by-hand Docker check.
- [ ] **Step 4: The observability plan.** Its line-21 constraint and Task 9 stop naming a separate read-only pool: readers take `Sql` from
  `DbService.sql('evidence')`, run in a read-only transaction with a local statement timeout, query `evidence.*`, and map `DbService.status('evidence')` to the
  503 codes.
- [ ] **Step 5: Check** that `docs/subsystems/*.md` and `.env.example` name no table location or evidence-only database; fix what does.
- [ ] **Step 6: Run** `test/compose.test.ts`. Expected: PASS. Commit `docs: describe the shared database`.
- [ ] **Step 7: Re-stamp.** Add `server/src/db/` and `server/src/settings/` to README's `docs-sync` sources, commit, then `node
  skills/docs-sync/tools/provenance.mjs --stamp README.md` and run the tool without arguments. Expected: README `current`. Commit the stamp.

### Task 8: `/ui-verify`

**Mock:** `docs/design/mockups/Settings.dc.html` with its `shared-db` rows in `00-mock-audit.md`.

- [ ] **Step 1:** Run the stack from this worktree as its own Compose project, with a throwaway `AM_HOME` holding fixture repos and free host ports. Never touch
  the user's running `audit-manager` project or its volumes.
- [ ] **Step 2:** Run `/ui-verify` on Settings against the mock in three states: settings from the database; `defaults` with the notice (stop `db`, restart the
  server); and a failed save, notice and error line together. Check the pane at a narrow width, where the subtitle is now longer.
- [ ] **Step 3:** Fix defects on the branch, re-run Task 5's suites, and tear the project down with its volumes. Commit any fix.
