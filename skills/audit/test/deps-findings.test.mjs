import assert from "node:assert/strict";
import { test } from "node:test";

import { buildDepsFindings, isAuditShape, isOutdatedShape } from "../deps-findings.mjs";

/** One `pnpm audit` advisory. `rows` are its findings: `[version, dev, paths, extra?]`. */
const advisory = (pkg, severity, id, rows, patched = ">=99.0.0") => ({
  id: Number(id.replace(/\D/g, "")) || 1,
  module_name: pkg,
  severity,
  github_advisory_id: id,
  patched_versions: patched,
  findings: rows.map(([version, dev, paths, extra]) => ({ version, dev, optional: false, bundled: false, paths, ...extra })),
});
const audit = (...advisories) => ({ advisories: Object.fromEntries(advisories.map((a, i) => [String(1000 + i), a])) });

/** A lock from `{ "<dir>": { prod: { name: version }, dev: {…} } }`; a value `pkg@version` is an alias. */
function lockOf(tree, deprecated = {}) {
  const dep = (dev) => ([name, value]) => {
    const alias = value?.match(/^(.+)@(.+)$/);
    return alias ? { name, pkg: alias[1], version: alias[2], dev } : { name, pkg: name, version: value, dev };
  };
  return {
    version: "9.0",
    importers: Object.entries(tree).map(([dir, { prod = {}, dev = {} }]) => ({
      dir,
      deps: [...Object.entries(prod).map(dep(false)), ...Object.entries(dev).map(dep(true))],
    })),
    deprecated: new Map(Object.entries(deprecated)),
  };
}

/** The manifests a lock's tree stands for: `dependencies` opens on line 3 (its first name on line 4), `devDependencies` follows. */
const manifestsOf = (tree) =>
  new Map(
    Object.entries(tree).map(([dir, { prod = {}, dev = {} }]) => [
      dir,
      JSON.stringify(
        {
          name: dir,
          dependencies: Object.fromEntries(Object.keys(prod).map((n) => [n, "*"])),
          devDependencies: Object.fromEntries(Object.keys(dev).map((n) => [n, "*"])),
        },
        null,
        2,
      ),
    ]),
  );

const row = (latest, extra = {}) => ({ current: "0.0.1", latest, wanted: "0.0.1", isDeprecated: false, dependencyType: "dependencies", ...extra });

const build = (tree, { advisories = [], outdated = {}, deprecated = {}, manifests = manifestsOf(tree) } = {}) =>
  buildDepsFindings({ audit: audit(...advisories), outdated, lock: lockOf(tree, deprecated), manifests });
const only = (result) => {
  assert.equal(result.findings.length, 1, JSON.stringify(result.findings));
  return result.findings[0];
};

// ── severity ────────────────────────────────────────────────────────────────

for (const [raw, production, devOnly] of [
  ["critical", "Critical", "Important"],
  ["high", "Important", "Minor"],
  ["severe", "Important", "Minor"],
  ["moderate", "Minor", "Minor"],
  ["low", "Minor", "Minor"],
  ["info", "Minor", "Minor"],
]) {
  test(`severity: a ${raw} advisory is ${production} in production and ${devOnly} when dev-only`, () => {
    const prod = only(build({ ".": { prod: { a: "1.0.0" } } }, { advisories: [advisory("a", raw, "GHSA-1", [["1.0.0", false, [".>a"]]])] }));
    assert.equal(prod.severity, production);
    assert.equal(prod.claim, `a 1.0.0 has known vulnerabilities: 1 ${raw}`);
    const dev = only(build({ ".": { dev: { a: "1.0.0" } } }, { advisories: [advisory("a", raw, "GHSA-1", [["1.0.0", true, [".>a"]]])] }));
    assert.equal(dev.severity, devOnly);
    assert.equal(dev.claim, `a 1.0.0 has known vulnerabilities: 1 ${raw} (dev-only)`);
  });
}

test("severity: a deprecated direct dependency is Important in production and Minor when dev-only", () => {
  const deprecated = { "a@1.0.0": "gone" };
  assert.equal(only(build({ ".": { prod: { a: "1.0.0" } } }, { deprecated })).severity, "Important");
  assert.equal(only(build({ ".": { dev: { a: "1.0.0" } } }, { deprecated })).severity, "Minor");
});

