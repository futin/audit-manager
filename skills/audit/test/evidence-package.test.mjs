// evidence-package.mjs: the host side of the evidence queue — staging one package atomically under AM_HOME/coverage/pending/, and listing the queue.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { digestInput, validateBatch } from "../evidence-schema.mjs";
import { EvidenceError, listPackages, projectKey, stagePackage } from "../evidence-package.mjs";

// No test may reach the developer's real home: every path below is under a fresh temp AM_HOME.
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evidence-pkg-")));
process.env.AM_HOME = path.join(ROOT, "default-home");
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let homes = 0;
const newHome = () => {
  const home = path.join(ROOT, `home-${++homes}`);
  fs.mkdirSync(home);
  return home;
};

const E1 = "11111111-1111-4111-8111-111111111111";
const KEY = projectKey("/repos/demo", ".");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** A small run with one row in most child tables. */
function batchFor(e = E1, extra = {}) {
  return {
    runs: [{ e, run_id: "2026-12-01-1", scope: ".", commit_sha: "abc123", dirty: false, git_mode: "git", captured_at: "2026-12-01T09:30:00.000Z", ...extra }],
    files: [{ file_id: 1, path: "src/a.js", lines: 10 }, { file_id: 2, path: "src/b.js", lines: 20 }],
    dimensions: [{ phase: "actual", dim: "bugs", mode: "full" }],
    shards: [{ phase: "actual", dim: "bugs", k: 1, dispatch_bytes: 100 }],
    assignments: [{ phase: "actual", dim: "bugs", k: 1, file_id: 1, position: 1 }, { phase: "actual", dim: "bugs", k: 1, file_id: 2, position: 2 }],
    agents: [{ agent_id: "agent-1", role: "auditor", dim: "bugs", k: 1, attempt: 1, accepted: true }],
    events: [{ agent_id: "agent-1", tool_id: "t1", ordinal: 1, tool_kind: "Read", outcome: "ok" }],
    event_files: [{ agent_id: "agent-1", tool_id: "t1", file_id: 1, kind: "read" }],
    spans: [{ agent_id: "agent-1", tool_id: "t1", fragment: 1, file_id: 1, lo: 1, hi: 10, confidence: "observed" }],
  };
}

const runPackage = (facts = batchFor(), over = {}) => ({ kind: "run", name: `run-${facts.runs[0].e}`, projectKey: KEY, scope: ".", facts, ...over });
const pending = (home) => path.join(home, "coverage", "pending");
const mode = (p) => fs.statSync(p).mode & 0o777;
/** Every file and directory name below `dir`, relative. */
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

test("staged atomically: a reader of pending/ sees no directory or a complete one, never .staging-* content under a final name", () => {
  const home = newHome();
  const name = `run-${E1}`;
  let seenMidway = null;
  const result = stagePackage(home, runPackage(), {
    beforeRename(stagingDir) {
      // Everything is written and synced, under a .staging-* name only.
      seenMidway = { final: fs.existsSync(path.join(pending(home), name)), staging: path.basename(stagingDir), files: fs.readdirSync(stagingDir).sort() };
    },
  });
  assert.equal(result, "staged");
  assert.equal(seenMidway.final, false);
  assert.match(seenMidway.staging, /^\.staging-[0-9a-f]{16,}$/);
  assert.deepEqual(seenMidway.files, ["facts.json", "manifest.json"]);
  assert.deepEqual(fs.readdirSync(pending(home)), [name]);
  assert.deepEqual(fs.readdirSync(path.join(pending(home), name)).sort(), ["facts.json", "manifest.json"]);

  // A failure before the rename leaves neither the final name nor the staging directory.
  const other = newHome();
  assert.throws(() => stagePackage(other, runPackage(), { beforeRename() { throw new Error("crash before rename"); } }), /crash before rename/);
  assert.deepEqual(fs.readdirSync(pending(other)), []);
});

