import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus } from "../census.mjs";
import { dimOfKey, fileFindings, mergeFindings } from "../census-findings.mjs";
import { buildRun } from "../runjson.mjs";
import { makeDocsSyncRepo, N9_DOCS } from "./helpers.mjs";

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

test("file: bad-sources names the sources git cannot read", () => {
  const f = one(doc("docs/a.md", "bad-sources", { sync: { verified: B0, sources: ["src/a.ts", "/src/x"], bad: ["/src/x"] } }));
  assert.deepEqual([f.claim, f.evidence], ["its stamp lists sources git cannot read: /src/x", "docs-sync: bad-sources"]);
  const none = one(doc("docs/a.md", "bad-sources", { sync: { verified: B0, sources: ["src/a.ts"], bad: [] } }));
  assert.equal(none.claim, "git could not diff its sources");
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

test("file: a sync state this script does not know is filed under its own name, never dropped; dead links still append", () => {
  const f = one(doc("docs/a.md", "exotic"));
  assert.deepEqual([f.key, f.line, f.claim, f.evidence], ["docs-sync:docs/a.md", 1, "docs-sync reports it exotic", "docs-sync: exotic"]);
  const dead = one(doc("docs/a.md", "exotic", { dead: [{ line: 4, target: "docs/gone.md", reason: "no such file" }] }));
  assert.equal(dead.evidence, "docs-sync: exotic; 1 dead: docs/gone.md (no such file)");
});

test("file: a current doc with no dead link gives no entry", () => {
  assert.deepEqual(fileFindings({ census: censusOf([doc("docs/a.md", "current")]), scopePath: "." }).findings, []);
});

const over = (p, lines, budget, state = "current") => ({ ...doc(p, state), lines, budget, overBudget: true });

test("file: an over-budget planned doc → a keyed docs-budget Minor with the kind's claim", () => {
  const f = one(over("docs/subsystems/a.md", 301, { max: 300, kind: "subsystem" }));
  assert.deepEqual(f, {
    key: "docs-budget:docs/subsystems/a.md", severity: "Minor", file: "docs/subsystems/a.md", line: 1,
    claim: "over its subsystem budget: 301/300 prose lines", evidence: "docs-sync: over-budget; keep contracts, decisions and ops facts",
  });
});

test("file: an exempt over-budget doc names its reason; a kindless one drops the kind", () => {
  const a = one(over("docs/subsystems/a.md", 401, { max: 400, kind: "subsystem", reason: "long schema" }));
  assert.equal(a.claim, "over its subsystem budget: 401/400 prose lines");
  assert.ok(a.evidence.endsWith("; exempt: long schema"));
  const b = one(over("docs/a.md", 91, { max: 90, reason: "r" }));
  assert.equal(b.claim, "over its budget: 91/90 prose lines");
  assert.ok(b.evidence.endsWith("; exempt: r"));
});

test("file: a doc at its budget, or a census entry with no lines/overBudget, files no budget finding", () => {
  const at = { ...doc("docs/a.md", "current"), lines: 300, budget: { max: 300, kind: "subsystem" } };
  assert.deepEqual(fileFindings({ census: censusOf([at]), scopePath: "." }).findings, []);
  assert.deepEqual(fileFindings({ census: censusOf([doc("docs/a.md", "current")]), scopePath: "." }).findings, []);
});

test("file: a stale and over-budget doc files two findings with different keys", () => {
  const { findings } = fileFindings({ census: censusOf([over("docs/subsystems/a.md", 301, { max: 300, kind: "subsystem" }, "stale")]), scopePath: "." });
  assert.deepEqual(findings.map((f) => f.key).sort(), ["docs-budget:docs/subsystems/a.md", "docs-sync:docs/subsystems/a.md"]);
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

// --- merge mode: the script owns keyed findings and the priors routed to it ----------------------------------------------------------------------

const GRADE = path.join(__dirname, "..", "grade.mjs");
const RUNJSON = path.join(__dirname, "..", "runjson.mjs");
const dimEntry = (extra = {}) => ({ mode: "delta", ledger: true, hits: [], changed: [], dependents: [], sample: [], skipped: [], shards: [], sampleOldest: null, ...extra });
const scopeWith = (dims = ["docs"], extra = {}) => ({
  runId: "20261202T100000-abc1234", commit: "abc1234", date: "2026-12-02", scopePath: ".", versions: {}, dims: Object.fromEntries(dims.map((d) => [d, dimEntry()])),
  ...extra,
});
const planned = (paths, plan = {}) => ({ scope: {}, docs: { docs: paths.map((p) => doc(p, "current")), plan: { ...PLAN, planned: paths.length, ...plan } } });
/** A filed census-findings.json entry. */
const entry = (file, extra = {}) => ({ key: `docs-sync:${file}`, severity: "Minor", file, line: 1, claim: "never verified against the code it describes",
  evidence: "docs-sync: unstamped; sources: src/b.ts", ...extra });
/** A keyed prior finding as run.json stores it. */
const prior = (id, file, extra = {}) => ({ id, severity: "Minor", dimensions: ["docs"], file, line: 1, claim: "never verified against the code it describes",
  evidence: "docs-sync: unstamped; sources: src/b.ts", failureScenario: "", verification: "census-verified", status: "new", firstSeen: "2026-11-01",
  cited: [{ path: file, v: "v1" }], key: `docs-sync:${file}`, ...extra });
const routeOf = (id, route = "census") => ({ id, route, dim: "docs", firstSeen: "2026-11-01" });
const merge = ({ findings = [], filed = { findings: [], notCovered: [] }, census = planned([]), deps, scope = scopeWith(), priors = [], routed } = {}) =>
  mergeFindings({ findings, filed, census, deps, scope, routed: routed ?? priors.map((p) => routeOf(p.id)), priorRun: { date: "2026-11-20", findings: priors } });
const priorOut = (out, id) => {
  const hits = out.filter((f) => f.priorId === id);
  assert.equal(hits.length, 1, `exactly one object for ${id}`);
  return hits[0];
};
const BUGS = { dimensions: ["bugs"], severity: "Important", file: "src/x.ts", line: 4, claim: "b", evidence: "e", failureScenario: "fs", verification: "UPHELD",
  cited: [{ path: "src/x.ts" }], status: "new" };
const SECURITY = { ...BUGS, dimensions: ["security"], severity: "Minor", file: "src/y.ts", failureScenario: "", verification: "unverified" };

/** A state dir holding each named JSON file; `null` values are not written. */
const mergeState = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cf-merge-"));
  for (const [name, value] of Object.entries(files)) {
    if (value === null) continue;
    fs.writeFileSync(path.join(dir, name), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  }
  return dir;
};
const priorFile = (priors) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-cf-prior-")), "prior.json");
  fs.writeFileSync(file, JSON.stringify({ date: "2026-11-20", findings: priors }));
  return file;
};

test("merge 1: added docs entries sit at their rank among the orchestrator's findings", () => {
  const out = merge({ findings: [BUGS, SECURITY], filed: { findings: [entry("docs/a.md"), entry("docs/b.md")], notCovered: [] } });
  assert.deepEqual(out.map((f) => f.file), ["src/x.ts", "docs/a.md", "docs/b.md", "src/y.ts"]);
  assert.equal(out[0], BUGS);
  assert.equal(out[3], SECURITY);
  for (const [i, file] of [[1, "docs/a.md"], [2, "docs/b.md"]]) {
    assert.deepEqual(out[i], {
      dimensions: ["docs"], severity: "Minor", file, line: 1, claim: "never verified against the code it describes",
      evidence: "docs-sync: unstamped; sources: src/b.ts", failureScenario: "", verification: "census-verified", cited: [{ path: file }], status: "new",
      key: `docs-sync:${file}`,
    });
  }
});

test("merge 2: a second run over its own output leaves the file's bytes alone", () => {
  const dir = mergeState({
    "findings.json": [BUGS, SECURITY], "census-findings.json": { findings: [entry("docs/a.md"), entry("docs/b.md")], notCovered: [] },
    "census.json": planned([]), "scope.json": scopeWith(["docs", "bugs", "security"]), "priors-routed.json": [],
  });
  for (let i = 0; i < 2; i++) assert.equal(cli("merge", "--state", dir).status, 0);
  const first = fs.readFileSync(path.join(dir, "findings.json"), "utf8");
  assert.equal(readJson(path.join(dir, "findings.json")).length, 4);
  assert.equal(cli("merge", "--state", dir).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, "findings.json"), "utf8"), first);
});

test("merge 3: an unkeyed docs finding is passed through beside the keyed one", () => {
  const unkeyed = { ...SECURITY, dimensions: ["docs"], file: "docs/a.md", line: 2, claim: "describes a removed flag" };
  const out = merge({ findings: [unkeyed], filed: { findings: [entry("docs/a.md")], notCovered: [] } });
  assert.equal(out.length, 2);
  assert.ok(out.includes(unkeyed));
  assert.deepEqual(unkeyed, { ...SECURITY, dimensions: ["docs"], file: "docs/a.md", line: 2, claim: "describes a removed flag" });
  assert.equal(out.find((f) => f.key).line, 1);
});

const STALE = { claim: "not verified since abc1234; its sources changed", evidence: "docs-sync: stale; changed: src/b.ts" };

test("merge 4: a filed entry with an open prior's key is that prior, still open, with this run's claim — and keeps its id and firstSeen", () => {
  const out = merge({ priors: [prior("F-1", "docs/a.md")], filed: { findings: [entry("docs/a.md", STALE)], notCovered: [] } });
  assert.equal(out.length, 1);
  const f = priorOut(out, "F-1");
  assert.deepEqual([f.status, f.claim, f.evidence, f.key, f.verification], ["still-open", STALE.claim, STALE.evidence, "docs-sync:docs/a.md", "census-verified"]);
  const scope = scopeWith();
  const run = buildRun({ scope, stats: {}, routed: [routeOf("F-1")], findings: out, grades: {}, census: {}, manifest: {}, extras: {}, cost: null });
  assert.deepEqual([run.findings[0].id, run.findings[0].firstSeen], ["F-1", "2026-11-01"]);
});

test("merge 5: an orchestrator object for a census-routed prior is dropped", () => {
  const stray = { ...SECURITY, dimensions: ["docs"], file: "docs/a.md", status: "still-open", priorId: "F-1" };
  const out = merge({ findings: [stray], priors: [prior("F-1", "docs/a.md")], filed: { findings: [entry("docs/a.md", STALE)], notCovered: [] } });
  assert.ok(!out.includes(stray));
  assert.equal(priorOut(out, "F-1").claim, STALE.claim);
});

test("merge 5b: a finding on a prior routed elsewhere is kept as it is, and the script adds no outcome for that prior", () => {
  const routes = ["auditor", "recheck", "carried-unchanged", "carried-deferred", "carried-not-run"];
  const priors = routes.map((_, i) => {
    const { key, ...unkeyed } = prior(`F-${i + 1}`, `src/f${i}.ts`, { dimensions: ["bugs"] });
    return unkeyed;
  });
  const findings = priors.map((p) => ({ ...SECURITY, dimensions: ["bugs"], file: p.file, status: "still-open", priorId: p.id }));
  const out = merge({ findings, priors, routed: routes.map((r, i) => routeOf(priors[i].id, r)), scope: scopeWith(["docs", "bugs"]) });
  assert.equal(out.length, findings.length);
  for (const [i, f] of findings.entries()) assert.equal(out[i], f, routes[i]);
});

test("merge 6: a keyed prior whose doc is planned and verified-current resolves, keeping its claim", () => {
  const out = merge({ priors: [prior("F-1", "docs/a.md")], census: planned(["docs/a.md"]) });
  const f = priorOut(out, "F-1");
  assert.deepEqual(f, {
    dimensions: ["docs"], severity: "Minor", file: "docs/a.md", line: 1, claim: "never verified against the code it describes",
    evidence: "docs-sync: unstamped; sources: src/b.ts", failureScenario: "", verification: "docs-sync: verified current", cited: [{ path: "docs/a.md" }],
    status: "resolved", key: "docs-sync:docs/a.md", priorId: "F-1",
  });
});

test("merge 7: a keyed prior whose doc left the plan resolves as no longer planned", () => {
  const f = priorOut(merge({ priors: [prior("F-1", "docs/a.md")], census: planned(["docs/overview.md"]) }), "F-1");
  assert.deepEqual([f.status, f.verification], ["resolved", "docs-sync: no longer planned"]);
});

test("merge 7b: a keyed prior whose planned doc the census left out by its path resolves as left out, never as no longer planned", () => {
  const census = { ...planned(["docs/overview.md"]), unrecordable: ["~notes.md"] };
  for (const p of [prior("F-1", "~notes.md"), prior("F-1", "~notes.md", { key: "docs-budget:~notes.md" })]) {
    const f = priorOut(merge({ priors: [p], census }), "F-1");
    assert.deepEqual([f.status, f.verification], ["resolved", "docs-sync: path left out of the audit"], p.key);
  }
  assert.equal(priorOut(merge({ priors: [prior("F-1", "docs/a.md")], census }), "F-1").verification, "docs-sync: no longer planned");
});

for (const [scopePath, line] of [[".", "docs/a.md"], ["apps/web", "apps/web/docs/a.md"]]) {
  test(`merge 8: a keyed prior whose planned doc is missing on disk resolves as doc missing (scopePath ${scopePath})`, () => {
    const census = planned(["docs/overview.md"], { violations: [`planned-missing: ${line} is planned but missing on disk`] });
    const f = priorOut(merge({ priors: [prior("F-1", "docs/a.md")], census, scope: scopeWith(["docs"], { scopePath }) }), "F-1");
    assert.deepEqual([f.status, f.verification], ["resolved", "docs-sync: doc missing"]);
  });
}

test("merge 9: a keyed prior is carried-not-run when docs did not run, and runjson accepts the state", () => {
  const dir = mergeState({
    "findings.json": [], "census-findings.json": null, "census.json": planned([]), "scope.json": scopeWith(["bugs"]), "priors-routed.json": [routeOf("F-1")],
  });
  const r = cli("merge", "--state", dir, "--prior", priorFile([prior("F-1", "docs/a.md")]));
  assert.equal(r.status, 0, r.stderr);
  const [f] = readJson(path.join(dir, "findings.json"));
  assert.deepEqual([f.status, f.reason, f.verification, f.priorId], ["carried-not-run", "dimension not run", "not re-checked", "F-1"]);
  const out = path.join(dir, "out", "run.json");
  const run = spawnSync(process.execPath, [RUNJSON, "--state", dir, "--out", out], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});

const UNAVAILABLE = "not re-checked — docs-sync unavailable";
for (const [n, name, census] of [
  [10, "the plan is unusable", { scope: {}, docs: { docs: [], planError: "plan: docs-sync-plan must be 1 (got 9)" } }],
  [11, "the census is step 0's approximation", { docs: { docs: [] } }],
  [12, "the docs section errored", { scope: {}, errors: { docs: "boom" } }],
]) {
  test(`merge ${n}: a keyed prior is carried-unchanged when ${name}`, () => {
    const f = priorOut(merge({ priors: [prior("F-1", "docs/a.md")], census, filed: null }), "F-1");
    assert.deepEqual([f.status, f.verification, f.claim], ["carried-unchanged", UNAVAILABLE, "never verified against the code it describes"]);
  });
}

test("merge 13: a keyed prior resolves when the docs section ran without a plan", () => {
  const f = priorOut(merge({ priors: [prior("F-1", "docs/a.md")], census: { scope: {}, docs: { docs: [] } }, filed: null }), "F-1");
  assert.deepEqual([f.status, f.verification], ["resolved", "docs-sync plan removed"]);
});

test("merge 14: with no census-findings.json, the entries are recomputed — an unstamped doc stays open", () => {
  const census = { scope: {}, docs: { docs: [doc("docs/a.md", "unstamped", { sync: { sources: ["src/b.ts"] } })], plan: { ...PLAN } } };
  const dir = mergeState({ "findings.json": [], "census.json": census, "scope.json": scopeWith(), "priors-routed.json": [routeOf("F-1")] });
  assert.equal(cli("merge", "--state", dir, "--prior", priorFile([prior("F-1", "docs/a.md")])).status, 0);
  const [f] = readJson(path.join(dir, "findings.json"));
  assert.deepEqual([f.status, f.priorId, f.verification], ["still-open", "F-1", "census-verified"]);
});

test("merge 15: a left-scope prior resolves with its own severity and claim", () => {
  const p = { ...prior("F-9", "docs/DESIGN.md", { severity: "Important", claim: "the design doc names a removed view" }) };
  delete p.key;
  const f = priorOut(merge({ priors: [p], routed: [routeOf("F-9", "left-scope")] }), "F-9");
  assert.deepEqual([f.status, f.verification, f.severity, f.claim, "key" in f], [
    "resolved", "left docs scope (docs-sync plan)", "Important", "the design doc names a removed view", false,
  ]);
});

test("merge 16: with nothing to add or drop, a hand-formatted findings.json is not rewritten", () => {
  const text = `${JSON.stringify([BUGS, SECURITY, { ...BUGS, file: "src/z.ts" }])}\n`;
  const dir = mergeState({ "findings.json": text, "census-findings.json": null, "census.json": planned([]), "scope.json": scopeWith(["bugs"]), "priors-routed.json": [] });
  assert.equal(cli("merge", "--state", dir).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, "findings.json"), "utf8"), text);
});

