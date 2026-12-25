// A runner with a short limit exists to prove that a hung call is killed. Kept under a name it gets reused for a child that must finish, and that child
// loses to the limit on a slow machine (#353). So a short limit is written on the one call that must hang: `makeRunner(<ms>)(cmd, args)`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHORT_MS = 5000;

/** `<line>: <code>` of every runner in `text` made with a literal limit under SHORT_MS and not called on the spot. A limit held in a constant is not seen. */
function keptShortRunners(text) {
  return [...text.matchAll(/\bmake(?:Async)?Runner\(\s*([\d_]+)\s*(?:,[^()]*)?\)(?!\s*\()/g)]
    .filter((m) => Number(m[1].replaceAll("_", "")) < SHORT_MS)
    .map((m) => `${text.slice(0, m.index).split("\n").length}: ${m[0]}`);
}

// The limits below are interpolated, so the scan of this file does not see them.
test("keptShortRunners: a short limit kept for later is reported with its line, one called on the spot or a long one is not", () => {
  assert.deepEqual(keptShortRunners(`\nconst run = makeRunner(${200});`), [`2: makeRunner(${200})`]);
  assert.deepEqual(keptShortRunners(`const run = makeAsyncRunner(${"1_500"}, { graceMs: 100 });`), [`1: makeAsyncRunner(${"1_500"}, { graceMs: 100 })`]);
  assert.deepEqual(keptShortRunners(`const r = makeRunner(${200})("sleep", ["9"]);`), []);
  assert.deepEqual(keptShortRunners(`const r = await makeAsyncRunner(${150}, { graceMs: 100 })("sleep", ["9"]);`), []);
  assert.deepEqual(keptShortRunners(`const run = makeRunner(${"5_000"});`), []);
});

test("no skill test keeps a runner with a limit under 5 s", () => {
  const files = fs.readdirSync(SKILLS, { recursive: true }).filter((f) => f.endsWith(".test.mjs"));
  assert.ok(files.includes(path.join("improve", "test", "loop.test.mjs")), "the scan reaches the skill tests");
  const kept = files.flatMap((f) => keptShortRunners(fs.readFileSync(path.join(SKILLS, f), "utf8")).map((hit) => `skills/${f}:${hit}`));
  assert.deepEqual(kept, [], "write the short limit on the call that must hang, and give the calls that must finish a 60 s runner");
});
