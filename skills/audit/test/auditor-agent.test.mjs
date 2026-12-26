// The auditor plugin agent (agents/auditor.md): frontmatter keys, the reading numbers it pins, and no output contract of its own.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const text = fs.readFileSync(path.join(root, "agents", "auditor.md"), "utf8");
const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
const front = m ? Object.fromEntries(m[1].split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()])) : {};
const body = m ? m[2] : "";

test("the agent file starts with a frontmatter block holding exactly the four keys", () => {
  assert.ok(m, "no frontmatter block");
  assert.deepEqual(Object.keys(front), ["name", "description", "tools", "omitClaudeMd"]);
});

test("frontmatter values", () => {
  assert.equal(front.name, "auditor");
  assert.equal(front.tools, "Read, Grep, Glob, Bash");
  assert.equal(front.omitClaudeMd, "true");
  assert.ok(front.description.length > 0);
});

test("the body pins the reading numbers and the tags in order", () => {
  for (const s of ["3 to 6", "1,000 lines", "2,000 lines", "30 messages", "4,000 lines", "wc -l", "allow_large"]) {
    assert.ok(body.includes(s), `body lacks ${s}`);
  }
  assert.ok(!body.includes("6,000"), "the old 6,000-line budget is still stated");
  const at = ["[changed]", "[dependents]", "[backfill]", "[sample]"].map((t) => body.indexOf(t));
  assert.ok(at.every((i) => i >= 0), "a tag is missing");
  assert.ok(at[0] < at[1] && at[1] < at[2] && at[2] < at[3], "tags out of order");
});

test("the body pins what the budget counts, the out-of-repo reads and quoting", () => {
  for (const s of [
    "about 4,000 lines of file content, whichever tool printed it",
    "Lines printed through Bash (`sed -n`, `cat`, `head`, `grep -n ''`) count like `Read` lines",
    "the matching lines of a real search do not",
    "print only the lines around it that settle a finding",
    "The only paths outside it you may read are the dispatch file and a file the harness names",
    "Quote every glob and `--include` pattern",
  ]) {
    assert.ok(body.replace(/\s*\n\s*/g, " ").includes(s), `body lacks ${s}`);
  }
});

test("a pair file may name two dispatch files, and its budget and reply shape win over theirs", () => {
  const flat = body.replace(/\s*\n\s*/g, " ");
  assert.match(flat, /pair file \(`pair-….md`\) names two dispatch files/);
  assert.match(flat, /read both in full too, although both are outside the repo/);
  assert.match(flat, /budget and reply shape win over theirs/);
});

test("the body states no output contract", () => {
  assert.ok(!/^(Critical|Important|Minor) \|/m.test(body));
  assert.ok(!body.includes("<file>:<line>"));
});

test("no body line is longer than 160 characters", () => {
  for (const l of body.split("\n")) assert.ok(l.length <= 160, `too long: ${l}`);
});
