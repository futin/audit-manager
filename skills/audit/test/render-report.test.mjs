import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { modeLine as modeLineOf, renderReport } from "../render-report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixture-report");
const RUN_FILE = path.join(FIXTURE, "run.json");
const CLI = path.join(__dirname, "..", "render-report.mjs");
const fixture = () => JSON.parse(fs.readFileSync(RUN_FILE, "utf8"));

/** The body of `## <title>` up to the next `## ` heading. */
function section(md, title) {
  const start = md.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `missing section ${title}`);
  const rest = md.slice(start + title.length + 5);
  const end = rest.indexOf("\n## ");
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}
const modeLine = (md) => md.split("\n").find((l) => l.startsWith("- **Mode:**"));
const cardRow = (md, dim) => section(md, "Report card").split("\n").find((l) => l.startsWith(`| ${dim} |`));

/** A run where every dimension in `dims` ran with the same mode and reason. */
function withModes(run, mode, reason) {
  for (const dim of run.dims.run) run.mode[dim] = { mode, ...(reason ? { reason } : {}) };
  return run;
}

test("nine sections of SKILL.md §6 in order, with Coverage right after Report card; an empty section prints None.", () => {
  const md = renderReport(fixture());
  assert.equal(md.split("\n")[0], "# Audit — claude-agents-dashboard — 2026-11-29");
  const headings = md.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
  assert.deepEqual(headings, [
    "Report card", "Coverage", "Critical findings", "Important findings", "Minor findings", "Still open from last audit",
    "Resolved since last audit", "Refuted", "Not covered",
  ]);
  assert.equal(section(md, "Critical findings"), "None.");
  const empty = fixture();
  empty.findings = [];
  empty.unparsed = [];
  empty.notCovered = [];
  const bare = renderReport(empty);
  for (const s of ["Critical findings", "Important findings", "Minor findings", "Still open from last audit", "Resolved since last audit", "Refuted", "Not covered"]) {
    assert.equal(section(bare, s), "None.", s);
  }
});

test("Mode header: delta (mixed) sums dispatched and in-scope over delta dimensions; the full one says why in its Note", () => {
  const md = renderReport(fixture());
  assert.equal(modeLine(md), "- **Mode:** delta — 40 files dispatched of 600 in scope; sample reached coverage dated 2026-11-12");
  assert.equal(cardRow(md, "security"), "| security | A | 0 / 0 / 0 | full — census unavailable for security; audited and clean |");
  const bareNote = fixture();
  delete bareNote.dimensions.security.summary;
  assert.equal(cardRow(renderReport(bareNote), "security"), "| security | A | 0 / 0 / 0 | full — census unavailable for security |");
});

test("Mode header: all delta; empty sample; full requested; no ledger; quick tier", () => {
  const allDelta = withModes(fixture(), "delta");
  assert.equal(modeLine(renderReport(allDelta)), "- **Mode:** delta — 40 files dispatched of 600 in scope; sample reached coverage dated 2026-11-12");
  assert.equal(cardRow(renderReport(allDelta), "security"), "| security | A | 0 / 0 / 0 | audited and clean |");

  const emptySample = fixture();
  for (const d of Object.values(emptySample.dimensions)) d.buckets.sampleOldest = null;
  assert.equal(modeLine(renderReport(emptySample)), "- **Mode:** delta — 40 files dispatched of 600 in scope; sample empty");

  assert.equal(modeLine(renderReport(withModes(fixture(), "full", "requested"))), "- **Mode:** full (requested)");
  assert.equal(modeLine(renderReport(withModes(fixture(), "full", "no coverage ledger"))), "- **Mode:** full — no coverage ledger");
  assert.equal(modeLine(renderReport(withModes(fixture(), "full", "quick tier"))), "- **Mode:** full — quick tier");
});

test("Mode header counts file × dimension pairs: one file dispatched to five dimensions counts five", () => {
  const run = fixture();
  run.dims.run = ["architecture", "fe-be", "runtime", "tests", "bugs"];
  run.mode = Object.fromEntries(run.dims.run.map((d) => [d, { mode: "delta" }]));
  const one = { inScope: 1, changed: 1, dependents: 0, sample: 0, skipped: 0, dispatched: 1, read: 1, listed: 0, changedNotRead: 0, neverCovered: 0,
    oldestCoverage: "2026-11-29", readShare: 1, sampleOldest: null };
  run.dimensions = Object.fromEntries(run.dims.run.map((d) => [d, { grade: "A", C: 0, I: 0, M: 0, buckets: { ...one } }]));
  assert.equal(modeLine(renderReport(run)), "- **Mode:** delta — 5 files dispatched of 5 in scope; sample empty");
});