test("severity: the worst judged row wins, not the worst raw severity", () => {
  const tree = { ".": { prod: { b: "1.0.0" }, dev: { c: "1.0.0" } } };
  const semver = (prodRaw, devRaw) =>
    only(
      build(tree, {
        advisories: [
          advisory("semver", devRaw, "GHSA-1", [["5.0.0", true, [".>c>semver"]]]),
          advisory("semver", prodRaw, "GHSA-2", [["7.0.0", false, [".>b>semver"]]]),
        ],
      }),
    );
  const cases = [
    ["high", "critical", "Important"],
    ["moderate", "critical", "Important"],
    ["critical", "low", "Critical"],
    ["critical", "critical", "Critical"],
  ];
  for (const [prodRaw, devRaw, severity] of cases) {
    const finding = semver(prodRaw, devRaw);
    assert.equal(finding.severity, severity, `${prodRaw} in production, ${devRaw} in dev`);
    assert.doesNotMatch(finding.claim, /dev-only/);
  }
});

test("severity: one advisory with a production and a dev row judges each row by its own flag", () => {
  const finding = only(
    build(
      { ".": { prod: { b: "1.0.0" }, dev: { c: "1.0.0" } } },
      {
        advisories: [
          advisory("x", "high", "GHSA-1", [
            ["1.0.0", true, [".>c>x"]],
            ["2.0.0", false, [".>b>x"]],
          ]),
        ],
      },
    ),
  );
  assert.equal(finding.severity, "Important");
  assert.equal(finding.claim, "x 1.0.0, 2.0.0 has known vulnerabilities: 1 high");
});

test("severity: an optional dependency counts as production", () => {
  const rows = [["2.3.3", false, [".>fsevents"], { optional: true }]];
  assert.equal(
    only(build({ ".": { prod: { fsevents: "2.3.3" } } }, { advisories: [advisory("fsevents", "critical", "GHSA-1", rows)] })).severity,
    "Critical",
  );
});

test("severity: production in one workspace and dev in another is production", () => {
  const finding = only(build({ ".": { prod: { a: "1.0.0" } }, "apps/web": { dev: { a: "1.0.0" } } }, { deprecated: { "a@1.0.0": "gone" } }));
  assert.equal(finding.severity, "Important");
  assert.equal(finding.claim, "a 1.0.0 is deprecated");
});

// ── texts ───────────────────────────────────────────────────────────────────

test("text: vite as audit-manager really has it", () => {
  const rows = [["5.4.21", true, [".>vite", ".>@vitejs/plugin-react>vite"]]];
  const finding = only(
    build(
      { ".": { dev: { "@vitejs/plugin-react": "4.7.0", vite: "5.4.21" } } },
      {
        advisories: [
          advisory("vite", "moderate", "GHSA-v6wh-96g9-6wx3", rows, ">=6.4.3"),
          advisory("vite", "moderate", "GHSA-4w7w-66w2-5vf9", rows, ">=6.4.2"),
          advisory("vite", "low", "GHSA-9jrq-w75r-8gcw", rows, ">=6.4.4"),
          advisory("vite", "moderate", "GHSA-698v-4r3x-3vcv", rows, ">=6.4.4"),
          advisory("vite", "high", "GHSA-587h-7wmj-h5pm", rows, ">=6.4.4"),
          advisory("vite", "moderate", "GHSA-r825-w8mm-5pxw", rows, ">=6.4.4"),
          advisory("vite", "moderate", "GHSA-rq7h-c2jc-7f22", rows, ">=6.4.4"),
          advisory("vite", "critical", "GHSA-p4f5-76q4-ffq7", rows, ">=6.4.6"),
          advisory("vite", "moderate", "GHSA-fx2h-pf6j-xcff", rows, ">=6.4.3"),
        ],
      },
    ),
  );
  assert.deepEqual(finding, {
    key: "deps:vite",
    severity: "Important",
    file: "package.json",
    line: 6,
    claim: "vite 5.4.21 has known vulnerabilities: 1 critical, 1 high, 6 moderate, 1 low (dev-only)",
    evidence:
      "deps: GHSA-p4f5-76q4-ffq7 (critical), GHSA-587h-7wmj-h5pm (high), GHSA-4w7w-66w2-5vf9 (moderate), GHSA-698v-4r3x-3vcv (moderate), " +
      "GHSA-fx2h-pf6j-xcff (moderate) (+4 more); patched in >=6.4.6; via @vitejs/plugin-react, vite",
  });
});

