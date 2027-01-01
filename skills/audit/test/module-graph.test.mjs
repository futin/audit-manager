// The board loads the skill modules server/src/skill/skill.ts names; their import graphs, `import()` included, reach none of the transcript, ledger, record or
// census code, so a failure there can never stop the board from booting. dimensions.mjs, evidence-schema.mjs, lines.mjs, read-cache.mjs, report-name.mjs and
// run-schema.mjs are leaves, and state.mjs imports only four of them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { countLines } from "../lines.mjs";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_TS = path.join(SKILL_DIR, "..", "..", "server", "src", "skill", "skill.ts");

/** The `load('<file>.mjs')` names in the board's skill bridge — read as text, so this suite never imports app code. */
const boardRoots = () => [...fs.readFileSync(SKILL_TS, "utf8").matchAll(/\bload\(\s*['"]([^'"]+\.mjs)['"]\s*\)/g)].map((m) => m[1]);

/** Every static `import … from` / `export … from` specifier of a source text, relative or bare, multi-line import lists included. */
const specifiers = (src) => [...src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gm)].map((m) => m[1] ?? m[2]);

// `import(` up to its parenthesis, a comment between the two included. A method (`x.import(`) is none; a spread (`...import(`) is one.
const IMPORT_CALL = /(?<![\w$]|(?<!\.\.)\.)import(?:\s|\/\*[\s\S]*?\*\/|\/\/.*)*\(/.source;

/**
 * Every `import("…")` specifier of a source text, outside the comments that start a line (JSDoc types use the same form). Throws on any other call, such as
 * one with a computed specifier: no scan can follow it.
 */
function dynamicSpecifiers(src, file) {
  const code = src.replace(/^\s*(?:\/\/.*$|\/\*[\s\S]*?\*\/)/gm, "");
  const literal = [...code.matchAll(new RegExp(`${IMPORT_CALL}\\s*["']([^"']+)["']\\s*\\)`, "g"))].map((m) => m[1]);
  assert.equal([...code.matchAll(new RegExp(IMPORT_CALL, "g"))].length, literal.length, `${file} has an import() call with a non-literal specifier`);
  return literal;
}

/**
 * Relative `./x.mjs` and `../y/x.mjs` specifiers `file` imports, statically or, unless `dynamic` is false, by `import()`. Each is returned relative to the
 * audit skill folder, so `../audit/ledger.mjs` from `state.mjs` is `ledger.mjs` and a `../docs-sync/…` edge is followed too.
 */
function relativeImports(file, { dynamic = true } = {}) {
  const src = fs.readFileSync(path.join(SKILL_DIR, file), "utf8");
  const from = path.dirname(path.join(SKILL_DIR, file));
  return [...specifiers(src), ...(dynamic ? dynamicSpecifiers(src, file) : [])]
    .filter((s) => /^\.\.?\//.test(s))
    .map((s) => path.relative(SKILL_DIR, path.resolve(from, s)).split(path.sep).join("/"));
}

/** Every skill module reachable from `roots` through relative imports: static and, unless `dynamic` is false, `import()`. Never enters a `skip` module. */
function graph(roots, { dynamic = true, skip = [] } = {}) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || skip.includes(f)) continue;
    seen.add(f);
    stack.push(...relativeImports(f, { dynamic }));
  }
  return seen;
}

test("the import scan follows multi-line import lists (evidence.mjs imports evidence-journal.mjs)", () => {
  assert.match(fs.readFileSync(path.join(SKILL_DIR, "evidence.mjs"), "utf8"), /^import \{\n[^}]*\n\} from "\.\/evidence-journal\.mjs";/m);
  assert.ok(relativeImports("evidence.mjs").includes("evidence-journal.mjs"));
});

