// evidence-schema.mjs — the versions, the qualified DDL of the migrations, and the package digest, which must not move when the schema version does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";

import {
  BATCH_SHAPE, BatchError, EVIDENCE_SCHEMA, GUARD_STATEMENTS, INDEXES, MAX_ORDINAL, MIGRATIONS, PACKAGE_SCHEMA, SCHEMA_VERSION, TABLES, digestInput, qualified,
  tableOf, validateBatch,
} from "../evidence-schema.mjs";

const E = "11111111-1111-4111-8111-111111111111";
const sha = (kind, facts) => createHash("sha256").update(digestInput(kind, "kkkkkkkk", facts)).digest("hex");

test("digestInput is unmoved: a run's and a round's digest are what schema version 1 computed", () => {
  const { rows } = validateBatch({
    runs: [{ e: E, run_id: "2026-12-01-1", scope: ".", commit_sha: "abc123", dirty: false, git_mode: "git", captured_at: "2026-12-01T09:30:00.000Z" }],
    files: [{ file_id: 1, path: "src/a.js", lines: 10 }],
  });
  assert.equal(sha("run", rows), "b96c247c16eb606e6082a2b2c2ca75b7609f3d9bfbdd872a424608a01a1752db");
  const round = { loop_id: "loop-1", n: 1, e: E, reused: false, final: true, session_id: null };
  assert.equal(sha("round", round), "c08389e21a1250fa2f045a20c301f3b026c0655596c323ad0f3df3e810b74464");
});

test("versions: schema 7 with one migration per version, the second empty; package and batch shape stay 1", () => {
  assert.equal(SCHEMA_VERSION, 7);
  assert.equal(MIGRATIONS.length, 7);
  assert.equal(PACKAGE_SCHEMA, 1);
  assert.equal(BATCH_SHAPE, 1);
  assert.deepEqual(MIGRATIONS[1], []);
  assert.equal(EVIDENCE_SCHEMA, "evidence");
  assert.equal(qualified("runs"), "evidence.runs");
});

test("migration 1 is frozen: its statements hash to what version 1 databases were created with", () => {
  const hash = createHash("sha256").update(JSON.stringify(MIGRATIONS[0])).digest("hex");
  assert.equal(hash, "7d57e46d42a9fa46307251127776aea720125b88320ff7e5c3cf731cc5237125");
});

test("migration 3 creates the event_files index and nothing else, and INDEXES lists every index the migrations create and do not drop", () => {
  assert.deepEqual(MIGRATIONS[2], ['CREATE INDEX event_files_by_file ON evidence.event_files ("e", "file_id")']);
  const created = MIGRATIONS.flat().flatMap((s) => [...s.matchAll(/^CREATE INDEX (\w+)/g)].map((m) => m[1]));
  const dropped = MIGRATIONS.flat().filter((s) => s.startsWith("DROP INDEX")).flatMap((s) => [...s.matchAll(/evidence\.(\w+)/g)].map((m) => m[1]));
  const names = INDEXES.map(([name]) => name);
  assert.deepEqual(created.filter((name) => !dropped.includes(name)), names);
  assert.deepEqual(names, ["assignments_by_file", "spans_by_file", "rounds_by_run", "event_files_by_file", "decisions_by_file", "issues_by_file"]);
});

test("migration 4 adds the three pair columns to agents, last and in order, and nothing else", () => {
  assert.deepEqual(MIGRATIONS[3], [
    'ALTER TABLE evidence.agents ADD COLUMN "pair_dim" text, ADD COLUMN "pair_k" integer CHECK ("pair_k" >= 1), ADD COLUMN "pair_accepted" boolean',
  ]);
  assert.deepEqual(tableOf("agents").columns.slice(-3).map((c) => c.name), ["pair_dim", "pair_k", "pair_accepted"]);
});

test("migration 5 drops the four indexes a primary or unique key already serves, and nothing else", () => {
  assert.deepEqual(MIGRATIONS[4], [
    "DROP INDEX IF EXISTS evidence.files_by_path, evidence.decisions_by_bucket, evidence.agents_by_shard, evidence.runs_by_project",
  ]);
});