test("text: several installed versions, lowest first by number", () => {
  const paths = [".>a>minimatch"];
  const finding = only(
    build(
      { ".": { prod: { a: "1.0.0" } } },
      {
        advisories: [
          advisory("minimatch", "high", "GHSA-1", [
            ["10.0.1", false, paths],
            ["9.0.5", false, paths],
            ["3.1.2", false, paths],
          ]),
        ],
      },
    ),
  );
  assert.equal(finding.claim, "minimatch 3.1.2, 9.0.5, 10.0.1 has known vulnerabilities: 1 high");
});

test("text: npm's one row per vulnerable range is still one advisory, and every patched range is named", () => {
  const finding = only(
    build(
      { ".": { prod: { a: "1.0.0" } } },
      {
        advisories: [
          { ...advisory("fast-uri", "high", "GHSA-7p8r", [["4.1.1", false, [".>a>fast-uri"]]], ">=4.1.2"), id: 1130719 },
          { ...advisory("fast-uri", "high", "GHSA-7p8r", [["3.1.4", false, [".>a>fast-uri"]]], ">=3.1.5"), id: 1130720 },
        ],
      },
    ),
  );
  assert.equal(finding.claim, "fast-uri 3.1.4, 4.1.1 has known vulnerabilities: 1 high");
  assert.equal(finding.evidence, "deps: GHSA-7p8r (high); patched in >=4.1.2 or >=3.1.5; via a");
});

test("text: an unknown severity keeps its name, after high", () => {
  const rows = [["1.0.0", false, [".>a"]]];
  const finding = only(
    build(
      { ".": { prod: { a: "1.0.0" } } },
      { advisories: [advisory("a", "moderate", "GHSA-1", rows), advisory("a", "severe", "GHSA-2", rows), advisory("a", "high", "GHSA-3", rows)] },
    ),
  );
  assert.equal(finding.claim, "a 1.0.0 has known vulnerabilities: 1 high, 1 severe, 1 moderate");
  assert.match(finding.evidence, /^deps: GHSA-3 \(high\), GHSA-2 \(severe\), GHSA-1 \(moderate\);/);
});

test("text: no patched range says unknown, never that there is no patch", () => {
  for (const patched of [undefined, "", "<0.0.0"]) {
    const vulnerable = { ...advisory("a", "high", "GHSA-1", [["1.0.0", false, [".>a"]]]), patched_versions: patched };
    assert.equal(
      only(build({ ".": { prod: { a: "1.0.0" } } }, { advisories: [vulnerable] })).evidence,
      "deps: GHSA-1 (high); patched version unknown; via a",
    );
  }
});

for (const [name, patches, expected] of [
  ["one lower bound each → the highest, which closes them all", { "GHSA-a": [">=1.0.1"], "GHSA-b": [">=2.0.0"] }, "patched in >=2.0.0"],
  ["the highest bound by version number, not by text", { "GHSA-a": [">=9.0.5"], "GHSA-b": [">=10.0.0"] }, "patched in >=10.0.0"],
  ["the same range → quoted once", { "GHSA-a": [">=1.0.1"], "GHSA-b": [">=1.0.1"] }, "patched in >=1.0.1"],
  ["the same bounded range → quoted for all", { "GHSA-a": [">=1.0.1 <2.0.0"], "GHSA-b": [">=1.0.1 <2.0.0"] }, "patched in >=1.0.1 <2.0.0"],
  ["an advisory with two ranges → the first advisory's, named as its own", { "GHSA-a": [">=1.0.1"], "GHSA-b": [">=4.1.2", ">=3.1.5"] }, "patched in >=1.0.1 for GHSA-a only"],
  ["a bounded range → the first advisory's, named as its own", { "GHSA-a": [">=1.0.1 <2.0.0"], "GHSA-b": [">=2.0.1"] }, "patched in >=1.0.1 <2.0.0 for GHSA-a only"],
  ["an advisory with no range → the first one that has a range, named", { "GHSA-a": ["<0.0.0"], "GHSA-b": [">=2.0.0"] }, "patched in >=2.0.0 for GHSA-b only"],
  ["no advisory with a range → unknown", { "GHSA-a": ["<0.0.0"], "GHSA-b": ["<0.0.0"] }, "patched version unknown"],
]) {
  test(`text: patched range of several advisories: ${name}`, () => {
    const advisories = Object.entries(patches).flatMap(([id, ranges]) => ranges.map((range) => advisory("x", "high", id, [["1.0.0", false, [".>a>x"]]], range)));
    const finding = only(build({ ".": { prod: { a: "1.0.0" } } }, { advisories }));
    assert.equal(finding.evidence, `deps: GHSA-a (high), GHSA-b (high); ${expected}; via a`);
  });
}

