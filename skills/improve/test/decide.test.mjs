import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { commitManyFiles, makeTmpRepo } from "../../audit/test/helpers.mjs";
import { decide, reusableRecord } from "../decide.mjs";

const CLI = path.join(import.meta.dirname, "..", "decide.mjs");
const git = (dir, ...args) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const finding = (id, status, extra = {}) => ({ id, severity: "Important", dimensions: ["docs"], file: "a.md", line: 3, claim: `claim ${id}`, status, ...extra });
const record = ({ score = 80, findings = [], commit = null, tier = "deep", dimensions } = {}) => ({
  commit,
  tier,
  dimensions: dimensions ?? { docs: { score, buckets: { readShare: 1 } } },
  findings,
});

/** A git repo (fixture + audits/) and a writer for run records. */
function fixture() {
  const { dir } = makeTmpRepo({ git: true });
  const audits = path.join(dir, "audits");
  fs.mkdirSync(audits, { recursive: true });
  const write = (name, run) => fs.writeFileSync(path.join(audits, name), JSON.stringify(run));
  return { dir, write, head: () => git(dir, "rev-parse", "HEAD") };
}

const P = "2026-12-04-audit-3.json";
const N = "2026-12-04-audit-4.json";
const base = { repoDir: undefined, dim: "docs", target: 90 };

test("score at or above target is reached with no open list", () => {
  const f = fixture();
  f.write(N, record({ score: 92, findings: [finding("F1", "new")] }));
  const r = decide({ ...base, repoDir: f.dir });
  assert.equal(r.stop, "reached");
  assert.deepEqual(r.open, []);
  assert.equal(r.score, 92);
  assert.equal(r.grade, "A");
  assert.equal(r.run, N);
});

test("the newest record is the one with the highest run id, not the highest number", () => {
  const f = fixture();
  f.write("2026-12-09-audit.json", { runId: "20261209T150000Z-aaaa", ...record({ score: 92 }) });
  f.write("2026-12-09-audit-2.json", { runId: "20261209T080000Z-aaaa", ...record({ dimensions: {} }) });
  const r = decide({ ...base, repoDir: f.dir });
  assert.equal(r.run, "2026-12-09-audit.json");
  assert.equal(r.stop, "reached");
});

test("score exactly at the target is reached; one point under is not", () => {
  const f = fixture();
  f.write(N, record({ score: 90, findings: [finding("F1", "new")] }));
  const at = decide({ ...base, repoDir: f.dir });
  assert.equal(at.stop, "reached");
  assert.deepEqual(at.open, []);
  assert.equal(at.score, 90);
  f.write(N, record({ score: 89, findings: [finding("F1", "new")] }));
  const under = decide({ ...base, repoDir: f.dir });
  assert.equal(under.stop, null);
  assert.equal(under.open.length, 1);
});

test("stall rule: nothing resolved and score not up", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new")] }));
  f.write(N, record({ score: 80, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P }).stop, "stalled");
  f.write(N, record({ score: 70, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P }).stop, "stalled");
});

test("a round that resolved something continues, even with a lower score", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new"), finding("F2", "new")] }));
  f.write(N, record({ score: 70, findings: [finding("F1", "resolved"), finding("F2", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P }).stop, null);
});

test("nothing resolved but the score rose continues", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new")] }));
  f.write(N, record({ score: 85, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P }).stop, null);
});

test("--prev given as an absolute path works", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new")] }));
  f.write(N, record({ score: 80, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: path.join(f.dir, "audits", P) }).stop, "stalled");
});

test("never stalled without prev or with final", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new")] }));
  f.write(N, record({ score: 80, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir }).stop, null);
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P, final: true }).stop, null);
});

test("CLI: --prev reaches the stall rule, and --final turns it off", () => {
  const f = fixture();
  f.write(P, record({ score: 80, findings: [finding("F1", "new")] }));
  f.write(N, record({ score: 80, findings: [finding("F1", "still-open")] }));
  const stop = (...extra) => JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--target", "90", ...extra], { encoding: "utf8" })).stop;
  assert.equal(stop(), null);
  assert.equal(stop("--prev", P), "stalled");
  assert.equal(stop("--prev", P, "--final"), null);
});

test("no run record at all is failed, with no run named", () => {
  const f = fixture();
  assert.deepEqual(decide({ ...base, repoDir: f.dir }), { run: null, reused: false, score: null, grade: null, stop: "failed", reason: "no run record", open: [] });
});