test("the import scan follows import(): the census's two checkers, scope's census fallback and state-owner's sweep", () => {
  const onlyDynamic = (file) => {
    const fixed = relativeImports(file, { dynamic: false });
    return relativeImports(file).filter((f) => !fixed.includes(f));
  };
  assert.deepEqual(onlyDynamic("census.mjs"), ["../docs-sync/tools/provenance.mjs", "../tests-sync/tools/tests-sync.mjs"]);
  assert.deepEqual(onlyDynamic("scope.mjs"), ["census.mjs"]);
  assert.deepEqual(onlyDynamic("state-owner.mjs"), ["sweep.mjs"]);
  assert.ok(graph(["census.mjs"]).has("../tests-sync/tools/tests-sync.mjs"));
});

test("the import() scan skips comments and methods named import, and refuses a specifier it cannot read", () => {
  for (const [src, found] of [
    ['const a = await import("./a.mjs");', ["./a.mjs"]],
    ["if (y) import(\n  './a.mjs'\n);", ["./a.mjs"]],
    ['await import /* lazy */ ("./a.mjs");', ["./a.mjs"]],
    ['await import // lazy\n("./a.mjs");', ["./a.mjs"]],
    ['const all = { ...import("./a.mjs") };', ["./a.mjs"]],
    ['/* lazy */ await import("./a.mjs");', ["./a.mjs"]],
    ['/**\n * lazy\n */ await import("./a.mjs");', ["./a.mjs"]],
    ['const n = 2\n  * (await import("./a.mjs")).n;', ["./a.mjs"]],
    ['// import("./a.mjs")', []],
    ['/**\n * @param {import("./a.mjs").A} a\n */', []],
    ['x.import("./a.mjs"); reimport("./a.mjs"); $import("./a.mjs");', []],
  ]) assert.deepEqual(dynamicSpecifiers(src, "x"), found, src);
  for (const computed of ["import(name)", "import(`./${name}.mjs`)", 'import("./" + name)', "import /* lazy */ (name)", "[...import(name)]"]) {
    assert.throws(() => dynamicSpecifiers(`await ${computed};`, "x"), /non-literal specifier/, computed);
  }
});

test("skill.ts loads exactly run-schema, dimensions, register, grade, report-name, state, read-cache, launch-record, evidence-schema and git", () => {
  assert.deepEqual(boardRoots().sort(), [
    "dimensions.mjs", "evidence-schema.mjs", "git.mjs", "grade.mjs", "launch-record.mjs", "read-cache.mjs", "register.mjs", "report-name.mjs",
    "run-schema.mjs", "state.mjs",
  ]);
});

test("the board's modules reach none of runjson, checkpoint, reads, record, ledger, census or provenance (a `../` edge counts)", () => {
  const reached = graph(boardRoots());
  for (const f of ["runjson.mjs", "checkpoint.mjs", "reads.mjs", "record.mjs", "ledger.mjs", "census.mjs", "../docs-sync/tools/provenance.mjs"]) {
    assert.ok(!reached.has(f), `${f} reached: ${[...reached].join(", ")}`);
  }
});

test("the scan reaches runjson's own imports from runjson.mjs (it is not blind)", () => {
  const reached = graph(["runjson.mjs"]);
  assert.ok(reached.has("checkpoint.mjs") && reached.has("record.mjs") && reached.has("run-schema.mjs"));
});

test("dimensions.mjs, evidence-schema.mjs, lines.mjs, read-cache.mjs, report-name.mjs and run-schema.mjs import nothing", () => {
  for (const f of ["dimensions.mjs", "evidence-schema.mjs", "lines.mjs", "read-cache.mjs", "report-name.mjs", "run-schema.mjs"]) {
    const src = fs.readFileSync(path.join(SKILL_DIR, f), "utf8");
    assert.doesNotMatch(src, /^\s*(?:import\b|export\b[^;]*?\bfrom\b)/m, f);
    assert.deepEqual(dynamicSpecifiers(src, f), [], f);
  }
});

test("the import scan follows a ../ specifier (the docs-sync md-links edge of census.mjs)", () => {
  assert.ok(relativeImports("census.mjs").includes("../docs-sync/tools/md-links.mjs"));
  assert.ok(graph(["census.mjs"]).has("../docs-sync/tools/md-links.mjs"));
});

