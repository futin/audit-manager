import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { CLI_LOCK_WAIT_MS, cliLockWait, entryName, readRegistry, registryFile, removeEntry, upsertEntry } from "../register.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "register.mjs");

/** A fresh tmp root (realpath'd: macOS /var → /private/var) with a `home` dir for AM_HOME. */
function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "register-")));
  const home = path.join(root, "home");
  return { root, home, file: path.join(home, "registry.json") };
}

function run(args, { home, cwd, script = SCRIPT, env = {} }) {
  const r = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, AM_HOME: home, ...env }, cwd, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const mk = (...p) => (fs.mkdirSync(path.join(...p), { recursive: true }), path.join(...p));

test("cliLockWait: a whole non-negative AM_REGISTRY_LOCK_WAIT_MS is used, anything else falls back to CLI_LOCK_WAIT_MS", () => {
  assert.equal(CLI_LOCK_WAIT_MS, 12_000);
  assert.equal(cliLockWait({}), 12_000);
  assert.equal(cliLockWait({ AM_REGISTRY_LOCK_WAIT_MS: "abc" }), 12_000);
  assert.equal(cliLockWait({ AM_REGISTRY_LOCK_WAIT_MS: "-5" }), 12_000);
  assert.equal(cliLockWait({ AM_REGISTRY_LOCK_WAIT_MS: "1.5" }), 12_000);
  assert.equal(cliLockWait({ AM_REGISTRY_LOCK_WAIT_MS: "50" }), 50);
  assert.equal(cliLockWait({ AM_REGISTRY_LOCK_WAIT_MS: "0" }), 0);
});

test("entryName", () => {
  assert.equal(entryName("/a/claude-agents-dashboard", "."), "claude-agents-dashboard");
  assert.equal(entryName("/a/brickwright/apps/web", "apps/web"), "brickwright › apps/web");
  assert.equal(entryName("/a/moved-web", "apps/web"), "moved-web › apps/web");
});

test("upsert new", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  const r = run(["--repo", repo], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  const reg = readJson(s.file);
  assert.equal(reg.schema, 1);
  assert.equal(reg.repos.length, 1);
  const [e] = reg.repos;
  assert.equal(e.path, fs.realpathSync(repo));
  assert.equal(e.scope, ".");
  assert.equal(e.name, "repo-a");
  assert.equal(e.registeredAt, e.updatedAt);
  assert.equal(new Date(e.registeredAt).toISOString(), e.registeredAt);
});

test("scoped entry name", () => {
  const s = sandbox();
  const repo = mk(s.root, "brick", "apps", "web");
  assert.equal(run(["--repo", repo, "--scope", "apps/web"], s).code, 0);
  assert.equal(readJson(s.file).repos[0].name, "brick › apps/web");
});

test("whole-repo and scoped stay two entries", () => {
  const s = sandbox();
  const whole = mk(s.root, "brick");
  const scoped = mk(s.root, "brick", "apps", "web");
  run(["--repo", whole], s);
  run(["--repo", scoped, "--scope", "apps/web"], s);
  assert.equal(readJson(s.file).repos.length, 2);
});

test("idempotent re-run keeps registeredAt", () => {
  let reg = { schema: 1, repos: [] };
  reg = upsertEntry(reg, { path: "/p", scope: "." }, new Date("2026-11-12T10:00:00Z"));
  reg = upsertEntry(reg, { path: "/p", scope: "." }, new Date("2026-11-29T10:00:00Z"));
  assert.equal(reg.repos.length, 1);
  assert.equal(reg.repos[0].registeredAt, "2026-11-12T10:00:00.000Z");
  assert.equal(reg.repos[0].updatedAt, "2026-11-29T10:00:00.000Z");
});

test("upsert collapses duplicate paths", () => {
  const e = (p, at) => ({ path: p, scope: ".", name: "x", registeredAt: at, updatedAt: at });
  const reg = { schema: 1, repos: [e("/P", "2026-01-01T00:00:00.000Z"), e("/Q", "2026-01-02T00:00:00.000Z"), e("/P", "2026-01-03T00:00:00.000Z")] };
  const out = upsertEntry(reg, { path: "/P", scope: "." }, new Date("2026-11-30T00:00:00Z"));
  assert.deepEqual(out.repos.map((r) => r.path), ["/P", "/Q"]);
  assert.equal(out.repos[0].registeredAt, "2026-01-01T00:00:00.000Z");
  assert.equal(reg.repos.length, 3, "input is not mutated");
});

