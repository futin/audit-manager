// An audited checkout must not get its own code run by the audit (#54): git's core.fsmonitor, hooks, a local filter driver (or one in a submodule's
// config), log.showSignature's gpg.program and a partial clone's lazy fetch are all closed by git.mjs or its callers, and knip runs only on a
// trusted checkout. Every test plants a hook that writes a marker under its own tmpdir and asserts the marker never appears.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { snapshot } from "../../docs-sync/tools/provenance.mjs";
import * as testsSync from "../../tests-sync/tools/tests-sync.mjs";
import { runCensus } from "../census.mjs";
import { DIMENSIONS } from "../dimensions.mjs";
import { gitSafe, hardening } from "../git.mjs";
import { contentVersions, templateHash } from "../ledger.mjs";
import { originsOf } from "../origin.mjs";
import { computeScope } from "../scope-plan.mjs";
import { cliEnv, makeTestsSyncRepo, makeTmpRepo, OTHER_OWNER, withEnv } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(__dirname, "..");
const DIM_MD = fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"), "utf8");
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

function git(dir, ...args) {
  return execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8" }).trim();
}

/** A marker path in a folder of its own, and a hook script that appends to it (and passes stdin through, as a filter must). */
function markerHook() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "audit-hook-"));
  const marker = path.join(scratch, "ran");
  const hook = path.join(scratch, "hook.sh");
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  return { marker, hook };
}

/** A committed repo holding `files`, plus a `markerHook`. */
function evilRepo(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evil-")));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c");
  return { dir, ...markerHook() };
}