test("state.mjs imports only grade, dimensions, run-schema and report-name", () => {
  assert.deepEqual(relativeImports("state.mjs").sort(), ["dimensions.mjs", "grade.mjs", "report-name.mjs", "run-schema.mjs"]);
});

test("docs-sync's md-links.mjs, which census and scope import, imports no skill module", () => {
  assert.deepEqual(relativeImports("../docs-sync/tools/md-links.mjs"), []);
});

test("docs-sync's provenance.mjs imports md-links.mjs and, from the audit, only atomic-write.mjs, git.mjs, path-inside.mjs and repo-file.mjs, which import no skill module", () => {
  assert.deepEqual(relativeImports("../docs-sync/tools/provenance.mjs").sort(), [
    "../docs-sync/tools/md-links.mjs", "atomic-write.mjs", "git.mjs", "path-inside.mjs", "repo-file.mjs",
  ]);
  for (const f of ["atomic-write.mjs", "git.mjs", "path-inside.mjs", "repo-file.mjs"]) assert.deepEqual(relativeImports(f), [], f);
});

test("skip-dirs.mjs, which the census and fe-metrics import, imports nothing", () => {
  assert.deepEqual(specifiers(fs.readFileSync(path.join(SKILL_DIR, "skip-dirs.mjs"), "utf8")), []);
  for (const f of ["census.mjs", "../fe-arch/tools/fe-metrics.mjs"]) assert.ok(relativeImports(f).includes("skip-dirs.mjs"), f);
});

test("source-paths.mjs imports only test-paths.mjs", () => {
  assert.deepEqual(relativeImports("source-paths.mjs"), ["test-paths.mjs"]);
});

test("merge-rules.mjs reaches only git, ledger, template-section, audits-write, atomic-write and report-name", () => {
  assert.deepEqual([...graph(["merge-rules.mjs"])].sort(), ["atomic-write.mjs", "audits-write.mjs", "git.mjs", "ledger.mjs", "merge-rules.mjs", "report-name.mjs", "template-section.mjs"]);
});

test("template-section.mjs, which the ledger and the dispatch share, imports nothing", () => {
  assert.deepEqual(specifiers(fs.readFileSync(path.join(SKILL_DIR, "template-section.mjs"), "utf8")), []);
  for (const f of ["ledger.mjs", "dispatch.mjs"]) assert.ok(relativeImports(f).includes("template-section.mjs"), f);
});

test("no module under skills/audit/ reaches itself through static imports", () => {
  const files = fs.readdirSync(SKILL_DIR).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 30, "found no audit modules");
  assert.deepEqual(files.filter((f) => graph(relativeImports(f, { dynamic: false }), { dynamic: false }).has(f)), []);
});

test("census-findings.mjs and reconcile.mjs do not reach the tests-sync checker", () => {
  for (const f of ["census-findings.mjs", "reconcile.mjs"]) assert.ok(!graph([f]).has("../tests-sync/tools/tests-sync.mjs"), f);
});

test("reconcile-land.mjs does not reach merge-ledger.mjs (no import cycle)", () => {
  assert.ok(!graph(["reconcile-land.mjs"]).has("merge-ledger.mjs"));
});

test("the modules that run no census reach it through no import, scope.mjs only by its fallback import(); reconcile-land.mjs does (the scan is not blind)", () => {
  for (const f of ["reconcile", "scope-plan", "plan-facts", "next-plan", "record", "runjson", "seed-ledger", "evidence"]) {
    assert.ok(!graph([`${f}.mjs`]).has("census.mjs"), `${f}.mjs reaches census.mjs`);
  }
  assert.ok(!graph(["scope.mjs"], { dynamic: false }).has("census.mjs"), "scope.mjs reaches census.mjs statically");
  assert.ok(graph(["reconcile-land.mjs"]).has("census.mjs"));
});

