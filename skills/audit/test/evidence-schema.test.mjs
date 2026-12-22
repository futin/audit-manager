// evidence-schema.mjs — the versions, the qualified DDL of the migrations, and the package digest, which must not move when the schema version does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { test } from "node:test";

import { BATCH_SHAPE, EVIDENCE_SCHEMA, MIGRATIONS, PACKAGE_SCHEMA, SCHEMA_VERSION, TABLES, digestInput, qualified, validateBatch } from "../evidence-schema.mjs";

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

test("versions: schema 2 with one migration per version, the second empty; package and batch shape stay 1", () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(PACKAGE_SCHEMA, 1);
  assert.equal(BATCH_SHAPE, 1);
  assert.equal(MIGRATIONS.length, SCHEMA_VERSION);
  assert.deepEqual(MIGRATIONS[1], []);
  assert.equal(EVIDENCE_SCHEMA, "evidence");
  assert.equal(qualified("runs"), "evidence.runs");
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
