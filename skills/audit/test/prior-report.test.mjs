import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./tmp-cleanup.mjs";

const CLI = path.join(import.meta.dirname, "..", "prior-report.mjs");
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

/** A folder holding `files` (path → text, or a record to stringify). */
function repoWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-prior-"));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
/** A report and its record: `stem` is the path without its extension. */
const pair = (stem, runId) => ({ [`${stem}.md`]: "# r\n", [`${stem}.json`]: { runId } });
/** What the CLI prints for `candidates`, which must exit 0 with one line. */
function pick(dir, ...candidates) {
  const r = cli("--repo", dir, ...candidates);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^[^\n]+\n$/);
  return JSON.parse(r.stdout);
}

test("the record with the highest run id wins over a higher number, in any argument order", () => {
  const dir = repoWith({ ...pair("audits/2026-12-09-audit", "20261209T150000Z-a"), ...pair("audits/2026-12-09-audit-2", "20261209T080000Z-a") });
  const want = { report: "audits/2026-12-09-audit.md", record: "audits/2026-12-09-audit.json" };
  assert.deepEqual(pick(dir, "audits/2026-12-09-audit.md", "audits/2026-12-09-audit-2.md"), want);
  assert.deepEqual(pick(dir, "audits/2026-12-09-audit-2.md", "audits/2026-12-09-audit.md"), want);
});

test("candidates of different audits/ folders are compared by run id; an absolute path is printed as given", () => {
  const dir = repoWith({ ...pair("audits/2026-12-09-audit", "20261209T080000Z-a"), ...pair("apps/web/audits/2026-12-08-audit", "20261209T090000Z-a") });
  assert.deepEqual(pick(dir, "audits/2026-12-09-audit.md", "apps/web/audits/2026-12-08-audit.md"), {
    report: "apps/web/audits/2026-12-08-audit.md", record: "apps/web/audits/2026-12-08-audit.json",
  });
  const abs = path.join(dir, "audits", "2026-12-09-audit.md");
  assert.deepEqual(pick(dir, abs), { report: abs, record: abs.replace(/\.md$/, ".json") });
});

test("a record beats a later markdown-only report; among markdown-only ones the higher date, then the higher number", () => {
  const dir = repoWith({
    ...pair("audits/2026-12-09-audit", "20261209T080000Z-a"), "audits/2026-12-20-audit.md": "# r\n",
    "old/2026-12-01-audit-2.md": "# r\n", "old/2026-12-01-audit-10.md": "# r\n", "old/2026-11-30-audit-11.md": "# r\n",
  });
  assert.equal(pick(dir, "audits/2026-12-20-audit.md", "audits/2026-12-09-audit.md").record, "audits/2026-12-09-audit.json");
  assert.deepEqual(pick(dir, "old/2026-12-01-audit-2.md", "old/2026-12-01-audit-10.md", "old/2026-11-30-audit-11.md"), {
    report: "old/2026-12-01-audit-10.md", record: null,
  });
});

test("no candidate, or only a missing file or a name that is no report: both null, exit 0", () => {
  const dir = repoWith({ "audits/notes-audit-x.md": "# n\n", "audits/2026-12-09-audit.json": { runId: "20261209T080000Z-a" } });
  assert.deepEqual(pick(dir), { report: null, record: null });
  assert.deepEqual(pick(dir, "audits/2026-12-09-audit.md", "audits/notes-audit-x.md", "audits/2026-12-09-audit.json"), { report: null, record: null });
});

test("a record that cannot be read exits 1 naming it, even beside a good one: an older prior is never picked in its place", () => {
  for (const [label, bad] of [["broken", "{ broken"], ["an array", "[]"], ["null", "null"], ["no runId", "{}"], ["an empty runId", '{"runId":""}']]) {
    const dir = repoWith({ ...pair("audits/2026-12-08-audit", "20261208T080000Z-a"), "audits/2026-12-09-audit.md": "# r\n", "audits/2026-12-09-audit.json": bad });
    const r = cli("--repo", dir, "audits/2026-12-08-audit.md", "audits/2026-12-09-audit.md");
    assert.equal(r.status, 1, label);
    assert.match(r.stderr, /^[^\n]*audits\/2026-12-09-audit\.json[^\n]*\n$/, label);
    assert.equal(r.stdout, "", label);
  }
});

test("a record that is a symlink, dangling or not, exits 1", () => {
  const dir = repoWith({ ...pair("audits/2026-12-08-audit", "20261208T080000Z-a"), "audits/2026-12-09-audit.md": "# r\n", "audits/2026-12-10-audit.md": "# r\n" });
  fs.symlinkSync("2026-12-08-audit.json", path.join(dir, "audits", "2026-12-09-audit.json"));
  fs.symlinkSync("nowhere.json", path.join(dir, "audits", "2026-12-10-audit.json"));
  for (const day of ["09", "10"]) {
    const r = cli("--repo", dir, `audits/2026-12-${day}-audit.md`);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`2026-12-${day}-audit\\.json is not a regular file`));
  }
});

test("no --repo, or an unknown flag, exits 2 with the usage line", () => {
  for (const args of [[], ["audits/2026-12-09-audit.md"], ["--repo", ".", "--nope"]]) {
    const r = cli(...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /^usage: prior-report\.mjs /);
  }
});