test("the /improve driver reaches merge-rules.mjs and none of the census, scope, record, reads, report or checker code", () => {
  // Its one import() of an audit module, evidence.mjs, is lazy and guarded (its own test below): not entered here, and no static import may reach it.
  const fixed = graph(["../improve/loop.mjs"], { dynamic: false });
  const reached = graph(["../improve/loop.mjs"], { skip: ["evidence.mjs"] });
  for (const f of [
    "census.mjs", "scope.mjs", "scope-plan.mjs", "runjson.mjs", "checkpoint.mjs", "reads.mjs", "record.mjs", "evidence.mjs", "reconcile-land.mjs", "merge-ledger.mjs", "render-report.mjs",
    "../docs-sync/tools/provenance.mjs", "../tests-sync/tools/tests-sync.mjs",
  ]) assert.ok(!reached.has(f) && !fixed.has(f), `${f} reached: ${[...reached, ...fixed].join(", ")}`);
  assert.ok(fixed.has("merge-rules.mjs"));
});

const IMPROVE_DIR = path.join(SKILL_DIR, "..", "improve");
const IMPROVE_AUDIT_IMPORTS = ["atomic-write", "grade", "dimensions", "run-schema", "report-name", "cli", "git", "identity", "register", "launch-record", "merge-rules", "process-group", "process-identity", "shell-quote", "state", "sweep"].map((n) => `../audit/${n}.mjs`);

test("nothing under skills/audit/ imports from skills/improve/ (the dependency runs one way)", () => {
  const files = fs.readdirSync(SKILL_DIR, { recursive: true }).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 10, "found no audit modules");
  for (const f of files) {
    const src = fs.readFileSync(path.join(SKILL_DIR, f), "utf8");
    // A test may import() a computed path; a skill module may not, and dynamicSpecifiers refuses one.
    const bad = [...specifiers(src), ...(f.split(path.sep)[0] === "test" ? [] : dynamicSpecifiers(src, f))].filter((s) => /\bimprove\b/.test(s));
    assert.deepEqual(bad, [], `${f} imports from skills/improve/`);
  }
});

test("skills/improve/*.mjs import only built-ins, siblings and the allowed ../audit/ modules", () => {
  const files = fs.readdirSync(IMPROVE_DIR).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 5, "found no improve modules");
  for (const f of files) {
    for (const s of specifiers(fs.readFileSync(path.join(IMPROVE_DIR, f), "utf8"))) {
      const ok = s.startsWith("node:") || /^\.\/[\w-]+\.mjs$/.test(s) || IMPROVE_AUDIT_IMPORTS.includes(s);
      assert.ok(ok, `${f} imports ${s}`);
    }
  }
});

test("the only other ../audit/ module skills/improve loads is evidence.mjs, by a guarded dynamic import that a missing file survives", () => {
  const dynamic = [];
  for (const f of fs.readdirSync(IMPROVE_DIR).filter((n) => n.endsWith(".mjs"))) {
    const src = fs.readFileSync(path.join(IMPROVE_DIR, f), "utf8");
    for (const s of dynamicSpecifiers(src, f)) dynamic.push([f, s]);
  }
  assert.deepEqual(dynamic, [["loop-context.mjs", "../audit/evidence.mjs"]]);
});

test("census.mjs no longer exports DIMENSIONS, GREP_DIMENSIONS or countLines", async () => {
  const keys = Object.keys(await import("../census.mjs"));
  for (const name of ["DIMENSIONS", "GREP_DIMENSIONS", "countLines"]) assert.ok(!keys.includes(name), name);
});

test("census.mjs exports none of the path and import predicates of source-paths.mjs", async () => {
  const keys = Object.keys(await import("../census.mjs"));
  for (const name of ["isSourceFile", "isDocPath", "isDocFile", "testStem", "sourceStem", "extractRelativeSpecifiers", "resolveRelativeImport"]) {
    assert.ok(!keys.includes(name), name);
  }
});

test("countLines: empty, one line, trailing newline, CRLF", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\r\nb"), 2);
});