test("merge 17: of two open priors with one key, the first is still open and the second a duplicate", () => {
  const out = merge({ priors: [prior("F-1", "docs/a.md"), prior("F-2", "docs/a.md")], filed: { findings: [entry("docs/a.md")], notCovered: [] } });
  assert.equal(out.length, 2);
  assert.equal(priorOut(out, "F-1").status, "still-open");
  const second = priorOut(out, "F-2");
  assert.deepEqual([second.status, second.verification], ["resolved", "docs-sync: duplicate of F-1"]);
});

test("merge 18: eight keyed Minors over 5892 source lines grade 42 E; resolved they grade 100 A", () => {
  const files = Array.from({ length: 8 }, (_, i) => `docs/d${i}.md`);
  const census = { ...planned([]), loc: { source: 5892, docs: 1000 } };
  const grade = (dir) => {
    assert.equal(spawnSync(process.execPath, [GRADE, "--state", dir], { encoding: "utf8" }).status, 0);
    const { docs } = readJson(path.join(dir, "grades.json"));
    return [docs.score, docs.grade];
  };

  const open = mergeState({ "findings.json": [], "census-findings.json": { findings: files.map((f) => entry(f)), notCovered: [] }, "census.json": census,
    "scope.json": scopeWith(), "priors-routed.json": [] });
  assert.equal(cli("merge", "--state", open).status, 0);
  assert.deepEqual(grade(open), [42, "E"]);

  const ids = files.map((_, i) => `F-${i + 1}`);
  const resolved = mergeState({ "findings.json": [], "census-findings.json": { findings: [], notCovered: [] }, "census.json": { ...census, docs: planned(files).docs },
    "scope.json": scopeWith(), "priors-routed.json": ids.map((id) => routeOf(id)) });
  assert.equal(cli("merge", "--state", resolved, "--prior", priorFile(files.map((f, i) => prior(ids[i], f)))).status, 0);
  assert.ok(readJson(path.join(resolved, "findings.json")).every((f) => f.status === "resolved"));
  assert.deepEqual(grade(resolved), [100, "A"]);
});

