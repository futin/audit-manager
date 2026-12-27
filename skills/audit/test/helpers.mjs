// Shared test helper for census.mjs and later section tests.
//
// makeTmpRepo() copies test/fixture/ into a fresh OS tmpdir so tests never
// run census.mjs against the fixture in place and never write inside the
// skills repo.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { shellQuote } from "../shell-quote.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, "fixture");

// The dead-code census section runs knip/jscpd when it finds them, and they may be installed globally on this machine. No test may reach a real
// one, so both test-seam env vars default to "" (= not installed); a test that exercises a tool overrides only that one (withEnv / cliEnv).
const TOOL_SEAM_VARS = ["AUDIT_KNIP_BIN", "AUDIT_JSCPD_BIN"];
for (const name of TOOL_SEAM_VARS) {
  if (process.env[name] === undefined) process.env[name] = "";
}

/**
 * Sets `vars` on process.env (undefined = delete), runs `fn`, and restores the previous values in `finally`.
 * @template T
 * @param {Record<string, string | undefined>} vars
 * @param {() => T} fn
 * @returns {T}
 */
export function withEnv(vars, fn) {
  const saved = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * A child-process env: a copy of process.env with both tool seams forced to "" plus `extra`. A key in `extra` whose value is undefined is
 * deleted, so a test can unset a seam and let discovery run.
 * @param {Record<string, string | undefined>} [extra]
 * @returns {Record<string, string>}
 */
export function cliEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of TOOL_SEAM_VARS) env[name] = "";
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

/**
 * Env vars under which git takes every repo for another user's and refuses it. The first is git's own test switch. The other two keep the machine's
 * config out: a `safe.directory = *` in it, which GitHub's runners have in the system file, makes git accept the repo after all.
 */
export const OTHER_OWNER = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies test/fixture/ into a fresh fs.mkdtempSync tmpdir, optionally
 * mutates it, and optionally turns it into a git repo.
 *
 * One file of the copy is written here and not copied: `.env`, a dummy line the census must list and count. Git does not keep it in the fixture, so no
 * tracked file has a name that holds real credentials elsewhere.
 *
 * @param {object} [options]
 * @param {boolean} [options.git=false] - when true, runs
 *   `git init && git add -A && git commit` in the tmpdir so callers can
 *   exercise the git ls-files walk path.
 * @param {(dir: string) => void} [options.mutate] - called with the tmpdir
 *   path after the fixture is copied, before the optional git commit, so
 *   tests can add/remove/chmod files.
 * @returns {{dir: string}} the absolute path to the prepared tmpdir.
 */
export function makeTmpRepo({ git = false, mutate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-"));
  copyDir(FIXTURE_DIR, dir);
  fs.writeFileSync(path.join(dir, ".env"), "SECRET=1\n");

  if (typeof mutate === "function") {
    mutate(dir);
  }

  if (git) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "fixture"],
      { cwd: dir, stdio: "ignore" },
    );
  }

  return { dir };
}

const FAKE_TOOL = path.join(__dirname, "fixture-tools", "fake-tool.mjs");

/**
 * Creates `<dir>/<tool>` as a symlink to fixture-tools/fake-tool.mjs (the link name picks the fake's FAKE_<TOOL>_* env prefix) and returns
 * the link path. Creates `dir` when missing.
 * @param {string} dir
 * @param {"knip" | "jscpd"} tool
 * @returns {string}
 */
export function fakeBin(dir, tool) {
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, tool);
  fs.symlinkSync(FAKE_TOOL, link);
  return link;
}

/**
 * A fresh tmp dir to use as a child's whole PATH: it holds only `node` → process.execPath and `git` → the first git on the current PATH, so a
 * globally installed knip/jscpd can never be found by the discovery under test. Tests add fakes to it with fakeBin.
 * @returns {string}
 */
export function isolatedPathDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-path-"));
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  fs.symlinkSync(realGit(), path.join(dir, "git"));
  return dir;
}

/** The first executable `git` on the current PATH. */
function realGit() {
  const git = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry, "git"))
    .find((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (!git) throw new Error("isolatedPathDir: no git on PATH");
  return git;
}

const FAKE_GIT = path.join(__dirname, "fixture-tools", "fake-git.mjs");

/**
 * Like isolatedPathDir, but `git` is fixture-tools/fake-git.mjs, which logs and delays `git log -1` calls and then runs the real git. Returns the env
 * to merge into the child's: PATH (the dir) and FAKE_GIT_REAL; the caller adds FAKE_GIT_LOG / FAKE_GIT_SLEEP_MS.
 * @returns {{ PATH: string, FAKE_GIT_REAL: string }}
 */
export function fakeGitPathEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-path-"));
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  fs.symlinkSync(FAKE_GIT, path.join(dir, "git"));
  return { PATH: dir, FAKE_GIT_REAL: realGit() };
}