test("text: an advisory with a patched range for only some of its rows never speaks for the package", () => {
  const paths = [".>a>x"];
  const tree = { ".": { prod: { a: "1.0.0" } } };
  const partly = [advisory("x", "high", "GHSA-b", [["3.1.4", false, paths]], ">=3.2.0"), advisory("x", "high", "GHSA-b", [["4.1.0", false, paths]], "<0.0.0")];
  const beside = only(build(tree, { advisories: [advisory("x", "high", "GHSA-a", [["3.1.4", false, paths]], ">=3.1.5"), ...partly] }));
  assert.equal(beside.evidence, "deps: GHSA-a (high), GHSA-b (high); patched in >=3.1.5 for GHSA-a only; via a");
  // The installed 4.1.0 satisfies >=3.2.0 and is still vulnerable.
  assert.equal(only(build(tree, { advisories: partly })).evidence, "deps: GHSA-b (high); patched in >=3.2.0 for part of GHSA-b only; via a");
});

test("text: three direct parents by name, then a count", () => {
  const parents = ["e", "c", "a", "d", "b"];
  const tree = { ".": { prod: Object.fromEntries(parents.map((n) => [n, "1.0.0"])) } };
  const finding = only(build(tree, { advisories: [advisory("x", "high", "GHSA-1", [["1.0.0", false, parents.map((n) => `.>${n}>x`)]])] }));
  assert.match(finding.evidence, /; via a, b, c \(\+2 more\)$/);
});

test("text: deprecated with a supported latest quotes the lockfile's message, cut at 200 characters", () => {
  const message = `Incorrect minor release with breaking changes ${"x".repeat(200)}`;
  const finding = only(
    build(
      { ".": { dev: { "@testing-library/jest-dom": "6.10.0" } } },
      { deprecated: { "@testing-library/jest-dom@6.10.0": message }, outdated: { "@testing-library/jest-dom": row("8.0.0") } },
    ),
  );
  assert.equal(finding.key, "deps:@testing-library/jest-dom");
  assert.equal(finding.claim, "@testing-library/jest-dom 6.10.0 is deprecated (dev-only)");
  assert.equal(finding.evidence, `deps: deprecated: ${message.slice(0, 200)}; latest 8.0.0`);
});

test("text: deprecated at latest too has no supported version", () => {
  const tree = { ".": { prod: { request: "2.88.2" } } };
  const outdated = { request: row("2.88.2", { isDeprecated: true }) };
  const bare = only(build(tree, { outdated }));
  assert.equal(bare.claim, "request 2.88.2 is deprecated, no supported version");
  assert.equal(bare.evidence, "deps: deprecated: latest 2.88.2 is deprecated");
  assert.equal(bare.severity, "Important");
  const marked = only(build(tree, { outdated, deprecated: { "request@2.88.2": "see issue 3142" } }));
  assert.equal(marked.claim, "request 2.88.2 is deprecated, no supported version");
  assert.equal(marked.evidence, "deps: deprecated: see issue 3142; latest 2.88.2");
});