test("no score for the dimension is failed, not reached", () => {
  const f = fixture();
  f.write(N, record({ dimensions: { docs: { score: null } } }));
  const r = decide({ ...base, repoDir: f.dir, target: 0 });
  assert.equal(r.stop, "failed");
  assert.equal(r.reason, "no score for docs");
  f.write(N, record({ dimensions: {} }));
  const r2 = decide({ ...base, repoDir: f.dir });
  assert.equal(r2.stop, "failed");
  assert.equal(r2.reason, "no score for docs");
});

test("open lists graded findings of dim with key when present", () => {
  const f = fixture();
  f.write(
    N,
    record({
      score: 50,
      findings: [
        finding("F1", "new", { severity: "Critical" }),
        finding("F2", "still-open"),
        finding("F3", "carried-unchanged", { key: "docs-sync:docs/x.md" }),
        finding("F4", "carried-not-run"),
        finding("F5", "resolved"),
        finding("F6", "new", { dimensions: ["bugs"] }),
        finding("F7", "carried-deferred"),
      ],
    }),
  );
  const { open } = decide({ ...base, repoDir: f.dir });
  assert.deepEqual(open.map((o) => o.id), ["F1", "F2", "F3", "F7"]);
  assert.deepEqual(open[0], { id: "F1", severity: "Critical", file: "a.md", line: 3, claim: "claim F1" });
  assert.equal(open[2].key, "docs-sync:docs/x.md");
  assert.equal("key" in open[0], false);
});

test("run is the newest record; reused echoes the flag", () => {
  const f = fixture();
  f.write(P, record({ score: 50 }));
  f.write(N, record({ score: 50 }));
  assert.equal(decide({ ...base, repoDir: f.dir }).run, N);
  assert.equal(decide({ ...base, repoDir: f.dir }).reused, false);
  assert.equal(decide({ ...base, repoDir: f.dir, reused: true }).reused, true);
});

test("reusableRecord: a record whose commit is a git option is not reused and writes nothing", () => {
  const f = fixture();
  const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "decide-victim-")), "victim.txt");
  fs.writeFileSync(victim, "keep me\n");
  f.write(N, record({ commit: `--output=${victim}` }));
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n");
});

test("reusableRecord: deep, measured, only audits/ changed since", () => {
  const f = fixture();
  f.write(P, record({ commit: f.head() }));
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
  const out = JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--reusable"], { encoding: "utf8" }));
  assert.deepEqual(out, { run: N });
  fs.writeFileSync(path.join(f.dir, "README.md"), "changed\n");
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "src");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  const out2 = JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--reusable"], { encoding: "utf8" }));
  assert.deepEqual(out2, { run: null });
});

test("reusableRecord: more than 1 MiB of changed paths, all under audits/, still reuses the record", () => {
  const f = fixture();
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  commitManyFiles(f.dir, { dir: "audits/bulk" });
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
});

/** A git repo whose audited directory is `<root>/sub` (a scoped audit): audits/ and the fixture's source live under `sub/`. */
function scopedFixture() {
  const { dir: root } = makeTmpRepo();
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  for (const name of fs.readdirSync(root)) if (name !== "sub") fs.renameSync(path.join(root, name), path.join(sub, name));
  fs.writeFileSync(path.join(root, "outside.md"), "outside\n");
  fs.mkdirSync(path.join(sub, "audits"), { recursive: true });
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "fixture");
  const write = (name, run) => fs.writeFileSync(path.join(sub, "audits", name), JSON.stringify(run));
  const commitAll = (msg) => {
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", msg);
  };
  return { root, sub, write, commitAll, head: () => git(root, "rev-parse", "HEAD") };
}

test("reusableRecord: scoped repo, only sub/audits/ changed since, reuses the record", () => {
  const f = scopedFixture();
  f.write(N, record({ commit: f.head() }));
  f.commitAll("audits");
  assert.equal(reusableRecord({ repoDir: f.sub, dim: "docs" }), N);
});

test("reusableRecord: scoped repo, a change outside the audited directory does not block reuse", () => {
  const f = scopedFixture();
  f.write(N, record({ commit: f.head() }));
  fs.writeFileSync(path.join(f.root, "outside.md"), "changed\n");
  f.commitAll("audits + outside");
  assert.equal(reusableRecord({ repoDir: f.sub, dim: "docs" }), N);
});