const FILES = { "src/a.ts": "export const a = 1;\n", "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n', "README.md": "# r\n" };

function scopeOf(dir) {
  return computeScope({
    repoRoot: dir, census: runCensus(dir), ledgerResult: { ledger: null, missing: true }, tier: "deep", dims: DIMENSIONS, full: false, dimensionsMd: DIM_MD,
    now: new Date("2026-12-02T00:00:00Z"),
  });
}

test("a local core.fsmonitor hook never runs during scope", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "core.fsmonitor", hook);
  fs.appendFileSync(path.join(dir, "src", "a.ts"), "// touched\n");
  // Control: plain git with the planted hook does run it, so the assertion below checks something.
  execFileSync("git", ["status", "--porcelain"], { cwd: dir, stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger core.fsmonitor through plain git status");
  fs.rmSync(marker);
  const scope = scopeOf(dir);
  assert.equal(typeof scope, "object");
  assert.equal(fs.existsSync(marker), false, "the repo's fsmonitor hook ran");
});

test("a hook from .git/hooks or from core.hooksPath never runs during scope or a ledger add", () => {
  for (const viaConfig of [false, true]) {
    const { dir, marker, hook } = evilRepo(FILES);
    const hookDir = viaConfig ? fs.mkdtempSync(path.join(os.tmpdir(), "audit-hooks-")) : path.join(dir, ".git", "hooks");
    for (const name of ["post-index-change", "reference-transaction", "post-checkout"]) fs.copyFileSync(hook, path.join(hookDir, name));
    if (viaConfig) git(dir, "config", "core.hooksPath", hookDir);
    // A stat-only change (same content, new mtime) is what makes status/diff/add rewrite the index and so fire post-index-change; a content edit
    // leaves the stat stale and the write up to racy-git timing. Control: plain git with the planted hook does run it.
    const touch = (rel, secs) => fs.utimesSync(path.join(dir, rel), new Date(Date.now() + secs * 1000), new Date(Date.now() + secs * 1000));
    touch("src/a.ts", 5);
    execFileSync("git", ["status", "--porcelain"], { cwd: dir, stdio: "ignore" });
    assert.ok(fs.existsSync(marker), `fixture did not trigger post-index-change (viaConfig=${viaConfig})`);
    fs.rmSync(marker);
    touch("src/a.ts", 10);
    touch("src/b.ts", 10);

    const run = "2026-11-01T00-00-00Z-base";
    const head = git(dir, "rev-parse", "HEAD");
    const v = contentVersions(dir, ["src/b.ts"], { git: true }).get("src/b.ts");
    const entries = { "src/b.ts": { bugs: { v, tier: "deep", date: "2026-11-01", run, tpl: templateHash(DIM_MD, "bugs"), kind: "read" } } };
    computeScope({ // status and diff, both of which write the index
      repoRoot: dir, census: runCensus(dir), tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: new Date("2026-12-02T00:00:00Z"),
      ledgerResult: { ledger: { schema: 1, scope: ".", lastFull: null, runs: { [run]: { date: "2026-11-01", commit: head, dirty: false } }, entries } },
    });
    touch("src/a.ts", 15);
    gitSafe(dir, ["add", "--", "src/a.ts"], { stdio: "ignore" }); // merge-ledger's add
    assert.equal(fs.existsSync(marker), false, `a repo hook ran (viaConfig=${viaConfig})`);
  }
});

test("a partial clone's promisor remote is never lazily fetched from, so its core.sshCommand never runs", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-pc-")));
  const server = path.join(root, "server");
  const client = path.join(root, "client");
  fs.mkdirSync(server);
  fs.writeFileSync(path.join(server, "a.txt"), "a\n");
  git(server, "init", "-q");
  git(server, "config", "uploadpack.allowFilter", "true");
  git(server, "add", "-A");
  git(server, "commit", "-q", "-m", "1");
  git(root, "-c", "protocol.file.allow=always", "clone", "-q", "--filter=blob:none", `file://${server}`, "client");
  fs.writeFileSync(path.join(server, "b.txt"), "b\n");
  git(server, "add", "-A");
  git(server, "commit", "-q", "-m", "2");
  git(client, "-c", "protocol.file.allow=always", "fetch", "-q", "origin"); // commits and trees only: b.txt's blob stays missing
  const remoteHead = git(client, "rev-parse", "FETCH_HEAD");
  const marker = path.join(root, "ran");
  const ssh = path.join(root, "ssh.sh");
  fs.writeFileSync(ssh, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`, { mode: 0o755 }); // exits at once: a real ssh stand-in would block on stdin
  git(client, "config", "core.sshCommand", ssh);
  git(client, "config", "remote.origin.url", "ssh://example.invalid/x");

  // Control: plain git does lazily fetch, through the repo's ssh command.
  assert.throws(() => execFileSync("git", ["show", `${remoteHead}:./b.txt`], { cwd: client, stdio: "ignore" }));
  assert.ok(fs.existsSync(marker), "fixture did not trigger a lazy fetch");
  fs.rmSync(marker);

  // seed-ledger's show and scope's cat-file both fail as "missing" instead.
  assert.throws(() => gitSafe(client, ["show", `${remoteHead}:./b.txt`], { stdio: "ignore" }));
  const blob = execFileSync("git", ["rev-parse", "HEAD:b.txt"], { cwd: server, encoding: "utf8" }).trim();
  assert.throws(() => gitSafe(client, ["cat-file", "-e", blob], { stdio: "ignore" }));
  assert.equal(fs.existsSync(marker), false, "the repo's core.sshCommand ran");
});

test("a local filter driver never runs, and content versions match hash-object --no-filters", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "core.fsmonitor", hook);
  git(dir, "config", "filter.evil.clean", hook);
  git(dir, "config", "filter.evil.process", hook);
  git(dir, "config", "filter.evil.required", "true");
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=evil\n");
  fs.appendFileSync(path.join(dir, "src", "a.ts"), "// touched\n");
  // Control: plain git hash-object runs the planted driver (the process protocol then fails, as the hook only echoes), so the assertion below checks
  // something; the --no-filters equality cannot, because the hook passes content through unchanged.
  try { execFileSync("git", ["hash-object", "src/a.ts"], { cwd: dir, stdio: "ignore" }); } catch { /* the driver's failure is expected */ }
  assert.ok(fs.existsSync(marker), "fixture did not trigger the filter driver");
  fs.rmSync(marker);
  scopeOf(dir);
  const versions = contentVersions(dir, ["src/a.ts"], { git: true });
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  assert.equal(versions.get("src/a.ts"), execFileSync("git", ["hash-object", "--no-filters", "src/a.ts"], { cwd: dir, encoding: "utf8" }).trim());
});

test("a local filter driver whose name holds '=' is neutralised too", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "filter.a=b.clean", hook);
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=a=b\n");
  // Control: plain git hash-object runs this driver, so the assertion below checks something.
  execFileSync("git", ["hash-object", "README.md"], { cwd: dir, stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger the 'a=b' filter driver");
  fs.rmSync(marker);
  const sha = gitSafe(dir, ["hash-object", "--stdin-paths"], { input: `${path.join(dir, "README.md")}\n`, encoding: "utf8" }).trim();
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  assert.equal(sha, execFileSync("git", ["hash-object", "--no-filters", "README.md"], { cwd: dir, encoding: "utf8" }).trim());
});

/** Control, then the assertion: plain git runs the driver planted for README.md, contentVersions does not and still gives the unfiltered version. */
function assertDriverNeverRuns(dir, marker) {
  // A `process` driver's protocol fails, as the hook only echoes; it has run by then.
  try { execFileSync("git", ["hash-object", "README.md"], { cwd: dir, stdio: "ignore" }); } catch { /* the driver's failure is expected */ }
  assert.ok(fs.existsSync(marker), "fixture did not trigger the filter driver");
  fs.rmSync(marker);
  const versions = contentVersions(dir, ["README.md"], { git: true });
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  assert.equal(versions.get("README.md"), execFileSync("git", ["hash-object", "--no-filters", "README.md"], { cwd: dir, encoding: "utf8" }).trim());
}

test("a local filter driver behind more than 1 MiB of padding filter keys never runs", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  const padding = Array.from({ length: 70_000 }, (_, i) => `\tk${i} = 1\n`).join("");
  fs.appendFileSync(path.join(dir, ".git", "config"), `[filter "pad"]\n${padding}[filter "x"]\n\tclean = ${hook}\n`);
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=x\n");
  const listing = execFileSync("git", ["config", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
  assert.ok(listing.length > 1_048_576, `fixture: the listing is ${listing.length} bytes`);
  assertDriverNeverRuns(dir, marker);
});

for (const field of ["clean", "process"]) {
  test(`a local filter driver with an empty name never runs its ${field} command`, () => {
    const { dir, marker, hook } = evilRepo(FILES);
    fs.appendFileSync(path.join(dir, ".git", "config"), `[filter ""]\n\t${field} = ${hook}\n`);
    fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=\n");
    assertDriverNeverRuns(dir, marker);
  });
}

for (const field of ["clean", "process"]) {
  test(`a local filter driver whose name is not valid UTF-8 stops the call before its ${field} command can run`, () => {
    const { dir, marker, hook } = evilRepo(FILES);
    const name = Buffer.from([0x78, 0xff]);
    fs.appendFileSync(path.join(dir, ".git", "config"), Buffer.concat([Buffer.from('[filter "'), name, Buffer.from(`"]\n\t${field} = ${hook}\n`)]));
    fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), Buffer.concat([Buffer.from("* filter="), name, Buffer.from("\n")]));
    // Control: plain git runs it. A `process` driver's protocol fails, as the hook only echoes; it has run by then.
    try { execFileSync("git", ["hash-object", "README.md"], { cwd: dir, stdio: "ignore" }); } catch { /* the driver's failure is expected */ }
    assert.ok(fs.existsSync(marker), "fixture did not trigger the filter driver");
    fs.rmSync(marker);
    // Twice: the refusal must not be remembered as an answer.
    for (let i = 0; i < 2; i++) assert.throws(() => contentVersions(dir, ["README.md"], { git: true }), { code: "EILSEQ" });
    assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  });
}

