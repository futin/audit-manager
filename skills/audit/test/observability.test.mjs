// Checkpoint A of the audit-observability plan: capture and the next-run preview, end to end through the skill's own CLIs. The frozen pre-feature
// scenario (fixture-observability/scenario.mjs, baseline.json) runs through every step /audit deep now takes — state claim, inventory, attempts,
// destination claim, run.json with the evidence id, record's publication — and its ledger, scores and dispatch bytes must still equal what the skill
// produced before the feature. A second fixture loses one auditor, so its published run must say that shard has no accepted transcript.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./tmp-cleanup.mjs";
import { TABLES, UUID } from "../evidence-schema.mjs";
import { listPackages } from "../evidence-package.mjs";
import { serializeLedger } from "../ledger.mjs";
import {
  BASELINE_REVISION, CURRENT_SKILL, buildMissingShardScenario, differingOutputs, readBaseline, runObservedScenario, withoutSecurityContract,
} from "./fixture-observability/scenario.mjs";

function tmp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-observability-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const amHome = path.join(root, "am-home");
  fs.mkdirSync(amHome);
  return { root, amHome };
}

const pendingDir = (amHome) => path.join(amHome, "coverage", "pending");
const factsOf = (amHome, e) => JSON.parse(fs.readFileSync(path.join(pendingDir(amHome), `run-${e}`, "facts.json"), "utf8"));

/** Every table's rows keyed by its primary key, minus the evidence id the server adds at ingest: a repeated key is a duplicate membership. */
function duplicateKeys(facts) {
  const dupes = [];
  for (const table of TABLES) {
    const rows = facts[table.name];
    if (!Array.isArray(rows)) continue;
    const cols = table.primaryKey.filter((c) => c !== "e");
    const seen = new Set();
    for (const row of rows) {
      const key = JSON.stringify(cols.map((c) => row[c] ?? null));
      if (seen.has(key)) dupes.push(`${table.name} ${key}`);
      seen.add(key);
    }
  }
  return dupes;
}

test("compatibility: the full new path leaves the ledger, the scores and every dispatch byte as the pre-feature skill wrote them", async (t) => {
  const baseline = readBaseline();
  assert.equal(baseline.revision, BASELINE_REVISION);
  const { root, amHome } = tmp(t);
  const r = await runObservedScenario({ root, amHome });

  assert.deepEqual(differingOutputs(withoutSecurityContract(baseline.outputs), withoutSecurityContract(r.outputs)), []);
  assert.deepEqual(Object.keys(r.outputs.dispatch), Object.keys(baseline.outputs.dispatch), "the same dispatch files, no more and no fewer");

  // …and the run was captured: one package under its evidence id, nothing missing, preview and ledger recorded.
  assert.match(r.evidenceId, UUID);
  assert.deepEqual(listPackages(amHome).pending.map((p) => p.name), [`run-${r.evidenceId}`]);
  const facts = factsOf(amHome, r.evidenceId);
  assert.equal(facts.runs.length, 1);
  assert.equal(facts.runs[0].run_id, r.runId);
  assert.equal(facts.runs[0].ledger_status, "written");
  assert.equal(facts.runs[0].preview_status, "available");
  assert.deepEqual(facts.issues, []);
  assert.deepEqual(facts.shards.filter((s) => s.phase === "actual").map((s) => `${s.dim}/${s.k}:${s.status}`).sort(),
    ["architecture/1:reported", "bugs/1:reported", "security/1:reported"]);
  assert.deepEqual(duplicateKeys(facts), []);
});

