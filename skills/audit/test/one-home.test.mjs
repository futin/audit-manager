// Rules that used to be copied from script to script and drifted. Each has one home; this fails when a copy comes back, naming the file. The pattern is banned
// everywhere but its home and the listed exceptions, so a file added later is covered from the start.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const RULES = [
  { what: 'the ".audit-manager" folder name', pattern: /["'`]\.audit-manager["'`]/, home: "audit/am-home.mjs", allowed: {} },
  {
    what: "a read of AM_HOME from an environment object",
    pattern: /\benv(?:\?)?\.AM_HOME\b|\benv(?:\?\.)?\[\s*["'`]AM_HOME["'`]\s*\]|\{[^{}]*\bAM_HOME\b[^{}]*\}\s*=\s*(?:process\.)?env\b/,
    home: "audit/am-home.mjs",
    allowed: { "audit/register.mjs": "asks whether it is set, to refuse a throwaway folder; the path still comes from amHome" },
  },
  {
    what: "a rename that puts a file in place",
    pattern: /\brenameSync\s*\(/,
    home: "audit/atomic-write.mjs",
    allowed: { "audit/evidence-package.mjs": "publishes a whole staged directory, not a file" },
  },
  {
    // A plain write empties its target first, so a full disk or a kill leaves half a file where a whole one stood.
    what: "a writeFileSync",
    pattern: /\bwriteFileSync\s*\(/,
    home: "audit/atomic-write.mjs",
    allowed: {
      "audit/verify-preview.mjs": "writes into its own throwaway temp folder",
      "audit/evidence-package.mjs": "creates a file exclusively, inside a staged folder that a rename publishes",
      "improve/loop-state.mjs": "hard-links its temp file, because it must never replace a loop",
      "improve/loop-steps.mjs": "saves a CI log that can be fetched from GitHub again",
      "recurring/tools/history.mjs": "rebuilds its digest whole and reports a failed write itself",
    },
  },
  { what: "a list of the plan's buckets", pattern: /["'`]changed["'`],\s*["'`]dependents["'`],\s*["'`]unread["'`]/, home: "audit/budget.mjs", allowed: {} },
  {
    // A start date moves with the system clock, so two of them never decide alone. A test for the field being there (`undefined`, `typeof`) is let through.
    what: "a comparison of process start times",
    pattern: /(?<!\btypeof\s+[\w$.?]*)\b(?:lstart|startId|pidStart|pidStartId)\b\s*[!=]={1,2}(?!=|\s*undefined\b)|(?<!\bundefined\s*)[!=]={1,2}\s*(?:[\w$]+(?:\([^()]*\))?\??\.)*(?:lstart|startId|pidStart|pidStartId)\b/,
    home: "audit/process-identity.mjs",
    allowed: {},
  },
  { what: "a test for a relative import specifier", pattern: /\.startsWith\(\s*["'`]\.\/["'`]\s*\)/, home: "audit/source-paths.mjs", allowed: {} },
  {
    what: "the name of a directory's index file, built from an extension",
    pattern: /["'`]index["'`]\s*\+|`index\$\{/,
    home: "audit/source-paths.mjs",
    allowed: {},
  },
  { what: 'the "quick tier" reason', pattern: /["'`]quick tier["'`]/, home: "audit/dimensions.mjs", allowed: {} },
];

const files = fs.readdirSync(SKILLS, { recursive: true })
  .map((f) => f.split(path.sep).join("/"))
  .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && !f.split("/").some((part) => part === "test" || part === "node_modules"));
const text = new Map(files.map((f) => [f, fs.readFileSync(path.join(SKILLS, f), "utf8")]));

test("the scan sees the skills' scripts", () => {
  assert.ok(files.length > 60, `scanned only ${files.length} files`);
});

for (const { what, pattern, home, allowed } of RULES) {
  test(`${what} is written only in ${home}`, () => {
    assert.match(text.get(home), pattern, `${home} no longer matches its own pattern: the scan would pass by looking at nothing`);
    for (const file of Object.keys(allowed)) assert.match(text.get(file), pattern, `${file} no longer needs its exception`);
    const copies = files.filter((f) => f !== home && !(f in allowed) && pattern.test(text.get(f)));
    assert.deepEqual(copies, [], `${what} belongs in ${home}; also in ${copies.join(", ")}`);
  });
}