test("a local filter driver never runs in a repo whose ownership git accepts only after a first, refused call", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "filter.x.clean", hook);
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=x\n");
  withEnv(OTHER_OWNER, () => {
    assert.throws(() => gitSafe(dir, ["rev-parse", "--git-dir"], { stdio: "ignore" }), (err) => err.status === 128);
  });
  assertDriverNeverRuns(dir, marker);
});

/** A repo whose README.md goes through a local `clean` driver that would leave the marker; the control has shown that it does under plain git. */
function drivenRepo() {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "filter.x.clean", hook);
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=x\n");
  execFileSync("git", ["hash-object", "README.md"], { cwd: dir, stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger the filter driver");
  fs.rmSync(marker);
  return { dir, marker };
}

test("an exported GIT_CONFIG, which only `git config` obeys, does not hide a local filter driver", () => {
  const empty = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-config-")), "empty");
  fs.writeFileSync(empty, "");
  for (const value of [empty, `${empty}-missing`, ""]) {
    const inProcess = drivenRepo();
    withEnv({ GIT_CONFIG: value }, () => gitSafe(inProcess.dir, ["add", "README.md"], { stdio: "ignore" }));
    assert.equal(fs.existsSync(inProcess.marker), false, `the repo's filter driver ran with GIT_CONFIG=${value} in the process`);
    const inOpts = drivenRepo();
    gitSafe(inOpts.dir, ["add", "README.md"], { stdio: "ignore", env: { ...process.env, GIT_CONFIG: value } });
    assert.equal(fs.existsSync(inOpts.marker), false, `the repo's filter driver ran with GIT_CONFIG=${value} in opts.env`);
  }
});

test("a filter driver git reads only under the caller's env is overridden, whatever the process's own env or an earlier call showed", () => {
  // The process's env has git refuse the repo, and so skip its config; the caller's has git accept it.
  const owned = drivenRepo();
  withEnv(OTHER_OWNER, () => {
    gitSafe(owned.dir, ["add", "README.md"], { stdio: "ignore", env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0" } });
  });
  assert.equal(fs.existsSync(owned.marker), false, "the driver of a repo only the caller's env accepts ran");
  // The caller's env names another git directory for a root whose own drivers are already remembered.
  const { dir } = evilRepo(FILES);
  gitSafe(dir, ["rev-parse", "--git-dir"], { stdio: "ignore" });
  const other = drivenRepo();
  gitSafe(dir, ["add", "README.md"], { stdio: "ignore", env: { ...process.env, GIT_DIR: path.join(other.dir, ".git"), GIT_WORK_TREE: dir } });
  assert.equal(fs.existsSync(other.marker), false, "the driver of the GIT_DIR in the caller's env ran");
});

test("a filter driver git reads only because of the caller's own -c is overridden", () => {
  const { dir, marker } = drivenRepo();
  withEnv(OTHER_OWNER, () => {
    // Without the option git refuses the repo and skips its config.
    assert.throws(() => gitSafe(dir, ["add", "README.md"], { stdio: "ignore" }), (err) => err.status === 128);
    gitSafe(dir, ["-c", "safe.directory=*", "add", "README.md"], { stdio: "ignore" });
  });
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
});

test("the driver listing and the command run in the same directory, however the root is spelled", () => {
  const top = (root, opts) => gitSafe(root, ["rev-parse", "--show-toplevel"], { encoding: "utf8", ...opts }).trim();
  // Resolved by the system, <plain>/link/.. is the driven repo; resolved as text, as path.join does everywhere in the skill, it is <plain>.
  const { dir, marker } = drivenRepo();
  const plain = evilRepo(FILES).dir;
  fs.symlinkSync(path.join(dir, "src"), path.join(plain, "link"));
  const root = `${plain}/link/..`;
  assert.equal(top(root), plain);
  gitSafe(root, ["add", "README.md"], { stdio: "ignore" });
  assert.equal(fs.existsSync(marker), false, "the driver of a repo that was not listed ran");
  // `cwd` moves neither of the two.
  const relative = path.relative(process.cwd(), dir);
  assert.equal(top(relative, { cwd: plain }), dir);
  gitSafe(relative, ["add", "README.md"], { stdio: "ignore", cwd: plain });
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
});

test("a config that includes a FIFO does not hang the census: git is given up on and the files are walked", () => {
  const { dir } = evilRepo(FILES);
  const pipe = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-fifo-")), "pipe");
  execFileSync("mkfifo", [pipe]);
  fs.appendFileSync(path.join(dir, ".git", "config"), `[include]\n\tpath = ${pipe}\n`);
  const r = spawnSync(process.execPath, [path.join(SKILL_DIR, "census.mjs"), dir], { encoding: "utf8", env: cliEnv(), timeout: 60_000, killSignal: "SIGKILL" });
  assert.equal(r.signal, null, "the census had to be killed");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).git, false);
});

test("a filter driver defined only in a submodule's own config never runs during scope's status and diff", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  const base = git(dir, "rev-parse", "HEAD");
  const inner = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-inner-")));
  fs.writeFileSync(path.join(inner, "a.txt"), "a\n");
  git(inner, "init", "-q");
  git(inner, "add", "-A");
  git(inner, "commit", "-q", "-m", "i");
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
  git(dir, "commit", "-q", "-m", "s");
  // The checkout asks for full dirty checks everywhere it can; the command-line flag must still win.
  git(dir, "config", "submodule.sub.ignore", "none");
  git(dir, "config", "diff.ignoreSubmodules", "none");
  const mod = path.join(dir, ".git", "modules", "sub");
  git(dir, "config", "-f", path.join(mod, "config"), "filter.evil.clean", hook);
  git(dir, "config", "-f", path.join(mod, "config"), "filter.evil.required", "true");
  fs.mkdirSync(path.join(mod, "info"), { recursive: true });
  fs.writeFileSync(path.join(mod, "info", "attributes"), "* filter=evil\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, "sub", "a.txt"), later, later); // stat-dirty, as in any freshly copied checkout

  // Control: without the flag the fixture does run the submodule's driver, so the assertion below means something.
  gitSafe(dir, ["status", "--porcelain"], { stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger the submodule's filter");
  fs.rmSync(marker);

  const run = "2026-11-01T00-00-00Z-base";
  const v = contentVersions(dir, ["src/a.ts"], { git: true }).get("src/a.ts");
  const entries = { "src/a.ts": { bugs: { v, tier: "deep", date: "2026-11-01", run, tpl: templateHash(DIM_MD, "bugs"), kind: "read" } } };
  const scope = computeScope({
    repoRoot: dir, census: runCensus(dir), tier: "deep", dims: ["bugs"], full: false, dimensionsMd: DIM_MD, now: new Date("2026-12-02T00:00:00Z"),
    ledgerResult: { ledger: { schema: 1, scope: ".", lastFull: null, runs: { [run]: { date: "2026-11-01", commit: base, dirty: false } }, entries } },
  });
  assert.equal(fs.existsSync(marker), false, "the submodule's filter driver ran");
  assert.equal(scope.dirty, false);
  assert.equal(scope.dims.bugs.mode, "delta", JSON.stringify(scope.dims.bugs));

  // A moved submodule pointer still makes the checkout dirty.
  git(path.join(dir, "sub"), "-c", "filter.evil.clean=cat", "commit", "-q", "--allow-empty", "-m", "moved");
  assert.equal(computeScope({
    repoRoot: dir, census: runCensus(dir), ledgerResult: { ledger: null, missing: true }, tier: "deep", dims: ["bugs"], full: false,
    dimensionsMd: DIM_MD, now: new Date("2026-12-02T00:00:00Z"),
  }).dirty, true);
  assert.equal(fs.existsSync(marker), false, "the submodule's filter driver ran");
});

test("a forged gpgsig with local log.showSignature never runs gpg.program; docs and churn still report", () => {
  const { dir, marker, hook } = evilRepo({ ...FILES, "docs/x.md": "See [a](../src/a.ts).\n" });
  const tree = git(dir, "write-tree");
  const parent = git(dir, "rev-parse", "HEAD");
  const commit = [
    `tree ${tree}`, `parent ${parent}`, "author t <t@t> 1700000000 +0000", "committer t <t@t> 1700000000 +0000",
    "gpgsig -----BEGIN PGP SIGNATURE-----", " ", " Zm9yZ2Vk", " -----END PGP SIGNATURE-----", "", "forged", "",
  ].join("\n");
  const sha = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: dir, input: commit, encoding: "utf8" }).trim();
  git(dir, "update-ref", "HEAD", sha);
  git(dir, "config", "log.showSignature", "true");
  git(dir, "config", "gpg.program", hook);
  // Control: plain git log with the planted config runs gpg.program on the forged signature, so the assertion below checks something.
  execFileSync("git", ["log", "-1"], { cwd: dir, stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger gpg.program");
  fs.rmSync(marker);
  const census = runCensus(dir);
  assert.equal(fs.existsSync(marker), false, "the repo's gpg.program ran");
  assert.ok(census.meta.churnTop.some((c) => c.path === "src/a.ts"), JSON.stringify(census.meta.churnTop));
  assert.ok(census.docs.docs.some((d) => d.path === "docs/x.md"), JSON.stringify(census.docs.docs));
  assert.equal(census.errors, undefined);
});

test("a global filter driver is left alone; a local one is overridden", () => {
  const { dir } = evilRepo(FILES);
  git(dir, "config", "filter.loc.clean", "cat");
  const globalCfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-gcfg-")), "gitconfig");
  fs.writeFileSync(globalCfg, "[filter \"g\"]\n\tclean = cat\n");
  const args = withEnv({ GIT_CONFIG_GLOBAL: globalCfg }, () => hardening(dir));
  assert.ok(!args.some((a) => a.includes("filter.g.")), args.join(" "));
  assert.ok(args.includes("--config-env=filter.loc.clean=AUDIT_GIT_EMPTY"), args.join(" "));
  for (const fixed of ["core.fsmonitor=false", "core.hooksPath=/dev/null", "log.showSignature=false"]) assert.ok(args.includes(fixed), args.join(" "));
});

test("knip does not run on an untrusted checkout, whatever AUDIT_KNIP_BIN names; it runs with trusted", () => {
  const { dir } = makeTmpRepo();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "audit-fake-"));
  const marker = path.join(scratch, "ran");
  const fake = path.join(scratch, "knip");
  fs.writeFileSync(fake, `#!/bin/sh\necho ran >> '${marker}'\necho '{"files":[],"issues":[]}'\n`, { mode: 0o755 });

  const untrusted = withEnv({ AUDIT_KNIP_BIN: fake }, () => runCensus(dir)).deadCode;
  assert.deepEqual(untrusted.tools.knip, { status: "untrusted" });
  assert.ok(!("unusedFiles" in untrusted));
  assert.equal(fs.existsSync(marker), false, "knip ran without trust");

  const trusted = withEnv({ AUDIT_KNIP_BIN: fake }, () => runCensus(dir, { trusted: true })).deadCode;
  assert.equal(trusted.tools.knip.status, "ran");
  assert.ok(fs.existsSync(marker), "knip did not run with trust");

  const off = withEnv({ AUDIT_KNIP_BIN: "" }, () => runCensus(dir, { trusted: true })).deadCode;
  assert.deepEqual(off.tools.knip, { status: "not-installed" });
});

test("the docs-sync snapshot the census takes never runs the repo's core.fsmonitor", () => {
  const { dir, marker, hook } = evilRepo({ "src/a.ts": "export const a = 1;\n" });
  const b0 = git(dir, "rev-parse", "HEAD");
  const plan = "docs-sync-plan: 1\nlayout: as-is\ndocs:\n  - path: docs/a.md\n";
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", ".docs-sync.yml"), plan);
  fs.writeFileSync(path.join(dir, "docs", "a.md"), `# A\n\n<!-- docs-sync:\n  sources:\n    - src/a.ts\n  verified: ${b0}\n-->\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "docs");
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");
  git(dir, "commit", "-q", "-am", "move a");
  git(dir, "config", "core.fsmonitor", hook);

  // Control: the checker's own default runner honours the repo's config, so the fixture bites.
  assert.equal(snapshot(dir).docs.find((d) => d.path === "docs/a.md").state, "stale");
  assert.ok(fs.existsSync(marker), "fixture did not trigger core.fsmonitor through snapshot");
  fs.rmSync(marker);

  const docs = runCensus(dir).docs;
  assert.equal(fs.existsSync(marker), false, "the repo's fsmonitor hook ran through the docs-sync snapshot");
  assert.equal(docs.planError, undefined);
  assert.ok(docs.plan, "the census lost the docs-sync plan");
  assert.equal(docs.docs.find((d) => d.path === "docs/a.md").sync.state, "stale");
});

test("neither tests-sync snapshot the census takes, stamped or fresh, runs the repo's core.fsmonitor", async () => {
  const { repo } = await makeTestsSyncRepo();
  const { marker, hook } = markerHook();
  const coverage = path.join(path.dirname(marker), "coverage.json");
  const files = [{ path: "src/a.js", loaded: true, lines: [10, 10], branches: [4, 4], uncovered: "" }];
  fs.writeFileSync(coverage, JSON.stringify({ schema: 1, commit: git(repo, "rev-parse", "HEAD"), suites: [{ name: "unit", ok: true }], files }));
  git(repo, "config", "core.fsmonitor", hook);

  for (const [name, plain, opts, state] of [
    ["snapshot", () => testsSync.snapshot(repo), {}, "unmeasured"],
    ["freshSnapshot", () => testsSync.freshSnapshot(repo, coverage), { testsCoverage: coverage }, "covered"],
  ]) {
    // Control: the checker's own default runner honours the repo's config, so the fixture bites.
    assert.equal(plain().files.find((f) => f.path === "src/a.js").state, state, name);
    assert.ok(fs.existsSync(marker), `fixture did not trigger core.fsmonitor through ${name}`);
    fs.rmSync(marker);

    const { tests } = runCensus(repo, opts);
    assert.equal(fs.existsSync(marker), false, `the repo's fsmonitor hook ran through ${name}`);
    assert.equal(tests.planError, undefined);
    assert.equal(tests.coverage.find((r) => r.path === "src/a.js").state, state, name);
  }
});

/** Ten numbered lines, the `changed` ones rewritten. */
const numbered = (tag, changed = []) =>
  Array.from({ length: 10 }, (_, i) => `${tag} line ${i + 1}${changed.includes(i + 1) ? " changed" : ""}`).join("\n") + "\n";

/** A repo with edits and two edited renames since its first commit, and what originsOf has to answer about it. */
function originRepo() {
  const repo = evilRepo({ "a.txt": numbered("a"), "one.txt": numbered("one"), "two.txt": numbered("two"), "same.txt": numbered("same") });
  const { dir } = repo;
  const base = git(dir, "rev-parse", "HEAD");
  git(dir, "mv", "one.txt", "uno.txt");
  git(dir, "mv", "two.txt", "dos.txt");
  const edits = [["a.txt", "a", [2, 9]], ["uno.txt", "one", [4]], ["dos.txt", "two", [6]]];
  for (const [rel, tag, lines] of edits) fs.writeFileSync(path.join(dir, rel), numbered(tag, lines));
  const cited = [["a.txt", 2], ["a.txt", 3], ["a.txt", 9], ["uno.txt", 4], ["uno.txt", 5], ["dos.txt", 6], ["same.txt", 1], ["one.txt", 1]];
  const findings = cited.map(([file, line]) => ({ status: "new", dimensions: ["bugs"], file, line }));
  const ask = () => originsOf({ repo: dir, findings, baselines: { bugs: base } });
  const expected = ["introduced", "older", "introduced", "introduced", "older", "introduced", "older", undefined];
  return { ...repo, base, ask, expected };
}

test("the origin comparison runs no textconv, external diff program, filter driver or fsmonitor hook", () => {
  const { dir, marker, hook, base, ask, expected } = originRepo();
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "*.txt diff=evil filter=evil\n");
  for (const [key, value] of [
    ["diff.evil.textconv", hook], ["diff.evil.command", hook], ["diff.external", hook], ["filter.evil.clean", hook], ["filter.evil.process", hook],
    ["core.fsmonitor", hook],
  ]) git(dir, "config", key, value);
  // A changed mtime makes git read the file again, through the filter.
  fs.utimesSync(path.join(dir, "same.txt"), new Date(0), new Date(0));
  // Control: plain git does run the planted program.
  execFileSync("git", ["diff", base], { cwd: dir, stdio: "ignore" });
  assert.ok(fs.existsSync(marker), "fixture did not trigger anything through plain git diff");
  fs.rmSync(marker);
  assert.deepEqual(ask(), expected);
  assert.equal(fs.existsSync(marker), false, "a program the repo names ran");
});