// --- layouts: the measure is per doc, so the plan's layout never changes the findings (spec §9) ----------------------------------------------------

test("an as-is plan yields the same per-doc findings as standard-1", () => {
  // One N9 repo measured before and after one further commit — two separate builds would differ in their baseline shas, which the claims name.
  const repo = makeDocsSyncRepo();
  const filed = () => fileFindings({ census: runCensus(repo.dir), scopePath: "." }).findings;
  const expected = filed();
  assert.equal(expected.length, 6);

  // Layout as-is, and no kind in the plan or any stamp. Each stamp keeps its `verified`, which stays an ancestor of HEAD.
  const plan = fs.readFileSync(path.join(repo.dir, "docs/.docs-sync.yml"), "utf8");
  repo.write("docs/.docs-sync.yml", plan.replace("layout: standard-1", "layout: as-is").replace(/^ {4}kind: .*\n/gm, ""));
  for (const rel of N9_DOCS) repo.write(rel, fs.readFileSync(path.join(repo.dir, rel), "utf8").replace(/^ {2}kind: .*\n/gm, ""));
  repo.commit("as-is");
  for (const rel of [...N9_DOCS, "docs/.docs-sync.yml"]) assert.doesNotMatch(fs.readFileSync(path.join(repo.dir, rel), "utf8"), /kind:/, rel);
  assert.equal(runCensus(repo.dir).docs.plan.layout, "as-is");

  assert.deepEqual(filed(), expected);
});

