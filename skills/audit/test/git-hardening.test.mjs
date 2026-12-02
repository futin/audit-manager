// An audited checkout must not get its own code run by the audit (#54): git's core.fsmonitor, a local filter driver and log.showSignature's
// gpg.program are all overridden by git.mjs, and knip runs only on a trusted checkout. Every test plants a hook that writes a marker under its own
// tmpdir and asserts the marker never appears.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus } from "../census.mjs";
import { DIMENSIONS } from "../dimensions.mjs";
import { gitSafe, hardening } from "../git.mjs";
import { contentVersions, templateHash } from "../ledger.mjs";
import { computeScope } from "../scope.mjs";
import { makeTmpRepo, withEnv } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.join(__dirname, "..");
const DIM_MD = fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"), "utf8");
const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"];

function git(dir, ...args) {
  return execFileSync("git", [...GIT_ID, ...args], { cwd: dir, encoding: "utf8" }).trim();
}

/** A committed repo holding `files`, plus a marker path and a hook script that appends to it (and passes stdin through, as a filter must). */
function evilRepo(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-evil-")));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "c");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "audit-hook-"));
  const marker = path.join(scratch, "ran");
  const hook = path.join(scratch, "hook.sh");
  fs.writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\ncat\n`, { mode: 0o755 });
  return { dir, marker, hook };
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
  const scope = scopeOf(dir);
  assert.equal(typeof scope, "object");
  assert.equal(fs.existsSync(marker), false, "the repo's fsmonitor hook ran");
});

test("a local filter driver never runs, and content versions match hash-object --no-filters", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "core.fsmonitor", hook);
  git(dir, "config", "filter.evil.clean", hook);
  git(dir, "config", "filter.evil.process", hook);
  git(dir, "config", "filter.evil.required", "true");
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=evil\n");
  fs.appendFileSync(path.join(dir, "src", "a.ts"), "// touched\n");
  scopeOf(dir);
  const versions = contentVersions(dir, ["src/a.ts"], { git: true });
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  assert.equal(versions.get("src/a.ts"), execFileSync("git", ["hash-object", "--no-filters", "src/a.ts"], { cwd: dir, encoding: "utf8" }).trim());
});

test("a local filter driver whose name holds '=' is neutralised too", () => {
  const { dir, marker, hook } = evilRepo(FILES);
  git(dir, "config", "filter.a=b.clean", hook);
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* filter=a=b\n");
  const sha = gitSafe(dir, ["hash-object", "--stdin-paths"], { input: `${path.join(dir, "README.md")}\n`, encoding: "utf8" }).trim();
  assert.equal(fs.existsSync(marker), false, "the repo's filter driver ran");
  assert.equal(sha, execFileSync("git", ["hash-object", "--no-filters", "README.md"], { cwd: dir, encoding: "utf8" }).trim());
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
  assert.ok(args.includes("-c") && args.includes("core.fsmonitor=false") && args.includes("log.showSignature=false"), args.join(" "));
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

test("no skill script runs git except through git.mjs", () => {
  const direct = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`]git["'`]/;
  const offenders = fs.readdirSync(SKILL_DIR)
    .filter((name) => name.endsWith(".mjs") && name !== "git.mjs")
    .filter((name) => direct.test(fs.readFileSync(path.join(SKILL_DIR, name), "utf8")));
  assert.deepEqual(offenders, []);
});
