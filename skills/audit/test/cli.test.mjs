// cli.mjs: the one entry guard (isMain) and strict flag parser (parseCli) every CLI shares, and a scan that keeps a second copy of the guard from coming
// back into skills/audit/ or bin/.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseCli } from "../cli.mjs";
import { makeTmpRepo } from "./helpers.mjs";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.join(SKILL_DIR, "..", "..");
const CLI_URL = pathToFileURL(path.join(SKILL_DIR, "cli.mjs")).href;

const SKILL_CLIS = [
  "attempt", "census", "census-findings", "checkpoint", "collect", "dependencies", "dispatch", "evidence", "freshness", "grade", "import-legacy",
  "merge-ledger", "prior-report", "reconcile", "reconcile-land", "record", "register", "render-report", "report-path",
  "runjson", "scope", "seed-ledger", "settle", "state-owner", "sweep", "trace", "verify-preview",
].map((n) => `${n}.mjs`);
const BIN_CLIS = ["ci-scope.js", "plugin-sync.js", "tailnet.js"];

/** A tmpdir holding `real/s.mjs` (prints isMain for itself), `real/importer.mjs` (imports it) and `link -> real`. */
function guardFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cli-"));
  const real = path.join(dir, "real");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "s.mjs"), `import { isMain } from ${JSON.stringify(CLI_URL)};\nconsole.log(String(isMain(import.meta.url)));\n`);
  fs.writeFileSync(path.join(real, "importer.mjs"), 'import "./s.mjs";\n');
  fs.symlinkSync(real, path.join(dir, "link"));
  return dir;
}
const node = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });

test("isMain is true for a script run directly", () => {
  const dir = guardFixture();
  const r = node(path.join(dir, "real", "s.mjs"));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "true");
});

test("isMain is true for the same script reached through a symlinked directory", () => {
  const dir = guardFixture();
  const r = node(path.join(dir, "link", "s.mjs"));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "true");
});

test("isMain is false in a module another script imported", () => {
  const dir = guardFixture();
  const r = node(path.join(dir, "real", "importer.mjs"));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "false");
});

test("isMain is false with no argv[1] (node -e)", () => {
  const r = node("--input-type=module", "-e", `import { isMain } from ${JSON.stringify(CLI_URL)}; console.log(String(isMain(${JSON.stringify(CLI_URL)})));`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "false");
});

test("parseCli returns plain values and the positionals", () => {
  const out = parseCli(["a", "--state", "d", "--full"], { state: { type: "string" }, full: { type: "boolean" } });
  assert.deepEqual(out, { values: { state: "d", full: true }, positionals: ["a"] });
});

test("parseCli returns null for an unknown flag", () => {
  assert.equal(parseCli(["--nope", "x"], { state: { type: "string" } }), null);
});

test("parseCli returns null for a string flag missing its value", () => {
  assert.equal(parseCli(["--state"], { state: { type: "string" } }), null);
});

test("the realpath entry guard lives in cli.mjs only, and every CLI uses isMain(import.meta.url)", () => {
  const files = [
    ...fs.readdirSync(SKILL_DIR).filter((f) => f.endsWith(".mjs")).map((f) => path.join(SKILL_DIR, f)),
    ...fs.readdirSync(path.join(REPO, "bin")).filter((f) => f.endsWith(".js")).map((f) => path.join(REPO, "bin", f)),
  ];
  const holders = files.filter((f) => fs.readFileSync(f, "utf8").includes("realpathSync(process.argv[1])")).map((f) => path.relative(REPO, f));
  assert.deepEqual(holders, ["skills/audit/cli.mjs"]);
  for (const f of [...SKILL_CLIS.map((n) => path.join(SKILL_DIR, n)), ...BIN_CLIS.map((n) => path.join(REPO, "bin", n))]) {
    assert.match(fs.readFileSync(f, "utf8"), /isMain\(import\.meta\.url\)/, `${path.relative(REPO, f)} does not use the shared guard`);
  }
});

test("SKILL_CLIS is exactly the skills/audit/ scripts that guard a main with isMain(import.meta.url), so the two tests above miss no CLI", () => {
  const guarded = fs.readdirSync(SKILL_DIR).filter((f) => f.endsWith(".mjs") && /isMain\(import\.meta\.url\)/.test(fs.readFileSync(path.join(SKILL_DIR, f), "utf8")));
  assert.deepEqual([...SKILL_CLIS].sort(), guarded.sort());
});

test("BIN_CLIS is exactly the scripts of bin/, and each parses its flags with parseCli, so a mistyped one is refused", () => {
  const bin = path.join(REPO, "bin");
  assert.deepEqual(BIN_CLIS, fs.readdirSync(bin).filter((f) => f.endsWith(".js")).sort());
  for (const f of BIN_CLIS) {
    const text = fs.readFileSync(path.join(bin, f), "utf8");
    assert.match(text, /\bparseCli\(/, `${f} does not use the strict parser`);
    assert.ok(!text.includes("argv.includes("), `${f} looks for a flag by hand`);
  }
});

test("through a symlink to skills/audit/, every skill CLI run with no arguments still runs its main", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cli-link-"));
  const link = path.join(dir, "audit");
  fs.symlinkSync(SKILL_DIR, link);
  const { dir: repo } = makeTmpRepo();
  fs.mkdirSync(path.join(dir, "coverage", "pending", ".staging-young"), { recursive: true }); // what sweep.mjs, which needs no argument, has to report
  for (const cli of SKILL_CLIS) {
    const r = spawnSync(process.execPath, [path.join(link, cli)], { encoding: "utf8", cwd: repo, env: { ...process.env, AM_HOME: dir } });
    if (cli === "census.mjs") {
      assert.equal(r.status, 0, `${cli}: ${r.stderr}`);
      assert.equal(typeof JSON.parse(r.stdout), "object");
    } else if (cli === "sweep.mjs") {
      assert.equal(r.status, 0, `${cli}: ${r.stderr}`);
      assert.match(r.stdout, /^kept .*\.staging-young: /);
    } else if (cli === "register.mjs" || cli === "trace.mjs") {
      assert.equal(r.status, 0, `${cli}: ${r.stderr}`);
      assert.match(r.stderr, /^(register|trace)\.mjs: usage:/);
    } else {
      assert.equal(r.status, 2, `${cli} exited ${r.status}: ${r.stderr}`);
      assert.match(r.stderr, /usage:/, cli);
    }
  }
});