// --- tests-sync: a second keyed source, one Minor per coverage row that is not covered ---------------------------------------------------------------

const SHA_T = "abc1234".padEnd(40, "0");
const SHA_F = "def5678".padEnd(40, "0");
const PLAN_T = {
  path: ".tests-sync/plan.json", measured: SHA_T, planChanged: false, inputsChanged: [], inputsChangedCount: 0, suitesFailed: [],
  threshold: { lines: 80, branches: 70 }, counts: { covered: 1, below: 1, stale: 0, unmeasured: 1 },
};
const testsCensus = (coverage, plan = {}, extra = {}) => ({ scope: {}, tests: { plan: { ...PLAN_T, ...plan }, coverage }, ...extra });
const fresh = (plan = {}) => ({ source: "fresh", measured: SHA_F, ...plan });
const rows = (findings) => findings.map((f) => [f.file, f.line, f.claim, f.evidence]);
const unmeasured = (p, why) => ({ path: p, state: "unmeasured", why });

test("tests rows: one finding per state", () => {
  const coverage = [
    { path: "src/a.js", state: "below", loaded: true, lines: [70, 100], branches: [6, 10], uncovered: "12-15,20,31-33,40,41,50-52,60" },
    { path: "src/b.js", state: "below", loaded: false, lines: [0, 10], branches: [0, 2], uncovered: "1-10" },
    { path: "src/c.js", state: "covered", loaded: true, lines: [10, 10], branches: [4, 4], uncovered: "" },
    unmeasured("src/d.js", "no-snapshot"),
    unmeasured("src/e.js", "suites-failed"),
    unmeasured("src/f.js", "plan-changed"),
    unmeasured("src/g.js", "new"),
    unmeasured("src/h.js", "snapshot-unreadable"),
    { path: "src/i.js", state: "stale", why: "inputs", lines: [9, 10], branches: [4, 5] },
    { path: "src/n.js", state: "below", loaded: true, lines: [796, 1000], branches: [0, 0], uncovered: "5" },
    { path: "src/s.js", state: "stale", why: "source", lines: [50, 100], branches: [1, 4] },
    { path: "src/w.js", state: "weird" },
  ];
  const inputsChanged = ["t/1.test.js", "t/2.test.js", "t/3.test.js", "t/4.test.js", "t/5.test.js"];
  const census = testsCensus(coverage, {
    suitesFailed: ["unit", "e2e"], inputsChanged, inputsChangedCount: 7, snapshotError: "snapshot.json is not valid JSON: x",
  });
  const { findings } = fileFindings({ census, scopePath: "." });
  assert.deepEqual(rows(findings), [
    ["src/a.js", 12, "coverage below threshold: lines 70%, branches 60%", "tests-sync: abc1234; uncovered 12-15,20,31-33,40,41 (+2 more)"],
    ["src/b.js", 1, "never loaded by any suite", "tests-sync: abc1234; never loaded"],
    ["src/d.js", 1, "coverage never measured", "tests-sync: no snapshot"],
    ["src/e.js", 1, "coverage not measured: the snapshot records a failed suite", "tests-sync: suites failed in abc1234: unit, e2e"],
    ["src/f.js", 1, "coverage not measured since the plan changed", "tests-sync: plan changed since abc1234"],
    ["src/g.js", 1, "added since coverage was last measured", "tests-sync: not in snapshot abc1234"],
    ["src/h.js", 1, "coverage not measured: the snapshot cannot be read", "tests-sync: snapshot unreadable — snapshot.json is not valid JSON: x"],
    ["src/i.js", 1, "tests or runner config changed since coverage was measured at abc1234",
      "tests-sync: stale; inputs changed: t/1.test.js, t/2.test.js, t/3.test.js, t/4.test.js, t/5.test.js (+2 more); last lines 90%, branches 80%"],
    ["src/n.js", 5, "coverage below threshold: lines 79%, branches n/a", "tests-sync: abc1234; uncovered 5"],
    ["src/s.js", 1, "changed since coverage was measured at abc1234", "tests-sync: stale; last lines 50%, branches 25%"],
    ["src/w.js", 1, "tests-sync reports it weird", "tests-sync: weird"],
  ]);
  for (const f of findings) assert.deepEqual([f.key, f.severity], [`tests-sync:${f.file}`, "Minor"]);
});

