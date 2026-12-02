import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus } from "../census.mjs";
import { fileFindings } from "../census-findings.mjs";
import { makeDocsSyncRepo } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "census-findings.mjs");
const B0 = "abc1234def5678abc1234def5678abc1234def56";

const PLAN = { path: "docs/.docs-sync.yml", layout: "standard-1", planned: 1, outOfScope: 1, violations: [] };
const SCOPE_BULLET = "docs scope follows docs/.docs-sync.yml: 1 planned, 1 out-of-scope entries";

/** A census docs entry with a sync state; `sync` and `syncDeadLinks` overrides go in `extra`. */
const doc = (p, state, { sync = {}, dead = [] } = {}) => ({
  path: p, links: 0, deadLinks: [], staleAgainst: [], sync: { state, sources: [], ...sync }, syncDeadLinks: dead,
});
const censusOf = (docs, plan = {}) => ({ scope: {}, docs: { docs, plan: { ...PLAN, planned: docs.length, ...plan } } });
const one = (entry, scopePath = ".") => {
  const { findings } = fileFindings({ census: censusOf([entry]), scopePath });
  assert.equal(findings.length, 1);
  return findings[0];
};
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
const stateDir = (census, scope = { scopePath: "." }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cf-"));
  fs.writeFileSync(path.join(dir, "census.json"), `${JSON.stringify(census, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "scope.json"), `${JSON.stringify(scope, null, 2)}\n`);
  return dir;
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

// --- file mode: one keyed Minor per planned doc that is not verified-current ------------------------------------------------------------------------

test("file: unstamped → never verified, with its sources", () => {
  assert.deepEqual(one(doc("docs/a.md", "unstamped", { sync: { sources: ["src/b.ts", "src/c.ts"] } })), {
    key: "docs-sync:docs/a.md",
    severity: "Minor",
    file: "docs/a.md",
    line: 1,
    claim: "never verified against the code it describes",
    evidence: "docs-sync: unstamped; sources: src/b.ts, src/c.ts",
  });
});

test("file: untracked → planned but carries no stamp", () => {
  const f = one(doc("CLAUDE.md", "untracked"));
  assert.deepEqual([f.line, f.claim, f.evidence], [1, "planned but carries no docs-sync stamp", "docs-sync: untracked"]);
});

test("file: baseline-missing names the baseline's first seven characters", () => {
  const f = one(doc("docs/a.md", "baseline-missing", { sync: { verified: B0 } }));
  assert.deepEqual([f.claim, f.evidence], ["its verified baseline abc1234 is not an ancestor of HEAD", "docs-sync: baseline-missing"]);
});

test("file: no-sources", () => {
  const f = one(doc("docs/a.md", "no-sources", { sync: { verified: B0 } }));
  assert.deepEqual([f.claim, f.evidence], ["tracked but declares no sources", "docs-sync: no-sources"]);
});

test("file: stale names its baseline and the changed sources", () => {
  const f = one(doc("docs/a.md", "stale", { sync: { verified: B0, sources: ["src/"], changed: ["src/b.ts", "src/c.ts"] } }));
  assert.deepEqual([f.claim, f.evidence], ["not verified since abc1234; its sources changed", "docs-sync: stale; changed: src/b.ts, src/c.ts"]);
});

test("file: stale lists five changed paths, then a count", () => {
  const changed = ["s1.ts", "s2.ts", "s3.ts", "s4.ts", "s5.ts", "s6.ts", "s7.ts"];
  const f = one(doc("docs/a.md", "stale", { sync: { verified: B0, changed } }));
  assert.equal(f.evidence, "docs-sync: stale; changed: s1.ts, s2.ts, s3.ts, s4.ts, s5.ts (+2 more)");
});

test("file: current with dead links sits at the first dead line", () => {
  const dead = [
    { line: 9, target: "docs/gone.md", reason: "no such file" },
    { line: 12, target: "#x", reason: "no such heading in this doc" },
  ];
  const f = one(doc("docs/a.md", "current", { dead }));
  assert.deepEqual([f.line, f.claim, f.evidence], [
    9,
    "has dead links or anchors",
    "docs-sync: 2 dead: docs/gone.md (no such file); #x (no such heading in this doc)",
  ]);
});

test("file: four dead links list three and count four", () => {
  const dead = [1, 2, 3, 4].map((n) => ({ line: n, target: `t${n}.md`, reason: "no such file" }));
  const f = one(doc("docs/a.md", "current", { dead }));
  assert.ok(f.evidence.startsWith("docs-sync: 4 dead: "));
  assert.equal(f.evidence, "docs-sync: 4 dead: t1.md (no such file); t2.md (no such file); t3.md (no such file)");
});

test("file: stale with a dead link is one entry at line 1", () => {
  const f = one(doc("docs/a.md", "stale", { sync: { verified: B0, changed: ["src/b.ts"] }, dead: [{ line: 4, target: "docs/gone.md", reason: "no such file" }] }));
  assert.equal(f.line, 1);
  assert.equal(f.evidence, "docs-sync: stale; changed: src/b.ts; 1 dead: docs/gone.md (no such file)");
});

test("file: a current doc with no dead link gives no entry", () => {
  assert.deepEqual(fileFindings({ census: censusOf([doc("docs/a.md", "current")]), scopePath: "." }).findings, []);
});

test("file: layout violations are info bullets, never findings", () => {
  const violations = [
    "unaccounted: notes/x.md is neither planned nor covered by an out-of-scope entry",
    "kind-mismatch: docs/a.md declares subsystem but is not a direct child of docs/subsystems/",
    "planned-missing: docs/b.md is planned but missing on disk",
  ];
  const out = fileFindings({ census: censusOf([doc("docs/a.md", "current")], { violations }), scopePath: "." });
  assert.deepEqual(out.findings, []);
  assert.deepEqual(out.notCovered, [SCOPE_BULLET, ...violations.map((l) => `docs layout (info, not graded): ${l}`)]);
});

test("file: layout bullets stop at ten, then count the rest", () => {
  const violations = Array.from({ length: 12 }, (_, i) => `unaccounted: n${i}.md is neither planned nor covered by an out-of-scope entry`);
  const { notCovered } = fileFindings({ census: censusOf([doc("docs/a.md", "current")], { violations }), scopePath: "." });
  assert.equal(notCovered.length, 12);
  assert.deepEqual(notCovered.slice(1, 11), violations.slice(0, 10).map((l) => `docs layout (info, not graded): ${l}`));
  assert.equal(notCovered[11], "docs layout (info, not graded): (+2 more)");
});

for (const [scopePath, prefix] of [[".", ""], ["apps/web", "apps/web/"]]) {
  test(`file: a planned-untracked line is dropped when its doc has an untracked finding (scopePath ${scopePath})`, () => {
    const violations = [
      `planned-untracked: ${prefix}CLAUDE.md is planned but not tracked (no docs-sync stamp closing the file, or not committed to git)`,
      `planned-untracked: ${prefix}docs/wip.md is planned but not tracked (no docs-sync stamp closing the file, or not committed to git)`,
    ];
    const out = fileFindings({ census: censusOf([doc("CLAUDE.md", "untracked")], { violations }), scopePath });
    assert.deepEqual(out.notCovered.slice(1), [`docs layout (info, not graded): ${violations[1]}`]);
    assert.deepEqual(out.findings.map((f) => f.key), ["docs-sync:CLAUDE.md"]);
  });
}

test("file: an unusable plan gives one bullet and no finding", () => {
  const census = { scope: {}, docs: { docs: [], planError: "plan: docs-sync-plan must be 1 (got 9)" } };
  assert.deepEqual(fileFindings({ census, scopePath: "." }), {
    findings: [],
    notCovered: ["docs-sync plan unusable — docs audited without it: plan: docs-sync-plan must be 1 (got 9)"],
  });
});

test("file: a plan-less census gives nothing, and the CLI still writes the file", () => {
  const census = { scope: {}, docs: { docs: [{ path: "README.md", links: 0, deadLinks: [], staleAgainst: [] }] } };
  assert.deepEqual(fileFindings({ census, scopePath: "." }), { findings: [], notCovered: [] });
  const dir = stateDir(census);
  const out = cli("file", "--state", dir);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(readJson(path.join(dir, "census-findings.json")), { findings: [], notCovered: [] });
});

test("file: a census whose docs section errored gives nothing and does not throw", () => {
  assert.deepEqual(fileFindings({ census: { scope: {}, errors: { docs: "boom" } }, scopePath: "." }), { findings: [], notCovered: [] });
});

test("file: fixture N9 end to end through the CLI", () => {
  const { dir } = makeDocsSyncRepo();
  const state = stateDir(runCensus(dir));
  const out = cli("file", "--state", state);
  assert.equal(out.status, 0, out.stderr);
  const text = fs.readFileSync(path.join(state, "census-findings.json"), "utf8");
  assert.ok(text.endsWith("}\n"));
  const filed = JSON.parse(text);
  assert.deepEqual(filed.findings.map((f) => f.key), [
    "docs-sync:CLAUDE.md",
    "docs-sync:README.md",
    "docs-sync:docs/subsystems/lost.md",
    "docs-sync:docs/subsystems/stale.md",
    "docs-sync:docs/subsystems/unstamped.md",
    "docs-sync:docs/workflows/nosrc.md",
  ]);
  assert.equal(filed.findings.find((f) => f.file === "README.md").line, 3);
  assert.deepEqual(filed.notCovered, [
    "docs scope follows docs/.docs-sync.yml: 7 planned, 1 out-of-scope entries",
    "docs layout (info, not graded): unaccounted: notes/stray.md is neither planned nor covered by an out-of-scope entry",
  ]);
});

test("file: a bad command line exits 2 with usage on stderr", () => {
  const dir = stateDir({ scope: {} });
  for (const args of [[], ["bogus", "--state", dir], ["file"]]) {
    const out = cli(...args);
    assert.equal(out.status, 2, args.join(" "));
    assert.match(out.stderr, /usage: census-findings\.mjs/);
  }
});
