// Which new findings are about a line that was added or changed since the baseline, on real repos.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { originsOf } from "../origin.mjs";
import "./tmp-cleanup.mjs";
import { withEnv } from "./helpers.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (dir) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "c");
  return git(dir, "rev-parse", "HEAD");
};
/** A repo with `files` committed, and that commit. */
function repoOf(files) {
  const dir = tmp("origin-");
  git(dir, "init", "-q");
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  return { dir, base: commit(dir) };
}

const finding = (file, line, extra = {}) => ({ status: "new", dimensions: ["bugs"], file, ...(line === undefined ? {} : { line }), ...extra });
/** The origins of `cited` ([file, line] pairs) against one `bugs` baseline. */
const against = (dir, base, ...cited) => originsOf({ repo: dir, findings: cited.map(([f, l]) => finding(f, l)), baselines: { bugs: base } });
const TEN = Array.from({ length: 10 }, (_, i) => `line number ${i + 1}`).join("\n") + "\n";
const edited = (text, n, to) => text.split("\n").map((l, i) => (i === n - 1 ? to : l)).join("\n");

test("a line in an added range is introduced; the line before and the line after it are older", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  put(dir, "a.txt", TEN.replace("line number 5\n", "line number 5\nbrand new\n"));
  commit(dir);
  assert.deepEqual(against(dir, base, ["a.txt", 6], ["a.txt", 5], ["a.txt", 7]), ["introduced", "older", "older"]);
});

test("a whitespace-only change is older, with or without a line", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  put(dir, "a.txt", edited(TEN, 3, "    line   number 3  "));
  commit(dir);
  assert.deepEqual(against(dir, base, ["a.txt", 3], ["a.txt", undefined]), ["older", "older"]);
});

test("a pure rename is older; without a line it is left out", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  git(dir, "mv", "a.txt", "b.txt");
  commit(dir);
  assert.deepEqual(against(dir, base, ["b.txt", 4], ["b.txt", undefined]), ["older", undefined]);
});

test("a rename with an edit: the edited line is introduced, another older, the old name nothing", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  git(dir, "mv", "a.txt", "b.txt");
  put(dir, "b.txt", edited(TEN, 4, "changed"));
  commit(dir);
  assert.deepEqual(against(dir, base, ["b.txt", 4], ["b.txt", 5], ["a.txt", 5], ["b.txt", undefined]), ["introduced", "older", undefined, undefined]);
});

test("a new tracked file, an untracked file and an uncommitted edit are introduced", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  put(dir, "tracked.txt", "x\n");
  commit(dir);
  put(dir, "untracked.txt", "y\n");
  put(dir, "a.txt", edited(TEN, 2, "not committed"));
  const answers = against(dir, base, ["tracked.txt", 1], ["untracked.txt", 1], ["a.txt", 2], ["a.txt", 3]);
  assert.deepEqual(answers, ["introduced", "introduced", "introduced", "older"]);
});

test("names with a space, a quote, a tab and é are read on both sides", () => {
  const names = ["sp ace.txt", 'q"uo\tté.txt', "dir x/é .txt", "back\\slash.txt"];
  const { dir, base } = repoOf(Object.fromEntries(names.map((n) => [n, TEN])));
  for (const n of names) put(dir, n, edited(TEN, 2, "changed"));
  commit(dir);
  for (const n of names) assert.deepEqual(against(dir, base, [n, 2], [n, 3]), ["introduced", "older"], JSON.stringify(n));
});

test("renames between quoted and plain names, and an empty new or mode-only file", () => {
  const { dir, base } = repoOf({ "plain.txt": TEN, "é.txt": TEN.toUpperCase(), "run.sh": "a\n" });
  git(dir, "mv", "plain.txt", 'now "quoted".txt');
  git(dir, "mv", "é.txt", "now plain.txt");
  put(dir, "empty file.txt", "");
  fs.chmodSync(path.join(dir, "run.sh"), 0o755);
  put(dir, 'no "newline".txt', "z");
  commit(dir);
  assert.deepEqual(
    against(
      dir, base, ['now "quoted".txt', 2], ["now plain.txt", 2], ["empty file.txt", undefined], ["run.sh", 1], ["run.sh", undefined], ['no "newline".txt', 1],
    ),
    ["older", "older", "introduced", "older", undefined, "introduced"],
  );
});

