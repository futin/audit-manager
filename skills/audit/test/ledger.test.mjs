import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { DIMENSIONS } from "../dimensions.mjs";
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

/** Git's blob id of the two bytes `x\n`. */
const X_BLOB = "587be6b4c3f93f93c489c0111bba5596147a26cb";

/** The git versions of `files` ({ rel: content }), written into a fresh git repo. */
function gitVersions(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-ledger-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return Object.fromEntries(contentVersions(dir, Object.keys(files), { git: true }));
}

test("contentVersions: a newline in a file name is one path, and the next file keeps its own version", () => {
  const files = { "docs/a\nb.md": "x\n", "src/a.ts": "1\n" };
  assert.deepEqual(gitVersions(files), { "docs/a\nb.md": X_BLOB, "src/a.ts": "d00491fd7e5bb6fa28c517a0bb32b8b506539d4d" });
});

test("contentVersions: a quote, a backslash, a tab and a non-ASCII letter in a name reach git unchanged", () => {
  const names = ['docs/q"b.md', "docs/c\\d.md", "docs/e\tf.md", "docs/ü.md"];
  assert.deepEqual(gitVersions(Object.fromEntries(names.map((n) => [n, "x\n"]))), Object.fromEntries(names.map((n) => [n, X_BLOB])));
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

// A changed hash would stop every ledger entry of every audited repo from counting, so the value itself is pinned.
test("templateHash: the hash of an LF template is pinned, and a CRLF copy gives the same one", () => {
  const lf = "## Severity rubric\n\nr\n\n## bugs\n\nb\n\n## docs\nd\n";
  const pinned = "5e3b57101d38cb77016bcf0ca707b81120c69f7f27afb446026fdd7f5da0cfbb";
  assert.equal(templateHash(lf, "bugs"), pinned);
  assert.equal(templateHash(lf.replaceAll("\n", "\r\n"), "bugs"), pinned);
});

test("templateHash: a CRLF checkout of dimensions.md hashes as the LF one, for every dimension", () => {
  const file = fileURLToPath(new URL("../references/dimensions.md", import.meta.url));
  const lf = fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  for (const dim of DIMENSIONS) assert.equal(templateHash(lf.replaceAll("\n", "\r\n"), dim), templateHash(lf, dim), dim);
});

test("contentVersions: an unreadable file gets no version and the others keep theirs, in git and outside it", { skip: process.getuid?.() === 0 }, () => {
  for (const git of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cv-"));
    if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const name of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(dir, name), "x\n");
    fs.chmodSync(path.join(dir, "a.ts"), 0o000);
    assert.deepEqual([...contentVersions(dir, ["a.ts", "b.ts"], { git }).keys()], ["b.ts"], `git: ${git}`);
  }
});
