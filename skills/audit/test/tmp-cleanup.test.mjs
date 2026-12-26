import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// For this suite's own folders when it is run on its own.
import "./tmp-cleanup.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const url = (name) => pathToFileURL(path.join(HERE, name)).href;

/** Runs `body` in a fresh node process whose temp folder is an empty `base`; the body prints what it wants checked. */
function run(body, args = []) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-"));
  const code = `import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const made = fs.mkdtempSync(path.join(os.tmpdir(), "leak-")); fs.writeFileSync(path.join(made, "f"), "x"); console.log(made);\n${body}`;
  const r = spawnSync(process.execPath, [...args, "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, TMPDIR: base } });
  return { base, made: r.stdout.split("\n")[0], status: r.status, stderr: r.stderr, left: fs.readdirSync(base) };
}
const LOAD = ["--import", url("tmp-cleanup.mjs")];

test("without it a temp folder a process never removes is left behind", () => {
  const r = run("");
  assert.deepEqual(r.left, [path.basename(r.made)]);
});

test("a temp folder a process never removes is gone when it ends", () => {
  const r = run("", LOAD);
  assert.equal(r.status, 0, r.stderr);
  assert.match(path.relative(r.base, r.made), /^am-test-[^/]+\/leak-[^/]+$/);
  assert.deepEqual(r.left, []);
});

test("a process that fails is cleaned up too and keeps its exit code", () => {
  const exits = run("process.exit(7);", LOAD);
  assert.equal(exits.status, 7);
  assert.deepEqual(exits.left, []);
  const throws = run('throw new Error("boom");', LOAD);
  assert.equal(throws.status, 1);
  assert.match(throws.stderr, /boom/);
  assert.deepEqual(throws.left, []);
});

test("the parent's folder takes in what a killed child leaves", () => {
  const r = run(
    `import { spawnSync } from "node:child_process";
const c = spawnSync(process.execPath, ["--import", ${JSON.stringify(url("tmp-cleanup.mjs"))}, "-e", "process.kill(process.pid, 'SIGKILL')"]);
if (c.signal !== "SIGKILL" || fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("am-test-")).length !== 1) process.exit(9);`,
    LOAD,
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.left, []);
});

test("helpers.mjs brings it in, so a suite run on its own is cleaned up", () => {
  const r = run(`const { makeTmpRepo } = await import(${JSON.stringify(url("helpers.mjs"))}); if (!fs.existsSync(makeTmpRepo().dir)) process.exit(9);`);
  assert.equal(r.status, 0, r.stderr);
  // The folder made before the import stays; the fixture repo made after it does not.
  assert.deepEqual(r.left, [path.basename(r.made)]);
});

test("test:skill loads it", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(HERE, "../../../package.json"), "utf8"));
  assert.match(scripts["test:skill"], /^node --test --import \.\/skills\/audit\/test\/tmp-cleanup\.mjs /);
});

const CLEANUP = path.join(HERE, "tmp-cleanup.mjs");
const SKILLS = path.join(HERE, "../..");
const read = (file) => fs.readFileSync(file, "utf8");

/**
 * Whether loading `file` loads tmp-cleanup.mjs, through the static relative imports of the file and of what it imports. A path that is no file comes
 * from source text inside a fixture string.
 */
function loadsCleanup(file, seen = new Set()) {
  if (file === CLEANUP) return true;
  if (seen.has(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  seen.add(file);
  const imports = read(file).matchAll(/^(?:import|export)\b[^;'"]*["'](\.[^"']+)["']/gm);
  return [...imports].some(([, target]) => loadsCleanup(path.resolve(path.dirname(file), target), seen));
}

test("every suite that uses the temp folder loads it, so `node --test <file>` leaves nothing behind", () => {
  const suites = fs.readdirSync(SKILLS, { recursive: true })
    .filter((f) => f.endsWith(".test.mjs") && !f.split(path.sep).includes("node_modules"))
    .map((f) => path.join(SKILLS, f));
  const users = suites.filter((f) => /\b(?:mkdtemp|tmpdir)/.test(read(f)));
  assert.ok(users.length > 50, `the scan found only ${users.length} suites that use the temp folder`);
  const bare = users.filter((f) => !loadsCleanup(f)).map((f) => path.relative(SKILLS, f));
  assert.deepEqual(bare, [], `add \`import "<path to>/audit/test/tmp-cleanup.mjs";\` to ${bare.join(", ")}`);
});
