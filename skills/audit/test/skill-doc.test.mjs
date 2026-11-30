// Text guards on SKILL.md: the prose is the orchestrator's program, so a CLI it stops naming is a step the next run silently skips.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const doc = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");

/** The body of the level-2 section whose heading starts with `## <prefix>`, up to the next level-2 heading. */
function section(prefix) {
  const lines = doc.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${prefix}`));
  assert.ok(start >= 0, `SKILL.md has no "## ${prefix}" section`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

test("SKILL.md names every script and $STATE file the incremental run depends on", () => {
  for (const name of [
    "scope.mjs", "record.mjs", "reconcile.mjs", "grade.mjs", "runjson.mjs", "render-report.mjs", "merge-ledger.mjs", "seed-ledger.mjs", "register.mjs",
    "agents.json", "findings.json",
  ]) {
    assert.ok(doc.includes(name), `SKILL.md does not mention ${name}`);
  }
  assert.match(doc, /checkpoint\.mjs[^\n]*--spans/, "checkpoint.mjs is never called with --spans");
});

test("Invocation parses a bare `full` token", () => {
  assert.match(section("Invocation"), /`full`/);
});

test("§6 lists a ## Coverage section and §7 checks it", () => {
  assert.match(section("6."), /## Coverage/);
  assert.match(section("7."), /Coverage/);
});

test("§5 no longer scores Minors on the severity ladder", () => {
  assert.doesNotMatch(section("5."), /1·Minor/);
});

test("the report strings the renderer emits are documented", () => {
  assert.ok(doc.includes("not re-checked — file unchanged"));
  assert.ok(doc.includes("changed, not read"));
});

test("references/dimensions.md is byte-identical to the Task 1 import", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"))).digest("hex");
  assert.equal(sha, "f1137301519c7d68c2bd0898ac06eaa569c605c7bc9e14f9a2f60de2fbe79455");
});

test("§2 skips an unnamed deep dimension whose census scope is empty, so nothing grades it from zero findings", () => {
  const recon = section("2.");
  assert.match(recon, /no files in census scope/);
  assert.match(recon, /`architecture`, `bugs` and `security` included/);
});

/** `section(prefix)` with whitespace runs collapsed to one space, since the prose wraps at 160 columns. */
const flat = (prefix) => section(prefix).replace(/\s+/g, " ");

test("§6 registers the repo after the ledger", () => {
  const s = flat("6. Write the report");
  const register = 'node "$CLAUDE_SKILL_DIR/register.mjs" --repo <repo> --scope <scope>';
  const ledger = s.lastIndexOf('record.mjs" <repo> --state "$STATE"');
  assert.ok(ledger >= 0, "§6 lost the ledger command");
  assert.ok(s.includes(register), "§6 does not run register.mjs");
  assert.ok(s.indexOf(register) > ledger, "register.mjs is not after the ledger command");
});

test("§0's finished-run resume runs ledger and registration", () => {
  assert.ok(flat("0. Run state").includes("step 6's fifth and sixth"));
});

test("§6 names the registry as the one write outside the repo", () => {
  assert.ok(flat("6. Write the report").includes("plus the board's registry entry in `~/.audit-manager/`"));
});