test("tests rows: a known state with a why the script does not know falls back to the generic row", () => {
  const coverage = [unmeasured("src/u.js", "bogus"), { path: "src/t.js", state: "stale", why: "bogus" }];
  const { findings } = fileFindings({ census: testsCensus(coverage), scopePath: "." });
  assert.deepEqual(rows(findings), [
    ["src/t.js", 1, "tests-sync reports it stale", "tests-sync: stale"],
    ["src/u.js", 1, "tests-sync reports it unmeasured", "tests-sync: unmeasured"],
  ]);
});

test("tests rows: fresh wording", () => {
  const coverage = [
    { path: "src/a.js", state: "below", loaded: true, lines: [70, 100], branches: [6, 10], uncovered: "12-15" },
    { path: "src/b.js", state: "below", loaded: false, lines: [0, 10], branches: [0, 2], uncovered: "1-10" },
    unmeasured("src/e.js", "suites-failed"),
    unmeasured("src/g.js", "new"),
  ];
  const { findings } = fileFindings({ census: testsCensus(coverage, fresh({ suitesFailed: ["unit", "e2e"] })), scopePath: "." });
  assert.deepEqual(rows(findings), [
    ["src/a.js", 12, "coverage below threshold: lines 70%, branches 60%", "tests-sync: fresh def5678; uncovered 12-15"],
    ["src/b.js", 1, "never loaded by any suite", "tests-sync: fresh def5678; never loaded"],
    ["src/e.js", 1, "coverage not measured: a suite failed at def5678", "tests-sync: fresh measure at def5678, suites failed: unit, e2e"],
    ["src/g.js", 1, "not in the fresh coverage measure", "tests-sync: fresh measure at def5678 has no row"],
  ]);
});

test("tests bullets", () => {
  const three = [
    { path: "src/a.js", state: "covered", loaded: true, lines: [1, 1], branches: [0, 0], uncovered: "" },
    unmeasured("src/b.js", "new"),
    unmeasured("src/c.js", "new"),
  ];
  const bullets = (census) => fileFindings({ census, scopePath: "." }).notCovered;
  assert.deepEqual(bullets(testsCensus(three)), ["tests coverage from .tests-sync/snapshot.json measured at abc1234: 1/3 covered"]);
  assert.deepEqual(bullets(testsCensus(three, fresh())), ["tests coverage measured fresh at def5678: 1/3 covered"]);
  assert.deepEqual(bullets(testsCensus([unmeasured("src/b.js", "no-snapshot")], { measured: null, counts: { covered: 0, below: 0, stale: 0, unmeasured: 1 } })),
    ["tests-sync: no snapshot yet"]);
  assert.deepEqual(bullets(testsCensus([unmeasured("src/b.js", "snapshot-unreadable")],
    { measured: null, snapshotError: "snapshot.json is not valid JSON: x", counts: { covered: 0, below: 0, stale: 0, unmeasured: 1 } })), [],
  "an unreadable snapshot is not 'no snapshot yet'");
  assert.deepEqual(bullets(testsCensus(three, { suitesFailed: ["unit", "e2e"] })), [
    "tests coverage from .tests-sync/snapshot.json measured at abc1234: 1/3 covered",
    "tests-sync: snapshot abc1234 records failed suites: unit, e2e — coverage treated as unmeasured",
  ]);
  assert.deepEqual(bullets(testsCensus(three, fresh({ suitesFailed: ["unit"] }))), [
    "tests coverage measured fresh at def5678: 1/3 covered",
    "tests-sync: fresh measure at def5678 records failed suites: unit — coverage treated as unmeasured",
  ]);
  assert.deepEqual(fileFindings({ census: { scope: {}, tests: { planError: "coverage file unusable: not valid JSON" } }, scopePath: "." }), {
    findings: [],
    notCovered: ["tests-sync plan unusable — tests audited without it: coverage file unusable: not valid JSON"],
  });
  assert.deepEqual(fileFindings({ census: testsCensus([], { counts: { covered: 0, below: 0, stale: 0, unmeasured: 0 } }), scopePath: "." }), {
    findings: [],
    notCovered: ["tests coverage from .tests-sync/snapshot.json measured at abc1234: 0/0 covered"],
  });
  assert.deepEqual(fileFindings({ census: { scope: {}, tests: { runners: [] } }, scopePath: "." }), { findings: [], notCovered: [] });
});

const BELOW_A = { path: "src/a.js", state: "below", loaded: true, lines: [70, 100], branches: [6, 10], uncovered: "12-15" };
const bothCensus = () => ({ ...censusOf([doc("docs/a.md", "stale", { sync: { verified: B0, changed: ["src/b.ts"] } })]), tests: testsCensus([BELOW_A]).tests });

test("file mode runs only the sources whose dimension runs", () => {
  const census = bothCensus();
  const only = (dims) => fileFindings({ census, scopePath: ".", dims });
  const docsOnly = only({ docs: {} });
  assert.deepEqual(docsOnly.findings.map((f) => f.key), ["docs-sync:docs/a.md"]);
  assert.deepEqual(docsOnly.notCovered, [SCOPE_BULLET]);
  const testsOnly = only({ tests: {} });
  assert.deepEqual(testsOnly.findings.map((f) => f.key), ["tests-sync:src/a.js"]);
  assert.deepEqual(testsOnly.notCovered, ["tests coverage from .tests-sync/snapshot.json measured at abc1234: 1/1 covered"]);
  const all = only(undefined);
  assert.deepEqual(all.findings.map((f) => f.key), ["docs-sync:docs/a.md", "tests-sync:src/a.js"]);
  assert.deepEqual(all.notCovered, [SCOPE_BULLET, "tests coverage from .tests-sync/snapshot.json measured at abc1234: 1/1 covered"]);
});

const tPrior = (id, file, extra = {}) => prior(id, file, { dimensions: ["tests"], key: `tests-sync:${file}`, claim: "coverage never measured",
  evidence: "tests-sync: no snapshot", ...extra });
const tEntry = (file) => ({ key: `tests-sync:${file}`, severity: "Minor", file, line: 1, claim: "coverage never measured",
  evidence: "tests-sync: no snapshot" });