test("identical restage unchanged: the same facts staged again, at another time, leave the first package as it was", () => {
  const home = newHome();
  assert.equal(stagePackage(home, runPackage(), { now: new Date("2026-12-01T10:00:00Z") }), "staged");
  const dir = path.join(pending(home), `run-${E1}`);
  const manifest = fs.readFileSync(path.join(dir, "manifest.json"), "utf8");
  // Row order is not part of the facts.
  const reordered = batchFor();
  reordered.files.reverse();
  assert.equal(stagePackage(home, runPackage(reordered), { now: new Date("2026-12-02T10:00:00Z") }), "unchanged");
  assert.equal(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"), manifest);
  assert.deepEqual(fs.readdirSync(pending(home)), [`run-${E1}`]);
});

test("conflicting restage refused: the same name with another digest throws and keeps the staged package", () => {
  const home = newHome();
  stagePackage(home, runPackage());
  const dir = path.join(pending(home), `run-${E1}`);
  const before = tree(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]);
  assert.throws(() => stagePackage(home, runPackage(batchFor(E1, { commit_sha: "def456" }))), (err) => err instanceof EvidenceError && err.code === "EVIDENCE_CONFLICT");
  // Another project key is another digest too.
  assert.throws(() => stagePackage(home, runPackage(batchFor(), { projectKey: projectKey("/repos/other", ".") })), { code: "EVIDENCE_CONFLICT" });
  assert.deepEqual(tree(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]), before);
  assert.deepEqual(fs.readdirSync(pending(home)), [`run-${E1}`]);
});

test("manifest digest and length: the manifest names the facts file's SHA-256 and byte length and the facts digest, never a path", () => {
  const home = newHome();
  stagePackage(home, runPackage(), { now: new Date("2026-12-01T10:00:00.000Z") });
  const dir = path.join(pending(home), `run-${E1}`);
  const bytes = fs.readFileSync(path.join(dir, "facts.json"));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const { rows } = validateBatch(batchFor());
  assert.deepEqual(manifest, {
    package: 1,
    kind: "run",
    name: `run-${E1}`,
    projectKey: KEY,
    stagedAt: "2026-12-01T10:00:00.000Z",
    digest: sha256(digestInput("run", KEY, rows)),
    facts: { sha256: sha256(bytes), length: bytes.length },
  });
  // The facts file is the canonical Batch: every column present, `e` filled in.
  assert.deepEqual(JSON.parse(bytes.toString("utf8")), rows);
});

test("owner-only permissions: 0700 directories and 0600 files, even under a permissive umask and over a pre-existing 0755 coverage folder", () => {
  const home = newHome();
  fs.mkdirSync(path.join(home, "coverage"), { mode: 0o755 });
  fs.chmodSync(path.join(home, "coverage"), 0o755);
  const old = process.umask(0);
  try {
    stagePackage(home, runPackage());
  } finally {
    process.umask(old);
  }
  const dir = path.join(pending(home), `run-${E1}`);
  assert.equal(mode(path.join(home, "coverage")), 0o700);
  assert.equal(mode(pending(home)), 0o700);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, "manifest.json")), 0o600);
  assert.equal(mode(path.join(dir, "facts.json")), 0o600);
});