test("Still-open Status: re-checked, not re-checked — file unchanged, not re-checked — auditor at line cap", () => {
  const rows = section(renderReport(fixture()), "Still open from last audit").split("\n");
  assert.equal(rows[0], "| Severity | Dimension | file:line | Claim | Status |");
  const status = (file) => rows.find((r) => r.includes(file)).split(" | ").at(-1).replace(/ \|$/, "");
  assert.equal(status("server/lib/scan-snapshot.ts:91"), "re-checked");
  assert.equal(status("usage-3-inspector.html:230"), "not re-checked — file unchanged");
  assert.equal(status("server/lib/transcript.ts:345"), "not re-checked — auditor at line cap");
});

test("Coverage table: one row per dimension that ran, spec D8 columns in order", () => {
  const rows = section(renderReport(fixture()), "Coverage").split("\n");
  assert.equal(rows[0], "| Dimension | In scope | Changed | Dependents | Unread | Stale | Sample | Skipped | Deferred | Dispatched | Read | Listed | Changed, not read | Never covered | Oldest coverage | Read share |");
  assert.equal(rows[2], "| fe-be | 300 | 10 | 5 | — | — | 15 | 270 | — | 30 | 25 | 5 | 1 | 40 | 2026-11-12 | 40% |");
  assert.equal(rows[5], "| security | 0 | 0 | 0 | — | — | 0 | 0 | — | — | — | — | — | — | — | — |");
  assert.equal(rows.length, 6);
});

test("an Important finding without a failure scenario, as a script files it, gets no empty line for one", () => {
  const run = fixture();
  Object.assign(run.findings[0], { failureScenario: "", verification: "census-verified" });
  const body = section(renderReport(run), "Important findings");
  assert.doesNotMatch(body, /\*\*Failure scenario:\*\*\s*(\n|$)/);
  assert.match(body, /\|[^\n]*\n\n\*\*Verification:\*\* census-verified/);
});

test("splicing is safe: $` and $& in a claim render verbatim", () => {
  const run = fixture();
  const claim = "The hook runs `($`, $&, $1)` straight through eval.";
  run.findings[0].claim = claim;
  run.findings[1].claim = claim;
  const md = renderReport(run);
  assert.ok(section(md, "Important findings").startsWith(`Important | fe-be | server/lib/management.ts:1099 | ${claim} |`));
  assert.ok(section(md, "Minor findings").includes(`| ${claim} |`));
  assert.equal(md.split(claim).length, 3);
});

test("a | in a claim is escaped in the Minor, Still-open and Resolved table rows", () => {
  const run = fixture();
  const claim = "`a | b` splits the cell";
  const byStatus = (status) => run.findings.find((f) => f.status === status && f.severity === "Minor");
  for (const status of ["new", "still-open", "resolved"]) byStatus(status).claim = claim;
  const md = renderReport(run);
  for (const s of ["Minor findings", "Still open from last audit", "Resolved since last audit"]) {
    const row = section(md, s).split("\n").find((l) => l.includes("splits the cell"));
    assert.ok(row?.includes("| `a \\| b` splits the cell |"), `${s}: ${row}`);
    assert.ok(!row.includes("a | b"), s);
  }
});

test("a | is escaped in the Report card's note, summary and skip reason", () => {
  const run = fixture();
  run.dimensions.docs.note = "note `a | b`";
  run.dimensions.runtime.note = undefined;
  run.dimensions.runtime.summary = "summary `a | b`";
  run.dims.skipped[0].reason = "no `a | b`";
  const md = renderReport(run);
  for (const [dim, text] of [["docs", "note"], ["runtime", "summary"], ["db", "no"]]) {
    const row = cardRow(md, dim);
    assert.ok(row.includes(`${text} \`a \\| b\``), row);
    assert.equal(row.split(/(?<!\\)\|/).length, 6, `four cells: ${row}`);
  }
});