test("text: vulnerable and deprecated is one finding, the advisory part first", () => {
  const tree = { ".": { prod: { a: "1.0.0" } } };
  const options = { advisories: [advisory("a", "low", "GHSA-1", [["1.0.0", false, [".>a"]]], ">=1.0.1")], deprecated: { "a@1.0.0": "gone" } };
  const both = only(build(tree, { ...options, outdated: { a: row("2.0.0") } }));
  assert.equal(both.severity, "Important");
  assert.equal(both.claim, "a 1.0.0 has known vulnerabilities: 1 low; also deprecated");
  assert.equal(both.evidence, "deps: GHSA-1 (low); patched in >=1.0.1; via a; deprecated: gone; latest 2.0.0");
  const dead = only(build(tree, { ...options, outdated: { a: row("2.0.0", { isDeprecated: true }) } }));
  assert.equal(dead.claim, "a 1.0.0 has known vulnerabilities: 1 low; also deprecated, no supported version");
});

test("text: (dev-only) needs every row dev, the deprecated one too", () => {
  const advisories = [advisory("a", "low", "GHSA-1", [["1.0.0", true, [".>a"]]])];
  const deprecated = { "a@1.0.0": "gone" };
  assert.equal(
    only(build({ ".": { dev: { a: "1.0.0" } } }, { advisories, deprecated })).claim,
    "a 1.0.0 has known vulnerabilities: 1 low; also deprecated (dev-only)",
  );
  assert.equal(
    only(build({ ".": { prod: { a: "1.0.0" } } }, { advisories, deprecated })).claim,
    "a 1.0.0 has known vulnerabilities: 1 low; also deprecated",
  );
});

test("deprecated transitive packages are counted, not filed", () => {
  const tree = { ".": { prod: { a: "1.0.0" } } };
  assert.deepEqual(build(tree, { deprecated: { "glob@7.2.3": "old", "abab@2.0.6": "native" } }), {
    findings: [],
    notCovered: ["dependencies: 2 deprecated transitive packages not filed"],
  });
  assert.deepEqual(build(tree, { deprecated: { "glob@7.2.3": "old" } }).notCovered, ["dependencies: 1 deprecated transitive package not filed"]);
  assert.deepEqual(build(tree, { deprecated: { "a@1.0.0": "gone" } }).notCovered, []);
});

// ── the grouped finding ─────────────────────────────────────────────────────

test("behind: one Minor for the repo, sizes counted, ten names then a count", () => {
  const names = Array.from({ length: 19 }, (_, i) => `p${String(i).padStart(2, "0")}`);
  const tree = { ".": { prod: Object.fromEntries(names.map((n) => [n, "5.3.0"])) } };
  const outdated = Object.fromEntries(names.map((n, i) => [n, row(i === 0 ? "5.3.1" : `${i + 5}.0.0`)]).reverse());
  assert.deepEqual(only(build(tree, { outdated })), {
    key: "deps-behind",
    severity: "Minor",
    file: "package.json",
    line: 1,
    claim: "19 direct dependencies are behind their latest version (18 major, 1 patch)",
    evidence:
      "deps: p00 5.3.0 → 5.3.1, p01 5.3.0 → 6.0.0, p02 5.3.0 → 7.0.0, p03 5.3.0 → 8.0.0, p04 5.3.0 → 9.0.0, p05 5.3.0 → 10.0.0, p06 5.3.0 → 11.0.0, " +
      "p07 5.3.0 → 12.0.0, p08 5.3.0 → 13.0.0, p09 5.3.0 → 14.0.0 (+9 more)",
  });
});

test("behind: the singular form", () => {
  const finding = only(build({ ".": { prod: { a: "1.0.0" } } }, { outdated: { a: row("1.2.0") } }));
  assert.equal(finding.claim, "1 direct dependency is behind its latest version (1 minor)");
  assert.equal(finding.evidence, "deps: a 1.0.0 → 1.2.0");
});

test("behind: one row per package across workspaces, with its lowest version", () => {
  const tree = { ".": { prod: { a: "1.10.0" } }, "apps/web": { dev: { a: "1.9.0" } } };
  const finding = only(build(tree, { outdated: { a: row("2.0.0") } }));
  assert.equal(finding.claim, "1 direct dependency is behind its latest version (1 major)");
  assert.equal(finding.evidence, "deps: a 1.9.0 → 2.0.0");
});