test("merge settles tests priors by prefix", () => {
  const settle = (opts) => {
    const out = merge({ priors: [tPrior("F-1", "src/a.js")], scope: scopeWith(["tests"]), filed: { findings: [], notCovered: [] }, ...opts });
    const f = priorOut(out, "F-1");
    return [f.status, f.verification, f.reason, f.dimensions];
  };
  const T = ["tests"];
  assert.deepEqual(settle({ scope: scopeWith(["docs"]), census: testsCensus([]) }), ["carried-not-run", "not re-checked", "dimension not run", T]);
  const UNAV = "not re-checked — tests-sync unavailable";
  for (const census of [
    { scope: {} },
    { scope: {}, tests: testsCensus([]).tests, errors: { tests: "boom" } },
    { tests: testsCensus([]).tests },
    { scope: {}, tests: { planError: "boom" } },
  ]) assert.deepEqual(settle({ census }), ["carried-unchanged", UNAV, undefined, T]);
  const covered = { path: "src/a.js", state: "covered", loaded: true, lines: [1, 1], branches: [0, 0], uncovered: "" };
  assert.deepEqual(settle({ census: testsCensus([covered]) }), ["resolved", "tests-sync: verified covered", undefined, T]);
  assert.deepEqual(settle({ census: testsCensus([]) }), ["resolved", "tests-sync: no longer in scope", undefined, T]);
  assert.deepEqual(settle({ census: { scope: {}, tests: { runners: [] } } }), ["resolved", "tests-sync plan removed", undefined, T]);
  assert.deepEqual(settle({ census: testsCensus([unmeasured("src/a.js", "no-snapshot")]), filed: { findings: [tEntry("src/a.js")], notCovered: [] } }),
    ["still-open", "census-verified", undefined, T]);

  const out = merge({ priors: [tPrior("F-1", "src/a.js"), tPrior("F-2", "src/a.js")], scope: scopeWith(["tests"]), census: testsCensus([]),
    filed: { findings: [tEntry("src/a.js")], notCovered: [] } });
  assert.deepEqual([priorOut(out, "F-1").status, priorOut(out, "F-1").dimensions], ["still-open", T]);
  assert.deepEqual([priorOut(out, "F-2").status, priorOut(out, "F-2").verification], ["resolved", "tests-sync: duplicate of F-1"]);
  const filedNew = merge({ scope: scopeWith(["tests"]), census: testsCensus([]), filed: { findings: [tEntry("src/b.js")], notCovered: [] } });
  assert.deepEqual([filedNew[0].dimensions, filedNew[0].status, filedNew[0].key], [T, "new", "tests-sync:src/b.js"]);
});

test("merge: two sources, one ran", () => {
  const census = { ...planned(["docs/a.md"]), tests: testsCensus([BELOW_A]).tests };
  const out = merge({ priors: [prior("F-1", "docs/a.md"), tPrior("F-2", "src/a.js")], census, filed: null, scope: scopeWith(["docs"]) });
  assert.deepEqual([priorOut(out, "F-1").status, priorOut(out, "F-1").verification], ["resolved", "docs-sync: verified current"]);
  assert.deepEqual([priorOut(out, "F-2").status, priorOut(out, "F-2").reason], ["carried-not-run", "dimension not run"]);
  assert.equal(out.length, 2);
});

test("merge: with no census-findings.json and tests run, the tests entries are computed from the census", () => {
  const out = merge({ priors: [tPrior("F-1", "src/a.js")], census: testsCensus([BELOW_A]), filed: null, scope: scopeWith(["tests"]) });
  assert.equal(out.length, 1);
  const f = priorOut(out, "F-1");
  assert.deepEqual([f.status, f.claim, f.line, f.dimensions], ["still-open", "coverage below threshold: lines 70%, branches 60%", 12, ["tests"]]);
});

test("dimOfKey maps a key's prefix to its dimension", () => {
  assert.deepEqual(["tests-sync:x", "docs-sync:x", "other:x"].map(dimOfKey), ["tests", "docs", "docs"]);
  assert.deepEqual(["deps:x", "deps:@a/b", "deps-behind", "deps-behindx", "depsx"].map(dimOfKey), ["dependencies", "dependencies", "dependencies", "docs", "docs"]);
});

// --- docs-budget priors settle apart from docs-sync priors ---------------------------------------------------------------------------------------

const budgetPrior = (id, file) => prior(id, file, { key: `docs-budget:${file}`, claim: "over its subsystem budget: 301/300 prose lines", evidence: "docs-sync: over-budget" });
const withBudget = (d, overBudget) => ({ ...d, lines: overBudget ? 301 : 100, budget: { max: 300, kind: "subsystem" }, ...(overBudget ? { overBudget: true } : {}) });

test("merge budget 1: a docs-budget prior settles as within budget, doc missing or no longer planned; one still over is re-filed", () => {
  const within = priorOut(merge({ priors: [budgetPrior("F-1", "docs/a.md")], census: { ...planned(["docs/a.md"]), docs: { ...planned(["docs/a.md"]).docs, docs: [withBudget(doc("docs/a.md", "current"), false)] } } }), "F-1");
  assert.deepEqual([within.status, within.verification, within.key], ["resolved", "docs-sync: within budget", "docs-budget:docs/a.md"]);
  const missing = (census) => priorOut(merge({ priors: [budgetPrior("F-1", "docs/a.md")], census }), "F-1");
  assert.equal(missing(planned(["docs/o.md"], { violations: ["planned-missing: docs/a.md is planned but missing on disk"] })).verification, "docs-sync: doc missing");
  assert.equal(missing(planned(["docs/o.md"])).verification, "docs-sync: no longer planned");
  const entryOver = { key: "docs-budget:docs/a.md", severity: "Minor", file: "docs/a.md", line: 1, claim: "over its subsystem budget: 301/300 prose lines", evidence: "docs-sync: over-budget; keep contracts, decisions and ops facts" };
  assert.equal(priorOut(merge({ priors: [budgetPrior("F-1", "docs/a.md")], filed: { findings: [entryOver], notCovered: [] } }), "F-1").status, "still-open");
});