test("migration 6 creates the index a file's decisions are found by and adds the two retention columns to runs, last, and nothing else", () => {
  assert.deepEqual(MIGRATIONS[5], [
    'CREATE INDEX decisions_by_file ON evidence.decisions ("e", "file_id")',
    'ALTER TABLE evidence.runs ADD COLUMN "removed_at" timestamp with time zone, ADD COLUMN "unregistered_since" timestamp with time zone',
  ]);
  assert.deepEqual(tableOf("runs").columns.slice(-2).map((c) => c.name), ["removed_at", "unregistered_since"]);
});

test("migration 7 creates the index a file's issues are found by, and nothing else", () => {
  assert.deepEqual(MIGRATIONS[6], ['CREATE INDEX issues_by_file ON evidence.issues ("e", "file_id")']);
});

/** The foreign keys that may go without an index, each with its reason. */
const UNINDEXED = {
  "issues (e, agent_id)": "checked once per deleted agent, and a run has at most a few hundred: too little time to pay for an index on every run",
};

// The keys and indexes are read from the metadata, which `test/server/evidence-db.test.ts` holds to a real database: this suite cannot open one.
test("every foreign key has a key or an index that starts with its columns, so deleting a parent row never scans the run's child rows", () => {
  const missing = TABLES.flatMap((t) => {
    const keys = [t.primaryKey, ...t.unique, ...INDEXES.filter(([, table]) => table === t.name).map(([, , columns]) => columns)];
    return t.foreignKeys
      .filter(([columns]) => !keys.some((key) => columns.every((column, i) => key[i] === column)))
      .map(([columns]) => `${t.name} (${columns.join(", ")})`);
  });
  // Both ways: a key without an index that is not listed fails, and so does a listed one that no longer needs to be.
  assert.deepEqual(missing.sort(), Object.keys(UNINDEXED).sort());
});

test("a Batch cannot carry the retention columns: each is refused as an unknown column", () => {
  for (const column of ["removed_at", "unregistered_since"]) {
    const batch = { runs: [{ e: E, run_id: "2026-12-01-1", scope: ".", [column]: "2026-12-01T09:30:00.000Z" }] };
    assert.throws(() => validateBatch(batch), { name: "BatchError", message: new RegExp(`runs\\[0\\] has unknown column "${column}"$`) }, column);
  }
});

const PAIR = { pair_dim: "bugs", pair_k: 2, pair_accepted: true };
const AGENT = { agent_id: "a1", role: "auditor", dim: "architecture", k: 1, attempt: 1, accepted: true, status: "captured" };
/** The validated rows of a batch whose one agent is AGENT with `extra`. */
const withAgent = (extra = {}) => validateBatch({ runs: [{ e: E, run_id: "2026-12-01-1", scope: "." }], agents: [{ ...AGENT, ...extra }] }).rows;

test("the pair columns are optional: null and absent give the same row and the same digest, and a set pair moves the digest", () => {
  const plain = withAgent();
  const nulls = withAgent({ pair_dim: null, pair_k: null, pair_accepted: null });
  assert.deepEqual(nulls, plain);
  assert.equal(Object.keys(plain.agents[0]).some((key) => key.startsWith("pair_")), false);
  assert.equal(sha("run", nulls), sha("run", plain));
  // A row that never went through validateBatch, with the nulls spelled out, hashes the same too.
  assert.equal(sha("run", { ...plain, agents: [{ ...plain.agents[0], pair_dim: null, pair_k: null, pair_accepted: null }] }), sha("run", plain));

  const paired = withAgent(PAIR);
  assert.deepEqual(Object.entries(paired.agents[0]).slice(-3), Object.entries(PAIR));
  assert.deepEqual(Object.entries(withAgent({ ...PAIR, pair_k: null }).agents[0]).slice(-3), Object.entries({ ...PAIR, pair_k: null }));
  assert.notEqual(sha("run", paired), sha("run", plain));
  assert.notEqual(sha("run", withAgent({ ...PAIR, pair_accepted: false })), sha("run", paired));
});

