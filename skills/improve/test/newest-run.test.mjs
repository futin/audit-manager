// The guard for "which run is the newest" (docs/subsystems/run-json.md): after a merge of two machines' audits, every reader must name the same record and
// every prior link must still open the run it named. It lives here because nothing under skills/audit/, tests included, may import from skills/improve/.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../../audit/test/tmp-cleanup.mjs";
import { renderReport } from "../../audit/render-report.mjs";
import { siblingRecords } from "../../audit/runjson.mjs";
import { distinctRecords } from "../../audit/state.mjs";
import { decide } from "../decide.mjs";
import { listRunRecords } from "../records.mjs";

const AUDIT = path.join(import.meta.dirname, "..", "..", "audit");
const node = (cli, ...args) => spawnSync(process.execPath, [path.join(AUDIT, cli), ...args], { encoding: "utf8" });
const git = (dir, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const A1 = "2026-12-09-audit";
const A2 = "2026-12-09-audit-2";
const A3 = "2026-12-09-audit-3";
const A4 = "2026-12-09-audit-4";
const idAt = (hhmm) => `20261209T${hhmm}00Z-abcdef0`;

/** A record of the run at `hhmm` under `name`, scoring `tests`, with its rendered report; `prior` is a report name or null. */
function writeRun(dir, name, hhmm, prior = null) {
  const run = {
    schema: 1, runId: idAt(hhmm), repo: "r", scope: ".", commit: null, date: "2026-12-09", tier: "deep", serial: false,
    mode: { tests: { mode: "full" } }, dims: { run: ["tests"], skipped: [] }, priorReport: prior && `audits/${prior}.md`, reportPath: `audits/${name}.md`,
    overall: { grade: "B", bump: false, score: 80 }, census: { loc: { source: 100, docs: 10, total: 110 } }, notCovered: [`the run at ${hhmm}`], unparsed: [],
    dimensions: { tests: { grade: "B", score: 80, C: 0, I: 1, M: 2, buckets: { inScope: 3, readShare: null } } }, findings: [], cost: null,
  };
  fs.mkdirSync(path.join(dir, "audits"), { recursive: true });
  fs.writeFileSync(path.join(dir, "audits", `${name}.json`), `${JSON.stringify(run, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "audits", `${name}.md`), renderReport(run));
}

/** Ours and theirs each write their runs, theirs is merged into ours, and merge-ledger.mjs runs on the stopped merge and on the merge commit. */
function merged(ours, theirs) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "newest-run-")));
  git(dir, "init", "-q", "-b", "ours");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "theirs");
  for (const [branch, runs] of [["ours", ours], ["theirs", theirs]]) {
    git(dir, "checkout", "-q", branch);
    for (const r of runs) writeRun(dir, ...r);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", branch);
  }
  git(dir, "checkout", "-q", "ours");
  const merge = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "theirs"], { cwd: dir, encoding: "utf8" });
  assert.equal(merge.status, 1, "fixture: the merge stops on the clashing reports");
  const first = node("merge-ledger.mjs", dir);
  assert.equal(first.status, 0, first.stderr);
  git(dir, "commit", "-q", "-m", "merge");
  const second = node("merge-ledger.mjs", dir);
  assert.equal(second.status, 0, second.stderr);
  return { dir, out: second.stdout };
}

/** What each reader calls the newest run record, by its file name. */
function newestByReader({ dir, out }) {
  const audits = path.join(dir, "audits");
  const reports = fs.readdirSync(audits).filter((f) => f.endsWith(".md")).map((f) => `audits/${f}`);
  const prior = node("prior-report.mjs", "--repo", dir, ...reports);
  return {
    listRunRecords: listRunRecords(audits)[0].file,
    distinctRecords: distinctRecords(siblingRecords(path.join(audits, "-"))).at(-1).file,
    decide: decide({ repoDir: dir, dim: "tests", target: 90 }).run,
    priorReport: prior.status === 0 ? path.basename(JSON.parse(prior.stdout).record) : prior.stderr,
    mergeLedger: /^rebuilt state of audits\/(.+)$/m.exec(out)?.[1],
  };
}
const allNaming = (file) => ({ listRunRecords: file, distinctRecords: file, decide: file, priorReport: file, mergeLedger: file });

/** name → [run id, the prior its record names, the prior its report links], a prior by its report name. */
const chain = ({ dir }) => Object.fromEntries(listRunRecords(path.join(dir, "audits")).map(({ file, run }) => {
  const name = file.replace(/\.json$/, "");
  const link = /\[([^\]]+)\.md\]\(\1\.md\)/.exec(fs.readFileSync(path.join(dir, "audits", `${name}.md`), "utf8"));
  return [name, [run.runId, run.priorReport && path.basename(run.priorReport, ".md"), link && link[1]]];
}));

test("two runs on each side: every reader names the 15:00 run, and each prior link opens the run it named", () => {
  const m = merged([[A1, "0900"], [A2, "1500", A1]], [[A1, "0800"], [A2, "1000", A1]]);
  assert.deepEqual(newestByReader(m), allNaming(`${A2}.json`));
  assert.deepEqual(chain(m), { [A1]: [idAt("0900"), null, null], [A2]: [idAt("1500"), A1, A1], [A3]: [idAt("0800"), null, null], [A4]: [idAt("1000"), A3, A3] });
});

test("only one report clashes: every reader names the 16:00 run, which keeps its name, and its prior link follows the moved report", () => {
  const m = merged([[A1, "1200"]], [[A1, "0800"], [A2, "1600", A1]]);
  assert.deepEqual(newestByReader(m), allNaming(`${A2}.json`));
  assert.deepEqual(chain(m), { [A1]: [idAt("1200"), null, null], [A2]: [idAt("1600"), A3, A3], [A3]: [idAt("0800"), null, null] });
});
