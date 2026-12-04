import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";

import { readCiFix, readRound, validateCiFix, validateRound } from "../round.mjs";

const CLI = path.join(import.meta.dirname, "..", "round.mjs");

const valid = () => ({
  schema: 1,
  round: 1,
  run: "2026-12-04-audit-4.json",
  reused: false,
  stop: null,
  findings: [{ id: "F-1", severity: "Minor", outcome: "addressed", note: "done" }],
  choices: ["took the doc rewording"],
  checks: { command: "pnpm test", result: "pass", tail: "" },
  prs: { audit: { title: "t", body: "b" }, fix: { title: "t", body: "b" } },
});

test("a full valid round has no errors; an audit-only round (null checks, null prs) too", () => {
  assert.deepEqual(validateRound(valid()), []);
  const r = valid();
  r.findings = [];
  r.checks = null;
  r.prs = { audit: null, fix: null };
  assert.deepEqual(validateRound(r), []);
});

test("each bad field yields one error naming it", () => {
  const cases = {
    schema: (r) => { r.schema = 2; },
    round: (r) => { r.round = 0; },
    stop: (r) => { r.stop = "budget"; },
    "findings[0].outcome": (r) => { r.findings[0].outcome = "fixed"; },
    "checks.result": (r) => { r.checks.result = "ok"; },
    prs: (r) => { delete r.prs; },
  };
  for (const [field, breakIt] of Object.entries(cases)) {
    const r = valid();
    breakIt(r);
    const errors = validateRound(r);
    assert.equal(errors.length, 1, `${field}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].includes(field.split("[")[0]), `${field}: ${errors[0]}`);
  }
  assert.deepEqual(validateRound(null), ["round.json is not an object"]);
});

test("a Critical needs stop needs-human", () => {
  const r = valid();
  r.findings = [{ id: "F-1", severity: "Critical", outcome: "skipped", note: "needs a person" }];
  assert.equal(validateRound(r).length, 1);
  r.stop = "needs-human";
  assert.deepEqual(validateRound(r), []);
});

test("a Critical is never fixed: any outcome but skipped is an error, even with stop needs-human", () => {
  for (const outcome of ["addressed", "disputed"]) {
    const r = valid();
    r.findings = [
      { id: "F-1", severity: "Critical", outcome, note: "fixed it anyway" },
      { id: "F-2", severity: "Minor", outcome: "addressed", note: "n" },
    ];
    r.stop = "needs-human";
    const errors = validateRound(r);
    assert.equal(errors.length, 1, `${outcome}: ${JSON.stringify(errors)}`);
    assert.match(errors[0], /Critical/);
    assert.match(errors[0], /skipped/);
  }
});

test("all-disputed/skipped findings need needs-human", () => {
  const r = valid();
  r.findings = [
    { id: "F-1", severity: "Minor", outcome: "disputed", note: "n" },
    { id: "F-2", severity: "Minor", outcome: "skipped", note: "n" },
  ];
  assert.equal(validateRound(r).length, 1);
  r.stop = "needs-human";
  assert.deepEqual(validateRound(r), []);
});

test("reached with an addressed finding is an error", () => {
  const r = valid();
  r.stop = "reached";
  assert.equal(validateRound(r).length, 1);
  r.findings = [];
  assert.deepEqual(validateRound(r), []);
});

test("readRound: valid file, bad JSON, invalid content, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "round-"));
  const f = path.join(dir, "round-1.json");
  fs.writeFileSync(f, JSON.stringify(valid()));
  assert.deepEqual(readRound(f), { round: valid() });
  fs.writeFileSync(f, '{"schema": 1, "rou');
  const bad = readRound(f);
  assert.ok(typeof bad.error === "string" && !bad.error.includes("\n"));
  fs.writeFileSync(f, JSON.stringify({ ...valid(), schema: 2 }));
  assert.match(readRound(f).error, /schema/);
  assert.ok(readRound(path.join(dir, "nope.json")).error);
});

const validCiFix = () => ({
  schema: 1,
  round: 2,
  checks: { command: "pnpm test", result: "pass", tail: "" },
  note: "the lint step flagged an unused import in server/app.ts; removed it",
});

test("validateCiFix: a valid ci-fix report has no errors", () => {
  assert.deepEqual(validateCiFix(validCiFix()), []);
});

test("validateCiFix: missing checks, schema 2 and checks.result ok each yield one error naming the field", () => {
  const cases = {
    checks: (r) => { delete r.checks; },
    schema: (r) => { r.schema = 2; },
    "checks.result": (r) => { r.checks.result = "ok"; },
  };
  for (const [field, breakIt] of Object.entries(cases)) {
    const r = validCiFix();
    breakIt(r);
    const errors = validateCiFix(r);
    assert.equal(errors.length, 1, `${field}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].includes(field), `${field}: ${errors[0]}`);
  }
  assert.deepEqual(validateCiFix([]), ["ci-fix report is not an object"]);
});

test("readCiFix: valid file, invalid content, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cifix-"));
  const f = path.join(dir, "ci-fix-r2.json");
  fs.writeFileSync(f, JSON.stringify(validCiFix()));
  assert.deepEqual(readCiFix(f), { ciFix: validCiFix() });
  fs.writeFileSync(f, JSON.stringify({ ...validCiFix(), checks: null }));
  assert.match(readCiFix(f).error, /checks/);
  assert.ok(readCiFix(path.join(dir, "nope.json")).error);
});

test("CLI: prints ok for a valid file, the first error and exit 1 for an invalid one, usage and exit 2 for bad flags", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "round-cli-"));
  const round = path.join(dir, "round-1.json");
  const ciFix = path.join(dir, "ci-fix-r1.json");
  fs.writeFileSync(round, JSON.stringify(valid()));
  fs.writeFileSync(ciFix, JSON.stringify(validCiFix()));
  assert.equal(execFileSync("node", [CLI, "--round", round], { encoding: "utf8" }).trim(), "ok");
  assert.equal(execFileSync("node", [CLI, "--ci-fix", ciFix], { encoding: "utf8" }).trim(), "ok");
  const wrong = spawnSync("node", [CLI, "--ci-fix", round], { encoding: "utf8" });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stdout, /checks|note/);
  assert.equal(spawnSync("node", [CLI, "--round", round, "--ci-fix", ciFix], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync("node", [CLI], { encoding: "utf8" }).status, 2);
});