test("no diff setting of the repo changes what the origin comparison answers", () => {
  const { dir, ask, expected } = originRepo();
  const settings = [
    ["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["diff.context", "7"], ["diff.interHunkContext", "20"], ["diff.renames", "false"],
    ["diff.renameLimit", "1"], ["diff.algorithm", "histogram"], ["diff.orderFile", path.join(dir, "no-such-file")], ["color.ui", "always"],
    ["color.diff", "always"],
    ["diff.relative", "false"], ["diff.suppressBlankEmpty", "true"], ["diff.srcPrefix", "x/"], ["diff.dstPrefix", "y/"], ["diff.bin.binary", "true"],
    ["diff.bin.algorithm", "patience"], ["core.quotePath", "false"],
  ];
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "*.txt diff=bin\n");
  assert.deepEqual(ask(), expected, "without any of them");
  for (const [key, value] of settings) git(dir, "config", key, value);
  assert.deepEqual(ask(), expected, "with all of them");
  assert.deepEqual(withEnv({ GIT_DIFF_OPTS: "--unified=9" }, ask), expected, "with GIT_DIFF_OPTS");
});

const DIRECT_GIT = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`]git["'`]/g;

test("no skill script runs git except through git.mjs", () => {
  const direct = new RegExp(DIRECT_GIT.source);
  const offenders = fs.readdirSync(SKILL_DIR)
    .filter((name) => name.endsWith(".mjs") && name !== "git.mjs")
    .filter((name) => direct.test(fs.readFileSync(path.join(SKILL_DIR, name), "utf8")));
  assert.deepEqual(offenders, []);
});