test("merge budget 2: docs-sync and docs-budget priors on one doc settle independently, both ways", () => {
  const census = (a, b) => ({ scope: {}, docs: { plan: { ...PLAN, planned: 2 }, docs: [a, b] } });
  const priors = [prior("F-1", "a.md"), budgetPrior("F-2", "a.md"), budgetPrior("F-3", "b.md")];
  const entryOf = (key, claim) => ({ key, severity: "Minor", file: key.split(":")[1], line: 1, claim, evidence: "e" });
  const out = merge({
    priors, census: census(withBudget(doc("a.md", "current"), true), withBudget(doc("b.md", "current"), false)),
    filed: { findings: [entryOf("docs-budget:a.md", "over")], notCovered: [] },
  });
  assert.deepEqual([priorOut(out, "F-1").status, priorOut(out, "F-1").verification], ["resolved", "docs-sync: verified current"]);
  assert.equal(priorOut(out, "F-2").status, "still-open");
  assert.deepEqual([priorOut(out, "F-3").status, priorOut(out, "F-3").verification], ["resolved", "docs-sync: within budget"]);
  const mirror = merge({
    priors: priors.slice(0, 2), census: census(withBudget(doc("a.md", "stale"), false), withBudget(doc("b.md", "current"), false)),
    filed: { findings: [entryOf("docs-sync:a.md", "stale")], notCovered: [] },
  });
  assert.equal(priorOut(mirror, "F-1").status, "still-open");
  assert.deepEqual([priorOut(mirror, "F-2").status, priorOut(mirror, "F-2").verification], ["resolved", "docs-sync: within budget"]);
});

// ---- the dependencies source: <state>/dependencies.json, written by dependencies.mjs ----

const VITE = { key: "deps:vite", severity: "Important", file: "package.json", line: 7, claim: "vite 5.4.21 has known vulnerabilities: 1 critical (dev-only)",
  evidence: "deps: GHSA-p4f5-76q4-ffq7 (critical); patched in >=6.4.6; via vite" };
const BEHIND = { key: "deps-behind", severity: "Minor", file: "package.json", line: 1, claim: "2 direct dependencies are behind their latest version (2 major)",
  evidence: "deps: a 1.0.0 → 2.0.0, b 1.0.0 → 2.0.0" };
const DEPS_BULLET = "dependencies: 3 deprecated transitive packages not filed";
const depsRan = (findings = [VITE, BEHIND], notCovered = [DEPS_BULLET]) => ({ status: "ran", findings, notCovered });
const NOT_CHECKED = { status: "not-checked", reason: "pnpm audit timed out" };
const dPrior = (id, e, extra = {}) => prior(id, e.file, { dimensions: ["dependencies"], ...e, claim: `old ${e.claim}`, severity: "Minor", ...extra });
const depsScope = () => scopeWith(["dependencies"]);

test("file: the dependencies source comes after docs and tests, with its bullets", () => {
  const dims = scopeWith(["docs", "tests", "dependencies"]).dims;
  const without = fileFindings({ census: bothCensus(), scopePath: ".", dims });
  assert.deepEqual(fileFindings({ census: bothCensus(), scopePath: ".", dims, deps: depsRan() }), {
    findings: [...without.findings, VITE, BEHIND], notCovered: [...without.notCovered, DEPS_BULLET],
  });
  assert.equal(without.findings.length, 2);
});

test("file: a check that did not run, no file, or a dimension outside the scope files nothing", () => {
  const { dims } = depsScope();
  for (const deps of [NOT_CHECKED, null, undefined]) assert.deepEqual(fileFindings({ census: { scope: {} }, dims, deps }), { findings: [], notCovered: [] });
  assert.deepEqual(fileFindings({ census: { scope: {} }, dims: { bugs: dimEntry() }, deps: depsRan() }), { findings: [], notCovered: [] });
});

test("merge: a dependency finding is new, still open with this run's text and severity, or resolved in the words of its kind", () => {
  const texts = { "deps:vite": "deps: no longer vulnerable or deprecated", "deps-behind": "deps: no direct dependency behind" };
  for (const e of [VITE, BEHIND]) {
    const filed = { findings: [e], notCovered: [] };
    const base = { scope: depsScope(), deps: depsRan([e]) };
    const [fresh, ...rest] = merge({ ...base, filed });
    assert.deepEqual([rest.length, fresh.status, fresh.key, fresh.dimensions, fresh.priorId], [0, "new", e.key, ["dependencies"], undefined]);

    const open = merge({ ...base, filed, priors: [dPrior("F-1", e)] });
    assert.equal(open.length, 1);
    const f = priorOut(open, "F-1");
    assert.deepEqual([f.status, f.claim, f.evidence, f.severity, f.line, f.verification], ["still-open", e.claim, e.evidence, e.severity, e.line, "census-verified"]);

    const gone = priorOut(merge({ scope: depsScope(), deps: depsRan([]), priors: [dPrior("F-1", e)] }), "F-1");
    assert.deepEqual([gone.status, gone.verification, gone.claim, gone.key], ["resolved", texts[e.key], `old ${e.claim}`, e.key]);
  }
});

test("merge: a dependency prior is carried when the dimension did not run or its check is missing; a second prior with one key is a duplicate", () => {
  for (const e of [VITE, BEHIND]) {
    const priors = [dPrior("F-1", e)];
    const settle = (opts) => {
      const f = priorOut(merge({ priors, ...opts }), "F-1");
      return [f.status, f.verification, f.reason, f.dimensions];
    };
    const D = ["dependencies"];
    assert.deepEqual(settle({ scope: scopeWith(["docs"]), deps: null }), ["carried-not-run", "not re-checked", "dimension not run", D]);
    for (const deps of [null, undefined, NOT_CHECKED]) {
      assert.deepEqual(settle({ scope: depsScope(), deps }), ["carried-unchanged", "not re-checked — deps unavailable", undefined, D]);
    }
    const out = merge({ scope: depsScope(), deps: depsRan([e]), filed: { findings: [e], notCovered: [] }, priors: [...priors, dPrior("F-2", e)] });
    assert.equal(priorOut(out, "F-1").status, "still-open");
    assert.deepEqual([priorOut(out, "F-2").status, priorOut(out, "F-2").verification], ["resolved", "deps: duplicate of F-1"]);
  }
});

