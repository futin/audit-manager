// evidence-schema.mjs — the one versioned contract of the evidence database (audit-observability spec §2, §3.3 step 4 and §3.4), shared by the host and
// the board: the tables as metadata, the PostgreSQL migrations that create them, the evidence package's kinds and names, the validation of a run's Batch and
// the canonical text its digest is taken over. The host validates a Batch with it before staging (evidence-package.mjs); the server loads it the way
// server/src/skill/skill.ts loads skill modules, to create the tables, check a stored schema and validate and insert a package in table order.
//
// A leaf with no imports, not even built-ins, so the board's loader links it alone: callers hash `digestInput(…)` with their own SHA-256.
//
// Every table is keyed by the evidence UUID `e`; child rows reach their parents through composite foreign keys. Paths are relative to the audited root
// in POSIX form, never absolute, and no string anywhere in a Batch may look like an absolute path. Missing facts are null. Line numbers, ordinals and
// positions are 1-based and bounded; intervals are inclusive, lo ≤ hi.
//
// The tables live in the PostgreSQL schema EVIDENCE_SCHEMA. A change to the stored shape bumps SCHEMA_VERSION and appends a migration to MIGRATIONS. Entry
// 1 of MIGRATIONS never changes: its tables are V1_TABLE_STATEMENTS and its indexes V1_INDEXES (evidence-schema.test.mjs pins the hash of entry 1).
// BATCH_SHAPE is hashed into every stored digest, so it moves only when rows that hold the same facts must be written differently. A column added to a batch
// table goes into the table's `optional` list instead: a row where all of those are null is written, and hashed, without them, so stored digests and waiting
// packages stay valid. Changing the package format (manifest fields, digest input) bumps PACKAGE_SCHEMA. A kind or an optional column added later does not:
// a server that predates it rejects the packages that use it, kept in rejected/ and re-queued by moving them back once the server is current (the `round`
// kind and the pair columns of `agents` arrived this way).

/** The PostgreSQL schema that holds the tables. */
export const EVIDENCE_SCHEMA = "evidence";
/** The database schema version, stored in the schema's `schema_version` table. */
export const SCHEMA_VERSION = 7;
/** The shape of a Batch's tables, hashed into a package's digest under `schema`. Independent of SCHEMA_VERSION: moving tables must not move digests. */
export const BATCH_SHAPE = 1;
/** The evidence package format version, stored as `package` in every manifest. */
export const PACKAGE_SCHEMA = 1;

/** The largest line number, ordinal, position or count stored in an INTEGER column (PostgreSQL's `integer` maximum). */
export const MAX_ORDINAL = 2_147_483_647;

/** The two planning phases: what this run did, and what the next run would do. */
export const PHASES = Object.freeze(["actual", "next"]);
/** A decision's expected ledger disposition. */
export const DISPOSITIONS = Object.freeze(["read", "listed", "retained", "absent"]);

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
const UUID_SRC = UUID.source.slice(1, -1);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * The package kinds this version knows, each with its directory-name grammar. A name never carries a path or scope text, only the evidence UUID and
 * small integers. `run-<uuid>`: one finished run's Batch. `upgrade-<uuid>-<attempt>`: a later ledger outcome for that run (spec §3.3 step 4).
 * `round-<loopId>-<n>`: an /improve round's link to the run it measured (spec §3.3 step 5); the loop id is `<YYYYMMDDTHHMMSS>-<dim>-<7 hex>`.
 */
const LOOP_ID_SRC = "[0-9]{8}T[0-9]{6}-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{7}";
export const PACKAGE_KINDS = Object.freeze({
  run: new RegExp(`^run-(${UUID_SRC})$`),
  upgrade: new RegExp(`^upgrade-(${UUID_SRC})-([1-9][0-9]{0,8})$`),
  round: new RegExp(`^round-(${LOOP_ID_SRC})-([1-9][0-9]{0,8})$`),
});

/**
 * `{ e }` (and `attempt` for an upgrade) parsed from a package directory name of `kind`, or null when the kind is unknown or the name does not fit; a
 * round's name yields `{ loopId, n }` instead.
 * @param {string} kind
 * @param {string} name
 * @returns {{ e: string, attempt?: number } | { loopId: string, n: number } | null}
 */
export function parsePackageName(kind, name) {
  const grammar = Object.hasOwn(PACKAGE_KINDS, kind) ? PACKAGE_KINDS[kind] : null;
  const m = grammar && typeof name === "string" ? grammar.exec(name) : null;
  if (!m) return null;
  if (kind === "round") return { loopId: m[1], n: Number(m[2]) };
  return kind === "upgrade" ? { e: m[1], attempt: Number(m[2]) } : { e: m[1] };
}

/**
 * True for a string that names an absolute location: a POSIX or UNC root, a home-relative `~`, a Windows drive or a file URL. Applied to every string
 * of a package's facts, so a path cannot slip in through a free-text column.
 * @param {string} s
 */
export function looksAbsolute(s) {
  return /^[/\\~]/.test(s) || /^[A-Za-z]:([\\/]|$)/.test(s) || /^file:/i.test(s);
}

/**
 * True for a path the evidence can hold: the `relpath` columns' rule, its SQL CHECK below included. The census leaves every other path out, so a repo's
 * own file names never cost a run its evidence. Widening it takes a migration.
 * @param {string} p
 */
