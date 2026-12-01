// The board loads runjson, grade, register and dimensions; none of their static import graphs may reach census.mjs, so the server never loads the
// census to read the dimension list. dimensions.mjs and lines.mjs are leaves.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { countLines } from "../lines.mjs";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Relative `./x.mjs` specifiers of every static `import … from` / `export … from` in `file`, multi-line import lists included. */
function relativeImports(file) {
  const src = fs.readFileSync(path.join(SKILL_DIR, file), "utf8");
  return [...src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.\/[^"']+)["']|^\s*import\s*["'](\.\/[^"']+)["']/gm)].map((m) => (m[1] ?? m[2]).slice(2));
}

/** Every skill module reachable from `roots` through relative static imports. */
function graph(roots) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...relativeImports(f));
  }
  return seen;
}

test("the import scan follows multi-line import lists (scope.mjs reaches census.mjs)", () => {
  assert.ok(graph(["scope.mjs"]).has("census.mjs"));
});

test("the board's modules never reach census.mjs", () => {
  const reached = graph(["runjson.mjs", "grade.mjs", "register.mjs", "dimensions.mjs"]);
  assert.ok(reached.has("checkpoint.mjs") && reached.has("record.mjs"), "scan found runjson's own imports");
  assert.ok(!reached.has("census.mjs"), [...reached].join(", "));
});

test("dimensions.mjs and lines.mjs import nothing", () => {
  for (const f of ["dimensions.mjs", "lines.mjs"]) assert.doesNotMatch(fs.readFileSync(path.join(SKILL_DIR, f), "utf8"), /^\s*import\b/m, f);
});

test("census.mjs no longer exports DIMENSIONS, GREP_DIMENSIONS or countLines", async () => {
  const keys = Object.keys(await import("../census.mjs"));
  for (const name of ["DIMENSIONS", "GREP_DIMENSIONS", "countLines"]) assert.ok(!keys.includes(name), name);
});

test("countLines: empty, one line, trailing newline, CRLF", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\r\nb"), 2);
});