test("merge: docs and tests outcomes are the same with and without the dependencies source", () => {
  const census = { ...planned(["docs/a.md"]), tests: testsCensus([BELOW_A]).tests };
  const priors = [prior("F-1", "docs/a.md"), tPrior("F-2", "src/a.js")];
  const without = merge({ priors, census, filed: null, scope: scopeWith(["docs", "tests"]) });
  const withDeps = merge({ priors, census, filed: null, scope: scopeWith(["docs", "tests", "dependencies"]), deps: depsRan() });
  assert.deepEqual(withDeps.filter((f) => f.dimensions[0] !== "dependencies"), without);
  assert.deepEqual(withDeps.filter((f) => f.dimensions[0] === "dependencies").map((f) => f.key), ["deps:vite", "deps-behind"]);
});

test("CLI: both steps read <state>/dependencies.json when it is there", () => {
  const dir = mergeState({ "census.json": { scope: {} }, "scope.json": depsScope(), "dependencies.json": depsRan(), "findings.json": [], "priors-routed.json": [routeOf("F-1")] });
  assert.equal(cli("file", "--state", dir).status, 0);
  assert.deepEqual(readJson(path.join(dir, "census-findings.json")), { findings: [VITE, BEHIND], notCovered: [DEPS_BULLET] });
  const gone = { key: "deps:semver", file: "package.json", line: 3, claim: "semver 5.0.0 is deprecated", evidence: "deps: deprecated: old" };
  const r = cli("merge", "--state", dir, "--prior", priorFile([dPrior("F-1", gone)]));
  assert.equal(r.status, 0, r.stderr);
  const out = readJson(path.join(dir, "findings.json"));
  assert.deepEqual(out.map((f) => [f.key, f.status]), [["deps:vite", "new"], ["deps-behind", "new"], ["deps:semver", "resolved"]]);
  assert.equal(priorOut(out, "F-1").verification, "deps: no longer vulnerable or deprecated");

  fs.rmSync(path.join(dir, "dependencies.json"));
  assert.equal(cli("file", "--state", dir).status, 0);
  assert.deepEqual(readJson(path.join(dir, "census-findings.json")), { findings: [], notCovered: [] });
});

test("file: paths the run cannot record give one bullet, whatever dimensions run: the count and the first ten", () => {
  const bullet = (unrecordable, dims) => fileFindings({ census: { scope: {}, unrecordable }, scopePath: ".", dims }).notCovered;
  const two = ["2 files not audited: their paths cannot be recorded by the run: `a\\b.md`, `~notes.md`"];
  for (const dims of [undefined, { bugs: {} }, { docs: {}, tests: {}, dependencies: {} }]) assert.deepEqual(bullet(["a\\b.md", "~notes.md"], dims), two);
  assert.deepEqual(bullet(["~n.md"]), ["1 file not audited: its path cannot be recorded by the run: `~n.md`"]);
  const many = Array.from({ length: 12 }, (_, i) => `~${String(i).padStart(2, "0")}.md`);
  assert.deepEqual(bullet(many), [
    `12 files not audited: their paths cannot be recorded by the run: ${many.slice(0, 10).map((p) => `\`${p}\``).join(", ")} (+2 more)`,
  ]);
  assert.deepEqual(bullet(undefined), []);
});

test("file: a path with a line break stays on its bullet's one line", () => {
  const census = { scope: {}, unrecordable: ["src/a\n\n### Reading\nb.ts"] };
  assert.deepEqual(fileFindings({ census, scopePath: "." }).notCovered.slice(0, 1),
    ["1 file not audited: its path cannot be recorded by the run: `src/a\\n\\n### Reading\\nb.ts`"]);
});

test("file 10: folders left out by their name give one bullet, whatever dimensions run, after the one for unrecordable paths", () => {
  const bullets = (census, dims) => fileFindings({ census: { scope: {}, ...census }, scopePath: ".", dims }).notCovered;
  const one = "1 folder not audited, taken for build output or vendored code by its name: `dist`";
  for (const dims of [undefined, { bugs: {} }, { docs: {}, tests: {}, dependencies: {} }]) assert.deepEqual(bullets({ skippedDirs: ["dist"] }, dims), [one]);
  assert.deepEqual(bullets({ skippedDirs: ["dist", "go/vendor"] }), [
    "2 folders not audited, taken for build output or vendored code by their names: `dist`, `go/vendor`",
  ]);
  const many = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, "0")}/dist`);
  assert.deepEqual(bullets({ skippedDirs: many }), [
    `12 folders not audited, taken for build output or vendored code by their names: ${many.slice(0, 10).map((p) => `\`${p}\``).join(", ")} (+2 more)`,
  ]);
  assert.deepEqual(bullets({ skippedDirs: ["dist"], unrecordable: ["~n.md"] }), [
    "1 file not audited: its path cannot be recorded by the run: `~n.md`", one,
  ]);
  assert.deepEqual(bullets({}), []);
});

// The shell's file-size limit stands in for a full disk: the write fails part-way (EFBIG), after the first 20 KiB are out.
// The limit would cut the child's own coverage file short too, and one unreadable file fails a whole `--experimental-test-coverage` run, so it writes none.
test("a merge that dies mid-write leaves findings.json as it was", () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ ...BUGS, file: `src/f${i}.ts` }));
  const text = `${JSON.stringify(many, null, 2)}\n`;
  assert.ok(text.length > 2 * 20480, `${text.length} bytes is not past the limit`);
  const dir = mergeState({
    "findings.json": text, "census-findings.json": { findings: [entry("docs/a.md")], notCovered: [] }, "census.json": planned([]),
    "scope.json": scopeWith(["docs", "bugs"]), "priors-routed.json": [],
  });
  const limited = spawnSync("sh", ["-c", 'unset NODE_V8_COVERAGE; ulimit -f 40; exec "$@"', "sh", process.execPath, CLI, "merge", "--state", dir], { encoding: "utf8" });
  assert.notEqual(limited.status, 0);
  const left = fs.readFileSync(path.join(dir, "findings.json"), "utf8");
  assert.ok(left === text, `findings.json holds ${left.length} bytes of the ${text.length} it had`);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  assert.equal(cli("merge", "--state", dir).status, 0);
  const merged = JSON.parse(fs.readFileSync(path.join(dir, "findings.json"), "utf8"));
  assert.equal(merged.length, 201);
  assert.equal(merged.filter((f) => f.key === "docs-sync:docs/a.md").length, 1);
});
