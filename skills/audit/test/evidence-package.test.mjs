// evidence-package.mjs: the host side of the evidence queue — staging one package atomically under AM_HOME/coverage/pending/, and listing the queue.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import "./tmp-cleanup.mjs";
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
const readManifestDigest = (home, name) => JSON.parse(fs.readFileSync(path.join(pending(home), name, "manifest.json"), "utf8")).digest;
const stagePackageDigest = (facts) => {
  const other = newHome();
  stagePackage(other, runPackage(facts));
  return readManifestDigest(other, `run-${facts.runs[0].e}`);
};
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
  const good = { e: E1, attempt: 2, attempt_digest: sha256("attempt"), ledger_status: "written", ledger_digest: sha256("ledger") };
  const upgrade = { kind: "upgrade", name: `upgrade-${E1}-2`, projectKey: KEY, scope: ".", facts: { ...good, note: { where: "/tmp/x" } } };
  assert.throws(() => stagePackage(home, upgrade), { code: "EVIDENCE_INVALID" });
  // Upgrade facts must be this package's own: another e or attempt, or the wrong shape, is refused like a run's facts for another run.
  for (const facts of [{ ...good, e: "22222222-2222-4222-8222-222222222222" }, { ...good, attempt: 3 }, { ledger_status: "written" }]) {
    assert.throws(() => stagePackage(home, { ...upgrade, facts }), { code: "EVIDENCE_INVALID" }, JSON.stringify(facts));
  }
  assert.deepEqual(listPackages(home), { pending: [], rejected: [] });
  assert.equal(stagePackage(home, { ...upgrade, facts: good }), "staged");
});

test("rename race: a package that appears under the final name before the rename settles by digest and leaves no staging directory", () => {
  const same = newHome();
  const name = `run-${E1}`;
  const racing = (home, facts) => stagePackage(home, runPackage(), {
    beforeRename() {
      stagePackage(home, runPackage(facts));
    },
  });
  assert.equal(racing(same, batchFor()), "unchanged");
  assert.deepEqual(fs.readdirSync(pending(same)), [name]);

  const other = newHome();
  assert.throws(() => racing(other, batchFor(E1, { dirty: true })), { code: "EVIDENCE_CONFLICT" });
  assert.deepEqual(fs.readdirSync(pending(other)), [name], "the rival package is kept, no .staging-* is left");
  assert.equal(readManifestDigest(other, name), stagePackageDigest(batchFor(E1, { dirty: true })));
});

test("a fresh home where coverage/pending is made by a concurrent stager first: EEXIST is tolerated, not thrown raw", () => {
  const home = newHome();
  const realMkdir = fs.mkdirSync;
  let raced = 0;
  fs.mkdirSync = (p, ...rest) => {
    if (p === pending(home) && !raced++) {
      realMkdir(p, ...rest); // the other stager wins
      const err = new Error("EEXIST: file already exists");
      err.code = "EEXIST";
      throw err;
    }
    return realMkdir(p, ...rest);
  };
  try {
    assert.equal(stagePackage(home, runPackage()), "staged");
  } finally {
    fs.mkdirSync = realMkdir;
  }
  assert.equal(raced, 1);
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

test("a drive-letter lookalike: `c:x.md` is a relative name, `c:/x` and `c:` are absolute; the database CHECK agrees (test/server/coverage-ingest.test.ts)", () => {
  const withPath = (p) => ({ ...batchFor(), files: [{ file_id: 1, path: p, lines: 10 }] });
  assert.equal(validateBatch(withPath("c:x.md")).rows.files[0].path, "c:x.md");
  for (const abs of ["c:/x", "C:\\x", "c:"]) assert.throws(() => validateBatch(withPath(abs)), undefined, abs);
});

test("structure: a batch the tables cannot hold is refused by table, row and column, and never staged", () => {
  const cases = [
    ["an unknown table", (b) => (b.shard = []), /unknown table "shard"$/],
    ["no runs table", (b) => delete b.runs, /runs must hold exactly one row$/],
    ["an empty runs table", (b) => (b.runs = []), /runs must hold exactly one row$/],
    ["two runs", (b) => b.runs.push({ ...b.runs[0] }), /runs must hold exactly one row$/],
    ["an unknown column", (b) => (b.files[1].linez = 20), /files\[1\] has unknown column "linez"$/],
    ["a row of another run", (b) => (b.agents[0].e = "22222222-2222-4222-8222-222222222222"), /agents\[0\] belongs to another run$/],
    ["a required column left out", (b) => delete b.files[1].path, /files\[1\]\.path is required$/],
    ["a required column set to null", (b) => (b.events[0].ordinal = null), /events\[0\]\.ordinal is required$/],
    ["a span that ends before it starts", (b) => Object.assign(b.spans[0], { lo: 20, hi: 10 }), /spans\[0\] has lo > hi$/],
  ];
  for (const [what, change, message] of cases) {
    const facts = batchFor();
    change(facts);
    assert.throws(() => validateBatch(facts), { name: "BatchError", message }, what);
    const home = newHome();
    assert.throws(() => stagePackage(home, { ...runPackage(), facts }), { code: "EVIDENCE_INVALID" }, what);
    assert.deepEqual(listPackages(home), { pending: [], rejected: [] }, what);
  }
  // The nearest legal shapes: a row naming its own run, and a span of one line.
  const facts = batchFor();
  facts.agents[0].e = E1;
  Object.assign(facts.spans[0], { lo: 10, hi: 10 });
  assert.doesNotThrow(() => validateBatch(facts));
});

test("a calendar-invalid instant is refused, not rolled over: 2026-02-30 fails, 2026-02-28 passes", () => {
  const at = (t) => validateBatch(batchFor(E1, { captured_at: t }));
  assert.throws(() => at("2026-02-30T00:00:00Z"));
  assert.doesNotThrow(() => at("2026-02-28T00:00:00Z"));
});