test("fixture extras land where SKILL.md §6 puts them: stamp, dead-code line, Not covered bullet, unparsed line", () => {
  const md = renderReport(fixture());
  const header = md.slice(0, md.indexOf("\n## "));
  assert.ok(!md.includes("bumped"));
  assert.ok(header.includes("\n- **census unavailable — figures approximated**\n"));
  assert.ok(header.includes("\n- **dead-code tools:** knip ran, jscpd not-installed · install knip / jscpd for measured dead code\n"));
  assert.ok(header.includes("\n- **Prior report:** [2026-11-27-audit.md](2026-11-27-audit.md)\n"));
  assert.ok(header.includes("\n- **Dimensions run:** fe-be, runtime, docs, security · **skipped:** db (no datastore in scope)\n"));
  assert.ok(header.includes("\n- **Census:** 838 files, 189,949 LOC · TypeScript 112,525, Markdown 25,624, HTML 18,156\n"));
  assert.ok(section(md, "Not covered").split("\n").includes(`- ${fixture().notCovered[0]}`));
  assert.ok(section(md, "Refuted").includes("unparsed — bugs | server/lib/usage.ts | no line number in this auditor line"));
  assert.equal(cardRow(md, "db"), "| db | — | — | no datastore in scope |");
});

test("header of a repo's first audit with no dimension skipped: `first audit` and `skipped: none`", () => {
  const first = fixture();
  first.priorReport = null;
  first.dims.skipped = [];
  const lines = renderReport(first).split("\n");
  assert.ok(lines.includes("- **Prior report:** first audit"));
  assert.ok(lines.includes("- **Dimensions run:** fe-be, runtime, docs, security · **skipped:** none"));
});

test("dead-code header variants: n/a without package.json; measurement failed", () => {
  const na = fixture();
  na.census.deadCode = { applicable: false, reason: "no package.json at repo root" };
  assert.ok(renderReport(na).includes("\n- **dead-code tools:** n/a — no package.json\n"));
  const failed = fixture();
  failed.census.deadCode = { error: "knip exited 2" };
  assert.ok(renderReport(failed).includes("\n- **dead-code tools:** measurement failed — knip exited 2\n"));
});

test("dead-code header: an untrusted knip reads skipped, with no install hint", () => {
  const run = fixture();
  run.census.deadCode = { applicable: true, tools: { knip: "untrusted", jscpd: "ran" } };
  assert.ok(renderReport(run).includes("\n- **dead-code tools:** knip skipped: untrusted checkout, jscpd ran\n"));
});

test("every finding line and table row of the trimmed real report survives the render", () => {
  const real = fs.readFileSync(path.join(FIXTURE, "report.md"), "utf8");
  const md = renderReport(fixture());
  for (const title of ["Important findings", "Refuted"]) {
    for (const line of section(real, title).split("\n").filter((l) => /^(Critical|Important|Minor) \| /.test(l))) {
      assert.ok(section(md, title).includes(line), `${title}: ${line}`);
    }
  }
  for (const title of ["Minor findings", "Still open from last audit", "Resolved since last audit"]) {
    for (const row of section(real, title).split("\n").slice(2)) {
      const [, , where, claim] = row.split(" | ");
      assert.ok(section(md, title).includes(` | ${where} | ${claim.replace(/ \|$/, "")} |`), `${title}: ${row}`);
    }
  }
});

test("CLI prints renderReport's markdown", () => {
  const r = spawnSync(process.execPath, [CLI, RUN_FILE], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, renderReport(fixture()));
});

/** A tmp repo with an empty audits/ folder, and outside it a dir the tests can point a dangling link into. */
function outDir() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "render-report-")));
  fs.mkdirSync(path.join(root, "repo", "audits"), { recursive: true });
  return { root, audits: path.join(root, "repo", "audits") };
}