/**
 * A fresh realpath'd tmpdir (macOS /var → /private/var) holding each `files` entry, keyed by its path relative to the dir; parent folders are made
 * as needed. For import-legacy's fixture repos.
 * @param {Record<string, string>} files
 * @returns {string}
 */
export function makeLegacyRepo(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legacy-")));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

/**
 * A docs-sync stamp block as the checker writes it: sources, then kind, then verified, each line only when given.
 * @param {{ sources: string[], kind?: string, verified?: string }} meta
 * @returns {string}
 */
export function docsSyncStamp({ sources, kind, verified }) {
  const lines = ["<!-- docs-sync:", "  sources:", ...sources.map((s) => `    - ${s}`)];
  if (kind) lines.push(`  kind: ${kind}`);
  if (verified) lines.push(`  verified: ${verified}`);
  lines.push("-->");
  return `${lines.join("\n")}\n`;
}

export const N9_LOST_SHA = "1234567890abcdef1234567890abcdef12345678";

export const N9_PLAN = `docs-sync-plan: 1
layout: standard-1
docs:
  - path: README.md
    kind: readme
  - path: CLAUDE.md
    kind: index
  - path: docs/overview.md
    kind: overview
  - path: docs/subsystems/stale.md
    kind: subsystem
  - path: docs/subsystems/unstamped.md
    kind: subsystem
  - path: docs/subsystems/lost.md
    kind: subsystem
  - path: docs/workflows/nosrc.md
    kind: workflow
out-of-scope:
  - path: records/
    reason: dated records, never rewritten
`;

/** The seven planned docs of fixture N9, in byte order. */
export const N9_DOCS = [
  "CLAUDE.md",
  "README.md",
  "docs/overview.md",
  "docs/subsystems/lost.md",
  "docs/subsystems/stale.md",
  "docs/subsystems/unstamped.md",
  "docs/workflows/nosrc.md",
];

/**
 * Fixture N9 of the audit-docs-measure plan: a git repo whose docs-sync plan lists seven docs, one in each state the checker knows (current, stale
 * with two changed sources, unstamped, baseline-missing, no-sources, current with a dead link and a dead anchor in README.md, untracked CLAUDE.md),
 * plus an out-of-scope `records/old.md` and an unaccounted `notes/stray.md`. Commit 1 is the baseline B0; commit 2 adds the docs and the plan;
 * commit 3 edits `src/b.ts` and `src/c.ts`. The README's `docs/gone.md` link is on line 3, its `#no-such-heading` anchor on line 7.
 * @returns {{ dir: string, b0: string, git: (...args: string[]) => string, commit: (msg: string) => string, write: (rel: string, body: string) => void }}
 */
export function makeDocsSyncRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docs-sync-")));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (rel, body) => {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const commit = (msg) => {
    git("add", "-A");
    git("commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  write("src/a.ts", "export const a = 1;\n");
  write("src/b.ts", "export const b = 1;\n");
  write("src/c.ts", "export const c = 1;\n");
  const b0 = commit("code");
  write("docs/overview.md", `# Overview\n\n${docsSyncStamp({ sources: ["src/a.ts"], kind: "overview", verified: b0 })}`);
  write("docs/subsystems/stale.md", `# Stale\n\n${docsSyncStamp({ sources: ["src/b.ts", "src/c.ts"], kind: "subsystem", verified: b0 })}`);
  write("docs/subsystems/unstamped.md", `# Unstamped\n\n${docsSyncStamp({ sources: ["src/b.ts"], kind: "subsystem" })}`);
  write("docs/subsystems/lost.md", `# Lost\n\n${docsSyncStamp({ sources: ["src/a.ts"], kind: "subsystem", verified: N9_LOST_SHA })}`);
  write("docs/workflows/nosrc.md", `# No sources\n\n${docsSyncStamp({ sources: [], kind: "workflow", verified: b0 })}`);
  write(
    "README.md",
    `# Readme\n\nSee [the gone doc](docs/gone.md).\n\n## Usage\n\nJump to [nowhere](#no-such-heading).\n\n${docsSyncStamp({ sources: ["src/a.ts"], kind: "readme", verified: b0 })}`,
  );
  write("CLAUDE.md", "# Claude\n\nNo stamp here.\n");
  write("records/old.md", "# Old record\n");
  write("notes/stray.md", "# Stray\n");
  write("docs/.docs-sync.yml", N9_PLAN);
  commit("docs");
  write("src/b.ts", "export const b = 2;\n");
  write("src/c.ts", "export const c = 2;\n");
  commit("move b and c");
  return { dir, b0, git, commit, write };
}

/**
 * Commits `count` new empty files under `dir/` (relative to the repo) in one commit without writing them to the work tree: one blob, one
 * `update-index --index-info` batch, so ~12 000 files take well under a second. Each name is padded to `nameLength` characters, so the commit's
 * `git diff --name-only` output is about `count * (nameLength + 1)` bytes — past Node's 1 MiB `maxBuffer` default with the defaults.
 * Returns the paths and the new commit.
 * @param {string} repo a git repo with at least one commit
 * @param {{ dir: string, count?: number, nameLength?: number }} opts
 * @returns {{ paths: string[], commit: string }}
 */
export function commitManyFiles(repo, { dir, count = 12_000, nameLength = 100 }) {
  const run = (args, input) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024 }).trim();
  const blob = run(["hash-object", "-w", "--stdin"], "");
  const paths = [];
  for (let i = 0; i < count; i++) {
    const stem = `${dir}/f${String(i).padStart(6, "0")}-`;
    paths.push(stem.padEnd(nameLength - 4, "x") + ".txt");
  }
  run(["update-index", "--index-info"], paths.map((p) => `100644 ${blob}\t${p}\n`).join(""));
  run(["commit", "-q", "-m", `${count} files under ${dir}/`]);
  return { paths, commit: run(["rev-parse", "HEAD"]) };
}

