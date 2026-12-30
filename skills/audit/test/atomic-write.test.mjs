// atomic-write.mjs: a file is written whole or not at all, and a write that fails leaves nothing behind, for the writer itself and for two CLIs that use it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { writeAtomic, writeThrough } from "../atomic-write.mjs";
import { cliEnv, makeTmpRepo } from "./helpers.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
const mode = (target) => (fs.statSync(target).mode & 0o777).toString(8);
const run = (script, args) => spawnSync(process.execPath, [path.join(SKILL, script), ...args], { encoding: "utf8", env: cliEnv({ AM_HOME: tmp() }) });

/** A directory holding one file, where a writer wants its own file: a rename over it always fails. */
function inTheWay(file) {
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "mine.txt"), "mine");
}

test("a new file in a missing directory and one that replaces a file both hold exactly what was passed, and no temp file is left", () => {
  const dir = path.join(tmp(), "a", "b");
  const file = path.join(dir, "x.json");
  writeAtomic(file, "one\n");
  assert.equal(fs.readFileSync(file, "utf8"), "one\n");
  writeAtomic(file, "two", { fsync: true });
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
});

test("fsync syncs the written file before the rename and its directory after it; without the option nothing is synced", (t) => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  writeAtomic(file, "old");
  const synced = [];
  const real = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd) => {
    synced.push({ ino: fs.fstatSync(fd).ino, content: fs.readFileSync(file, "utf8") });
    real(fd);
  });
  writeAtomic(file, "plain");
  assert.deepEqual(synced, []);
  writeAtomic(file, "durable", { fsync: true });
  assert.deepEqual(synced, [{ ino: fs.statSync(file).ino, content: "plain" }, { ino: fs.statSync(dir).ino, content: "durable" }]);
});

test("a rename that fails throws, leaves the target as it was and removes the temp file", () => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  inTheWay(file);
  assert.throws(() => writeAtomic(file, "new"), { syscall: "rename" });
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
  assert.equal(fs.readFileSync(path.join(file, "mine.txt"), "utf8"), "mine");
});

test("beforeRename sees the target still old; its own error comes out, the old content stays and the temp file goes", () => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  fs.writeFileSync(file, "old");
  const stop = new Error("stop");
  let seen;
  assert.throws(() => writeAtomic(file, "new", { beforeRename: () => { seen = [fs.readFileSync(file, "utf8"), fs.readdirSync(dir).length]; throw stop; } }), (e) => e === stop);
  assert.deepEqual(seen, ["old", 2], "the hook runs between the write and the rename");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
});

test("mode is the written file's and dirMode a created directory's; an existing directory keeps its own", () => {
  const root = tmp();
  const made = path.join(root, "private");
  writeAtomic(path.join(made, "x.json"), "x", { mode: 0o600, dirMode: 0o700 });
  assert.deepEqual([mode(made), mode(path.join(made, "x.json"))], ["700", "600"]);
  fs.chmodSync(made, 0o755);
  writeAtomic(path.join(made, "x.json"), "y", { mode: 0o600, dirMode: 0o700 });
  assert.deepEqual([mode(made), mode(path.join(made, "x.json"))], ["755", "600"]);
});

test("writeThrough replaces a regular file whole, keeps its permission bits, follows a link to it and creates a missing one", () => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  const link = path.join(dir, "link.json");
  writeThrough(file, "one");
  assert.equal(fs.readFileSync(file, "utf8"), "one");
  fs.symlinkSync("x.json", link);
  for (const [target, bits] of [[file, 0o600], [link, 0o666]]) { // 0o666: the usual umask clears bits of it at the create
    fs.chmodSync(file, bits);
    const { ino } = fs.statSync(file);
    const held = fs.openSync(file, "r"); // holds the old inode, so its number is not used again
    writeThrough(target, `to ${target}`);
    fs.closeSync(held);
    assert.notEqual(fs.statSync(file).ino, ino, `${target}: a new file was renamed into place`);
    assert.equal(fs.readFileSync(file, "utf8"), `to ${target}`);
    assert.equal(mode(file), bits.toString(8), target);
  }
  assert.equal(fs.readlinkSync(link), "x.json");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["link.json", "x.json"]);
});

