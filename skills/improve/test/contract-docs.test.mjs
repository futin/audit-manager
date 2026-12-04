// improve-json.md's *checked* marks must be exactly the fields validateLoop / validateRound reject on, and its JSON examples must parse and validate.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateLoop } from "../loop-state.mjs";
import { validateRound } from "../round.mjs";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const doc = fs.readFileSync(path.join(REPO, "docs", "subsystems", "improve-json.md"), "utf8");

/** `## <name>` section body of the doc, as lines. */
function section(name) {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l === `## ${name}`);
  assert.ok(start >= 0, `improve-json.md has no "## ${name}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** Field names of the table rows marked *checked*. */
const checkedIn = (lines) =>
  lines.filter((l) => /\*checked/i.test(l)).map((l) => l.match(/^\| `([^`]+)`/)[1]).sort();

/** The section's ```json example, parsed. */
function example(lines) {
  const text = lines.join("\n").match(/```json\n([\s\S]*?)\n```/);
  assert.ok(text, "section has no json example");
  return JSON.parse(text[1]);
}

test("the doc marks exactly the fields validateLoop checks", () => {
  assert.deepEqual(checkedIn(section("loop.json")), ["dimension", "loopId", "rounds", "schema", "status", "target.score"]);
});

test("the doc marks exactly the fields validateRound checks", () => {
  assert.deepEqual(checkedIn(section("round.json")), [
    "checks", "checks.result", "choices", "findings", "findings[].id", "findings[].outcome", "findings[].severity", "prs", "reused", "round", "run", "schema", "stop",
  ]);
});

test("the doc's examples are valid", () => {
  assert.deepEqual(validateLoop(example(section("loop.json"))), []);
  assert.deepEqual(validateRound(example(section("round.json"))), []);
});
