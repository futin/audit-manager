import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../../audit/test/tmp-cleanup.mjs";
import { listRunRecords, compareRecords, dimScore } from "../records.mjs";

test("listRunRecords: without run ids, newest first by (date, n) numerically; junk skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "improve-records-"));
  for (const f of ["2026-12-04-audit-4.json", "2026-12-04-audit-10.json", "2026-12-03-audit.json"]) fs.writeFileSync(path.join(dir, f), JSON.stringify({ f }));
  fs.writeFileSync(path.join(dir, "notes.json"), "{}");
  fs.writeFileSync(path.join(dir, "2026-12-02-audit.json"), "{ broken");
  const got = listRunRecords(dir);
  assert.deepEqual(got.map((r) => r.file), ["2026-12-04-audit-10.json", "2026-12-04-audit-4.json", "2026-12-03-audit.json"]);
  assert.deepEqual(got[0].run, { f: "2026-12-04-audit-10.json" });
});

test("listRunRecords: the higher run id is the newest, whatever the numbers; a record without an id is older, a duplicate stays", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "improve-records-"));
  const write = (file, run) => fs.writeFileSync(path.join(dir, file), JSON.stringify(run));
  write("2026-12-09-audit.json", { runId: "20261209T150000Z-aaaa" });
  write("2026-12-09-audit-2.json", { runId: "20261209T080000Z-aaaa" });
  write("2026-12-09-audit-3.json", { runId: "20261209T080000Z-aaaa" });
  write("2026-12-10-audit.json", {});
  const newestFirst = ["2026-12-09-audit.json", "2026-12-09-audit-3.json", "2026-12-09-audit-2.json", "2026-12-10-audit.json"];
  assert.deepEqual(listRunRecords(dir).map((r) => r.file), newestFirst);
});

test("listRunRecords: missing dir is []", () => assert.deepEqual(listRunRecords("/nonexistent/improve-audits"), []));

const f = (id, status, dimensions = ["docs"]) => ({ id, status, dimensions });

test("compareRecords", () => {
  const prev = { findings: [f("F1", "new"), f("F2", "still-open"), f("F3", "still-open"), f("F4", "new"), f("F6", "new"), f("F7", "new", ["bugs"])] };
  const next = {
    findings: [f("F2", "resolved"), f("F3", "still-open"), f("F4", "carried-not-run"), f("F5", "new"), f("F6", "refuted"), f("F7", "still-open", ["bugs"])],
  };
  const r = compareRecords(prev, next, "docs");
  assert.deepEqual(r.resolved.sort(), ["F1", "F2"]);
  assert.deepEqual(r.stillOpen.sort(), ["F3", "F4"]);
  assert.deepEqual(r.new, ["F5"]);
});

test("compareRecords: carried-deferred is graded and still open on either side", () => {
  const prev = { findings: [f("D1", "carried-deferred"), f("D2", "new"), f("D3", "carried-deferred")] };
  const next = { findings: [f("D1", "still-open"), f("D2", "carried-deferred"), f("D4", "carried-deferred")] };
  assert.deepEqual(compareRecords(prev, next, "docs"), { resolved: ["D3"], stillOpen: ["D1", "D2"], new: ["D4"] });
});

test("compareRecords: F6 refuted is in no list", () => {
  const r = compareRecords({ findings: [f("F6", "new")] }, { findings: [f("F6", "refuted")] }, "docs");
  assert.deepEqual(r, { resolved: [], stillOpen: [], new: [] });
});

test("compareRecords: a non-graded finding in prev (carried-not-run, resolved, refuted) is not matched; a non-graded one only in next is not new", () => {
  const prev = { findings: [f("N1", "carried-not-run"), f("N2", "resolved"), f("N3", "refuted")] };
  const next = { findings: [f("N4", "carried-not-run"), f("N5", "resolved"), f("N6", "refuted"), f("N2", "still-open"), f("N3", "new")] };
  assert.deepEqual(compareRecords(prev, next, "docs"), { resolved: [], stillOpen: [], new: ["N2", "N3"] });
});

test("dimScore", () => {
  assert.equal(dimScore({ dimensions: { docs: { score: 72 } } }, "docs"), 72);
  assert.equal(dimScore({ dimensions: {} }, "docs"), null);
  assert.equal(dimScore({ dimensions: { docs: { score: null } } }, "docs"), null);
  assert.equal(dimScore({}, "docs"), null);
});