test("remove existing", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  run(["--repo", repo], s);
  const r = run(["--remove", "--repo", repo], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.deepEqual(readJson(s.file).repos, []);
});

test("remove missing", () => {
  const s = sandbox();
  const never = path.join(s.root, "never");
  const r = run(["--remove", "--repo", never], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, `register.mjs: ${never} is not registered\n`);
  assert.ok(!fs.existsSync(s.file) || readJson(s.file).repos.length === 0);
});

test("remove a deleted folder by literal path", () => {
  const s = sandbox();
  const gone = mk(s.root, "gone");
  run(["--repo", gone], s);
  fs.rmSync(gone, { recursive: true });
  const r = run(["--remove", "--repo", gone], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.deepEqual(readJson(s.file).repos, []);
});

test("remove drops every duplicate", () => {
  const e = (p) => ({ path: p, scope: ".", name: "x", registeredAt: "t", updatedAt: "t" });
  const { registry, removed } = removeEntry({ schema: 1, repos: [e("/P"), e("/Q"), e("/P")] }, "/P");
  assert.equal(removed, true);
  assert.deepEqual(registry.repos.map((r) => r.path), ["/Q"]);
  assert.equal(removeEntry(registry, "/P").removed, false);
});

test("nonexistent --repo is a warning, not an entry", () => {
  const s = sandbox();
  const nope = path.join(s.root, "nope");
  const r = run(["--repo", nope], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, `register.mjs: ${nope} does not exist — not registered\n`);
  assert.ok(!fs.existsSync(s.file));
});

test("a registry.json that cannot be read for a reason other than ENOENT is unreadable, not empty, and is left alone", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  fs.mkdirSync(s.file, { recursive: true });
  const got = readRegistry(s.file);
  assert.ok("unreadable" in got, "a directory at registry.json must not read as an empty registry");
  assert.match(got.unreadable, /EISDIR/);
  const r = run(["--repo", repo], s);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /^register\.mjs: registry\.json could not be read — .*EISDIR.* — left unchanged\n$/);
  assert.ok(fs.statSync(s.file).isDirectory());
  assert.deepEqual(fs.readdirSync(s.file), []);
});

test("unreadable registry stays byte-identical", () => {
  for (const [body, cause] of [
    ["{not json", "invalid JSON"],
    ['{"schema":2,"repos":[]}', "schema 2 — expected 1"],
    ['{"schema":2}', "schema 2 — expected 1"],
    ["[]", "invalid JSON"],
    ["null", "invalid JSON"],
    ['{"schema":1,"repos":{}}', "invalid JSON"],
  ]) {
    const s = sandbox();
    const repo = mk(s.root, "repo-a");
    fs.mkdirSync(s.home);
    fs.writeFileSync(s.file, body);
    const r = run(["--repo", repo], s);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, `register.mjs: registry.json could not be read — ${cause} — left unchanged\n`);
    assert.equal(fs.readFileSync(s.file, "utf8"), body);
  }
});

test("unwritable home", { skip: process.getuid?.() === 0 }, () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  fs.mkdirSync(s.home);
  fs.chmodSync(s.home, 0o500);
  try {
    const r = run(["--repo", repo], s);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /^register\.mjs: could not save registry\.json — /);
  } finally {
    fs.chmodSync(s.home, 0o700);
  }
});

test("missing --repo prints usage", () => {
  const s = sandbox();
  const r = run([], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "register.mjs: usage: register.mjs --repo <path> [--scope <scope>] | --remove --repo <path>\n");
});

test("relative and symlinked --repo give one entry", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-b");
  fs.symlinkSync("repo-b", path.join(s.root, "link-b"));
  run(["--repo", "repo-b"], { ...s, cwd: s.root });
  run(["--repo", path.join(s.root, "link-b")], s);
  const { repos } = readJson(s.file);
  assert.equal(repos.length, 1);
  assert.equal(repos[0].path, fs.realpathSync(repo));
});

/** The CLI with no AM_HOME and HOME pointed into the sandbox, so a failing run can never touch the real ~/.audit-manager. */
function runNoAmHome(args, s, extra = {}) {
  const fakeHome = path.join(s.root, "fake-home");
  const env = { ...process.env, HOME: fakeHome, ...extra };
  delete env.AM_HOME;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: "utf8" });
  return { code: r.status, stderr: r.stderr, file: path.join(fakeHome, ".audit-manager", "registry.json") };
}