test("reusableRecord: scoped repo, a source change inside the audited directory is null", () => {
  const f = scopedFixture();
  f.write(N, record({ commit: f.head() }));
  fs.mkdirSync(path.join(f.sub, "src"), { recursive: true });
  fs.writeFileSync(path.join(f.sub, "src", "changed.js"), "export const x = 1;\n");
  f.commitAll("audits + src");
  assert.equal(reusableRecord({ repoDir: f.sub, dim: "docs" }), null);
});

test("reusableRecord: an uncommitted tracked edit since the record's commit is null", () => {
  const f = fixture();
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
  fs.writeFileSync(path.join(f.dir, "README.md"), "uncommitted\n");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
});

test("reusableRecord: an untracked source file is null; an untracked file under audits/ still reuses", () => {
  const f = fixture();
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  fs.writeFileSync(path.join(f.dir, "audits", "notes.md"), "untracked audit note\n");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
  fs.writeFileSync(path.join(f.dir, "new-source.js"), "export const y = 2;\n");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
});

test("reusableRecord: a source file renamed into audits/ is null, its old path counting as changed", () => {
  const f = fixture();
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
  git(f.dir, "mv", "README.md", "audits/README.md");
  git(f.dir, "commit", "-q", "-m", "rename");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
});

test("reusableRecord: a commit that exists but is not an ancestor of HEAD is null, though the trees differ only under audits/", () => {
  const f = fixture();
  const base = f.head();
  git(f.dir, "commit", "-q", "--allow-empty", "-m", "amended away");
  const side = f.head();
  git(f.dir, "reset", "-q", "--hard", base);
  f.write(N, record({ commit: side }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  assert.equal(git(f.dir, "diff", "--name-only", side), `audits/${N}`);
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  // Control: the same tree with an ancestor recorded is reused, so the null above is the ancestor rule's.
  f.write(N, record({ commit: base }));
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
});

test("reusableRecord: a submodule's own dirty work tree does not block reuse; a submodule moved to another commit does", () => {
  const f = fixture();
  const { dir: src } = makeTmpRepo({ git: true });
  git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "vendor");
  git(f.dir, "commit", "-q", "-m", "submodule");
  f.write(N, record({ commit: f.head() }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  const vendor = path.join(f.dir, "vendor");
  fs.writeFileSync(path.join(vendor, "README.md"), "edited in the submodule\n");
  fs.writeFileSync(path.join(vendor, "untracked.md"), "new in the submodule\n");
  assert.equal(git(f.dir, "diff", "--name-only", "--ignore-submodules=none"), "vendor", "git sees the submodule as dirty");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), N);
  git(vendor, "commit", "-q", "-a", "-m", "moved");
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
});

test("reusableRecord: quick tier, unmeasured dim, unknown commit and no records are null", () => {
  const f = fixture();
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  f.write(N, record({ commit: f.head(), tier: "quick" }));
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  f.write(N, record({ commit: f.head(), dimensions: {} }));
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
  f.write(N, record({ commit: "1234567890abcdef1234567890abcdef12345678" }));
  assert.equal(reusableRecord({ repoDir: f.dir, dim: "docs" }), null);
});

test("CLI: bad flags exit 2 with a usage line; decide prints JSON", () => {
  const bad = (() => {
    try {
      execFileSync("node", [CLI, "--nope"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return e;
    }
  })();
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
  const f = fixture();
  f.write(N, record({ score: 95 }));
  const out = JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--target", "90", "--reused"], { encoding: "utf8" }));
  assert.equal(out.stop, "reached");
  assert.equal(out.reused, true);
});

test("--prev naming no readable record never stalls; a prev record with no score for the dimension stalls when nothing resolved", () => {
  const f = fixture();
  f.write(N, record({ score: 80, findings: [finding("F1", "still-open")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: "2026-12-01-audit-9.json" }).stop, null);
  fs.writeFileSync(path.join(f.dir, "audits", "not-a-record.json"), "{");
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: "not-a-record.json" }).stop, null);
  f.write(P, record({ dimensions: {}, findings: [finding("F1", "new")] }));
  assert.equal(decide({ ...base, repoDir: f.dir, prevRunFile: P }).stop, "stalled");
});

test("CLI: a non-numeric or blank --target, or none without --reusable, is a usage error", () => {
  const f = fixture();
  f.write(N, record({ score: 95 }));
  for (const extra of [["--target", "abc"], ["--target", ""], ["--target", " "], []]) {
    const r = spawnSync("node", [CLI, "--repo", f.dir, "--dim", "docs", ...extra], { encoding: "utf8" });
    assert.equal(r.status, 2, extra.join(" "));
    assert.match(r.stderr, /usage/);
  }
});

const withShare = (score, readShare) => record({ score, findings: [finding("F1", "new")], dimensions: { docs: { score, ...(readShare === undefined ? {} : { buckets: { readShare } }) } } });

test("provisional: score at target but read share under the threshold stops provisional", () => {
  const f = fixture();
  f.write(N, withShare(94, 0.35));
  const r = decide({ ...base, repoDir: f.dir, readPct: 80 });
  assert.equal(r.stop, "provisional");
  assert.deepEqual(r.open, []);
  assert.equal(r.readShare, 0.35);
  f.write(N, withShare(94, 0.86));
  assert.equal(decide({ ...base, repoDir: f.dir, readPct: 80 }).stop, "reached");
  f.write(N, withShare(94, undefined));
  const none = decide({ ...base, repoDir: f.dir, readPct: 80 });
  assert.equal(none.stop, "provisional");
  assert.equal(none.readShare, null);
});

test("below target a low share still continues with the open findings", () => {
  const f = fixture();
  f.write(N, withShare(85, 0.35));
  const r = decide({ ...base, repoDir: f.dir, readPct: 80 });
  assert.equal(r.stop, null);
  assert.equal(r.open.length, 1);
});

test("readPct omitted behaves as 80; a lower threshold accepts a lower share", () => {
  const f = fixture();
  f.write(N, withShare(94, 0.79));
  assert.equal(decide({ ...base, repoDir: f.dir }).stop, "provisional");
  f.write(N, withShare(94, 0.8));
  assert.equal(decide({ ...base, repoDir: f.dir }).stop, "reached");
  f.write(N, withShare(94, 0.75));
  assert.equal(decide({ ...base, repoDir: f.dir, readPct: 70 }).stop, "reached");
  assert.equal(decide({ ...base, repoDir: f.dir, readPct: 80 }).stop, "provisional");
});

test("CLI: --read-pct is a strict integer 1-100; absent means 80; 70 lowers the gate", () => {
  const f = fixture();
  f.write(N, withShare(94, 0.75));
  for (const bad of ["0", "101", "x", "", " ", "7.5"]) {
    const r = spawnSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--target", "90", "--read-pct", bad], { encoding: "utf8" });
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /usage/);
  }
  const run = (...extra) => JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", "docs", "--target", "90", ...extra], { encoding: "utf8" }));
  assert.equal(run().stop, "provisional");
  assert.equal(run("--read-pct", "70").stop, "reached");
  assert.equal(run("--read-pct", "80").stop, "provisional");
});

