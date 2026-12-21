// evidence-schema.mjs — the versioned contract of the local evidence database (audit-observability spec §2 and §3.4): one table per logical
// table, as metadata the writer validates and inserts from and the reader decodes with, plus the DDL generated from it. A leaf with no imports.
//
// Every table is STRICT and keyed by the evidence UUID `e`; child rows reach their parents through composite foreign keys. Booleans are stored as
// 0/1 and decoded back. Paths are relative to the audited root in POSIX form, never absolute. Missing facts are null. Line numbers, ordinals and
// positions are 1-based and bounded; intervals are inclusive, lo ≤ hi.
//
// Changing anything here changes the stored schema text, which the writer and reader compare exactly: bump SCHEMA_VERSION with a migration.

export const SCHEMA_VERSION = 1;

/** The largest line number, ordinal or position stored. */
export const MAX_ORDINAL = 2_147_483_647;

/** The two planning phases: what this run did, and what the next run would do. */
export const PHASES = Object.freeze(["actual", "next"]);
/** A decision's expected ledger disposition. */
export const DISPOSITIONS = Object.freeze(["read", "listed", "retained", "absent"]);

/**
 * Column kinds. Each has a SQL type, a JS check for the writer and an optional SQL CHECK (`$` is the column name).
 * `ordinal`: 1..MAX_ORDINAL. `count`: a non-negative safe integer. `hex64`: lowercase SHA-256 hex. `uuid`: lowercase RFC 4122 UUID.
 */
const KINDS = {
  text: { sql: "TEXT", ok: (v) => typeof v === "string" },
  uuid: { sql: "TEXT", ok: (v) => typeof v === "string" && UUID.test(v), check: "length($) = 36 AND $ NOT GLOB '*[^0-9a-f-]*'" },
  hex64: { sql: "TEXT", ok: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v), check: "length($) = 64 AND $ NOT GLOB '*[^0-9a-f]*'" },
  relpath: {
    sql: "TEXT",
    ok: (v) => typeof v === "string" && isRelativePosix(v),
    check: "$ <> '' AND substr($, 1, 1) <> '/' AND instr($, char(92)) = 0 AND $ NOT GLOB '[A-Za-z]:*' AND $ <> '..' AND $ NOT LIKE '../%' " +
      "AND $ NOT LIKE '%/../%' AND $ NOT LIKE '%/..'",
  },
  phase: { sql: "TEXT", ok: (v) => PHASES.includes(v), check: `$ IN (${PHASES.map((p) => `'${p}'`).join(", ")})` },
  disposition: { sql: "TEXT", ok: (v) => DISPOSITIONS.includes(v), check: `$ IN (${DISPOSITIONS.map((p) => `'${p}'`).join(", ")})` },
  bool: { sql: "INTEGER", ok: (v) => typeof v === "boolean", check: "$ IN (0, 1)" },
  ordinal: { sql: "INTEGER", ok: (v) => Number.isSafeInteger(v) && v >= 1 && v <= MAX_ORDINAL, check: `$ BETWEEN 1 AND ${MAX_ORDINAL}` },
  count: { sql: "INTEGER", ok: (v) => Number.isSafeInteger(v) && v >= 0, check: "$ >= 0" },
  fraction: { sql: "REAL", ok: (v) => typeof v === "number" && v >= 0 && v <= 1, check: "$ BETWEEN 0 AND 1" },
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isRelativePosix(p) {
  if (p === "" || p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p) || p.includes("\0")) return false;
  return !p.split("/").includes("..");
}

/** `[name, kind, notNull]`. */
const col = (name, kind, notNull = false) => Object.freeze({ name, kind, notNull });
const E = col("e", "uuid", true);

/**
 * The tables, parents before children (the writer inserts in this order). `batch: false` tables are not part of a publication Batch (rounds are
 * linked separately, Task 7). `internal` columns are the writer's own and never part of a Batch row.
 */