test("with AM_HOME unset, a folder under the OS temp dir is warned about and never registered", () => {
  const s = sandbox();
  const r = runNoAmHome(["--repo", mk(s.root, "repo-a")], s);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /^register\.mjs: .* is under the OS temp dir and AM_HOME is unset — not registered\n$/);
  assert.ok(!fs.existsSync(r.file));
});

test("with AM_HOME unset and an unresolvable OS temp dir, the guard fails open and the folder registers", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  const r = runNoAmHome(["--repo", repo], s, { TMPDIR: path.join(s.root, "no-such-tmp") });
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.equal(readJson(r.file).repos[0].path, fs.realpathSync(repo));
});

test("with AM_HOME unset, a folder outside a readable OS temp dir registers: beside it, and above it", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  const TMPDIR = mk(repo, "tmp");
  for (const [where, tmp] of [["beside", mk(s.root, "tmp")], ["above", TMPDIR]]) {
    const r = runNoAmHome(["--repo", repo], s, { TMPDIR: tmp });
    assert.equal(r.code, 0, where);
    assert.equal(r.stderr, "", where);
    assert.deepEqual(readJson(r.file).repos.map((e) => e.path), [repo], where);
    fs.rmSync(r.file);
  }
  const inside = runNoAmHome(["--repo", mk(TMPDIR, "probe")], s, { TMPDIR });
  assert.match(inside.stderr, /is under the OS temp dir/, "the same temp dir still refuses what is in it");
  assert.ok(!fs.existsSync(inside.file));
});

test("with AM_HOME unset, a temp-dir folder whose first name starts with two dots is refused too", () => {
  const s = sandbox();
  const TMPDIR = mk(s.root, "tmp");
  const r = runNoAmHome(["--repo", mk(TMPDIR, path.join("..probe", "repo"))], s, { TMPDIR });
  assert.equal(r.code, 0);
  assert.match(r.stderr, /is under the OS temp dir/);
  assert.ok(!fs.existsSync(r.file));
});

test("with AM_HOME unset, --remove of a temp-dir folder is still allowed", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  const reg = { schema: 1, repos: [{ path: fs.realpathSync(repo), scope: ".", name: "repo-a", registeredAt: "2026-12-11T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z" }] };
  const file = path.join(s.root, "fake-home", ".audit-manager", "registry.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(reg));
  const r = runNoAmHome(["--remove", "--repo", repo], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.deepEqual(readJson(file).repos, []);
});

test("AM_HOME honoured", () => {
  const s = sandbox();
  run(["--repo", mk(s.root, "repo-a")], s);
  assert.ok(fs.existsSync(path.join(s.home, "registry.json")));
  assert.equal(registryFile({ AM_HOME: "/x" }), "/x/registry.json");
  assert.equal(registryFile({}), path.join(os.homedir(), ".audit-manager", "registry.json"));
});

test("argv through a symlink still runs main", () => {
  const s = sandbox();
  const link = path.join(s.root, "r.mjs");
  fs.symlinkSync(SCRIPT, link);
  const r = run(["--repo", mk(s.root, "repo-a")], { ...s, script: link });
  assert.equal(r.code, 0);
  assert.equal(readJson(s.file).repos.length, 1);
});

test("atomic write leaves no temp file", () => {
  const s = sandbox();
  run(["--repo", mk(s.root, "repo-a")], s);
  assert.deepEqual(fs.readdirSync(s.home), ["registry.json"]);
});

test("a linked worktree registers under its main checkout, so a second call from the main checkout leaves one entry", () => {
  const s = sandbox();
  const main = mk(s.root, "main");
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: main, encoding: "utf8" });
  git("init", "-q"); fs.writeFileSync(path.join(main, "f.txt"), "1"); git("add", "-A"); git("commit", "-qm", "a");
  const wt = path.join(s.root, "wt");
  assert.equal(git("worktree", "add", "-q", wt, "-b", "side").status, 0);

  assert.equal(run(["--repo", wt], s).code, 0);
  assert.equal(readJson(s.file).repos[0].path, fs.realpathSync(main));
  assert.equal(run(["--repo", main], s).code, 0);
  assert.equal(readJson(s.file).repos.length, 1);
  assert.equal(run(["--remove", "--repo", wt], s).code, 0);
  assert.equal(readJson(s.file).repos.length, 0);
});

test("an unknown flag is parsed as no flags and prints usage", () => {
  const s = sandbox();
  const r = run(["--repo", mk(s.root, "repo-a"), "--bogus"], s);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "register.mjs: usage: register.mjs --repo <path> [--scope <scope>] | --remove --repo <path>\n");
  assert.ok(!fs.existsSync(s.file));
});