const FAKE_SUITE = path.join(__dirname, "..", "..", "tests-sync", "test", "fake-suite.mjs");

/**
 * A git repo carrying a tests-sync plan (`.tests-sync/plan.json`: sources `src/**`, one suite `unit` that copies an lcov file to `{lcov}` through
 * tests-sync's fake-suite), `src/a.js`, `src/b.js` and `src/a.test.js`, all committed. The lcov file lives in a tmpdir outside the repo (an untracked
 * file inside it would make the stamp refuse); it reports `src/a.js` covered (lines 10/10, branches 4/4) and `src/b.js` below (lines 5/10, branches 1/4,
 * uncovered `6-10`). With `stamp: true` the snapshot is real: tests-sync's `measure({ stamp: true })` has run, which commits the snapshot itself.
 * @param {{ files?: Record<string, string>, plan?: object, stamp?: boolean }} [opts] files: extra or replacement files (repo-relative path → body);
 *   plan: fields merged over the default plan
 * @returns {Promise<{ repo: string, lcovFile: string }>}
 */
export async function makeTestsSyncRepo({ files = {}, plan = {}, stamp = false } = {}) {
  const { measure } = await import("../../tests-sync/tools/tests-sync.mjs");
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-ts-")));
  const lcovDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-ts-lcov-")));
  const lcovFile = path.join(lcovDir, "cov.info");
  const record = (file, hit, bhit) => {
    const out = [`SF:${file}`];
    for (let i = 1; i <= 10; i++) out.push(`DA:${i},${i <= hit ? 1 : 0}`);
    for (let i = 0; i < 4; i++) out.push(`BRDA:7,0,${i},${i < bhit ? 1 : "-"}`);
    out.push("end_of_record", "");
    return out.join("\n");
  };
  fs.writeFileSync(lcovFile, record("src/a.js", 10, 4) + record("src/b.js", 5, 1));
  const body = {
    schema: 1,
    sources: ["src/**"],
    suites: [{ name: "unit", command: `node ${shellQuote(FAKE_SUITE)} ${shellQuote(lcovFile)} {lcov}` }],
    ...plan,
  };
  const all = {
    ".tests-sync/plan.json": JSON.stringify(body),
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 1;\n",
    "src/a.test.js": "// test\n",
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    fs.mkdirSync(path.join(repo, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  }
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  if (stamp) {
    const ident = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    const saved = Object.fromEntries(Object.keys(ident).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ident);
    let r;
    try {
      r = await measure(repo, { stamp: true });
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (r.exitCode !== 0) throw new Error(`makeTestsSyncRepo: stamp failed: ${r.refused ?? r.report}`);
  }
  return { repo, lcovFile };
}
