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

test("§5 states the score formula, the six bands, the overall cap and never grading by hand; SKILL.md has no E or bump", () => {
  const s = flat("5.");
  assert.ok(s.includes("1000 / (10 + penalty)"), "§5 lost the score formula");
  assert.match(s, /10·Critical \+ 3·Important \+ Minors per 10 KLOC/);
  for (const band of ["90–100", "75–89", "60–74", "45–59", "30–44", "0–29"]) assert.ok(s.includes(band), `§5 lost the band ${band}`);
  assert.match(s, /min\( round\(mean of the scores of the dimensions that ran\), lowest of those scores \+ 15 \)/);
  assert.match(s, /[Nn]ever grade by hand/);
  assert.ok(s.includes("grade.mjs"));
  assert.ok(!doc.includes("there is no E"));
  assert.doesNotMatch(doc, /bump/i);
  assert.doesNotMatch(doc, /DENSITY_THRESHOLDS|severity ladder|1·Minor/);
});

test("the report strings the renderer emits are documented", () => {
  assert.ok(doc.includes("not re-checked — file unchanged"));
  assert.ok(doc.includes("changed, not read"));
});

test("references/dimensions.md matches its pinned hash — it changes only with a spec", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(SKILL_DIR, "references", "dimensions.md"))).digest("hex");
  assert.equal(sha, "5a2a8c5a59f2e8db097a35fba3a8fc7300d6e6c90787690c4381245ce949c40d");
});

test("§4's parse rule skips an escaped pipe and a pipe in a code span; §3b's splice escapes the claim's pipes", () => {
  const parse = flat("4.");
  assert.ok(parse.includes("not written `\\|`"), "§4 does not name the \\| escape");
  assert.ok(parse.includes("not inside a matched pair of backticks"), "§4 does not name the backtick code-span exception");
  assert.ok(parse.includes("turn every `\\|` in the claim and the evidence back into `|`"), "§4 does not unescape \\|");
  assert.ok(flat("3.").includes("write each `|` in the stored claim as `\\|`"), "§3b's splice does not escape the claim's pipes");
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

test("skills/docs-sync ships and names no path under ~/.claude/skills", () => {
  const docsSync = path.join(SKILL_DIR, "..", "docs-sync");
  assert.ok(fs.existsSync(path.join(docsSync, "SKILL.md")), "skills/docs-sync/SKILL.md is missing");
  assert.ok(fs.existsSync(path.join(docsSync, "tools", "provenance.mjs")), "skills/docs-sync/tools/provenance.mjs is missing");
  const stale = fs
    .readdirSync(docsSync, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => fs.readFileSync(f, "utf8").includes(".claude/skills/docs-sync"));
  assert.deepEqual(stale, [], "a shipped file still names the skill by its old user-level path");
});