test("an added line that looks like a header, and a deleted file, do not mislead the reading of the next file", () => {
  const { dir, base } = repoOf({ "a.txt": TEN, "b.txt": TEN, "gone.txt": "-- a/x\n@@ -1 +1 @@\n" });
  put(dir, "a.txt", TEN.replace("line number 2\n", "line number 2\n++ b/evil\n-- a/evil\n@@ -1,9 +1,9 @@\ndiff --git a/evil b/evil\n"));
  put(dir, "b.txt", edited(TEN, 8, "changed"));
  fs.rmSync(path.join(dir, "gone.txt"));
  commit(dir);
  assert.deepEqual(
    against(dir, base, ["a.txt", 3], ["a.txt", 6], ["a.txt", 7], ["b.txt", 8], ["b.txt", 3], ["evil", 1], ["gone.txt", 1], ["gone.txt", undefined]),
    ["introduced", "introduced", "older", "introduced", "older", undefined, undefined, undefined],
  );
});

test("a pure deletion before the line leaves it older; an emptied file has no added line", () => {
  const { dir, base } = repoOf({ "a.txt": TEN, "e.txt": "x\n" });
  put(dir, "a.txt", TEN.replace("line number 2\n", ""));
  put(dir, "e.txt", "");
  assert.deepEqual(against(dir, base, ["a.txt", 5], ["a.txt", 2], ["e.txt", 1]), ["older", "older", "older"]);
});

test("a file marked binary keeps its lines", () => {
  const { dir, base } = repoOf({ ".gitattributes": "*.txt binary\n", "a.txt": TEN });
  put(dir, "a.txt", edited(TEN, 2, "nul \0 here"));
  commit(dir);
  assert.deepEqual(against(dir, base, ["a.txt", 2], ["a.txt", 3]), ["introduced", "older"]);
});

test("two dimensions: older against either wins, new against both is introduced, an unknown one blocks introduced only", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  put(dir, "a.txt", edited(TEN, 2, "changed"));
  const later = commit(dir);
  put(dir, "a.txt", edited(edited(TEN, 2, "changed"), 7, "also changed"));
  commit(dir);
  const absent = "1234567".repeat(5);
  const both = (db, bugs, line) => originsOf({ repo: dir, findings: [finding("a.txt", line, { dimensions: ["db", "bugs"] })], baselines: { db, bugs } })[0];
  assert.equal(both(base, later, 2), "older", "old against the later baseline");
  assert.equal(both(later, base, 2), "older");
  assert.equal(both(base, later, 7), "introduced");
  assert.equal(both(undefined, base, 7), "introduced", "one never measured: the other decides");
  assert.equal(both(undefined, later, 2), "older");
  assert.equal(both(absent, base, 7), undefined);
  assert.equal(both(base, absent, 7), undefined);
  assert.equal(both(absent, later, 2), "older");
  assert.equal(both(undefined, undefined, 7), undefined);
});

test("no baseline, or one that is no commit id or not in the clone, gives nothing and writes nothing", () => {
  const { dir } = repoOf({ "a.txt": TEN });
  put(dir, "a.txt", edited(TEN, 2, "changed"));
  const victim = path.join(tmp("origin-victim-"), "v");
  fs.writeFileSync(victim, "keep\n");
  for (const base of [undefined, null, "HEAD", "HEAD~1", `--output=${victim}`, 42, "f".repeat(40)]) {
    assert.deepEqual(against(dir, base, ["a.txt", 2], ["a.txt", undefined]), [undefined, undefined], String(base));
  }
  assert.equal(fs.readFileSync(victim, "utf8"), "keep\n");
});

test("no line: a new file is introduced, an untouched one older, a changed one left out", () => {
  const { dir, base } = repoOf({ "a.txt": TEN, "same.txt": TEN });
  put(dir, "new.txt", "x\n");
  put(dir, "a.txt", edited(TEN, 2, "changed"));
  git(dir, "add", "new.txt");
  put(dir, "loose.txt", "y\n");
  const answers = against(dir, base, ["new.txt", undefined], ["loose.txt", undefined], ["same.txt", undefined], ["a.txt", undefined]);
  assert.deepEqual(answers, ["introduced", "introduced", "older", undefined]);
});

