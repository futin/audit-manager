#!/usr/bin/env node
// Smoke of the built coverage worker, which Jest cannot reach (ts-jest has no compiled file and aggregates in process). Run by hand after a build:
//
//   pnpm run build:server && node test/coverage-worker-smoke.mjs
//
// Boots the compiled app over PGlite and a temporary AM_HOME holding one staged run of a throwaway Git repo, then asks every coverage route twice: as
// built, through the worker pool, and with the in-process aggregator in its place. The two must answer the same. Exit 0 passes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { projectKey, stagePackage } from "../skills/audit/evidence-package.mjs";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const dist = (file) => require(path.join(path.dirname(fileURLToPath(import.meta.url)), "../dist/server/src", file));
const { Test } = require("@nestjs/testing");
const { PGlite } = require("@electric-sql/pglite");
const { APP_OPTIONS, configureApp } = dist("app.setup.js");
const { AppModule } = dist("app.module.js");
const { DB_DEPS } = dist("db/db.service.js");
const { pgliteSql } = dist("db/sql.js");
const { AGGREGATOR, inProcess } = dist("coverage/aggregator.js");
const { PooledAggregator } = dist("coverage/pool.js");
const { IngestService } = dist("coverage/ingest.js");
const { rowId } = dist("registry/row-id.js");

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-worker-smoke-")));
const home = path.join(tmp, "home");
const repo = path.join(tmp, "repo");
const E = "00000000-0000-4000-8000-000000000001";
const RUN = "20261201T090000-abc1234";
const SOURCE = "const answer = 42;\n".repeat(10);

const git = (...args) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

function seed() {
  fs.mkdirSync(path.join(repo, "audits"), { recursive: true });
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(repo, "a.js"), SOURCE);
  git("init", "-q");
  git("add", "a.js");
  git("commit", "-qm", "seed");
  const commit = git("rev-parse", "HEAD");
  const run = { schema: 1, runId: RUN, tier: "deep", scope: ".", commit, evidenceId: E, dimensions: {}, findings: [] };
  fs.writeFileSync(path.join(repo, "audits/2026-12-01-audit.json"), JSON.stringify({ ...require("../skills/audit/test/fixture-report/run.json"), ...run }));
  const at = { phase: "actual", dim: "bugs" };
  const facts = {
    runs: [{ e: E, run_id: RUN, scope: ".", commit_sha: commit, preview_status: "unavailable", parent_session: "parent" }],
    files: [{
      file_id: 1, path: "a.js", lines: 10, version: "v1", byte_sha256: createHash("sha256").update(SOURCE).digest("hex"), inventory_state: "scoped",
      version_state: "confirmed",
    }],
    dimensions: [{ ...at, mode: "full" }],
    decisions: [{ ...at, file_id: 1, bucket: "unread", budget_units: 10 }],
    shards: [{ ...at, k: 1, dispatch_bytes: 100 }],
    assignments: [{ ...at, k: 1, file_id: 1, position: 1 }],
    agents: [{
      agent_id: "a1", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true, status: "captured", input_tokens: 3_000_000_000, cache_read: 1,
      cache_creation: 2, output_tokens: 3,
    }],
    events: [{ agent_id: "a1", tool_id: "t1", ordinal: 1, tool_kind: "Read", outcome: "ok", timestamp: "2026-12-01T09:31:00.000Z" }],
    event_files: [{ agent_id: "a1", tool_id: "t1", file_id: 1, kind: "read" }],
    spans: [{ agent_id: "a1", tool_id: "t1", fragment: 1, file_id: 1, lo: 1, hi: 6, confidence: "observed" }],
    issues: [],
  };
  stagePackage(home, { kind: "run", name: `run-${E}`, projectKey: projectKey(repo, "."), scope: ".", facts });
  const stamp = "2026-12-01T00:00:00.000Z";
  const entry = { path: repo, scope: ".", name: "repo", registeredAt: stamp, updatedAt: stamp };
  fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ schema: 1, repos: [entry] }));
}

/** Every coverage route's answer from a fresh app over `db`: as built, through the worker pool, or with `aggregator` in its place. */
async function answers(db, aggregator) {
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DB_DEPS)
    .useValue({ env: { AM_PG_URL: "postgres://unused" }, makeSql: () => pgliteSql(db) });
  if (aggregator) builder = builder.overrideProvider(AGGREGATOR).useValue(aggregator);
  const app = (await builder.compile()).createNestApplication(APP_OPTIONS);
  try {
    configureApp(app);
    await app.listen(0, "127.0.0.1");
    if (!aggregator) assert.ok(app.get(AGGREGATOR) instanceof PooledAggregator, "the built app must aggregate in the worker pool");
    // Twice: the first call may join a scan that started before the package was there.
    await app.get(IngestService).tick();
    await app.get(IngestService).tick();
    const base = `http://127.0.0.1:${app.getHttpServer().address().port}/api/rows/${rowId(repo)}/coverage/${RUN}`;
    const out = {};
    for (const suffix of ["", "/files", `/file?file=${E}:1`, "/next", `/file/source?file=${E}:1`]) {
      const res = await fetch(base + suffix);
      const text = await res.text();
      assert.equal(res.status, 200, `${suffix}: ${text}`);
      out[suffix] = text;
    }
    return out;
  } finally {
    await app.close();
  }
}

delete process.env.AM_PG_URL;
process.env.AM_HOME = home;
const db = new PGlite();
try {
  seed();
  const built = await answers(db);
  assert.equal(built[`/file/source?file=${E}:1`], SOURCE);
  assert.equal(JSON.parse(built["/files"]).total, 1);
  assert.deepEqual(built, await answers(db, inProcess));
  console.log(`worker smoke passed: ${Object.keys(built).length} coverage routes answer the same from the built pool and in process`);
  for (const [suffix, text] of Object.entries(built)) {
    console.log(`  ${suffix || "(summary)"}: ${text.length} bytes, ${text.slice(0, 70).replaceAll("\n", " ")}`);
  }
} finally {
  await db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