export const TABLES = Object.freeze([
  {
    name: "runs",
    columns: [
      E, col("run_id", "text", true), col("scope", "text", true), col("commit_sha", "text"), col("dirty", "bool"), col("git_mode", "text"),
      col("captured_at", "text"), col("input_digest", "hex64"), col("ledger_digest", "hex64"), col("ledger_status", "text"),
      col("preview_status", "text"), col("inventory_status", "text"), col("policy_version", "text"), col("parent_session", "text"),
      col("surface", "text"), col("actual_inputs", "text"), col("next_inputs", "text"), col("observed_at", "text", true),
      col("attempt_digest", "hex64"), col("facts_digest", "hex64", true),
    ],
    internal: ["facts_digest"],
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
      col("status", "text"), col("session_id", "text"), col("input_tokens", "count"), col("cache_read", "count"), col("cache_creation", "count"),
      col("output_tokens", "count"), col("peak_context", "count"), col("messages", "count"),
    ],
    primaryKey: ["e", "agent_id"],
    foreignKeys: [[["e"], "runs", ["e"]]],
  },
  {
    name: "events",
    columns: [
      E, col("agent_id", "text", true), col("tool_id", "text", true), col("ordinal", "ordinal", true), col("tool_kind", "text"), col("outcome", "text"),
      col("timestamp", "text"),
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
    checks: ["lo <= hi"],
    foreignKeys: [[["e", "agent_id", "tool_id"], "events", ["e", "agent_id", "tool_id"]], [["e", "file_id"], "files", ["e", "file_id"]]],
  },
  {
    name: "issues",
    columns: [
      E, col("ordinal", "ordinal", true), col("code", "text", true), col("phase", "phase"), col("dim", "text"), col("k", "ordinal"), col("file_id", "ordinal"),
      col("agent_id", "text"), col("count", "count"),
    ],
    primaryKey: ["e", "ordinal"],
    // A null file_id or agent_id leaves its key unchecked (SQLite's rule for composite keys with a null column).
    foreignKeys: [[["e"], "runs", ["e"]], [["e", "file_id"], "files", ["e", "file_id"]], [["e", "agent_id"], "agents", ["e", "agent_id"]]],
  },
  {
    name: "rounds",
    batch: false,
    columns: [col("loop_id", "text", true), col("n", "ordinal", true), E, col("reused", "bool"), col("final", "bool"), col("session_id", "text")],
    primaryKey: ["loop_id", "n"],
    foreignKeys: [[["e"], "runs", ["e"]]],
  },
].map((t) => Object.freeze({ batch: true, internal: [], unique: [], checks: [], foreignKeys: [], ...t })));

/** The tables a publication Batch carries, in insertion order. */
export const BATCH_TABLES = Object.freeze(TABLES.filter((t) => t.batch).map((t) => t.name));

/** Indexes named in spec §3.4: [name, table, columns]. */
export const INDEXES = Object.freeze([
  ["files_by_path", "files", ["path", "byte_sha256", "e"]],
  ["decisions_by_bucket", "decisions", ["e", "phase", "dim", "bucket"]],
  ["assignments_by_file", "assignments", ["e", "file_id", "phase"]],
  ["spans_by_file", "spans", ["e", "file_id", "lo", "hi"]],
  ["agents_by_shard", "agents", ["e", "dim", "k"]],
  ["rounds_by_run", "rounds", ["e"]],
]);

/** The table's metadata by name. */
export const tableOf = (name) => TABLES.find((t) => t.name === name);
/** The column kind's JS check. */
export const kindOk = (kind, value) => KINDS[kind].ok(value);
/** A table's Batch columns: every column but the writer's internal ones. */
export const batchColumns = (table) => table.columns.filter((c) => !table.internal.includes(c.name));

const list = (cols) => cols.join(", ");

function columnSql({ name, kind, notNull }) {
  const k = KINDS[kind];
  const check = k.check ? ` CHECK (${k.check.replaceAll("$", name)})` : "";
  return `${name} ${k.sql}${notNull ? " NOT NULL" : ""}${check}`;
}

function tableSql(t) {
  const parts = [
    ...t.columns.map(columnSql),
    `PRIMARY KEY (${list(t.primaryKey)})`,
    ...t.unique.map((u) => `UNIQUE (${list(u)})`),
    ...t.checks.map((c) => `CHECK (${c})`),
    ...t.foreignKeys.map(([cols, parent, parentCols]) => `FOREIGN KEY (${list(cols)}) REFERENCES ${parent} (${list(parentCols)})`),
  ];
  return `CREATE TABLE ${t.name} (\n  ${parts.join(",\n  ")}\n) STRICT`;
}

/** Every schema object by name → its exact CREATE statement, as sqlite_schema stores it. */
export const SCHEMA_SQL = Object.freeze(Object.fromEntries([
  ...TABLES.map((t) => [t.name, tableSql(t)]),
  ...INDEXES.map(([name, table, cols]) => [name, `CREATE INDEX ${name} ON ${table} (${list(cols)})`]),
]));