test("behind: a package with its own finding is not repeated, and nothing behind files nothing", () => {
  const tree = { ".": { prod: { a: "1.0.0", b: "1.0.0" } } };
  const advisories = [advisory("a", "high", "GHSA-1", [["1.0.0", false, [".>a"]]])];
  const { findings } = build(tree, { advisories, outdated: { a: row("2.0.0"), b: row("1.0.1") } });
  assert.deepEqual(findings.map((f) => [f.key, f.evidence]).at(-1), ["deps-behind", "deps: b 1.0.0 → 1.0.1"]);
  assert.equal(findings.length, 2);
  assert.deepEqual(
    build(tree, { advisories, outdated: { a: row("2.0.0"), b: row("1.0.0") } }).findings.map((f) => f.key),
    ["deps:a"],
  );
});

test("behind: a version ahead of latest is not behind; a release over its own candidate is a patch", () => {
  const tree = { ".": { prod: { a: "7.0.0-rc.2" } } };
  assert.deepEqual(build(tree, { outdated: { a: row("6.4.6") } }).findings, []);
  assert.deepEqual(build(tree, { outdated: { a: row("7.0.0-rc.2") } }).findings, []);
  assert.match(only(build(tree, { outdated: { a: row("7.0.0") } })).claim, /\(1 patch\)$/);
  assert.match(only(build(tree, { outdated: { a: row("7.0.0-rc.10") } })).claim, /\(1 patch\)$/);
  assert.deepEqual(build(tree, { outdated: { a: row("7.0.0-beta.9") } }).findings, []);
});

test("behind: a git dependency is neither behind nor deprecated", () => {
  const outdated = { "ui-kit": row("9.0.0", { isDeprecated: true }) };
  assert.deepEqual(build({ ".": { prod: { "ui-kit": null } } }, { outdated }), { findings: [], notCovered: [] });
});

test("behind: `current` plays no part", () => {
  const tree = { ".": { prod: { a: "1.0.0", b: "2.0.0" } } };
  const run = (extra) => JSON.stringify(build(tree, { outdated: { a: row("1.0.1", extra), b: row("2.0.0", extra) } }));
  assert.equal(run({ current: undefined }), run({ current: "1.0.0" }));
  assert.equal(run({ current: "9.9.9" }), run({ current: "1.0.0" }));
});

// ── location ────────────────────────────────────────────────────────────────

const API = `{
  "name": "@x/api",
  "scripts": {
    "fastify": "node server.js"
  },
  "dependencies": {
    "better-sqlite3": "^13.0.3",
    "fastify": "^5.0.0"
  },
  "devDependencies": { "vite": "^5.0.0" }
}
`;
const WORKSPACE = { ".": { prod: {} }, "apps/api": { prod: { "better-sqlite3": "13.0.3", fastify: "5.10.0" }, dev: { vite: "5.4.21" } } };
const workspaceManifests = new Map([
  [".", '{\n  "name": "root"\n}\n'],
  ["apps/api", API],
]);
const located = (pkg, version, paths, dev = false) => {
  const advisories = [advisory(pkg, "high", "GHSA-1", [[version, dev, paths]])];
  const { file, line } = only(build(WORKSPACE, { manifests: workspaceManifests, advisories }));
  return `${file}:${line}`;
};

test("location: a direct dependency points at its own line, never at a script of the same name", () => {
  assert.equal(located("fastify", "5.10.0", ["apps__api>fastify"]), "apps/api/package.json:8");
  assert.equal(located("vite", "5.4.21", ["apps__api>vite"], true), "apps/api/package.json:10");
});

test("location: a transitive package points at the direct parent of its first path", () => {
  assert.equal(located("find-my-way", "9.6.0", ["apps__api>fastify>find-my-way"]), "apps/api/package.json:8");
  assert.equal(located("tar", "6.0.0", ["apps__api>fastify>tar", "apps__api>better-sqlite3>tar"]), "apps/api/package.json:7");
});

test("location: a path that matches no manifest points at the root manifest", () => {
  assert.equal(located("tar", "6.0.0", ["apps__gone>fastify>tar"]), "package.json:1");
  assert.equal(located("tar", "6.0.0", []), "package.json:1");
});

