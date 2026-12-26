// The one writer for files under an audited repo's audits/ folder, and the report-name pick, both refusing to follow a symlink (backlog #120): the
// audited checkout is untrusted and git stores symlinks, so a committed link must never aim a write outside the repo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { nextReportName, writeAuditsFile } from "../audits-write.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORT_PATH_CLI = path.join(__dirname, "..", "report-path.mjs");

/** A fresh repo dir and, beside it (outside the repo), `outside.txt` holding `keep`. */
function scratch() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audits-write-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "keep\n");
  return { root, repo, audits: path.join(repo, "audits"), outside };
}

test("writeAuditsFile: a symlinked audits dir is refused naming audits, and nothing is written in the dir it points at", () => {
  const { root, repo, audits } = scratch();
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, audits);
  assert.throws(() => writeAuditsFile(path.join(audits, "2026-12-05-audit.json"), "{}\n"), /^Error: audits is a symlink — refusing to write through it$/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.ok(fs.lstatSync(path.join(repo, "audits")).isSymbolicLink());
});

test("writeAuditsFile: a live symlink at the target is refused naming it, and the file it points at keeps its bytes", () => {
  const { audits, outside } = scratch();
  fs.mkdirSync(audits);
  const file = path.join(audits, "2026-12-05-audit.json");
  fs.symlinkSync(outside, file);
  assert.throws(() => writeAuditsFile(file, "{}\n"), /^Error: audits\/2026-12-05-audit\.json is a symlink — refusing to write through it$/);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
  assert.deepEqual(fs.readdirSync(audits), ["2026-12-05-audit.json"]);
});

test("writeAuditsFile: a dangling symlink at the target is refused, and nothing is created where it points", () => {
  const { root, audits } = scratch();
  fs.mkdirSync(audits);
  const target = path.join(root, "never.txt");
  const file = path.join(audits, "2026-12-05-audit.md");
  fs.symlinkSync(target, file);
  assert.throws(() => writeAuditsFile(file, "# r\n"), /audits\/2026-12-05-audit\.md is a symlink/);
  assert.equal(fs.existsSync(target), false);
});

test("writeAuditsFile: an existing regular file is replaced, and no temp file is left in the folder", () => {
  const { audits } = scratch();
  fs.mkdirSync(audits);
  const file = path.join(audits, "2026-12-05-audit.json");
  fs.writeFileSync(file, "old\n");
  writeAuditsFile(file, "new\n");
  assert.equal(fs.readFileSync(file, "utf8"), "new\n");
  assert.deepEqual(fs.readdirSync(audits), ["2026-12-05-audit.json"]);
});

test("writeAuditsFile: a missing audits dir is created and the file written", () => {
  const { audits } = scratch();
  const file = path.join(audits, "coverage.json");
  writeAuditsFile(file, "{}\n");
  assert.equal(fs.readFileSync(file, "utf8"), "{}\n");
  assert.deepEqual(fs.readdirSync(audits), ["coverage.json"]);
});

test("writeAuditsFile: a label names what is refused (the ledger keeps its own wording)", () => {
  const { audits, outside } = scratch();
  fs.mkdirSync(audits);
  fs.symlinkSync(outside, path.join(audits, "coverage.json"));
  assert.throws(() => writeAuditsFile(path.join(audits, "coverage.json"), "{}\n", { label: "the ledger" }),
    /^Error: audits\/coverage\.json is a symlink — refusing to write the ledger through it$/);
});

test("nextReportName: an empty or missing folder → <date>-audit.md", () => {
  const { audits } = scratch();
  assert.equal(nextReportName(audits, "2026-12-05"), "2026-12-05-audit.md");
  fs.mkdirSync(audits);
  assert.equal(nextReportName(audits, "2026-12-05"), "2026-12-05-audit.md");
});

test("nextReportName: a .json alone (regular file) takes the number", () => {
  const { audits } = scratch();
  fs.mkdirSync(audits);
  fs.writeFileSync(path.join(audits, "2026-12-05-audit.json"), "{}");
  assert.equal(nextReportName(audits, "2026-12-05"), "2026-12-05-audit-2.md");
});

test("nextReportName: a dangling symlink at the .json or the .md counts as taken", () => {
  for (const name of ["2026-12-05-audit.json", "2026-12-05-audit.md"]) {
    const { root, audits } = scratch();
    fs.mkdirSync(audits);
    fs.symlinkSync(path.join(root, "never.txt"), path.join(audits, name));
    assert.equal(nextReportName(audits, "2026-12-05"), "2026-12-05-audit-2.md", name);
  }
});

test("nextReportName: a number the legacy <date>-N-audit spelling holds is skipped", () => {
  const { audits } = scratch();
  fs.mkdirSync(audits);
  fs.writeFileSync(path.join(audits, "2026-12-05-audit.md"), "# 1\n");
  fs.writeFileSync(path.join(audits, "2026-12-05-2-audit.md"), "# 2\n");
  assert.equal(nextReportName(audits, "2026-12-05"), "2026-12-05-audit-3.md");
});

const reportPath = (...args) => spawnSync(process.execPath, [REPORT_PATH_CLI, ...args], { encoding: "utf8" });

test("report-path CLI: a .json symlink with no .md beside it is skipped; prints the absolute next .md path", () => {
  const { repo, audits, outside } = scratch();
  fs.mkdirSync(audits);
  fs.symlinkSync(outside, path.join(audits, "2026-12-05-audit.json"));
  const r = reportPath(repo, "--date", "2026-12-05");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${path.join(audits, "2026-12-05-audit-2.md")}\n`);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
});

test("report-path CLI: the date defaults to today's local date", () => {
  const { repo, audits } = scratch();
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const r = reportPath(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${path.join(audits, `${today}-audit.md`)}\n`);
});

test("report-path CLI: a symlinked audits dir exits 1 naming it", () => {
  const { root, repo, audits } = scratch();
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(root, "elsewhere"), audits);
  const r = reportPath(repo, "--date", "2026-12-05");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^report-path: audits is a symlink/);
  assert.equal(r.stdout, "");
});

test("report-path CLI: no repo, a malformed --date or an unknown flag → exit 2 with usage", () => {
  const { repo } = scratch();
  for (const args of [[], [repo, "--date", "2026-12"], [repo, "--nope"], [repo, repo]]) {
    const r = reportPath(...args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /^usage: report-path\.mjs <repo> \[--date YYYY-MM-DD\]$/m);
  }
});