export function isRecordablePath(p) {
  if (p === "" || looksAbsolute(p) || p.includes("\\") || p.includes("\0")) return false;
  return !p.split("/").includes("..");
}

/** True when the date part of an ISO instant names a real calendar day (`Date.parse` rolls `02-30` over to 2 March; PostgreSQL refuses it). */
function realDay(v) {
  const [y, m, d] = v.slice(0, 10).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const isText = (v) => typeof v === "string" && !v.includes("\0");

/**
 * Column kinds: the PostgreSQL type, its `information_schema.columns.data_type` spelling (the stored-schema check compares it), a JS check for
 * validation and an optional SQL CHECK (`@` is the quoted column name). `ordinal`: 1..MAX_ORDINAL. `count`: 0..MAX_ORDINAL. `tokens`: a non-negative
 * safe integer in a bigint (token totals can pass 2^31). `hex64`: lowercase SHA-256 hex. `uuid`: lowercase RFC 4122 text. `time`: an ISO 8601 instant.
 */
const KINDS = {
  text: { sql: "text", info: "text", ok: isText },
  uuid: { sql: "text", info: "text", ok: (v) => typeof v === "string" && UUID.test(v), check: `@ ~ '^${UUID_SRC}$'` },
  hex64: { sql: "text", info: "text", ok: (v) => typeof v === "string" && HEX64.test(v), check: "@ ~ '^[0-9a-f]{64}$'" },
  relpath: {
    sql: "text",
    info: "text",
    ok: (v) => typeof v === "string" && isRecordablePath(v),
    check: "@ <> '' AND @ !~ '^[/~]' AND position(chr(92) in @) = 0 AND @ !~ '^[A-Za-z]:(/|$)' AND @ !~* '^file:' AND @ !~ '(^|/)\\.\\.(/|$)'",
  },
  phase: { sql: "text", info: "text", ok: (v) => PHASES.includes(v), check: `@ IN (${PHASES.map((p) => `'${p}'`).join(", ")})` },
  disposition: { sql: "text", info: "text", ok: (v) => DISPOSITIONS.includes(v), check: `@ IN (${DISPOSITIONS.map((p) => `'${p}'`).join(", ")})` },
  bool: { sql: "boolean", info: "boolean", ok: (v) => typeof v === "boolean" },
  ordinal: { sql: "integer", info: "integer", ok: (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_ORDINAL, check: "@ >= 1" },
  count: { sql: "integer", info: "integer", ok: (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_ORDINAL, check: "@ >= 0" },
  tokens: { sql: "bigint", info: "bigint", ok: (v) => Number.isSafeInteger(v) && v >= 0, check: `@ BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}` },
  fraction: { sql: "double precision", info: "double precision", ok: (v) => typeof v === "number" && v >= 0 && v <= 1, check: "@ BETWEEN 0 AND 1" },
  time: { sql: "timestamp with time zone", info: "timestamp with time zone", ok: (v) => typeof v === "string" && ISO_TIME.test(v) && !Number.isNaN(Date.parse(v)) && realDay(v) },
};

/** `{ name, kind, notNull }`. */
const col = (name, kind, notNull = false) => Object.freeze({ name, kind, notNull });
const E = col("e", "uuid", true);

/**
 * What migration 4 adds to `agents`: the second shard of an auditor that read for two dimensions at once (`/audit deep paired`), and whether its findings
 * for that one were accepted. `dim`, `k` and `accepted` hold the first. Frozen with that migration.
 */
const PAIR_COLUMNS = Object.freeze([col("pair_dim", "text"), col("pair_k", "ordinal"), col("pair_accepted", "bool")]);

/**
 * What migration 6 adds to `runs`, for the server's retention pass alone: when it deleted the run's rows in every other table, and when it first saw the
 * run's repo missing from the registry (null while the repo is registered). Frozen with that migration.
 */
const RETENTION_COLUMNS = Object.freeze([col("removed_at", "time"), col("unregistered_since", "time")]);

/**
 * The tables, parents before children (the server inserts in this order). `batch: false` tables are not part of a run's Batch (rounds arrive in
 * their own packages). `internal` columns are set by the server, never carried in a Batch: at ingest the run's project key (from the manifest), its
 * revision (1, raised by an applied upgrade), the ingest time and the facts digest; later, by the retention pass, `removed_at` and `unregistered_since`
 * (RETENTION_COLUMNS). `optional` columns, always a table's last, are left out of a Batch row
 * where all of them are null.
 *
 * The keys and checks (`primaryKey`, `unique`, `foreignKeys`, `checks`) only describe what the migrations created, so a migration that adds or drops one
 * edits them here too. `test/server/evidence-db.test.ts` compares them, and INDEXES, with a database at the current version.
 */
export const TABLES = Object.freeze([
  {
    name: "runs",
    columns: [
      E, col("project_key", "hex64", true), col("revision", "ordinal", true), col("run_id", "text", true), col("scope", "relpath", true),
      col("commit_sha", "text"), col("dirty", "bool"), col("git_mode", "text"), col("captured_at", "time"), col("input_digest", "hex64"),
      col("ledger_digest", "hex64"), col("ledger_status", "text"), col("preview_status", "text"), col("inventory_status", "text"),
      col("policy_version", "text"), col("parent_session", "text"), col("surface", "text"), col("actual_inputs", "hex64"), col("next_inputs", "hex64"),
      col("observed_at", "time", true), col("attempt_digest", "hex64"), col("facts_digest", "hex64", true),
      ...RETENTION_COLUMNS,
    ],
    internal: ["project_key", "revision", "observed_at", "facts_digest", ...RETENTION_COLUMNS.map((c) => c.name)],
    primaryKey: ["e"],
  },
  {
    name: "files",
    columns: [
      E, col("file_id", "ordinal", true), col("path", "relpath", true), col("version", "text"), col("byte_sha256", "hex64"), col("lines", "count"),
      col("inventory_state", "text"), col("version_state", "text"),
    ],
    primaryKey: ["e", "file_id"],
    unique: [["e", "path"]],
    foreignKeys: [[["e"], "runs", ["e"]]],
  },
  {
    name: "dimensions",
    columns: [
      E, col("phase", "phase", true), col("dim", "text", true), col("mode", "text"), col("reason", "text"), col("template_hash", "hex64"),
      col("dispatch_state", "text"), col("target_lines", "count"), col("max_shards", "count"), col("sample_fraction", "fraction"),
      col("reserve_lines", "count"), col("tests_override", "bool"), col("census_only", "bool"),
    ],
    primaryKey: ["e", "phase", "dim"],
    foreignKeys: [[["e"], "runs", ["e"]]],
  },
  {
    name: "decisions",
    columns: [
      E, col("phase", "phase", true), col("dim", "text", true), col("file_id", "ordinal", true), col("initial_reason", "text"), col("bucket", "text"),
      col("cause", "text"), col("baseline_state", "text"), col("grep_hit", "bool"), col("budget_units", "count"), col("prior_kind", "text"),
      col("prior_run", "text"), col("prior_version", "text"), col("prior_tier", "text"), col("prior_tpl", "text"), col("resulting_kind", "text"),
      col("resulting_run", "text"), col("ledger_lines", "count"), col("expected_disposition", "disposition"), col("exception_code", "text"),
    ],
    primaryKey: ["e", "phase", "dim", "file_id"],
    foreignKeys: [[["e", "phase", "dim"], "dimensions", ["e", "phase", "dim"]], [["e", "file_id"], "files", ["e", "file_id"]]],
  },
  {
    name: "shards",
    columns: [
      E, col("phase", "phase", true), col("dim", "text", true), col("k", "ordinal", true), col("dispatch_hash", "hex64"), col("dispatch_bytes", "count"),
      col("status", "text"),
    ],
    primaryKey: ["e", "phase", "dim", "k"],
    foreignKeys: [[["e", "phase", "dim"], "dimensions", ["e", "phase", "dim"]]],
  },
  {
    name: "assignments",
    columns: [E, col("phase", "phase", true), col("dim", "text", true), col("k", "ordinal", true), col("file_id", "ordinal", true), col("position", "ordinal", true)],
    primaryKey: ["e", "phase", "dim", "k", "file_id"],
    unique: [["e", "phase", "dim", "k", "position"]],
    foreignKeys: [[["e", "phase", "dim", "k"], "shards", ["e", "phase", "dim", "k"]], [["e", "file_id"], "files", ["e", "file_id"]]],
  },
  {
    name: "agents",
    columns: [
      E, col("agent_id", "text", true), col("role", "text"), col("dim", "text"), col("k", "ordinal"), col("attempt", "ordinal"), col("accepted", "bool"),
      col("status", "text"), col("session_id", "text"), col("input_tokens", "tokens"), col("cache_read", "tokens"), col("cache_creation", "tokens"),
      col("output_tokens", "tokens"), col("peak_context", "tokens"), col("messages", "count"), ...PAIR_COLUMNS,
    ],
    optional: PAIR_COLUMNS.map((c) => c.name),
    primaryKey: ["e", "agent_id"],
    foreignKeys: [[["e"], "runs", ["e"]]],
  },
  {
    name: "events",
    columns: [
      E, col("agent_id", "text", true), col("tool_id", "text", true), col("ordinal", "ordinal", true), col("tool_kind", "text"), col("outcome", "text"),
      col("timestamp", "time"),
    ],
    primaryKey: ["e", "agent_id", "tool_id"],
    unique: [["e", "agent_id", "ordinal"]],
    foreignKeys: [[["e", "agent_id"], "agents", ["e", "agent_id"]]],
  },
  {
    name: "event_files",
    columns: [E, col("agent_id", "text", true), col("tool_id", "text", true), col("file_id", "ordinal", true), col("kind", "text", true)],
    primaryKey: ["e", "agent_id", "tool_id", "file_id", "kind"],
    foreignKeys: [[["e", "agent_id", "tool_id"], "events", ["e", "agent_id", "tool_id"]], [["e", "file_id"], "files", ["e", "file_id"]]],
  },
  {
    name: "spans",
    columns: [
      E, col("agent_id", "text", true), col("tool_id", "text", true), col("fragment", "ordinal", true), col("file_id", "ordinal", true),
      col("lo", "ordinal", true), col("hi", "ordinal", true), col("confidence", "text"),
    ],
    primaryKey: ["e", "agent_id", "tool_id", "fragment"],
    checks: [["lo_le_hi", '"lo" <= "hi"']],
    foreignKeys: [[["e", "agent_id", "tool_id"], "events", ["e", "agent_id", "tool_id"]], [["e", "file_id"], "files", ["e", "file_id"]]],
  },
  {
    name: "issues",
    columns: [
      E, col("ordinal", "ordinal", true), col("code", "text", true), col("phase", "phase"), col("dim", "text"), col("k", "ordinal"), col("file_id", "ordinal"),
      col("agent_id", "text"), col("count", "count"),
    ],
    primaryKey: ["e", "ordinal"],
    // MATCH SIMPLE (the default): a null file_id or agent_id leaves that key unchecked.
    foreignKeys: [[["e"], "runs", ["e"]], [["e", "file_id"], "files", ["e", "file_id"]], [["e", "agent_id"], "agents", ["e", "agent_id"]]],
  },
  {
    name: "rounds",
    batch: false,
    // No foreign key to runs: a round link may arrive before its run (spec §3.4).
    columns: [col("loop_id", "text", true), col("n", "ordinal", true), E, col("reused", "bool"), col("final", "bool"), col("session_id", "text")],
    primaryKey: ["loop_id", "n"],
  },
].map((t) => Object.freeze({ batch: true, internal: [], optional: [], unique: [], checks: [], foreignKeys: [], ...t })));

/** The tables a run's Batch carries, in insertion order. */
export const BATCH_TABLES = Object.freeze(TABLES.filter((t) => t.batch).map((t) => t.name));

/** The indexes migration 1 creates: [name, table, columns]. Frozen: a new index goes into INDEXES, and a new or a dropped one gets a migration of its own. */
const V1_INDEXES = Object.freeze([
  ["files_by_path", "files", ["path", "byte_sha256", "e"]],
  ["decisions_by_bucket", "decisions", ["e", "phase", "dim", "bucket"]],
  ["assignments_by_file", "assignments", ["e", "file_id", "phase"]],
  ["spans_by_file", "spans", ["e", "file_id", "lo", "hi"]],
  ["agents_by_shard", "agents", ["e", "dim", "k"]],
  ["runs_by_project", "runs", ["project_key", "scope"]],
  ["rounds_by_run", "rounds", ["e"]],
]);
/** One file's events, which the primary key cannot find without reading every event of the run. */
const EVENT_FILES_BY_FILE = Object.freeze(["event_files_by_file", "event_files", ["e", "file_id"]]);
/** One file's decisions. Deleting a file checks for them by this key; without it PostgreSQL scans the run's decisions once per deleted file. */
const DECISIONS_BY_FILE = Object.freeze(["decisions_by_file", "decisions", ["e", "file_id"]]);
/** One file's issues. Deleting a file checks for them by this key; without it PostgreSQL walks all of the run's issues once per deleted file. */
const ISSUES_BY_FILE = Object.freeze(["issues_by_file", "issues", ["e", "file_id"]]);

/** The version 1 indexes migration 5 drops: a primary or unique key already serves every read they did, so they only cost disk and insert time. Frozen. */
const V5_DROPPED_INDEXES = Object.freeze(["files_by_path", "decisions_by_bucket", "agents_by_shard", "runs_by_project"]);

/** Every index of the current version. */
export const INDEXES = Object.freeze(
  [...V1_INDEXES, EVENT_FILES_BY_FILE, DECISIONS_BY_FILE, ISSUES_BY_FILE].filter(([name]) => !V5_DROPPED_INDEXES.includes(name)),
);

/** The table's name with its schema, as every statement writes it. */
export const qualified = (table) => `${EVIDENCE_SCHEMA}.${table}`;

/** The table's metadata by name. */
export const tableOf = (name) => TABLES.find((t) => t.name === name);
/** A table's Batch columns: every column but the server's internal ones. */
export const batchColumns = (table) => table.columns.filter((c) => !table.internal.includes(c.name));
/** The Batch columns `row` is written and hashed with: all of them, or all but the optional ones when it sets none of those. */
function rowColumns(table, row) {
  const cols = batchColumns(table);
  const set = table.optional.some((name) => (row[name] ?? null) !== null);
  return set ? cols : cols.filter((c) => !table.optional.includes(c.name));
}

const q = (name) => `"${name}"`;
const list = (cols) => cols.map(q).join(", ");

function columnSql({ name, kind, notNull }) {
  const k = KINDS[kind];
  const check = k.check ? ` CHECK (${k.check.replaceAll("@", q(name))})` : "";
  return `${q(name)} ${k.sql}${notNull ? " NOT NULL" : ""}${check}`;
}

const indexSql = ([name, table, cols]) => `CREATE INDEX ${name} ON ${qualified(table)} (${list(cols)})`;

/** The version table, one per schema, holding exactly one row. */
export const VERSION_TABLE = "schema_version";

const versionTable = (name) => `CREATE TABLE ${name} (\n  "version" integer NOT NULL CHECK ("version" >= 1)\n)`;

/**
 * The downgrade guard: `public.schema_version` holding 2, in the shape version 1 gave its version table. A server from before the `evidence` schema reads
 * it as a newer database and refuses, instead of creating fresh tables in `public`. Each statement leaves an existing guard as it is.
 */
export const GUARD_STATEMENTS = Object.freeze([
  versionTable(`public.${VERSION_TABLE}`).replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"),
  `INSERT INTO public.${VERSION_TABLE} (version) SELECT 2 WHERE NOT EXISTS (SELECT 1 FROM public.${VERSION_TABLE})`,
]);

/**
 * The table statements of migration 1, frozen as version 1 databases were created with them. They describe installed databases, so they never follow
 * TABLES: a change to a table is a migration of its own.
 */
const V1_TABLE_STATEMENTS = Object.freeze([
  String.raw`CREATE TABLE evidence.runs (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "project_key" text NOT NULL CHECK ("project_key" ~ '^[0-9a-f]{64}$'),
  "revision" integer NOT NULL CHECK ("revision" >= 1),
  "run_id" text NOT NULL,
  "scope" text NOT NULL CHECK ("scope" <> '' AND "scope" !~ '^[/~]' AND position(chr(92) in "scope") = 0 AND "scope" !~ '^[A-Za-z]:(/|$)' AND "scope" !~* '^file:' AND "scope" !~ '(^|/)\.\.(/|$)'),
  "commit_sha" text,
  "dirty" boolean,
  "git_mode" text,
  "captured_at" timestamp with time zone,
  "input_digest" text CHECK ("input_digest" ~ '^[0-9a-f]{64}$'),
  "ledger_digest" text CHECK ("ledger_digest" ~ '^[0-9a-f]{64}$'),
  "ledger_status" text,
  "preview_status" text,
  "inventory_status" text,
  "policy_version" text,
  "parent_session" text,
  "surface" text,
  "actual_inputs" text CHECK ("actual_inputs" ~ '^[0-9a-f]{64}$'),
  "next_inputs" text CHECK ("next_inputs" ~ '^[0-9a-f]{64}$'),
  "observed_at" timestamp with time zone NOT NULL,
  "attempt_digest" text CHECK ("attempt_digest" ~ '^[0-9a-f]{64}$'),
  "facts_digest" text NOT NULL CHECK ("facts_digest" ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY ("e")
)`,
  String.raw`CREATE TABLE evidence.files (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "file_id" integer NOT NULL CHECK ("file_id" >= 1),
  "path" text NOT NULL CHECK ("path" <> '' AND "path" !~ '^[/~]' AND position(chr(92) in "path") = 0 AND "path" !~ '^[A-Za-z]:(/|$)' AND "path" !~* '^file:' AND "path" !~ '(^|/)\.\.(/|$)'),
  "version" text,
  "byte_sha256" text CHECK ("byte_sha256" ~ '^[0-9a-f]{64}$'),
  "lines" integer CHECK ("lines" >= 0),
  "inventory_state" text,
  "version_state" text,
  PRIMARY KEY ("e", "file_id"),
  UNIQUE ("e", "path"),
  FOREIGN KEY ("e") REFERENCES evidence.runs ("e")
)`,
  String.raw`CREATE TABLE evidence.dimensions (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "phase" text NOT NULL CHECK ("phase" IN ('actual', 'next')),
  "dim" text NOT NULL,
  "mode" text,
  "reason" text,
  "template_hash" text CHECK ("template_hash" ~ '^[0-9a-f]{64}$'),
  "dispatch_state" text,
  "target_lines" integer CHECK ("target_lines" >= 0),
  "max_shards" integer CHECK ("max_shards" >= 0),
  "sample_fraction" double precision CHECK ("sample_fraction" BETWEEN 0 AND 1),
  "reserve_lines" integer CHECK ("reserve_lines" >= 0),
  "tests_override" boolean,
  "census_only" boolean,
  PRIMARY KEY ("e", "phase", "dim"),
  FOREIGN KEY ("e") REFERENCES evidence.runs ("e")
)`,
  String.raw`CREATE TABLE evidence.decisions (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "phase" text NOT NULL CHECK ("phase" IN ('actual', 'next')),
  "dim" text NOT NULL,
  "file_id" integer NOT NULL CHECK ("file_id" >= 1),
  "initial_reason" text,
  "bucket" text,
  "cause" text,
  "baseline_state" text,
  "grep_hit" boolean,
  "budget_units" integer CHECK ("budget_units" >= 0),
  "prior_kind" text,
  "prior_run" text,
  "prior_version" text,
  "prior_tier" text,
  "prior_tpl" text,
  "resulting_kind" text,
  "resulting_run" text,
  "ledger_lines" integer CHECK ("ledger_lines" >= 0),
  "expected_disposition" text CHECK ("expected_disposition" IN ('read', 'listed', 'retained', 'absent')),
  "exception_code" text,
  PRIMARY KEY ("e", "phase", "dim", "file_id"),
  FOREIGN KEY ("e", "phase", "dim") REFERENCES evidence.dimensions ("e", "phase", "dim"),
  FOREIGN KEY ("e", "file_id") REFERENCES evidence.files ("e", "file_id")
)`,
  String.raw`CREATE TABLE evidence.shards (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "phase" text NOT NULL CHECK ("phase" IN ('actual', 'next')),
  "dim" text NOT NULL,
  "k" integer NOT NULL CHECK ("k" >= 1),
  "dispatch_hash" text CHECK ("dispatch_hash" ~ '^[0-9a-f]{64}$'),
  "dispatch_bytes" integer CHECK ("dispatch_bytes" >= 0),
  "status" text,
  PRIMARY KEY ("e", "phase", "dim", "k"),
  FOREIGN KEY ("e", "phase", "dim") REFERENCES evidence.dimensions ("e", "phase", "dim")
)`,
  String.raw`CREATE TABLE evidence.assignments (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "phase" text NOT NULL CHECK ("phase" IN ('actual', 'next')),
  "dim" text NOT NULL,
  "k" integer NOT NULL CHECK ("k" >= 1),
  "file_id" integer NOT NULL CHECK ("file_id" >= 1),
  "position" integer NOT NULL CHECK ("position" >= 1),
  PRIMARY KEY ("e", "phase", "dim", "k", "file_id"),
  UNIQUE ("e", "phase", "dim", "k", "position"),
  FOREIGN KEY ("e", "phase", "dim", "k") REFERENCES evidence.shards ("e", "phase", "dim", "k"),
  FOREIGN KEY ("e", "file_id") REFERENCES evidence.files ("e", "file_id")
)`,
  String.raw`CREATE TABLE evidence.agents (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "agent_id" text NOT NULL,
  "role" text,
  "dim" text,
  "k" integer CHECK ("k" >= 1),
  "attempt" integer CHECK ("attempt" >= 1),
  "accepted" boolean,
  "status" text,
  "session_id" text,
  "input_tokens" bigint CHECK ("input_tokens" BETWEEN 0 AND 9007199254740991),
  "cache_read" bigint CHECK ("cache_read" BETWEEN 0 AND 9007199254740991),
  "cache_creation" bigint CHECK ("cache_creation" BETWEEN 0 AND 9007199254740991),
  "output_tokens" bigint CHECK ("output_tokens" BETWEEN 0 AND 9007199254740991),
  "peak_context" bigint CHECK ("peak_context" BETWEEN 0 AND 9007199254740991),
  "messages" integer CHECK ("messages" >= 0),
  PRIMARY KEY ("e", "agent_id"),
  FOREIGN KEY ("e") REFERENCES evidence.runs ("e")
)`,
  String.raw`CREATE TABLE evidence.events (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "agent_id" text NOT NULL,
  "tool_id" text NOT NULL,
  "ordinal" integer NOT NULL CHECK ("ordinal" >= 1),
  "tool_kind" text,
  "outcome" text,
  "timestamp" timestamp with time zone,
  PRIMARY KEY ("e", "agent_id", "tool_id"),
  UNIQUE ("e", "agent_id", "ordinal"),
  FOREIGN KEY ("e", "agent_id") REFERENCES evidence.agents ("e", "agent_id")
)`,
  String.raw`CREATE TABLE evidence.event_files (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "agent_id" text NOT NULL,
  "tool_id" text NOT NULL,
  "file_id" integer NOT NULL CHECK ("file_id" >= 1),
  "kind" text NOT NULL,
  PRIMARY KEY ("e", "agent_id", "tool_id", "file_id", "kind"),
  FOREIGN KEY ("e", "agent_id", "tool_id") REFERENCES evidence.events ("e", "agent_id", "tool_id"),
  FOREIGN KEY ("e", "file_id") REFERENCES evidence.files ("e", "file_id")
)`,
  String.raw`CREATE TABLE evidence.spans (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "agent_id" text NOT NULL,
  "tool_id" text NOT NULL,
  "fragment" integer NOT NULL CHECK ("fragment" >= 1),
  "file_id" integer NOT NULL CHECK ("file_id" >= 1),
  "lo" integer NOT NULL CHECK ("lo" >= 1),
  "hi" integer NOT NULL CHECK ("hi" >= 1),
  "confidence" text,
  PRIMARY KEY ("e", "agent_id", "tool_id", "fragment"),
  CONSTRAINT spans_lo_le_hi CHECK ("lo" <= "hi"),
  FOREIGN KEY ("e", "agent_id", "tool_id") REFERENCES evidence.events ("e", "agent_id", "tool_id"),
  FOREIGN KEY ("e", "file_id") REFERENCES evidence.files ("e", "file_id")
)`,
  String.raw`CREATE TABLE evidence.issues (
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "ordinal" integer NOT NULL CHECK ("ordinal" >= 1),
  "code" text NOT NULL,
  "phase" text CHECK ("phase" IN ('actual', 'next')),
  "dim" text,
  "k" integer CHECK ("k" >= 1),
  "file_id" integer CHECK ("file_id" >= 1),
  "agent_id" text,
  "count" integer CHECK ("count" >= 0),
  PRIMARY KEY ("e", "ordinal"),
  FOREIGN KEY ("e") REFERENCES evidence.runs ("e"),
  FOREIGN KEY ("e", "file_id") REFERENCES evidence.files ("e", "file_id"),
  FOREIGN KEY ("e", "agent_id") REFERENCES evidence.agents ("e", "agent_id")
)`,
  String.raw`CREATE TABLE evidence.rounds (
  "loop_id" text NOT NULL,
  "n" integer NOT NULL CHECK ("n" >= 1),
  "e" text NOT NULL CHECK ("e" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  "reused" boolean,
  "final" boolean,
  "session_id" text,
  PRIMARY KEY ("loop_id", "n")
)`,
]);

/**
 * Entry n takes the schema from version n − 1 to n, in one transaction; the server creates the schema before the first and writes the version row after
 * the last. 1: the version table, the tables parents first, the indexes and the guard. 2 is empty: version 2 marks the move of the same tables out of
 * `public`, which the server does itself for a database that holds them there. 3: the index one file's events are read by. 4: the pair columns of `agents`.
 * 5: drops the four indexes that only repeat a key, `IF EXISTS` because the server never checks indexes, so one may already have been dropped by hand.
 * 6: the index a file's decisions are found by and the retention columns of `runs`. 7: the index a file's issues are found by.
 *
 * Every entry is frozen: a new database runs them all, so an entry that followed the live TABLES would give it the new shape early and the migration
 * appended for that shape would fail.
 */
export const MIGRATIONS = Object.freeze([
  Object.freeze([
    versionTable(qualified(VERSION_TABLE)),
    ...V1_TABLE_STATEMENTS,
    ...V1_INDEXES.map(indexSql),
    ...GUARD_STATEMENTS,
  ]),
  Object.freeze([]),
  Object.freeze([indexSql(EVENT_FILES_BY_FILE)]),
  Object.freeze([`ALTER TABLE ${qualified("agents")} ${PAIR_COLUMNS.map((c) => `ADD COLUMN ${columnSql(c)}`).join(", ")}`]),
  Object.freeze([`DROP INDEX IF EXISTS ${V5_DROPPED_INDEXES.map(qualified).join(", ")}`]),
  Object.freeze([
    indexSql(DECISIONS_BY_FILE),
    `ALTER TABLE ${qualified("runs")} ${RETENTION_COLUMNS.map((c) => `ADD COLUMN ${columnSql(c)}`).join(", ")}`,
  ]),
  Object.freeze([indexSql(ISSUES_BY_FILE)]),
]);

/**
 * The stored shape the server checks an existing database against: table name → `[column, information_schema data_type, nullable]` in column order,
 * the version table included.
 * @returns {Record<string, [string, string, boolean][]>}
 */
export function expectedColumns() {
  const out = { [VERSION_TABLE]: [["version", "integer", false]] };
  for (const t of TABLES) out[t.name] = t.columns.map((c) => [c.name, KINDS[c.kind].info, !c.notNull]);
  return out;
}

/** A Batch that breaks the contract; the message names table, row and column, never the offending value. */
export class BatchError extends Error {
  constructor(message) {
    super(`invalid evidence batch: ${message}`);
    this.name = "BatchError";
  }
}

/** Why an agent row's pair contradicts itself, as `<column> <reason>`, or null. */
function pairProblem(row) {
  if (row.pair_dim === null) {
    const alone = ["pair_k", "pair_accepted"].find((name) => row[name] !== null);
    return alone ? `${alone} is set without pair_dim` : null;
  }
  if (row.pair_accepted === null) return "pair_accepted is required with pair_dim";
  if (row.role !== "auditor") return "pair_dim is set on an agent that is not an auditor";
  if (row.pair_dim === row.dim) return "pair_dim is the agent's own dim";
  if (row.pair_accepted && row.accepted !== true) return "pair_accepted is true while accepted is not";
  return null;
}

/**
 * The validated, canonical rows of a run's Batch per Batch table (every Batch column present, null for missing, `e` filled from the run row; a table's
 * `optional` columns only where a row sets one of them), and its evidence UUID. Throws BatchError on an unknown table or column, a wrong runs count, a value
 * outside its column kind, an interval with lo > hi, an agent whose pair contradicts itself or a string that looks like an absolute path. Foreign keys and
 * uniqueness are left to the database.
 * @param {unknown} batch
 * @returns {{ e: string, rows: Record<string, Record<string, unknown>[]> }}
 */
export function validateBatch(batch) {
  const fail = (why) => new BatchError(why);
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) throw fail("not an object");
  for (const key of Object.keys(batch)) if (!BATCH_TABLES.includes(key)) throw fail(`unknown table ${JSON.stringify(key)}`);
  if (!Array.isArray(batch.runs) || batch.runs.length !== 1) throw fail("runs must hold exactly one row");
  const e = batch.runs[0]?.e;
  if (typeof e !== "string" || !UUID.test(e)) throw fail("runs[0].e is not a lowercase UUID");
  const rows = {};
  for (const name of BATCH_TABLES) {
    const table = tableOf(name);
    const cols = batchColumns(table);
    const given = batch[name] ?? [];
    if (!Array.isArray(given)) throw fail(`${name} must be an array`);
    rows[name] = given.map((row, i) => {
      const at = `${name}[${i}]`;
      if (!row || typeof row !== "object" || Array.isArray(row)) throw fail(`${at} is not an object`);
      for (const key of Object.keys(row)) if (!cols.some((c) => c.name === key)) throw fail(`${at} has unknown column ${JSON.stringify(key)}`);
      const out = {};
      for (const c of cols) {
        const v = c.name === "e" ? (row.e ?? e) : (row[c.name] ?? null);
        if (c.name === "e" && v !== e) throw fail(`${at} belongs to another run`);
        if (v === null) {
          if (c.notNull) throw fail(`${at}.${c.name} is required`);
        } else if (!KINDS[c.kind].ok(v)) {
          throw fail(`${at}.${c.name} is not a valid ${c.kind}`);
        } else if (typeof v === "string" && looksAbsolute(v)) {
          throw fail(`${at}.${c.name} looks like an absolute path`);
        }
        out[c.name] = v;
      }
      if (name === "spans" && out.lo > out.hi) throw fail(`${at} has lo > hi`);
      const problem = name === "agents" ? pairProblem(out) : null;
      if (problem) throw fail(`${at}.${problem}`);
      return Object.fromEntries(rowColumns(table, out).map((c) => [c.name, out[c.name]]));
    });
  }
  return { e, rows };
}

/** JSON with object keys sorted at every level, so equal facts give equal text whatever order they were built in. */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The text a package's digest is the SHA-256 of (UTF-8): the package format, kind, project key and facts, staging time excluded. A run's facts are its
 * validated rows (validateBatch), each table's rows as column arrays, sorted, so row order never changes the digest; an `optional` column is in a row's array
 * only where the row sets one of them. Other kinds' facts in stableJson.
 * @param {string} kind
 * @param {string} projectKey
 * @param {unknown} facts
 * @returns {string}
 */
export function digestInput(kind, projectKey, facts) {
  let body;
  if (kind === "run") {
    body = {};
    for (const name of BATCH_TABLES) {
      const table = tableOf(name);
      body[name] = (facts[name] ?? []).map((r) => JSON.stringify(rowColumns(table, r).map((c) => r[c.name] ?? null))).sort();
    }
  } else {
    body = facts;
  }
  return stableJson({ package: PACKAGE_SCHEMA, schema: BATCH_SHAPE, kind, projectKey, facts: body });
}

/**
 * Every string inside `value` that looks like an absolute path, as `a.b[2]` locations (no values): a non-run package's facts are checked with it.
 * @param {unknown} value
 * @returns {string[]}
 */
export function absoluteLocations(value, at = "facts") {
  if (typeof value === "string") return looksAbsolute(value) ? [at] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => absoluteLocations(v, `${at}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => [...(looksAbsolute(k) ? [`${at} key`] : []), ...absoluteLocations(v, `${at}.${k}`)]);
  return [];
}

/** The ledger outcomes a run row's `ledger_status` takes once finalized; `written` is the only success, and nothing ever replaces it. */
export const LEDGER_OUTCOMES = Object.freeze(["written", "skipped", "failed", "conflict"]);

/**
 * Why an `upgrade-<uuid>-<attempt>` package's facts break the contract, or null when they hold: exactly `{ e, attempt, attempt_digest, ledger_status,
 * ledger_digest }`, `e` and `attempt` equal to the name's, both digests lowercase SHA-256 hex (the ledger digest null unless the outcome is `written`),
 * `ledger_status` one of LEDGER_OUTCOMES. Shared by the host (before staging) and the ingester.
 * @param {unknown} facts
 * @param {{ e: string, attempt: number }} name parsePackageName("upgrade", …)
 * @returns {string | null}
 */
export function upgradeProblem(facts, name) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return "not an object";
  const keys = Object.keys(facts).sort();
  if (keys.join(",") !== "attempt,attempt_digest,e,ledger_digest,ledger_status") return "unexpected keys";
  if (facts.e !== name.e || facts.attempt !== name.attempt) return "e or attempt differs from the package name";
  if (typeof facts.attempt_digest !== "string" || !HEX64.test(facts.attempt_digest)) return "attempt_digest is not a SHA-256";
  if (!LEDGER_OUTCOMES.includes(facts.ledger_status)) return "unknown ledger_status";
  if (facts.ledger_status === "written" ? typeof facts.ledger_digest !== "string" || !HEX64.test(facts.ledger_digest) : facts.ledger_digest !== null) {
    return "ledger_digest does not fit ledger_status";
  }
  return null;
}

/**
 * Why a `round-<loopId>-<n>` package's facts break the contract, or null when they hold: exactly `{ loop_id, n, e, reused, final, session_id }`, `loop_id`
 * and `n` equal to the name's, `e` a UUID, `reused` and `final` booleans, `session_id` null or a short text with no absolute path. Shared by the host
 * (before staging) and the ingester.
 * @param {unknown} facts
 * @param {{ loopId: string, n: number }} name parsePackageName("round", …)
 * @returns {string | null}
 */
export function roundProblem(facts, name) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return "not an object";
  const keys = Object.keys(facts).sort();
  if (keys.join(",") !== "e,final,loop_id,n,reused,session_id") return "unexpected keys";
  if (facts.loop_id !== name.loopId || facts.n !== name.n) return "loop_id or n differs from the package name";
  if (typeof facts.e !== "string" || !UUID.test(facts.e)) return "e is not an evidence UUID";
  if (typeof facts.reused !== "boolean") return "reused is not a boolean";
  if (typeof facts.final !== "boolean") return "final is not a boolean";
  if (facts.session_id !== null && !(isText(facts.session_id) && facts.session_id.length >= 1 && facts.session_id.length <= 200 && !looksAbsolute(facts.session_id))) {
    return "session_id is not null or a short id";
  }
  return null;
}