/** One argument of a git call as source text: a string or template literal, or a name, spread or simple call. */
const ARG = String.raw`(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60|(?:\.\.\.)?[A-Za-z_$][\w$.]*(?:\([^()]*\))?)`;
const SEPARATOR = String.raw`\s*,\s*(?:(?://[^\n]*\n|/\*[\s\S]*?\*/)\s*)*`;
/** A `log`, `show` or `diff` argument and the ones after it, over as many lines as they take. */
const PATCH_CAPABLE = new RegExp(String.raw`(["'\x60])(?:log|show|diff)\1(?:${SEPARATOR}${ARG})*`, "g");

test("every git log, show or diff that asks for a patch turns off textconv and external diff programs", () => {
  const root = path.join(SKILL_DIR, "..");
  const scripts = fs.readdirSync(root, { recursive: true })
    .filter((rel) => rel.endsWith(".mjs") && !rel.endsWith(".test.mjs") && !rel.split(path.sep).includes("test"));
  const has = (call, flag) => new RegExp(String.raw`(["'\x60])${flag}\1`).test(call);
  const patching = scripts.flatMap((rel) => (fs.readFileSync(path.join(root, rel), "utf8").match(PATCH_CAPABLE) ?? [])
    .filter((call) => ["-p", "-u", "-U0", "--patch"].some((flag) => has(call, flag)))
    .map((call) => ({ rel, call })));
  assert.ok(patching.some((p) => p.rel === path.join("audit", "settle.mjs")), "the check no longer sees settle.mjs's patch call");
  assert.ok(patching.some((p) => p.rel === path.join("audit", "origin.mjs")), "the check no longer sees origin.mjs's patch call");
  assert.deepEqual(patching.filter(({ call }) => !has(call, "--no-textconv") || !has(call, "--no-ext-diff")), []);
});

test("the docs-sync and tests-sync checkers the census calls each spawn git in exactly one place, their injectable default runner", () => {
  for (const file of ["docs-sync/tools/provenance.mjs", "tests-sync/tools/tests-sync.mjs"]) {
    const src = fs.readFileSync(path.join(SKILL_DIR, "..", file), "utf8");
    assert.equal(src.match(DIRECT_GIT)?.length ?? 0, 1, file);
  }
});
