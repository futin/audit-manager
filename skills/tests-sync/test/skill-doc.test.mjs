import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skillDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");

test("SKILL.md has a section for the fix pass, each mode and the dry run", () => {
  for (const heading of ["Fix pass", "By hand", "Unattended", "Dry run"]) {
    assert.match(doc, new RegExp(`^#{2,3} .*${heading}`, "m"), heading);
  }
});

test("SKILL.md names each fix-pass subcommand", () => {
  for (const sub of ["worklist", "run-tests", "gain", "guard"]) assert.ok(doc.includes(sub), sub);
});

test("SKILL.md names the four guides and each exists", () => {
  for (const guide of ["unit.md", "server.md", "server-http.md", "react.md"]) {
    assert.ok(doc.includes(`references/${guide}`), guide);
    assert.ok(fs.existsSync(path.join(skillDir, "references", guide)), `${guide} on disk`);
  }
});

test("a product bug is an it.skip with a body; it.todo is only mentioned as never used", () => {
  assert.ok(doc.includes("it.skip"));
  const mentions = doc.split("\n").filter((l) => l.includes("it.todo"));
  assert.ok(mentions.length > 0 && mentions.every((l) => /never/i.test(l)), "every it.todo mention says never");
});

test("the 'nothing writes tests yet' line is gone and no doc path is cited", () => {
  assert.ok(!doc.includes("nothing in this skill writes tests yet"));
  assert.ok(!doc.includes("docs/superpowers"));
});

test("SKILL.md says the default worklist takes a tests-stamp finding's cited files", () => {
  assert.match(doc, /`tests-stamp`[^.]*cited/);
});