test("CLI --out writes the stdout rendering to the file and prints its path", () => {
  const { audits } = outDir();
  const md = path.join(audits, "2026-12-05-audit.md");
  const r = spawnSync(process.execPath, [CLI, RUN_FILE, "--out", md], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${md}\n`);
  assert.equal(fs.readFileSync(md, "utf8"), renderReport(fixture()));
});

test("CLI --out on a dangling .md symlink is refused — exit 1, nothing created at the link target (#120)", () => {
  const { root, audits } = outDir();
  const target = path.join(root, "never.md");
  const md = path.join(audits, "2026-12-05-audit.md");
  fs.symlinkSync(target, md);
  const r = spawnSync(process.execPath, [CLI, RUN_FILE, "--out", md], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^render-report: not written: audits\/2026-12-05-audit\.md is a symlink/);
  assert.equal(r.stdout, "");
  assert.equal(fs.existsSync(target), false);
});

test("CLI: no run.json, two positionals, an unknown flag or --out with no value → exit 2 with usage", () => {
  for (const args of [[], [RUN_FILE, RUN_FILE], [RUN_FILE, "--nope"], [RUN_FILE, "--out"]]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stderr, "usage: render-report.mjs <run.json> [--out <report.md>]\n");
  }
});

/** The fixture with scores on its four dimensions and an overall line in the new shape. */
function scored(scores, overall) {
  const run = fixture();
  run.dims.run.forEach((dim, i) => { run.dimensions[dim].score = scores[i]; });
  run.overall = { bump: false, ...overall };
  return run;
}
const overallLine = (md) => section(md, "Report card").split("\n").find((l) => l.startsWith("**Overall"));

test("report card cell reads `letter score`; a dimension without a score (old record) reads just the letter", () => {
  const run = scored([77, 91, 89, 100], { grade: "B", score: 89 });
  run.dimensions["fe-be"].grade = "B";
  delete run.dimensions.runtime.score;
  const md = renderReport(run);
  assert.ok(cardRow(md, "fe-be").startsWith("| fe-be | B 77 | 0 / 1 / 0 |"));
  assert.ok(cardRow(md, "runtime").startsWith("| runtime | B | 0 / 0 / 2 |"));
  assert.ok(cardRow(md, "security").startsWith("| security | A 100 |"));
  assert.ok(cardRow(md, "db").startsWith("| db | — | — |"));
});

test("overall line: not capped prints grade and score only", () => {
  const md = renderReport(scored([77, 63, 70, 70], { grade: "C", score: 70 }));
  assert.equal(overallLine(md), "**Overall: C 70.**");
  assert.ok(!md.includes("bumped"));
});

test("overall line: capped names the rounded mean and the dimension holding it", () => {
  const md = renderReport(scored([100, 100, 100, 37], { grade: "D", score: 52, heldBy: "security" }));
  assert.equal(overallLine(md), "**Overall: D 52.** The average is 84; the overall is held to 15 points above the weakest dimension, security (37).");
  const run = scored([64, 64, 64, 64], { grade: "D", score: 52, heldBy: "fe-be" });
  run.dimensions["fe-be"].score = 37;
  run.dimensions.runtime.score = 91;
  run.dimensions.docs.score = 99;
  run.dimensions.security.score = 52;
  assert.equal(overallLine(renderReport(run)), "**Overall: D 52.** The average is 70; the overall is held to 15 points above the weakest dimension, fe-be (37).");
});

test("overall line: nothing ran prints a dash", () => {
  const run = scored([], { grade: null, score: null });
  run.dims.run = [];
  assert.equal(overallLine(renderReport(run)), "**Overall: —.**");
});

test("overall line: an old record with a letter only prints just the letter", () => {
  const run = fixture();
  run.overall = { grade: "B" };
  assert.equal(overallLine(renderReport(run)), "**Overall: B.**");
});

// --- docs-sync labels (spec §6.5); a run with no keyed finding and no left-scope prior renders exactly as before ---------------------------------

/** sha256 of the unmutated fixture's report, with absent budget counts rendered as dashes. */
const BASELINE_SHA256 = "c24e71c1cb076af56f54f3cf46f3c2b5c676a8742899704c5162fa90a5751ca9";
const base = { dimensions: ["docs"], severity: "Minor", line: 1, evidence: "e", failureScenario: "", cited: [], firstSeen: "2026-11-01" };
const withFindings = (findings) => {
  const run = fixture();
  run.findings = findings.map((f, i) => ({ ...base, id: `F-x-${i + 1}`, claim: `claim ${f.file}`, ...f }));
  return renderReport(run);
};
const rowOf = (md, title, file) => section(md, title).split("\n").find((r) => r.includes(`\`${file}:`));

test("docs-sync labels: a keyed new Minor reads census-verified, an unkeyed one unverified", () => {
  const md = withFindings([
    { file: "docs/a.md", status: "new", verification: "census-verified", key: "docs-sync:docs/a.md" },
    { file: "docs/b.md", status: "new", verification: "unverified" },
  ]);
  assert.ok(rowOf(md, "Minor findings", "docs/b.md").startsWith("| Minor (unverified) |"));
  assert.ok(rowOf(md, "Minor findings", "docs/a.md").startsWith("| Minor (census-verified) |"));
});

test("a new Critical finding is printed in full under Critical findings and nowhere else", () => {
  const md = withFindings([
    { file: "i.ts", status: "new", severity: "Important", verification: "UPHELD i" },
    { file: "c.ts", status: "new", severity: "Critical", failureScenario: "it breaks", verification: "UPHELD c" },
  ]);
  assert.equal(section(md, "Critical findings"), "Critical | docs | c.ts:1 | claim c.ts | e\n\n**Failure scenario:** it breaks\n\n**Verification:** UPHELD c");
  assert.equal(section(md, "Important findings"), "Important | docs | i.ts:1 | claim i.ts | e\n\n**Verification:** UPHELD i");
  assert.equal(section(md, "Minor findings"), "None.");
});

test("the open, resolved and refuted lists rank by severity before dimension order", () => {
  // Listed worst last, and the worst has the latest dimension, so neither the input order nor the dimension order gives the expected one.
  const ranks = [["Minor", "architecture"], ["Important", "tests"], ["Critical", "security"]];
  for (const [status, title] of [["still-open", "Still open from last audit"], ["resolved", "Resolved since last audit"], ["refuted", "Refuted"]]) {
    const md = withFindings(ranks.map(([severity, dim]) => ({ file: `${dim}.ts`, status, severity, dimensions: [dim], verification: "v" })));
    const order = [...section(md, title).matchAll(/^(?:\| )?(Critical|Important|Minor) \|/gm)].map((m) => m[1]);
    assert.deepEqual(order, ["Critical", "Important", "Minor"], title);
  }
});

test("docs-sync labels: resolved rows append the left-scope and plan-removed notes only", () => {
  const md = withFindings([
    { file: "docs/DESIGN.md", status: "resolved", verification: "left docs scope (docs-sync plan)" },
    { file: "docs/a.md", status: "resolved", verification: "docs-sync plan removed", key: "docs-sync:docs/a.md" },
    { file: "docs/b.md", status: "resolved", verification: "docs-sync: verified current", key: "docs-sync:docs/b.md" },
    { file: "docs/c.md", status: "resolved", verification: "the doc now names the right flag" },
  ]);
  const claim = (file) => rowOf(md, "Resolved since last audit", file).split(" | ")[3].replace(/ \|$/, "");
  assert.equal(claim("docs/DESIGN.md"), "claim docs/DESIGN.md — left docs scope (docs-sync plan)");
  assert.equal(claim("docs/a.md"), "claim docs/a.md — docs-sync plan removed");
  assert.equal(claim("docs/b.md"), "claim docs/b.md");
  assert.equal(claim("docs/c.md"), "claim docs/c.md");
});

test("tests-sync labels: a keyed new Minor reads census-verified; a resolved plan-removed note is appended", () => {
  const md = withFindings([
    { file: "src/a.js", status: "new", verification: "census-verified", key: "tests-sync:src/a.js", dimensions: ["tests"] },
    { file: "src/b.js", status: "resolved", verification: "tests-sync plan removed", key: "tests-sync:src/b.js", dimensions: ["tests"] },
    { file: "src/c.js", status: "resolved", verification: "tests-sync: verified covered", key: "tests-sync:src/c.js", dimensions: ["tests"] },
  ]);
  assert.ok(rowOf(md, "Minor findings", "src/a.js").startsWith("| Minor (census-verified) | tests |"));
  const claim = (file) => rowOf(md, "Resolved since last audit", file).split(" | ")[3].replace(/ \|$/, "");
  assert.equal(claim("src/b.js"), "claim src/b.js — tests-sync plan removed");
  assert.equal(claim("src/c.js"), "claim src/c.js");
});

test("docs-sync labels: a keyed carried-unchanged row shows its verification as its Status", () => {
  const md = withFindings([
    { file: "docs/a.md", status: "carried-unchanged", verification: "not re-checked — docs-sync unavailable", key: "docs-sync:docs/a.md" },
    { file: "docs/b.md", status: "carried-unchanged", verification: "not re-checked" },
  ]);
  const status = (file) => rowOf(md, "Still open from last audit", file).split(" | ").at(-1).replace(/ \|$/, "");
  assert.equal(status("docs/a.md"), "not re-checked — docs-sync unavailable");
  assert.equal(status("docs/b.md"), "not re-checked — file unchanged");
});

test("docs-sync labels: the unmutated fixture renders byte for byte as before", () => {
  assert.equal(crypto.createHash("sha256").update(renderReport(fixture())).digest("hex"), BASELINE_SHA256);
});

// ---- State after this run ----
import { applyRun, regradeRun } from "../state.mjs";

const meas = (score, runId = "20261112T100000-aaaaaaa", tier = "deep") => ({
  status: "measured", depth: "audit", score, grade: score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : "D", C: 0, I: 0, M: 0, runId, commit: null, tier,
  inScope: null, readShare: null, changedSince: 0,
});
const withState = (dims, basis = 4, overall) => {
  const run = fixture();
  run.state = { basis: Array.from({ length: basis }, (_, i) => `2026110${i}T000000-b`), overall, dims };
  return run;
};
const stateBody = (run) => section(renderReport(run), "State after this run");
const SEVEN = { architecture: meas(80), "fe-be": meas(80), runtime: meas(80), tests: meas(80), docs: meas(80), bugs: meas(80), security: meas(80) };

test("state section: capped line, table rows, not-applicable row, null tier", () => {
  const dims = { architecture: meas(80), "fe-be": meas(71, "20261120T100000-ccccccc", null), db: { status: "not-applicable", reason: "no datastore in scope", runId: "20261101T000000-b" } };
  const body = stateBody(withState(dims, 4, { grade: "B", score: 86, heldBy: "fe-be" }));
  assert.ok(body.split("\n").includes("**Overall: B 86**, capped by fe-be (71 + 15) · average 76 · built from 4 runs."), body);
  assert.ok(body.includes("| architecture | B | 80 | 2026-11-12 | deep |"));
  assert.ok(body.includes("| fe-be | C | 71 | 2026-11-20 | — |"));
  assert.ok(body.includes("| db | — | — | not applicable: no datastore in scope | — |"));
  assert.ok(body.indexOf("| architecture |") < body.indexOf("| fe-be |") && body.indexOf("| fe-be |") < body.indexOf("| db |"));
  assert.ok(!body.includes("| runtime |"));
});

test("state section: a | in a not-applicable reason is escaped", () => {
  const db = { status: "not-applicable", reason: "no `a | b`", runId: "20261101T000000-b" };
  const body = stateBody(withState({ architecture: meas(80), db }, 2, { grade: "B", score: 80, heldBy: null }));
  assert.ok(body.split("\n").includes("| db | — | — | not applicable: no `a \\| b` | — |"), body);
});

test("state section: not capped, singular and none-scored lines", () => {
  const seven = stateBody(withState(SEVEN, 4, { grade: "B", score: 80, heldBy: null }));
  assert.ok(seven.split("\n").includes("**Overall: B 80** · average of 7 dimensions · built from 4 runs."), seven);
  const one = stateBody(withState({ architecture: meas(80) }, 1, { grade: "B", score: 80, heldBy: null }));
  assert.ok(one.split("\n").includes("**Overall: B 80** · average of 1 dimension · built from 1 run."), one);
  const none = stateBody(withState({ db: { status: "not-applicable", reason: "x", runId: "20261101T000000-b" } }, 2, { grade: null, score: null, heldBy: null }));
  assert.ok(none.split("\n").includes("**Overall: —** · no dimension scored yet · built from 2 runs."), none);
});

test("state section: a run measuring every applicable dimension prints the one line; a never-requested db still gets the full section", () => {
  const all = fixture();
  all.dims = { run: [...Object.keys(SEVEN), "db", "dependencies"], skipped: [] };
  for (const d of all.dims.run) all.dimensions[d] ??= { grade: "A", C: 0, I: 0, M: 0, summary: "", buckets: {} };
  const full = applyRun(null, regradeRun(all).run);
  all.state = full;
  assert.equal(stateBody(all), "Same as this run's overall: this run measured every applicable dimension.");
  const md = renderReport(all);
  assert.ok(md.indexOf("## State after this run") < md.indexOf("## Coverage"));

  const partial = fixture();
  partial.dims = { run: Object.keys(SEVEN), skipped: [{ dim: "db", reason: "not requested" }, { dim: "dependencies", reason: "no pnpm project at the audited root" }] };
  for (const d of partial.dims.run) partial.dimensions[d] ??= { grade: "A", C: 0, I: 0, M: 0, summary: "", buckets: {} };
  partial.state = applyRun(null, regradeRun(partial).run);
  assert.ok(stateBody(partial).includes("| Dimension | Grade | Score | Measured | Tier |"));
});

test("state section sits between Report card and Coverage; no block, no section", () => {
  const headings = renderReport(withState(SEVEN, 2, { grade: "B", score: 80, heldBy: null })).split("\n").filter((l) => l.startsWith("## "));
  assert.deepEqual(headings.slice(0, 3), ["## Report card", "## State after this run", "## Coverage"]);
  assert.ok(!renderReport(fixture()).includes("State after this run"));
});

test("deferred prior stays open with the budget explanation", () => {
  const md = withFindings([{ file: "x.ts", status: "carried-deferred" }]);
  assert.match(rowOf(md, "Still open from last audit", "x.ts"), /not re-checked — over this run's read budget \|$/);
});

test("Mode sums deferred pairs across dimensions and Coverage splits backfill", () => {
  const run = withModes(fixture(), "delta");
  run.dims.run = ["fe-be", "runtime"];
  run.dimensions["fe-be"].buckets = {
    inScope: 700, changed: 10, dependents: 5, unread: 450, stale: 20, sample: 15, skipped: 140, deferred: 60, dispatched: 500, sampleOldest: "2026-12-01",
  };
  run.dimensions.runtime.buckets = { inScope: 504, dispatched: 312, deferred: 36 };
  const md = renderReport(run);
  assert.equal(modeLine(md), "- **Mode:** delta — 812 files dispatched of 1,204 in scope; sample reached coverage dated 2026-12-01; 96 deferred to a later run (read budget)");
  assert.ok(section(md, "Coverage").includes("| fe-be | 700 | 10 | 5 | 450 | 20 | 15 | 140 | 60 | 500 |"));
});

test("full mode appends only positive deferrals, with any full reason", () => {
  const run = withModes(fixture(), "full", "requested");
  const b = run.dimensions.docs.buckets;
  b.deferred = 0;
  assert.equal(modeLine(renderReport(run)), "- **Mode:** full (requested)");
  b.deferred = 96;
  assert.equal(modeLine(renderReport(run)), "- **Mode:** full (requested); 96 deferred to a later run (read budget)");
  assert.equal(modeLine(renderReport(withModes(run, "full", "no coverage ledger"))), "- **Mode:** full — no coverage ledger; 96 deferred to a later run (read budget)");
});

test("Mode: a script dimension's own reason does not hide that the run was requested full; alone it is the reason", () => {
  const run = (mode) => ({ dims: { run: Object.keys(mode) }, mode, dimensions: {} });
  const full = (reason) => ({ mode: "full", reason });
  assert.equal(modeLineOf(run({ docs: full("requested"), dependencies: full("script-filed") })), "- **Mode:** full (requested)");
  assert.equal(modeLineOf(run({ dependencies: full("script-filed") })), "- **Mode:** full — script-filed");
});

test("the tier line counts paired auditors after serial, and is unchanged without them", () => {
  const tierLine = (extra) => renderReport({ ...fixture(), tier: "deep", serial: false, ...extra }).split("\n").find((l) => l.startsWith("- **Tier:**"));
  assert.equal(tierLine({ paired: 8 }), "- **Tier:** deep · 8 paired auditors");
  assert.equal(tierLine({ paired: 1 }), "- **Tier:** deep · 1 paired auditor");
  assert.equal(tierLine({ paired: 8, serial: true }), "- **Tier:** deep · serial · 8 paired auditors");
  assert.equal(tierLine({}), "- **Tier:** deep");
});

// ---- Origin of new findings, and grouped Minor weight ----

/** `count` new Minor findings of one kind: `origin`, a `key`, or neither. */
const newOnes = (count, extra, tag) =>
  Array.from({ length: count }, (_, i) => ({ file: `${tag}${i}.ts`, status: "new", verification: "unverified", ...extra }));
const introduced = (n) => newOnes(n, { origin: "introduced" }, "in");
const older = (n) => newOnes(n, { origin: "older" }, "old");
const keyed = (n) => newOnes(n, { key: "tests-stamp", verification: "census-verified" }, "key");
const undated = (n) => newOnes(n, {}, "und");

test("the New line: introduced, older and script parts, directly under the report card's overall line; other statuses are not counted", () => {
  const md = withFindings([...introduced(1), ...older(26), ...keyed(1), { file: "s.ts", status: "still-open", verification: "v" }]);
  const paragraphs = section(md, "Report card").split("\n\n");
  assert.ok(paragraphs.at(-2).startsWith("**Overall:"));
  assert.equal(paragraphs.at(-1), "New: 28 — 1 introduced since the dimension's last audit, 26 in older code, 1 filed by a script.");
});

test("the New line: four parts; a zero part is not named, except introduced", () => {
  const line = (findings) => section(withFindings(findings), "Report card").split("\n").find((l) => l.startsWith("New:"));
  assert.equal(line([...introduced(2), ...older(26), ...keyed(3), ...undated(4)]),
    "New: 35 — 2 introduced since the dimension's last audit, 26 in older code, 3 filed by a script, 4 not dated.");
  assert.equal(line(older(3)), "New: 3 — 0 introduced since the dimension's last audit, 3 in older code.");
});

test("Origin on the Critical and Important entries, none when undated; the Minor table's last column", () => {
  const md = withFindings([
    { file: "c.ts", status: "new", severity: "Critical", verification: "UPHELD c", origin: "introduced" },
    { file: "i.ts", status: "new", severity: "Important", verification: "UPHELD i", origin: "older" },
    { file: "j.ts", status: "new", severity: "Important", verification: "UPHELD j" },
    { file: "a.ts", status: "new", verification: "unverified", origin: "introduced" },
    { file: "b.ts", status: "new", verification: "unverified", origin: "older" },
    { file: "d.ts", status: "new", verification: "unverified" },
  ]);
  assert.equal(section(md, "Critical findings"), "Critical | docs | c.ts:1 | claim c.ts | e\n\n**Verification:** UPHELD c\n\n**Origin:** introduced");
  assert.equal(section(md, "Important findings"),
    "Important | docs | i.ts:1 | claim i.ts | e\n\n**Verification:** UPHELD i\n\n**Origin:** older"
      + "\n\nImportant | docs | j.ts:1 | claim j.ts | e\n\n**Verification:** UPHELD j");
  assert.equal(section(md, "Minor findings"), [
    "| Severity | Dimension | file:line | Claim | Origin |",
    "|---|---|---|---|---|",
    "| Minor (unverified) | docs | `a.ts:1` | claim a.ts | introduced |",
    "| Minor (unverified) | docs | `b.ts:1` | claim b.ts | older |",
    "| Minor (unverified) | docs | `d.ts:1` | claim d.ts | – |",
  ].join("\n"));
});

test("a record with no origin, keyed new findings included, gets no New line, no Origin line and no column", () => {
  const md = withFindings([...keyed(1), ...undated(1), { file: "c.ts", status: "new", severity: "Critical", verification: "UPHELD c" }]);
  assert.doesNotMatch(md, /^New:|Origin/m);
  assert.equal(section(md, "Minor findings").split("\n")[0], "| Severity | Dimension | file:line | Claim |");
});

test("report card cell names the Minors' weight when the record has minorsWeighed", () => {
  const run = fixture();
  Object.assign(run.dimensions.security, { C: 0, I: 1, M: 73, minorsWeighed: 284 });
  assert.equal(cardRow(renderReport(run), "security").split(" | ")[2], "0 / 1 / 73 (weighs 284)");
});