test("compatibility check bites: a deliberate one-byte difference in a dispatch file, the ledger or the scores is reported by name", () => {
  const { outputs } = readBaseline();
  const flip = (s) => (s[0] === "#" ? "%" : "#") + s.slice(1);
  const [first] = Object.keys(outputs.dispatch);
  assert.ok(first, "the baseline holds dispatch files");
  assert.deepEqual(differingOutputs(outputs, { ...outputs, dispatch: { ...outputs.dispatch, [first]: flip(outputs.dispatch[first]) } }), [`dispatch/${first}`]);
  assert.deepEqual(differingOutputs(outputs, { ...outputs, ledger: `${outputs.ledger} ` }), ["ledger"]);
  assert.deepEqual(differingOutputs(outputs, { ...outputs, grades: flip(outputs.grades) }), ["grades"]);
  const { [first]: _dropped, ...fewer } = outputs.dispatch;
  assert.deepEqual(differingOutputs(outputs, { ...outputs, dispatch: fewer }), [`dispatch/${first}`]);

  // The exemption covers security's own contract text and nothing beside it.
  const base = withoutSecurityContract(outputs);
  const differing = (changed) => differingOutputs(base, withoutSecurityContract({ ...outputs, ...changed }));
  /** The ledger with `edit` applied to src/parse.js's entry for `dim`, in the ledger's own byte layout. */
  const ledger = (dim, edit) => {
    const parsed = JSON.parse(outputs.ledger);
    edit(parsed.entries["src/parse.js"][dim]);
    return serializeLedger(parsed);
  };
  assert.equal(ledger("security", () => {}), outputs.ledger, "an unedited round trip is byte for byte the baseline ledger");
  const bugs = "dispatch-bugs.md";
  assert.deepEqual(differing({ dispatch: { ...outputs.dispatch, [bugs]: flip(outputs.dispatch[bugs]) } }), [`dispatch/${bugs}`]);
  assert.deepEqual(differing({ ledger: ledger("security", (e) => (e.kind = "read")) }), ["ledger"]);
  assert.deepEqual(differing({ ledger: ledger("bugs", (e) => (e.tpl = "0".repeat(64))) }), ["ledger"]);
  assert.deepEqual(differing({ ledger: ledger("security", (e) => (e.tpl = "0".repeat(64))) }), []);
});

test("the copied verification line is the exact command, and running it from the project agrees with the saved preview", async (t) => {
  const { root, amHome } = tmp(t);
  const r = await runObservedScenario({ root, amHome });
  const line = r.recordOut.trim().split("\n").at(-1);
  assert.equal(line, `verify: node ${path.join(fs.realpathSync(CURRENT_SKILL), "verify-preview.mjs")} . --evidence ${r.evidenceId}`);
  const out = r.node("verify-preview.mjs", [".", "--evidence", r.evidenceId], { cwd: r.repo });
  assert.match(out, /agrees with the saved preview/);
  assert.deepEqual(listPackages(amHome).pending.map((p) => p.name), [`run-${r.evidenceId}`], "the check stages nothing");
});

test("missing shard: a lost auditor's shard is published as dispatched with no accepted transcript, and the run's evidence as incomplete", async (t) => {
  const { amHome } = tmp(t);
  const { runId, evidenceId } = await buildMissingShardScenario(amHome);
  assert.match(evidenceId, UUID);
  assert.match(runId, /^\d{8}T\d{6}-[0-9a-f]{7}$/);
  assert.deepEqual(listPackages(amHome).pending.map((p) => p.name), [`run-${evidenceId}`]);
  const facts = factsOf(amHome, evidenceId);
  assert.equal(facts.runs[0].run_id, runId);

  const actual = Object.fromEntries(facts.shards.filter((s) => s.phase === "actual").map((s) => [s.dim, s.status]));
  assert.deepEqual(actual, { architecture: "reported", bugs: "reported", security: "dispatched" });
  assert.deepEqual(facts.issues.map((i) => [i.code, i.phase, i.dim]), [["evidence_missing", "actual", "security"]], "the gap is the only issue");
  const lost = facts.agents.find((a) => a.dim === "security");
  assert.equal(lost.accepted, false, "an unaccepted attempt never fills the shard");
  assert.ok(facts.agents.filter((a) => a.dim !== "security").every((a) => a.accepted && a.status === "captured"));
  assert.equal(facts.decisions.some((d) => d.phase === "actual" && d.dim === "security" && d.resulting_kind === "read"), false,
    "nothing in the lost shard is credited as read");
  assert.deepEqual(duplicateKeys(facts), []);
});

test("interrupted publication then resume: one package, one evidence id, no duplicate membership, and the pre-feature outputs", async (t) => {
  const baseline = readBaseline();
  const seen = new Set();
  for (const at of ["afterJournal", "afterLedger", "afterStage"]) {
    const { root, amHome } = tmp(t);
    const r = await runObservedScenario({ root, amHome, interruptAt: at });
    assert.deepEqual(differingOutputs(withoutSecurityContract(baseline.outputs), withoutSecurityContract(r.outputs)), [], at);
    assert.deepEqual(listPackages(amHome).pending.map((p) => p.name), [`run-${r.evidenceId}`], `${at}: exactly one package`);
    assert.deepEqual(listPackages(amHome).rejected, [], at);
    const facts = factsOf(amHome, r.evidenceId);
    assert.equal(facts.runs.length, 1, at);
    assert.equal(facts.runs[0].ledger_status, "written", at);
    assert.deepEqual(duplicateKeys(facts), [], at);
    assert.equal(seen.has(r.evidenceId), false, `${at}: every run has its own evidence id`);
    seen.add(r.evidenceId);
  }
});
