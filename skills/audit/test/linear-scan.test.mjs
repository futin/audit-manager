// The guard for every scanner that reads text from a checkout or from GitHub: its work must grow with the length of the text, not with its square. The
// scanners live in three skills, so the guard is this one table. A new scanner of untrusted text gets a row here.
//
// Each row runs in a child process, because a scanner that rescans blocks the event loop and only killing the process can end it. The inputs are large
// enough that a quadratic scan runs for minutes, while a linear one needs a second or two, so the limit does not depend on the machine's speed. Every row
// also checks the result: a scanner that gives up early is fast, and wrong.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliEnv, makeTmpRepo } from "./helpers.mjs";

const SKILLS = new URL("../../", import.meta.url);
const CENSUS = fileURLToPath(new URL("audit/census.mjs", SKILLS));
const TIMEOUT_MS = 20_000;

function runChild(args) {
  const r = spawnSync(process.execPath, args, {
    encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: cliEnv(),
  });
  assert.equal(r.signal, null, `still running after ${TIMEOUT_MS / 1000} s`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

/** A temp repo that holds `files` (path → content) on top of the shared fixture. */
function repoWith(files) {
  return makeTmpRepo({
    mutate: (dir) => {
      for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
    },
  }).dir;
}

const MD_LINKS = "docs-sync/tools/md-links.mjs";
const PROVENANCE = "docs-sync/tools/provenance.mjs";
const HISTORY = "recurring/tools/history.mjs";
const LEGACY = "audit/legacy-parse.mjs";

const filesOfIssue = (body) => `
  const issue = { number: 1, title: "t", body: ${body}, state: "OPEN", stateReason: null, createdAt: "2026-12-01T10:00:00Z", closedAt: null };
  return m.buildEntries([issue], []).entries.map((e) => e.files);`;

// `body` is the body of a function of the module `m` and the temp repo `repo`. It builds its own input, which would be too long for an argument.
for (const { name, module, body, files = {}, expected } of [
  { name: "linkTargets: `<` targets that never close", module: MD_LINKS, body: 'return m.linkTargets("[a](<".repeat(200_000)).length;', expected: 0 },
  { name: "linkTargets: `(` titles that never close", module: MD_LINKS, body: 'return m.linkTargets("[a](x (".repeat(143_000)).length;', expected: 0 },
  {
    name: "linkTargets: backtick runs that are each of another length",
    module: MD_LINKS,
    body: `
      const runs = [];
      for (let n = 1, size = 0; size < 16 * 1024 * 1024; size += n + 1, n++) runs.push("\`".repeat(n), "a");
      return m.linkTargets("a" + runs.join("") + "[b](b.md)");`,
    expected: ["b.md"],
  },
  {
    name: "linkTargets: a fence line with a lone carriage return",
    module: MD_LINKS,
    body: 'return m.linkTargets("`".repeat(500_000) + "a".repeat(500_000) + "\\rb [b](b.md)");',
    expected: ["b.md"],
  },
  {
    name: "parseLinks: link reference definitions, each used",
    module: MD_LINKS,
    body: `
      const n = 100_000;
      const each = (make) => Array.from({ length: n }, (_, i) => make(i)).join("");
      const links = m.parseLinks(each((i) => "[r" + i + "]: x" + i + ".md\\n") + "\\n" + each((i) => "[a][r" + i + "]"));
      return [links.length, links.at(-1)];`,
    expected: [100_000, { line: 100_000, raw: "x99999.md", path: "x99999.md", anchor: null }],
  },
  {
    name: "parseLinks: tags that never close",
    module: MD_LINKS,
    body: 'return m.parseLinks("<a href=".repeat(131_072) + "\\n\\n[b](b.md)").length;',
    expected: 1,
  },
  {
    name: "parseLinks: comments that never close, as a block and in text",
    module: MD_LINKS,
    body: 'return ["", "a "].map((start) => m.parseLinks(start + "<!--".repeat(262_144) + "\\n\\n[b](b.md)").length);',
    expected: [0, 1],
  },
  {
    name: "parseLinks: links inside brackets that never close",
    module: MD_LINKS,
    body: 'return m.parseLinks("[".repeat(300_000) + "[a](b)".repeat(300_000)).length;',
    expected: 300_000,
  },
  {
    name: "parseLinks: titles that never close",
    module: MD_LINKS,
    body: `return ['"', "'", "("].map((quote) => m.parseLinks(("[a](x " + quote + "\\\\" + quote + "\\n").repeat(100_000)).length);`,
    expected: [0, 0, 0],
  },
  {
    name: "parseStamp: a source with a long run of spaces",
    module: PROVENANCE,
    body: 'return m.parseStamp("<!-- docs-sync:\\n  sources:\\n    - a" + " ".repeat(1_000_000) + "b\\n-->\\n").sources.map((source) => source.length);',
    expected: [1_000_002],
  },
  {
    name: "headingsOf: a heading of opening brackets",
    module: PROVENANCE,
    body: 'return m.headingsOf("# " + "[".repeat(1_000_000));',
    expected: [""],
  },
  {
    name: "headingsOf: a heading of links that never close",
    module: PROVENANCE,
    body: 'return m.headingsOf("# " + "[a](".repeat(250_000)).map((slug) => slug.length);',
    expected: [250_000],
  },
  {
    name: "headingsOf: emphasis openers whose closers match none of them",
    module: PROVENANCE,
    body: 'return m.headingsOf("# " + "*a ".repeat(170_000) + "a_ ".repeat(170_000)).map((slug) => slug.length);',
    expected: [849_999],
  },
  {
    name: "headingsOf: links inside brackets that never close",
    module: PROVENANCE,
    body: 'return m.headingsOf("# " + "[".repeat(300_000) + "[a](b)".repeat(300_000)).map((slug) => slug.length);',
    expected: [300_000],
  },
  {
    name: "anchorsOf: tags that never close before a far `>`",
    module: PROVENANCE,
    body: `return m.anchorsOf('<a b="'.repeat(400_000) + "<!--".repeat(400_000) + " >").size;`,
    expected: 0,
  },
  {
    name: "blockLines: a line of list markers, then blank lines",
    module: MD_LINKS,
    body: 'return m.blockLines("- ".repeat(500_000) + "a" + "\\n".repeat(1_000_000)).length;',
    expected: 1_000_001,
  },
  {
    name: "headingsOf: link reference definitions, each used",
    module: PROVENANCE,
    body: `
      const n = 60_000;
      const each = (make) => Array.from({ length: n }, (_, i) => make(i)).join("");
      return m.headingsOf(each((i) => "[r" + i + "]: x\\n") + "\\n# " + each((i) => "[a][r" + i + "]")).map((slug) => slug.length);`,
    expected: [60_000],
  },
  {
    name: "headingsOf: many identical headings",
    module: PROVENANCE,
    body: 'return m.headingsOf("# a\\n".repeat(250_000)).at(-1);',
    expected: "a-249999",
  },
  {
    name: "checkLinks: many links into a doc of many headings",
    module: PROVENANCE,
    body: `
      const headings = Array.from({ length: 440_000 }, (_, i) => "# h" + i + "\\n");
      return m.checkLinks(repo, "a.md", "[a](#zz)\\n".repeat(440_000) + headings.join("")).length;`,
    expected: 440_000,
  },
  {
    name: "checkLinks: many links to one large doc",
    module: PROVENANCE,
    files: { "big.md": Array.from({ length: 10_000 }, (_, i) => `# h${i}\n`).join("") },
    body: 'return m.checkLinks(repo, "a.md", "[a](big.md#zz)\\n".repeat(20_000)).length;',
    expected: 20_000,
  },
  {
    name: "overlapWarnings: a source of slashes",
    module: PROVENANCE,
    body: `
      const doc = (path, source) => ({ path, meta: { sources: [source], verified: null, kind: "subsystem" } });
      return m.overlapWarnings([doc("docs/a.md", "/".repeat(1_000_000) + "x"), doc("docs/b.md", "src/b.ts")]);`,
    expected: [],
  },
  {
    name: "parsePlan: a field value with a long run of spaces",
    module: PROVENANCE,
    body: `
      const head = "docs-sync-plan: 1\\nlayout: standard-1\\ndocs:\\n  - path: a.md\\n    kind: overview\\n";
      return m.parsePlan(head + "    note: a" + " ".repeat(1_000_000) + "b\\n").docs.map((doc) => doc.note.length);`,
    expected: [1_000_002],
  },
  {
    name: "parsePlan: a top-level key with a long run of spaces",
    module: PROVENANCE,
    body: `
      try { m.parsePlan("docs:" + " ".repeat(1_000_000) + "b c\\n"); } catch (err) { return err.message.slice(0, 25); }`,
    expected: "plan:1: unrecognized line",
  },
  {
    name: "migrateStamp: a doc with a long run of spaces",
    module: PROVENANCE,
    body: 'return m.migrateStamp("---\\ndocs-sync:\\n  sources:\\n    - a\\n---\\na" + " ".repeat(1_000_000) + "b\\n").indexOf("b");',
    expected: 1_000_001,
  },
  {
    name: "wholePart: a reply with a long run of spaces",
    module: "audit/checkpoint.mjs",
    body: 'return m.wholePart("a" + " ".repeat(1_000_000) + "b \\n", { agentId: "x", header: null, key: "bugs" }).text.length;',
    expected: 1_000_002,
  },
  {
    name: "sections: a heading with a long run of spaces",
    module: LEGACY,
    body: 'return [...m.sections("## Minor" + " ".repeat(1_000_000) + "b\\nx").keys()];',
    expected: ["minor"],
  },
  {
    name: "parseHeader: a value with a long run of separators",
    module: LEGACY,
    body: 'return m.parseHeader("# T\\n\\nTier: deep" + "·".repeat(1_000_000) + "b\\n\\n## Report card\\n").tier;',
    expected: "deep",
  },
  {
    name: "parseFindings: a bullet with a long run of dashes",
    module: LEGACY,
    body: `
      const md = "## Still open from last audit\\n\\n- \`a.ts:3\` — claim" + " —".repeat(500_000) + "b (bugs, Minor)\\n";
      return m.parseFindings(md).rows.map((row) => row.claim.length);`,
    expected: [1_000_006],
  },
  { name: "buildEntries: a run of closing brackets", module: HISTORY, body: filesOfIssue('")".repeat(1_000_000) + "a"'), expected: [[]] },
  { name: "buildEntries: a run that could be a URL scheme", module: HISTORY, body: filesOfIssue('"a.".repeat(500_000)'), expected: [[]] },
  { name: "buildEntries: a run of line numbers", module: HISTORY, body: filesOfIssue('":1".repeat(500_000) + "x"'), expected: [[]] },
]) {
  test(`linear: ${name}`, () => {
    const repo = repoWith(files);
    const script = `
      const m = await import(${JSON.stringify(new URL(module, SKILLS).href)});
      const run = (repo) => {${body}};
      process.stdout.write(JSON.stringify(run(${JSON.stringify(repo)})));`;
    assert.deepEqual(runChild(["--input-type=module", "-e", script]), expected);
  });
}

for (const [name, select] of [["on one line", "select x;"], ["each on its own line", "select x\n"]]) {
  test(`linear: census: files of SELECTs with no FROM, ${name}`, () => {
    const names = ["q1.ts", "q2.ts", "q3.ts", "q4.ts"];
    const census = runChild([CENSUS, repoWith(Object.fromEntries(names.map((file) => [file, select.repeat(116_000)])))]);
    assert.deepEqual(census.db.queryHits.filter((hit) => names.includes(hit.path)), []);
  });
}

for (const [name, yaml] of [
  ["after the packages key", `packages:${" #".repeat(500_000)}\rx`],
  ["with no packages key", `a:${" #".repeat(500_000)}\rx`],
  ["in a list item", `packages:\n  - ${" ".repeat(500_000)}a\rx`],
]) {
  test(`linear: census: a pnpm-workspace.yaml line with a lone carriage return, ${name}`, () => {
    assert.ok(runChild([CENSUS, repoWith({ "pnpm-workspace.yaml": yaml })]).meta);
  });
}
