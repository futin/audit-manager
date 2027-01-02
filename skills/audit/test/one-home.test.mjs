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
  {
    // The names say "build output" only beside a manifest, so a list that skips them anywhere drops hand-written source.
    what: "a list of build-output folder names",
    pattern: /["'`]dist["'`]/,
    home: "audit/skip-dirs.mjs",
    allowed: { "fe-arch/tools/fe-metrics.mjs": "its own names: `out` too, and neither `vendor` nor `target`; the check itself comes from the home" },
  },
  {
    // Step 4 writes the file even with no findings, so an absent one means the step did not finish. A second reader brings back its own default.
    what: "the findings.json file name",
    pattern: /["'`]findings\.json["'`]/,
    home: "audit/grade.mjs",
    allowed: {
      "audit/settle.mjs": "writes the file",
      "audit/census-findings.mjs": "rewrites it, and fails on a missing one",
    },
  },
  { what: 'the "quick tier" reason', pattern: /["'`]quick tier["'`]/, home: "audit/dimensions.mjs", allowed: {} },
  {
    what: "a regex for a code fence",
    pattern: /[`~]\{3,\}|\^(?:\\s\*| \{0,3\})\(?(?:```|~~~)/,
    home: "docs-sync/tools/md-links.mjs",
    allowed: {
      "recurring/tools/history.mjs": "reads GitHub issue bodies and takes a fence at any indentation, so it misses no nested one",
      "audit/legacy-parse.mjs": "reads this repo's own old report format, not arbitrary Markdown",
    },
  },
  {
    what: "a regex for a # heading",
    pattern: /\/\^(?:\\s\*| \{0,3\})?\(?#(?:[#{+ ]|\\s|\[)/,
    home: "docs-sync/tools/md-links.mjs",
    allowed: {
      "audit/legacy-parse.mjs": "reads this repo's own old report format, not arbitrary Markdown",
    },
  },
  {
    // Two readers of dimensions.md once cut it each in its own way, and only one of them knew CRLF.
    what: "a cut of a document at its ## lines",
    pattern: /\.startsWith\(\s*["'`]## ["'`]\s*\)/,
    home: "audit/template-section.mjs",
    allowed: { "recurring/tools/history.mjs": "reads GitHub issue bodies, not this plugin's own template" },
  },
  {
    // The short form takes a name such as `..cov.json` for a path outside. A test for "../" on a specifier or a normalised link asks something else.
    what: "a test whether a relative path leaves its root",
    pattern: /\.startsWith\(\s*(?:["'`]\.\.["'`]|`\.\.\$\{)|\[0\]\s*[!=]==?\s*["'`]\.\.["'`]/,
    home: "audit/path-inside.mjs",
    allowed: {},
  },
  {
    // Nine copies once disagreed about an unknown name: two put it first, the others last.
    what: "the order of dimensions",
    pattern: /\bDIMENSIONS\.indexOf\(|\bDIMENSIONS\.filter\([^\n]*\.concat\(/,
    home: "audit/dimensions.mjs",
    allowed: {},
  },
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

test("a shell word is quoted only in audit/shell-quote.mjs", () => {
  // The escape for a quote inside a single-quoted word, as JavaScript writes it in a double-quoted (or template) string and in a single-quoted one.
  const escape = /'\\\\''|\\'\\\\\\'\\'/;
  const home = "audit/shell-quote.mjs";
  const allowed = { "tests-sync/test/fix.test.mjs": "asserts the exact output" };
  const all = fs.readdirSync(SKILLS, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => f.endsWith(".mjs") && !f.includes("node_modules/"));
  const read = (f) => fs.readFileSync(path.join(SKILLS, f), "utf8");
  assert.match(read(home), escape, `${home} no longer matches: the scan would pass by looking at nothing`);
  for (const f of Object.keys(allowed)) assert.match(read(f), escape, `${f} no longer needs its exception`);
  assert.deepEqual(all.filter((f) => f !== home && !(f in allowed) && escape.test(read(f))), [], `the escape belongs in ${home}: import shellQuote or shellWord`);

  // A printed or stored command: its path goes in through shellWord, which adds the quotes itself, so none stand around it.
  const unquoted = /(?:\bnode |--(?:state|loop|repo|destination) )(?:"\$\{|\$\{(?!shellWord\())/;
  for (const bad of ["run: node ${SELF} x", 'node "${SELF}" x', "--state ${JSON.stringify(dir)}", '--loop "${shellWord(dir)}"']) assert.match(bad, unquoted);
  assert.doesNotMatch("node ${shellWord(SELF)} abandon --loop ${shellWord(dir)}", unquoted);
  assert.deepEqual(files.filter((f) => unquoted.test(text.get(f))), [], "a path in a printed command goes through shellWord");
});

// A pattern that looks for the spaces at the end of a text tries again from every space of a run that ends elsewhere, so its work grows with the square of
// the run. trimEnd(), or a loop from the end, does not. This has no home to import, so it is a ban.
test("no script trims the end of a text with a pattern that rescans a run of spaces", () => {
  const rescans = /[+*]\?\)\\s\*\$|\.replace\(\s*\/[^\n]*(?:\\s|\[[^\]\n]*\\s[^\]\n]*\])\+\$/;
  for (const bad of ["/^a:\\s*(.+?)\\s*$/", "/^##\\s+(.*?)\\s*$/", 's.replace(/\\s+$/, "")', 's.replace(/[\\s·]+$/, "")', 's.replace(/^[\\s:]+|[\\s;-]+$/g, "")']) {
    assert.match(bad, rescans);
  }
  for (const good of ["s.trimEnd()", "/^\\s*$/", "/^- (\\S+)\\s*$/", 's.replace(/^\\s+/, "")', 's.replace(/\\s+/g, " ")']) assert.doesNotMatch(good, rescans);
  const allowed = { "recurring/tools/history.mjs": "a comment that names the shape to warn about it" };
  for (const f of Object.keys(allowed)) assert.match(text.get(f), rescans, `${f} no longer needs its exception`);
  assert.deepEqual(files.filter((f) => !(f in allowed) && rescans.test(text.get(f))), [], "use trimEnd(), or a loop from the end");
});

// A git that waits for an answer nobody gives (a hook, a lock, a prompt) blocks a synchronous caller with no end, signal handlers included. What a call says
// is read to its closing bracket, strings left out of the count, so the `timeout` of another call near it does not pass for its own.
test("no script starts git synchronously without a timeout in the same call", () => {
  const unlimited = (source) => {
    const calls = [];
    for (const m of source.matchAll(/\b(?:spawnSync|execFileSync)\(\s*(["'`])git\1/g)) {
      const rest = source.slice(m.index).replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (s) => "_".repeat(s.length));
      let depth = 0;
      let end = rest.indexOf("(");
      do {
        if (rest[end] === "(") depth++;
        else if (rest[end] === ")") depth--;
        end++;
      } while (depth > 0 && end < rest.length);
      if (!/\btimeout\b/.test(rest.slice(0, end))) calls.push(source.slice(m.index, m.index + end));
    }
    return calls;
  };
  const near = 'spawnSync("git", ["log", "timeout"], opts); f({ timeout })';
  for (const bad of ['spawnSync("git", args)', "execFileSync('git', ['-C', dir], { encoding: 'utf8' })", near]) {
    assert.equal(unlimited(bad).length, 1, bad);
  }
  for (const good of ['spawnSync("git", args, { timeout: 5 })', 'execFileSync("git", ["log", ")"], { env: f(), timeout })', "spawnSync(cmd, args)"]) {
    assert.deepEqual(unlimited(good), [], good);
  }
  assert.deepEqual(files.filter((f) => unlimited(text.get(f)).length > 0), [], "pass a timeout in the call that starts git");
});

// pct() is floored, so a percentage held against a fractional threshold calls a file that meets it `below`.
test("no script compares a percentage with a coverage threshold: the rule is need() in tests-sync/tools/tests-sync.mjs", () => {
  const compares = /[<>]=?\s*(?:[\w$]+\??\.)*threshold\??\.(?:lines|branches)\b|\bthreshold\??\.(?:lines|branches)\s*[<>]/;
  for (const bad of ["lp < threshold.lines", "bp < plan.threshold.branches", "lp >= threshold.lines", "threshold.lines > lp"]) assert.match(bad, compares);
  assert.doesNotMatch("need(...entry.lines, threshold.lines) > 0", compares);
  assert.match(text.get("tests-sync/tools/tests-sync.mjs"), /export function need\(/, "need() has left its home");
  assert.deepEqual(files.filter((f) => compares.test(text.get(f))), [], "ask need() how much is missing instead");
});