test("the same commit and a clean tree: everything is older; a cited file that is nowhere gets nothing", () => {
  const { dir, base } = repoOf({ "a.txt": TEN, "src/b.txt": TEN });
  const answers = against(dir, base, ["a.txt", 1], ["src/b.txt", undefined], ["./a.txt", 1], ["nowhere.txt", 1], ["src", 1]);
  assert.deepEqual(answers, ["older", "older", "older", undefined, undefined]);
});

test("only a new finding without a key gets one", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  const findings = [
    finding("a.txt", 1, { status: "still-open" }), finding("a.txt", 1, { key: "deps:x" }), finding("a.txt", 1), finding(undefined, 1), null,
    finding("a.txt", 1, { dimensions: undefined }),
  ];
  assert.deepEqual(originsOf({ repo: dir, findings, baselines: { bugs: base } }), [undefined, undefined, "older", undefined, undefined, undefined]);
});

test("a path that is absolute, leaves the audited folder or goes through a link gets nothing", () => {
  const outside = tmp("origin-outside-");
  put(outside, "o.txt", "o\n");
  const { dir, base } = repoOf({ "sub/a.txt": TEN });
  fs.symlinkSync(outside, path.join(dir, "sub", "link"));
  fs.symlinkSync(path.join(outside, "o.txt"), path.join(dir, "sub", "o.txt"));
  put(dir, "up.txt", "u\n");
  const sub = path.join(dir, "sub");
  assert.deepEqual(
    against(
      sub, base, [path.join(sub, "a.txt"), 1], [path.join(outside, "o.txt"), 1], ["../up.txt", 1], ["link/o.txt", 1], ["o.txt", 1], ["x/../../up.txt", 1],
      ["a.txt", 1],
    ),
    [undefined, undefined, undefined, undefined, undefined, undefined, "older"],
  );
});

test("an audited subfolder: paths are relative to it, and a rename into it is a new file", () => {
  const { dir, base } = repoOf({ "apps/web/a.txt": TEN, "apps/web/same.txt": TEN, "lib/m.txt": TEN.toUpperCase() });
  put(dir, "apps/web/a.txt", edited(TEN, 2, "changed"));
  git(dir, "mv", "lib/m.txt", "apps/web/m.txt");
  commit(dir);
  put(dir, "apps/web/loose.txt", "y\n");
  assert.deepEqual(
    against(path.join(dir, "apps", "web"), base, ["a.txt", 2], ["a.txt", 3], ["same.txt", 1], ["m.txt", 1], ["loose.txt", 1], ["apps/web/a.txt", 2]),
    ["introduced", "older", "older", "introduced", "introduced", undefined],
  );
});

test("a linked worktree is compared by its own tree, not the main checkout's", () => {
  const { dir, base } = repoOf({ "a.txt": TEN });
  const wt = path.join(tmp("origin-wt-"), "wt");
  git(dir, "worktree", "add", "-q", wt, "-b", "side");
  put(wt, "a.txt", edited(TEN, 2, "changed"));
  put(wt, "only.txt", "x\n");
  assert.deepEqual(against(wt, base, ["a.txt", 2], ["only.txt", 1]), ["introduced", "introduced"]);
  assert.deepEqual(against(dir, base, ["a.txt", 2], ["only.txt", 1]), ["older", undefined]);
});

test("a file inside a submodule gets nothing", () => {
  const inner = repoOf({ "s.txt": "s\n" }).dir;
  const { dir } = repoOf({ "a.txt": TEN });
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "old");
  const base = commit(dir);
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "added");
  commit(dir);
  assert.deepEqual(against(dir, base, ["old/s.txt", 1], ["added/s.txt", 1]), [undefined, undefined]);
});

test("no git, no repo and git that cannot run give nothing", () => {
  const bare = tmp("origin-nogit-");
  put(bare, "a.txt", TEN);
  assert.deepEqual(against(bare, "f".repeat(40), ["a.txt", 1]), [undefined]);
  const { dir, base } = repoOf({ "a.txt": TEN });
  for (const repo of [undefined, null, 7, ""]) assert.deepEqual(against(repo, base, ["a.txt", 1]), [undefined], String(repo));
  assert.deepEqual(withEnv({ PATH: tmp("origin-path-") }, () => against(dir, base, ["a.txt", 1])), [undefined]);
});