test("a --repo whose realpath fails for a reason other than ENOENT is one warning, never an entry, with --remove or without", () => {
  const s = sandbox();
  const file = path.join(s.root, "plain-file");
  fs.writeFileSync(file, "x");
  for (const extra of [[], ["--remove"]]) {
    const r = run([...extra, "--repo", path.join(file, "below")], s);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /^register\.mjs: ENOTDIR/);
    assert.equal(r.stderr.split("\n").filter(Boolean).length, 1);
    assert.ok(!fs.existsSync(s.file));
  }
});

test("an unwritable registry file leaves a registry that is still readable and no temp file behind", { skip: process.getuid?.() === 0 }, () => {
  const s = sandbox();
  run(["--repo", mk(s.root, "repo-a")], s);
  const before = fs.readFileSync(s.file, "utf8");
  fs.chmodSync(s.home, 0o500);
  try {
    const r = run(["--repo", mk(s.root, "repo-b")], s);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /^register\.mjs: could not save registry\.json — /);
  } finally {
    fs.chmodSync(s.home, 0o700);
  }
  assert.equal(fs.readFileSync(s.file, "utf8"), before);
  assert.deepEqual(fs.readdirSync(s.home), ["registry.json"]);
});

// ---- the registry lock (file-lock.mjs) ----

test("two processes each upserting 50 different paths into one registry leave all 100", async () => {
  const s = sandbox();
  fs.mkdirSync(s.home, { recursive: true });
  const lib = fileURLToPath(new URL("../register.mjs", import.meta.url));
  const script = `
    import { updateRegistry, upsertEntry } from ${JSON.stringify(lib)};
    const [file, prefix] = process.argv.slice(1);
    for (let i = 0; i < 50; i++) {
      // Long enough to outlast all 50 of the other writer's updates: it takes the lock again right after each one, so on a loaded machine this writer can
      // miss it every time until the other is done.
      const out = updateRegistry(file, (r) => upsertEntry(r, { path: \`/\${prefix}/\${i}\`, scope: "." }, new Date()), { waitMs: 60_000 });
      if (!out.registry) { console.error(JSON.stringify(out)); process.exit(1); }
    }`;
  const writer = (prefix) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, s.file, prefix], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.setEncoding("utf8").on("data", (c) => (err += c));
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${prefix} exited ${code}: ${err}`))));
    });
  await Promise.all([writer("a"), writer("b")]);
  const paths = readJson(s.file).repos.map((e) => e.path);
  assert.equal(paths.length, 100);
  assert.equal(new Set(paths).size, 100);
  assert.deepEqual(fs.readdirSync(s.home).sort(), ["registry.json"]);
});

test("a fresh lock another writer holds: one warning, exit 0, the registry byte-identical", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  run(["--repo", mk(s.root, "repo-b")], s);
  const before = fs.readFileSync(s.file, "utf8");
  fs.writeFileSync(`${s.file}.lock`, "1 now other\n");
  const r = run(["--repo", repo], { ...s, env: { AM_REGISTRY_LOCK_WAIT_MS: "50" } });
  assert.equal(r.code, 0);
  assert.equal(r.stderr, `register.mjs: registry.json is locked by another writer — ${repo} not registered\n`);
  assert.equal(fs.readFileSync(s.file, "utf8"), before);
  assert.equal(fs.readFileSync(`${s.file}.lock`, "utf8"), "1 now other\n", "another writer's lock is never removed");
});

test("a stale lock left by a crashed writer does not lose the entry", () => {
  const s = sandbox();
  const repo = mk(s.root, "repo-a");
  fs.mkdirSync(s.home, { recursive: true });
  fs.writeFileSync(`${s.file}.lock`, "1 long ago crashed\n");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${s.file}.lock`, old, old);
  const r = run(["--repo", repo], { ...s, env: { AM_REGISTRY_LOCK_WAIT_MS: "50" } });
  assert.equal(r.stderr, "");
  assert.deepEqual(readJson(s.file).repos.map((e) => e.path), [repo]);
  assert.equal(fs.existsSync(`${s.file}.lock`), false);
});

test("--remove with no registry directory creates nothing", () => {
  const s = sandbox();
  run(["--remove", "--repo", path.join(s.root, "never")], s);
  assert.equal(fs.existsSync(s.home), false);
});