test("writeThrough writes in place what no rename may replace: a device, a pipe, an open descriptor, a dangling link, a file in a read-only folder", () => {
  const dir = tmp();
  if (process.getuid?.() !== 0) writeThrough("/dev/null", "gone"); // as root a regression would replace the device
  assert.ok(fs.statSync("/dev/null").isCharacterDevice());

  const fifo = path.join(dir, "fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const reader = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK); // open both ways, so neither end waits
  writeThrough(fifo, "piped");
  const got = Buffer.alloc(16);
  assert.equal(got.toString("utf8", 0, fs.readSync(reader, got)), "piped");
  fs.closeSync(reader);
  assert.ok(fs.lstatSync(fifo).isFIFO());

  const opened = path.join(dir, "opened");
  const fd = fs.openSync(opened, "a+");
  writeThrough(`/dev/fd/${fd}`, "first,");
  fs.writeSync(fd, "then this");
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(opened, "utf8"), "first,then this", "the holder of the descriptor still writes to the same file");

  fs.symlinkSync("made", path.join(dir, "dangling"));
  writeThrough(path.join(dir, "dangling"), "made");
  assert.equal(fs.readlinkSync(path.join(dir, "dangling")), "made");
  assert.equal(fs.readFileSync(path.join(dir, "made"), "utf8"), "made");

  const locked = path.join(dir, "locked");
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, "x"), "old");
  fs.chmodSync(locked, 0o555);
  writeThrough(path.join(locked, "x"), "new");
  fs.chmodSync(locked, 0o755);
  assert.equal(fs.readFileSync(path.join(locked, "x"), "utf8"), "new");
});

test("writeThrough writes in place a file a rename would take from someone: one with another name, one of another owner or group", (t) => {
  const dir = tmp();
  const file = path.join(dir, "x");
  const keepsFile = (text) => {
    const held = fs.openSync(file, "r"); // holds the inode, so a new file cannot get its number
    writeThrough(file, text);
    assert.equal(fs.fstatSync(held).ino, fs.statSync(file).ino, `${text}: still the same file`);
    fs.closeSync(held);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  };
  fs.writeFileSync(file, "old");
  fs.linkSync(file, path.join(dir, "other-name"));
  keepsFile("linked");
  assert.equal(fs.readFileSync(path.join(dir, "other-name"), "utf8"), "linked");
  fs.rmSync(path.join(dir, "other-name"));

  const { uid, gid } = fs.statSync(file); // only root can give a file away, so the process is the one that differs
  const asUser = t.mock.method(process, "geteuid", () => uid + 1);
  keepsFile("another owner's");
  asUser.mock.restore();
  t.mock.method(process, "getegid", () => gid + 1);
  if (process.platform !== "darwin") keepsFile("another group's"); // there a new file takes its folder's group, whatever the process has
  assert.deepEqual(fs.readdirSync(dir), ["x"]);
});

test("writeThrough writes in place when the rename is refused, as over a mount point; a write that fails before it leaves the file as it was", (t) => {
  const dir = tmp();
  const file = path.join(dir, "x");
  fs.writeFileSync(file, "old", { mode: 0o640 });
  const { ino } = fs.statSync(file);
  const refused = t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("EBUSY: rename"), { code: "EBUSY", syscall: "rename" }); });
  writeThrough(file, "new");
  assert.equal(refused.mock.callCount(), 1, "the rename was tried");
  refused.mock.restore();
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.deepEqual([fs.statSync(file).ino, mode(file)], [ino, "640"]);
  assert.deepEqual(fs.readdirSync(dir), ["x"], "no temp file is left");

  const full = t.mock.method(fs, "writeFileSync", () => { throw Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC", syscall: "write" }); });
  assert.throws(() => writeThrough(file, "newer"), { code: "ENOSPC" });
  assert.equal(full.mock.callCount(), 1, "no second try over the file itself");
  full.mock.restore();
  assert.equal(fs.readFileSync(file, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(dir), ["x"]);
});

test("writeThrough takes `..` as the kernel does: past a missing folder it refuses, past a link it writes the file the path names", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "other", "deep"), { recursive: true });
  fs.symlinkSync("other/deep", path.join(dir, "ln"));
  fs.symlinkSync("ln/../named", path.join(dir, "to-named"));
  assert.equal(spawnSync("mkfifo", [path.join(dir, "fifo")]).status, 0);
  for (const name of ["x", "named", "new"]) fs.writeFileSync(path.join(dir, name), "bystander");
  const before = fs.readdirSync(dir).sort();

  for (const name of ["fifo", "x", "ln", "none"]) assert.throws(() => writeThrough(`${dir}/nope/../${name}`, "new"), { code: "ENOENT" }, name);
  assert.ok(fs.lstatSync(path.join(dir, "fifo")).isFIFO());
  assert.ok(fs.lstatSync(path.join(dir, "ln")).isSymbolicLink());

  fs.writeFileSync(path.join(dir, "other", "x"), "old");
  writeThrough(`${dir}/ln/../x`, "one"); // there already
  writeThrough(`${dir}/ln/../new`, "two"); // not there yet
  writeThrough(path.join(dir, "to-named"), "three"); // through a dangling link, whose own text has the `..`
  assert.deepEqual(["x", "new", "named"].map((n) => fs.readFileSync(path.join(dir, "other", n), "utf8")), ["one", "two", "three"]);
  for (const name of ["x", "named", "new"]) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "bystander", name);
  assert.deepEqual(fs.readdirSync(dir).sort(), before, "no folder was made and no temp file left");

  fs.symlinkSync("loop", path.join(dir, "loop"));
  assert.throws(() => writeThrough(path.join(dir, "loop"), "x"), { code: "ELOOP" });
});

