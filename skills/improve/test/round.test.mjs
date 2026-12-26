import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";

import "../../audit/test/tmp-cleanup.mjs";
import { readCiFix, readMeasure, readResolve, readRound, validateCiFix, validateMeasure, validateResolve, validateRound } from "../round.mjs";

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

test("each malformed finding, run, reused, choices, checks and prs shape yields exactly one error naming it", () => {
  const cases = {
    "findings[0]": (r) => { r.findings[0] = "F-1"; },
    "findings[0].id": (r) => { delete r.findings[0].id; },
    "findings[0].id (empty)": (r) => { r.findings[0].id = ""; },
    "findings[0].severity": (r) => { r.findings[0].severity = "Major"; },
    run: (r) => { r.run = ""; },
    reused: (r) => { r.reused = "no"; },
    choices: (r) => { r.choices = ["ok", 3]; },
    checks: (r) => { r.checks = "pass"; },
    "prs (audit)": (r) => { r.prs.audit = { title: "t" }; },
    "prs (fix)": (r) => { r.prs.fix = { title: "t", body: 1 }; },
  };
  for (const [field, breakIt] of Object.entries(cases)) {
    const r = valid();
    breakIt(r);
    const errors = validateRound(r);
    assert.equal(errors.length, 1, `${field}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].startsWith(field.split(" ")[0]), `${field}: ${errors[0]}`);
  }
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

test("provisional validates with no addressed finding and is refused with one", () => {
  const r = valid();
  r.stop = "provisional";
  assert.match(validateRound(r).join(" "), /provisional/);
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

const validResolve = () => ({
  schema: 1,
  round: 2,
  checks: { command: "pnpm test", result: "pass", tail: "" },
  note: "kept both sides of the conflict in server/app.ts",
});

test("validateResolve: a valid resolve report has no errors; each bad field yields one error naming it", () => {
  assert.deepEqual(validateResolve(validResolve()), []);
  const cases = {
    schema: (r) => { r.schema = 2; },
    checks: (r) => { delete r.checks; },
    "checks.result": (r) => { r.checks.result = "maybe"; },
    round: (r) => { r.round = 0; },
  };
  for (const [field, breakIt] of Object.entries(cases)) {
    const r = validResolve();
    breakIt(r);
    const errors = validateResolve(r);
    assert.equal(errors.length, 1, `${field}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].includes(field), `${field}: ${errors[0]}`);
  }
  assert.deepEqual(validateResolve([]), ["resolve report is not an object"]);
});

test("readResolve: valid file, invalid content, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-"));
  const f = path.join(dir, "resolve-r2.json");
  fs.writeFileSync(f, JSON.stringify(validResolve()));
  assert.deepEqual(readResolve(f), { resolve: validResolve() });
  fs.writeFileSync(f, JSON.stringify({ ...validResolve(), checks: null }));
  assert.match(readResolve(f).error, /checks/);
  assert.ok(readResolve(path.join(dir, "nope.json")).error);
});

test("CLI --resolve: ok for a valid file, exit 1 for an invalid one, exit 2 with the usage line for two modes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-cli-"));
  const resolve = path.join(dir, "resolve-r1.json");
  const round = path.join(dir, "round-1.json");
  fs.writeFileSync(resolve, JSON.stringify(validResolve()));
  fs.writeFileSync(round, JSON.stringify(valid()));
  assert.equal(execFileSync("node", [CLI, "--resolve", resolve], { encoding: "utf8" }).trim(), "ok");
  assert.equal(spawnSync("node", [CLI, "--resolve", round], { encoding: "utf8" }).status, 1);
  const both = spawnSync("node", [CLI, "--round", round, "--resolve", resolve], { encoding: "utf8" });
  assert.equal(both.status, 2);
  assert.match(both.stderr, /usage: round\.mjs \(--round <round-<n>\.json> \| --ci-fix <ci-fix-r<n>\.json> \| --resolve <resolve-r<n>\.json>\)/);
});

const validMeasure = () => ({
  schema: 1,
  run: "2026-12-04-audit-5.json",
  dims: ["tests", "docs"],
  prs: { audit: { title: "docs: add the 2026-12-04 audit report", body: "b" } },
});

test("validateMeasure: valid with or without the optional run and dims; each bad field yields one error naming it", () => {
  assert.deepEqual(validateMeasure(validMeasure()), []);
  const bare = validMeasure();
  delete bare.run;
  delete bare.dims;
  assert.deepEqual(validateMeasure(bare), []);
  const cases = {
    "dims (empty)": (m) => { m.dims = []; },
    "dims (not strings)": (m) => { m.dims = ["tests", 2]; },
    "run (empty)": (m) => { m.run = ""; },
    "schema (2)": (m) => { m.schema = 2; },
    "prs (audit null)": (m) => { m.prs.audit = null; },
  };
  for (const [field, breakIt] of Object.entries(cases)) {
    const m = validMeasure();
    breakIt(m);
    const errors = validateMeasure(m);
    assert.equal(errors.length, 1, `${field}: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].startsWith(field.split(" ")[0]), `${field}: ${errors[0]}`);
  }
  assert.deepEqual(validateMeasure([]), ["measure.json is not an object"]);
});

test("readMeasure: valid file, each invalid field as a one-line error, bad JSON, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "measure-"));
  const f = path.join(dir, "measure.json");
  fs.writeFileSync(f, JSON.stringify(validMeasure()));
  assert.deepEqual(readMeasure(f), { measure: validMeasure() });
  for (const [over, re] of [[{ dims: [] }, /dims/], [{ dims: [1] }, /dims/], [{ run: "" }, /run/], [{ schema: 2 }, /schema/]]) {
    fs.writeFileSync(f, JSON.stringify({ ...validMeasure(), ...over }));
    const { error } = readMeasure(f);
    assert.match(error, re);
    assert.ok(error.startsWith(f) && !error.includes("\n"));
  }
  fs.writeFileSync(f, "{");
  assert.ok(readMeasure(f).error.startsWith(f));
  assert.ok(readMeasure(path.join(dir, "nope.json")).error);
});