test("reject links in the home path: a linked coverage/ or pending/ folder, or a linked package, is refused and nothing is written through it", () => {
  const elsewhere = path.join(ROOT, "elsewhere");
  fs.mkdirSync(elsewhere);

  const linkedCoverage = newHome();
  fs.symlinkSync(elsewhere, path.join(linkedCoverage, "coverage"));
  assert.throws(() => stagePackage(linkedCoverage, runPackage()), { code: "EVIDENCE_PATH" });

  const linkedPending = newHome();
  fs.mkdirSync(path.join(linkedPending, "coverage"));
  fs.symlinkSync(elsewhere, pending(linkedPending));
  assert.throws(() => stagePackage(linkedPending, runPackage()), { code: "EVIDENCE_PATH" });
  assert.throws(() => listPackages(linkedPending), { code: "EVIDENCE_PATH" });

  const linkedPackage = newHome();
  fs.mkdirSync(pending(linkedPackage), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(pending(linkedPackage), `run-${E1}`));
  assert.throws(() => stagePackage(linkedPackage, runPackage()), { code: "EVIDENCE_PATH" });

  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("malicious scope: the project key is a 64-hex digest and no scope text reaches a name or path", () => {
  const scope = "weird scope/$(touch pwned);'\"*?<>|";
  const key = projectKey("/repos/demo", scope);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.match(projectKey("/repos/demo", "../../../etc/passwd"), /^[0-9a-f]{64}$/);
  assert.notEqual(key, projectKey("/repos/demo", "."));
  assert.equal(key, sha256(JSON.stringify(["/repos/demo", scope])));
  assert.throws(() => projectKey("relative/repo", "."), { code: "EVIDENCE_INVALID" });

  const home = newHome();
  stagePackage(home, runPackage(batchFor(E1, { scope }), { projectKey: key, scope }));
  const names = tree(home);
  for (const piece of ["weird", "pwned", "$(", "*", "?", "<", "|"]) assert.ok(!names.some((n) => n.includes(piece)), `${piece} reached ${names.join(", ")}`);
  const manifest = fs.readFileSync(path.join(pending(home), `run-${E1}`, "manifest.json"), "utf8");
  assert.ok(!manifest.includes("weird"), "the manifest carries the scope text");

  // The name is a grammar, not free text, and the facts must describe the scope and run they are staged for.
  assert.throws(() => stagePackage(newHome(), runPackage(batchFor(), { name: "run-../../evil" })), { code: "EVIDENCE_INVALID" });
  assert.throws(() => stagePackage(newHome(), runPackage(batchFor(), { name: `run-${E1.replace("1", "2")}` })), { code: "EVIDENCE_INVALID" });
  assert.throws(() => stagePackage(newHome(), runPackage(batchFor(), { scope: "other" })), { code: "EVIDENCE_INVALID" });
  assert.throws(() => stagePackage(newHome(), runPackage(batchFor(), { projectKey: "not-a-key" })), { code: "EVIDENCE_INVALID" });
  assert.throws(() => stagePackage(newHome(), runPackage(batchFor(), { kind: "mystery" })), { code: "EVIDENCE_INVALID" });
});

test("no absolute paths in facts: a path column, a free-text column or an upgrade's facts naming an absolute location is refused before staging", () => {
  const cases = [
    (b) => (b.files[0].path = "/Users/someone/repo/src/a.js"),
    (b) => (b.files[0].path = "C:\\repo\\a.js"),
    (b) => (b.files[0].path = "src/../../outside.js"),
    (b) => (b.runs[0].surface = "/Users/someone/.claude/projects/x"),
    (b) => (b.runs[0].scope = "/Users/someone/repo"),
    (b) => (b.agents[0].session_id = "~/.claude/session"),
    (b) => (b.events[0].outcome = "file:///etc/passwd"),
  ];
  for (const change of cases) {
    const home = newHome();
    const facts = batchFor();
    change(facts);
    assert.throws(() => stagePackage(home, runPackage(facts, { scope: facts.runs[0].scope })), (err) => {
      assert.equal(err.code, "EVIDENCE_INVALID");
      assert.doesNotMatch(err.message, /someone|outside|passwd/, "the error echoes the value");
      return true;
    }, String(change));
    assert.deepEqual(listPackages(home), { pending: [], rejected: [] });
  }
  const home = newHome();
  const upgrade = { kind: "upgrade", name: `upgrade-${E1}-2`, projectKey: KEY, scope: ".", facts: { ledger_status: "written", note: { where: "/tmp/x" } } };
  assert.throws(() => stagePackage(home, upgrade), { code: "EVIDENCE_INVALID" });
  assert.equal(stagePackage(home, { ...upgrade, facts: { ledger_status: "written" } }), "staged");
});

test("listPackages: pending packages oldest first with kind and stagedAt, unreadable ones as incomplete, rejected ones with their code; .staging-* never listed", () => {
  const home = newHome();
  assert.deepEqual(listPackages(home), { pending: [], rejected: [] });
  const E2 = "22222222-2222-4222-8222-222222222222";
  stagePackage(home, runPackage(batchFor(E2)), { now: new Date("2026-12-01T10:00:00.000Z") });
  stagePackage(home, runPackage(), { now: new Date("2026-12-01T11:00:00.000Z") });
  fs.mkdirSync(path.join(pending(home), ".staging-abc"));
  fs.mkdirSync(path.join(pending(home), `run-33333333-3333-4333-8333-333333333333`));
  const rejected = path.join(home, "coverage", "rejected", `run-${E1}-2`);
  fs.mkdirSync(rejected, { recursive: true });
  fs.writeFileSync(path.join(rejected, "reason.json"), JSON.stringify({ code: "conflict" }));
  assert.deepEqual(listPackages(home), {
    pending: [
      { name: `run-${E2}`, kind: "run", stagedAt: "2026-12-01T10:00:00.000Z" },
      { name: `run-${E1}`, kind: "run", stagedAt: "2026-12-01T11:00:00.000Z" },
      { name: "run-33333333-3333-4333-8333-333333333333", kind: null, stagedAt: null, incomplete: true },
    ],
    rejected: [{ name: `run-${E1}-2`, code: "conflict" }],
  });
});

test("home defaults to AM_HOME, the registry's folder", () => {
  stagePackage(undefined, runPackage());
  assert.deepEqual(fs.readdirSync(path.join(process.env.AM_HOME, "coverage", "pending")), [`run-${E1}`]);
});
