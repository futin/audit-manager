import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./tmp-cleanup.mjs";
import { contentVersions, isValid, makeRunId, readLedger, serializeLedger, templateHash } from "../ledger.mjs";

const tmpFile = (text) => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-ledger-")), "coverage.json");
  fs.writeFileSync(f, text);
  return f;
};

test("isValid: tier order, template and version", () => {
  const entry = (tier) => ({ v: "v1", tpl: "t1", tier, date: "2026-11-01", run: "r", kind: "read" });
  assert.equal(isValid(entry("deep"), { v: "v1", tpl: "t1", tier: "quick" }), true);
  assert.equal(isValid(entry("quick"), { v: "v1", tpl: "t1", tier: "deep" }), false);
  assert.equal(isValid(entry("deep"), { v: "v1", tpl: "t2", tier: "deep" }), false);
  assert.equal(isValid(entry("deep"), { v: "v2", tpl: "t1", tier: "deep" }), false);
  assert.equal(isValid(entry("deep"), { v: "v1", tpl: "t1", tier: "deep" }), true);
  assert.equal(isValid(undefined, { v: "v1", tpl: "t1", tier: "deep" }), false);
});

test("readLedger: each unusable cause, missing, and a good ledger", () => {
  assert.deepEqual(readLedger(tmpFile('{\n<<<<<<< ours\n"a": 1\n=======\n>>>>>>> theirs\n}\n'), { scope: "." }), { unusable: "merge-conflict markers" });
  assert.deepEqual(readLedger(tmpFile('{"schema":2}'), { scope: "." }), { unusable: "unknown schema version 2" });
  const good = { schema: 1, scope: ".", lastFull: null, runs: {}, entries: {} };
  assert.deepEqual(readLedger(tmpFile(JSON.stringify(good)), { scope: "packages/api" }), { unusable: "scope differs" });
  assert.deepEqual(readLedger(tmpFile("not json {"), { scope: "." }), { unusable: "invalid JSON" });
  for (const body of ["null", "[]", "42", '"coverage"', "true"]) {
    assert.deepEqual(readLedger(tmpFile(body), { scope: "." }), { unusable: "invalid JSON" }, body);
  }
  assert.deepEqual(readLedger(path.join(os.tmpdir(), "audit-ledger-absent", "coverage.json"), { scope: "." }), { missing: true });
  assert.deepEqual(readLedger(tmpFile(JSON.stringify(good)), { scope: "." }), { ledger: good });
});

test("readLedger: a bare <<<<<<< marker line is a conflict; any read error other than ENOENT throws", () => {
  assert.deepEqual(readLedger(tmpFile('{\n<<<<<<<\n"a": 1\n=======\n>>>>>>>\n}\n'), { scope: "." }), { unusable: "merge-conflict markers" });
  const dirAsFile = path.dirname(tmpFile("{}"));
  assert.throws(() => readLedger(dirAsFile, { scope: "." }), (err) => err.code === "EISDIR");
});

test("serializeLedger: sorted keys, round-trips, one entries path per line", () => {
  const e = (run) => ({ v: "x", tier: "deep", date: "2026-11-01", run, tpl: "t", kind: "read" });
  const a = {
    schema: 1, scope: ".", lastFull: "2026-11-01",
    runs: { r2: { date: "2026-11-02", commit: "c2", dirty: false }, r1: { commit: "c1", date: "2026-11-01", dirty: true } },
    entries: { "z.ts": { security: e("r2"), bugs: e("r1") }, "a.ts": { bugs: e("r1") } },
  };
  const b = {
    entries: { "a.ts": { bugs: e("r1") }, "z.ts": { bugs: e("r1"), security: e("r2") } },
    runs: { r1: { dirty: true, date: "2026-11-01", commit: "c1" }, r2: { commit: "c2", dirty: false, date: "2026-11-02" } },
    lastFull: "2026-11-01", scope: ".", schema: 1,
  };
  const text = serializeLedger(a);
  assert.equal(text, serializeLedger(b));
  assert.deepEqual(JSON.parse(text), a);
  assert.ok(text.endsWith("\n"));
  const lines = text.split("\n");
  assert.equal(lines.filter((l) => l.trimStart().startsWith('"a.ts"')).length, 1);
  assert.equal(lines.filter((l) => l.trimStart().startsWith('"z.ts"')).length, 1);
  assert.ok(lines.find((l) => l.trimStart().startsWith('"z.ts"')).includes('"security"'));
  assert.ok(text.indexOf('"a.ts"') < text.indexOf('"z.ts"'));
});

test("makeRunId: UTC stamp plus 7-char sha, or -nogit", () => {
  assert.equal(makeRunId(new Date("2026-11-30T09:05:03Z"), "abc1234def"), "20261130T090503-abc1234");
  assert.equal(makeRunId(new Date("2026-11-30T09:05:03Z"), null), "20261130T090503-nogit");
});

test("templateHash: own section and severity rubric only", () => {
  const md = (sev, db, sec) => `# T\n\n## Severity rubric\n${sev}\n\n## db\n${db}\n\n## security\n${sec}\n`;
  const base = templateHash(md("s", "d", "x"), "security");
  assert.notEqual(templateHash(md("s", "d", "y"), "security"), base);
  assert.notEqual(templateHash(md("s2", "d", "x"), "security"), base);
  assert.equal(templateHash(md("s", "d2", "x"), "security"), base);
  assert.match(base, /^[0-9a-f]{64}$/);
});

test("contentVersions: git blob sha of the working tree; sha1 of bytes outside git", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cv-"));
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  fs.mkdirSync(path.join(dir, "ü dir"));
  fs.writeFileSync(path.join(dir, "ü dir", "b c.txt"), "x");
  const viaGit = contentVersions(dir, ["a.txt", "ü dir/b c.txt"], { git: true });
  // `printf 'hello\n' | git hash-object --stdin` = ce013625030ba8dba906f756967f9e9ca394464a
  assert.equal(viaGit.get("a.txt"), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(viaGit.get("ü dir/b c.txt").length, 40);
  const plain = contentVersions(dir, ["a.txt", "missing.txt"], { git: false });
  assert.equal(plain.get("a.txt"), "f572d396fae9206628714fb2ce00f72e94f2258f");
  assert.equal(plain.has("missing.txt"), false);
});