// ---- dependencies: a script-only dimension, whose answer changes with the registry and not with the repo ----

test("reusableRecord: never for a script dimension, though the same record is reused for docs", () => {
  const f = fixture();
  const measured = { score: 80, buckets: { readShare: 1 } };
  f.write(N, record({ commit: f.head(), dimensions: { docs: measured, dependencies: measured } }));
  git(f.dir, "add", "-A");
  git(f.dir, "commit", "-q", "-m", "audits");
  const reusable = (dim) => JSON.parse(execFileSync("node", [CLI, "--repo", f.dir, "--dim", dim, "--reusable"], { encoding: "utf8" }));
  assert.deepEqual(reusable("docs"), { run: N });
  assert.deepEqual(reusable("dependencies"), { run: null });
});

test("dependencies: reached at the target with its read share of 1, never provisional; under it the loop goes on", () => {
  const f = fixture();
  const at = (score) => {
    f.write(N, record({ dimensions: { dependencies: { score, buckets: { readShare: 1 } } } }));
    return decide({ repoDir: f.dir, dim: "dependencies", target: 80 }).stop;
  };
  assert.equal(at(85), "reached");
  assert.equal(at(64), null);
});

test("dependencies: a newest record that could not check is failed, never reached from the older one", () => {
  const f = fixture();
  f.write(P, record({ dimensions: { dependencies: { score: 95, buckets: { readShare: 1 } } } }));
  f.write(N, { ...record(), dims: { run: ["docs"], skipped: [{ dim: "dependencies", reason: "not checked: pnpm audit timed out" }] } });
  const r = decide({ repoDir: f.dir, dim: "dependencies", target: 80 });
  assert.deepEqual([r.run, r.stop, r.reason, r.open], [N, "failed", "no score for dependencies", []]);
});