test("writeThrough refuses a path that can only name a folder, and leaves the file its name without the end would be", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "x"), "old");
  fs.symlinkSync("x/", path.join(dir, "ln"));
  for (const name of ["x/", "x//", "x/.", "x/..", "ln", "new/", ".", ""]) {
    assert.throws(() => writeThrough(name === "" ? "" : `${dir}/${name}`, "new"), { code: "EISDIR" }, `"${name}"`);
  }
  assert.equal(fs.readFileSync(path.join(dir, "x"), "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["ln", "x"]);
});

test("writeThrough leaves the holder of a descriptor its file through /dev/stdout, /proc and a link to either", () => {
  const dir = tmp();
  const module = path.join(SKILL, "atomic-write.mjs");
  fs.symlinkSync("/dev/stdout", path.join(dir, "link"));
  const targets = ["/dev/stdout", path.join(dir, "link"), ...(fs.existsSync("/proc/self/fd") ? ["/proc/self/fd/1"] : [])];
  for (const [i, target] of targets.entries()) {
    const out = path.join(dir, `out-${i}`);
    const fd = fs.openSync(out, "a");
    const code = "import(process.argv[1]).then((m) => { m.writeThrough(process.argv[2], 'json,'); require('node:fs').writeSync(1, 'report'); });";
    const r = spawnSync(process.execPath, ["-e", code, module, target], { stdio: ["ignore", fd, "pipe"], encoding: "utf8" });
    fs.closeSync(fd);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(out, "utf8"), "json,report", target);
  }
});

test("writeThrough does not get around a write-protected file", { skip: process.getuid?.() === 0 && "root may write anything" }, () => {
  const file = path.join(tmp(), "x");
  fs.writeFileSync(file, "old", { mode: 0o444 });
  assert.throws(() => writeThrough(file, "new"), { code: "EACCES" });
  assert.equal(fs.readFileSync(file, "utf8"), "old");
});

test("census.mjs --inventory-out with a directory in the way warns, still prints the census and leaves no temp file", () => {
  const { dir } = makeTmpRepo({ git: true });
  const state = tmp();
  inTheWay(path.join(state, "inventory.json"));
  const r = run("census.mjs", [dir, "--inventory-out", path.join(state, "inventory.json")]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /census: inventory not saved: /);
  assert.ok(JSON.parse(r.stdout).scope);
  assert.deepEqual(fs.readdirSync(state), ["inventory.json"]);
});

test("dependencies.mjs with a directory in the way of its result fails and leaves no temp file", () => {
  const repo = tmp(); // no lockfile: the result is `not checked`, so no pnpm runs
  const state = tmp();
  inTheWay(path.join(state, "dependencies.json"));
  const r = run("dependencies.mjs", [repo, "--state", state]);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /rename/);
  assert.deepEqual(fs.readdirSync(state), ["dependencies.json"]);
});