test("location: an alias is judged under its registry name and pointed at by its own", () => {
  const manifests = new Map([[".", '{\n  "dependencies": {\n    "foo": "npm:bar@^1",\n    "baz": "npm:qux@^1"\n  }\n}\n']]);
  const { findings } = build(
    { ".": { prod: { foo: "bar@1.0.0", baz: "qux@1.2.3" } } },
    { manifests, advisories: [advisory("bar", "high", "GHSA-1", [["1.0.0", false, [".>foo"]]])], deprecated: { "qux@1.2.3": "gone" } },
  );
  assert.deepEqual(
    findings.map((f) => [f.key, f.line]),
    [
      ["deps:bar", 3],
      ["deps:qux", 4],
    ],
  );
});

// ── order ───────────────────────────────────────────────────────────────────

test("order: severity, then key, with the grouped finding last", () => {
  const tree = { ".": { prod: { a: "1.0.0", b: "1.0.0", c: "1.0.0", z: "1.0.0" } } };
  const at = (pkg, raw) => advisory(pkg, raw, "GHSA-1", [["1.0.0", false, [`.>${pkg}`]]]);
  const { findings } = build(tree, { advisories: [at("c", "low"), at("b", "low"), at("a", "critical")], outdated: { z: row("2.0.0") } });
  assert.deepEqual(
    findings.map((f) => f.key),
    ["deps:a", "deps:b", "deps:c", "deps-behind"],
  );
});

test("order: the same data in any order gives the same bytes", () => {
  const tree = { ".": { prod: { a: "1.0.0", b: "1.0.0", y: "1.0.0", z: "1.0.0" } } };
  const advisories = [
    advisory("t", "high", "GHSA-2", [["1.0.0", false, [".>b>t", ".>a>t"]], ["2.0.0", true, [".>a>t"]]]),
    advisory("t", "high", "GHSA-1", [["1.0.0", false, [".>a>t"]]]),
    advisory("s", "low", "GHSA-3", [["1.0.0", false, [".>a>s"]]]),
  ];
  const forward = build(tree, { advisories, outdated: { y: row("2.0.0"), z: row("2.0.0") } });
  const reversed = advisories.toReversed().map((a) => ({ ...a, findings: a.findings.toReversed().map((f) => ({ ...f, paths: f.paths.toReversed() })) }));
  const backward = build(tree, { advisories: reversed, outdated: { z: row("2.0.0"), y: row("2.0.0") } });
  assert.equal(JSON.stringify(backward), JSON.stringify(forward));
});

test("everything clean files nothing", () => {
  assert.deepEqual(build({ ".": { prod: { a: "1.0.0" } } }), { findings: [], notCovered: [] });
});

// ── shape guards ────────────────────────────────────────────────────────────

test("isAuditShape: an object with an object of readable advisories", () => {
  for (const bad of [{}, [], null, { error: {} }, { advisories: [] }, { advisories: { 1: {} } }, { advisories: { 1: { module_name: "a" } } }]) {
    assert.equal(isAuditShape(bad), false, JSON.stringify(bad));
  }
  assert.equal(isAuditShape({ advisories: {} }), true);
  assert.equal(isAuditShape(audit(advisory("a", "high", "GHSA-1", [["1.0.0", false, [".>a"]]]))), true);
});

test("isOutdatedShape: an object of rows with a latest; an empty one means nothing behind", () => {
  const bad = [[], null, { error: {} }, { a: {} }, { a: null }, { a: "1.0.0" }, { a: { latest: 1 } }, { a: { latest: null, wanted: "1.0.0" } }];
  for (const value of bad) assert.equal(isOutdatedShape(value), false, JSON.stringify(value));
  assert.equal(isOutdatedShape({}), true);
  assert.equal(isOutdatedShape({ a: row("1.0.0") }), true);
});

test("a row without a latest, as pnpm prints for a git dependency with no node_modules, is a valid shape and neither behind nor deprecated", () => {
  const outdated = { gitdep: { wanted: "https://codeload.example/x/tar.gz/abc", isDeprecated: false }, a: row("2.0.0") };
  assert.equal(isOutdatedShape(outdated), true);
  const finding = only(build({ ".": { prod: { gitdep: "https://codeload.example/x/tar.gz/abc", a: "1.0.0" } } }, { outdated }));
  assert.equal(finding.key, "deps-behind");
  assert.doesNotMatch(JSON.stringify(finding), /gitdep|undefined/);
});