test("a pair that contradicts itself is refused, naming the column", () => {
  const refused = (extra, column) => assert.throws(() => withAgent(extra), (err) => err instanceof BatchError && err.message.includes(`agents[0].${column} `), column);
  refused({ pair_k: 2 }, "pair_k");
  refused({ pair_accepted: false }, "pair_accepted");
  refused({ pair_dim: "bugs", pair_k: 2 }, "pair_accepted");
  refused({ ...PAIR, pair_dim: "architecture" }, "pair_dim");
  refused({ ...PAIR, role: "skeptic" }, "pair_dim");
  refused({ ...PAIR, accepted: false }, "pair_accepted");
  refused({ ...PAIR, accepted: null }, "pair_accepted");
  refused({ ...PAIR, pair_k: 0 }, "pair_k");
  withAgent({ ...PAIR, accepted: false, pair_accepted: false });
});

/** One legal row per table the kind cases below spoil. */
const ROWS = {
  runs: { e: E, run_id: "2026-12-01-1", scope: "." },
  files: { file_id: 1, path: "src/a.js" },
  dimensions: { phase: "actual", dim: "bugs" },
  decisions: { phase: "actual", dim: "bugs", file_id: 1 },
  agents: AGENT,
};
const HEX = "0123456789abcdef".repeat(4);
for (const { kind, table, column, bad, good } of [
  { kind: "hex64", table: "runs", column: "input_digest", bad: [HEX.toUpperCase(), HEX.slice(1), `${HEX}0`, `g${HEX.slice(1)}`, 7], good: [HEX] },
  { kind: "bool", table: "runs", column: "dirty", bad: ["true", 0, 1], good: [true, false] },
  { kind: "ordinal", table: "files", column: "file_id", bad: [0, -1, 1.5, "1", MAX_ORDINAL + 1], good: [1, MAX_ORDINAL] },
  { kind: "count", table: "files", column: "lines", bad: [-1, 1.5, "10", MAX_ORDINAL + 1], good: [0, MAX_ORDINAL] },
  { kind: "tokens", table: "agents", column: "input_tokens", bad: [-1, 1.5, "10", Number.MAX_SAFE_INTEGER + 1], good: [0, MAX_ORDINAL + 1, Number.MAX_SAFE_INTEGER] },
  { kind: "phase", table: "dimensions", column: "phase", bad: ["past", "Actual", 1], good: ["actual", "next"] },
  { kind: "fraction", table: "dimensions", column: "sample_fraction", bad: [-0.1, 1.1, NaN, "0.5"], good: [0, 0.5, 1] },
  { kind: "disposition", table: "decisions", column: "expected_disposition", bad: ["skipped", "Read", true], good: ["read", "listed", "retained", "absent"] },
]) {
  test(`a value that is not a valid ${kind} is refused, naming its column; the nearest legal ones pass`, () => {
    const check = (value) => validateBatch({ runs: [ROWS.runs], [table]: [{ ...ROWS[table], [column]: value }] }).rows[table][0][column];
    const message = new RegExp(`${table}\\[0\\]\\.${column} is not a valid ${kind}$`);
    for (const value of bad) assert.throws(() => check(value), { name: "BatchError", message }, String(value));
    for (const value of good) assert.equal(check(value), value);
  });
}

test("the downgrade guard stays at 2", () => {
  assert.match(GUARD_STATEMENTS[1], /SELECT 2 WHERE NOT EXISTS/);
});

test("every table, reference and index of migration 1 names evidence or the public guard, and no statement creates a schema", () => {
  const named = MIGRATIONS[0].flatMap((s) => [...s.matchAll(/(?:CREATE TABLE(?: IF NOT EXISTS)?|REFERENCES|\bON)\s+([\w.]+)/g)].map((m) => m[1]));
  for (const name of named) assert.ok(name.startsWith("evidence.") || name === "public.schema_version", name);
  for (const t of TABLES) assert.ok(named.includes(`evidence.${t.name}`), t.name);
  assert.ok(named.includes("evidence.schema_version") && named.includes("public.schema_version"));
  for (const s of MIGRATIONS[0]) assert.doesNotMatch(s, /CREATE\s+SCHEMA/i);
});

test("evidence-schema.mjs imports nothing", () => {
  assert.doesNotMatch(fs.readFileSync(new URL("../evidence-schema.mjs", import.meta.url), "utf8"), /^\s*(?:import\b|export\b[^;]*?\bfrom\b)/m);
});
