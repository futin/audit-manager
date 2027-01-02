// Tests for fe-metrics.mjs: fixture source trees built in tmpdirs, scanned in-process; only exit codes and --json spawn the CLI.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import "../../audit/test/tmp-cleanup.mjs";
import { layerOf, renderText, scan, stripComments } from "../tools/fe-metrics.mjs";

const CLI = new URL("../tools/fe-metrics.mjs", import.meta.url).pathname;

const made = [];
process.on("exit", () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes `files` (relative path to content) into a fresh tmpdir and returns its real path. */
function tree(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fe-metrics-")));
  made.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

/** `tree(files)` as a git repo with every file tracked. */
function gitTree(files) {
  const dir = tree(files);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}

const edge = (m, from, to) => m.edges.find((e) => e.from === from && e.to === to);

test("stripComments: an escaped quote does not close a string, so a comment after it is still blanked", () => {
  const out = stripComments("const s = 'a\\'b'; // gone\nimport('../x');");
  assert.ok(!out.includes("gone"), out);
  assert.ok(out.includes("'a\\'b'"), out);
  assert.ok(out.includes("import('../x')"), out);
});

test("stripComments: a ' or \" string ends at the line end, so a JSX apostrophe does not swallow later code", () => {
  for (const q of ["'", '"']) {
    const out = stripComments(`<p>Don${q}t</p>\n// gone\nimport(${q}../x${q});`);
    assert.ok(!out.includes("gone"), out);
    assert.ok(out.includes(`import(${q}../x${q})`), out);
  }
});

test("stripComments: a template literal is kept whole, comment markers and line ends included", () => {
  // `gone` ends in the block-comment closer: a backtick that opened no string would let the glob's `/*` blank everything up to it, the import included.
  const glob = "const g = `src/*.ts`;\nimport a from '../x';\n";
  assert.equal(stripComments(`${glob}/* gone */`), glob + " ".repeat("/* gone */".length));
  const lines = "const t = `one\n// two\n/* three */ four`;\n";
  assert.equal(stripComments(`${lines}// gone`), lines + " ".repeat("// gone".length));
});

test("stripComments: whether a `/` opens a regex is decided by the last token, past a blanked comment of any length", () => {
  const long = `/*${"x".repeat(40)}*/`;
  const blank = " ".repeat(long.length);
  const cases = [
    [`return ${long} /[/*]/.test(s) // c`, `return ${blank} /[/*]/.test(s)     `],
    [`a ${long} / 2 // c`, `a ${blank} / 2     `],
    ["xreturn / 2 // c", "xreturn / 2     "],
    // Kept: the `/` after return opens a regex, which ends at the first slash of the comment.
    ["return / 2 // c", "return / 2 // c"],
    [`(\n\n${long}\n/[/*]/ // c`, `(\n\n${blank}\n/[/*]/     `],
    ["/[/*]/ // c", "/[/*]/     "],
    ['"a" / 2 // c', '"a" / 2     '],
  ];
  for (const [input, output] of cases) assert.equal(stripComments(input), output, input);
});

test("stripComments: a comment on the same line is blanked after a JSX closing tag, a self-closing tag and a slash in JSX text", () => {
  const comment = "{/* import('../board/L') */}";
  const blank = `{${" ".repeat(comment.length - 2)}}`;
  for (const jsx of ["<b>x</b>", "<A b={x} />", "<A {...p}/>", "<></>", "<b>/", "<b>{x} / {y}"]) {
    assert.equal(stripComments(`${jsx} ${comment}`), `${jsx} ${blank}`, jsx);
  }
});

test("stripComments: a regex after `=>` or in a call is still kept whole", () => {
  for (const code of ["() => /[/*]/", 's.replace(/>/g, "")']) assert.equal(stripComments(`${code} /* gone */`), `${code} ${" ".repeat(10)}`, code);
});

test("stripComments: takes linear time, so 1 MB of divisions is done well within 1.5 s", () => {
  let text = "";
  for (let k = 0; text.length < 1e6; k++) text += `const value${k} = first${k} / second${k};\n`;
  const start = performance.now();
  const out = stripComments(text);
  const ms = performance.now() - start;
  assert.ok(out === text, "a text without comments comes back unchanged");
  assert.ok(ms < 1500, `took ${Math.round(ms)} ms`);
});

test("layerOf: first segment, second under components/ and features/, (root) and (app)", () => {
  assert.equal(layerOf("lib/x.ts"), "lib");
  assert.equal(layerOf("components/board/A.tsx"), "components/board");
  assert.equal(layerOf("components/board/orchestrate/T.ts"), "components/board");
  assert.equal(layerOf("components/Side.tsx"), "components/(root)");
  assert.equal(layerOf("features/auth/x.ts"), "features/auth");
  assert.equal(layerOf("features/f.ts"), "features/(root)");
  assert.equal(layerOf("App.tsx"), "(app)");
});

test("scan skips tests, node_modules, dist, build and non-source files", () => {
  const root = tree({
    "lib/a.ts": "",
    "lib/a.test.ts": "",
    "lib/b.spec.tsx": "",
    "lib/__tests__/c.ts": "",
    "node_modules/p/i.js": "",
    "dist/x.js": "",
    "build/y.js": "",
    "styles.css": "",
  });
  assert.equal(scan(root).totals.files, 1);
});

const COVERAGE_FEATURE = { "src/features/coverage/C.tsx": "import { A } from '../a/A'\n", "src/features/a/A.tsx": "export const A = 1\n" };

test("scan 11: a feature folder named coverage is measured when git tracks it", () => {
  const m = scan(path.join(gitTree(COVERAGE_FEATURE), "src"));
  assert.equal(m.totals.files, 2);
  assert.deepEqual(m.crossFeature.map((e) => [e.from, e.to]), [["features/coverage", "features/a"]]);
  assert.deepEqual(m.skippedDirs, []);
});

test("scan 12: without git the same folder is skipped by its name, and named", () => {
  const m = scan(path.join(tree(COVERAGE_FEATURE), "src"));
  assert.equal(m.totals.files, 1);
  assert.deepEqual(m.skippedDirs, ["features/coverage"]);
});

test("scan 13: a tracked dist beside a manifest is skipped, and named", () => {
  const m = scan(gitTree({ "package.json": "{}\n", "dist/x.js": "", "lib/a.ts": "" }));
  assert.equal(m.totals.files, 1);
  assert.deepEqual(m.skippedDirs, ["dist"]);
});

test("scan: in git, a folder with such a name that holds no tracked file is skipped, and files not tracked yet still count elsewhere", () => {
  const root = gitTree({ "lib/a.ts": "" });
  for (const rel of ["lib/coverage/x.js", "lib/new.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), "");
  }
  const m = scan(root);
  assert.equal(m.totals.files, 2);
  assert.deepEqual(m.skippedDirs, ["lib/coverage"]);
});

test("scan counts the five import forms, not require, and edges only source specifiers", () => {
  const root = tree({
    "components/archive/A.tsx": [
      "import x from 'react'",
      "import type { T } from '../board/T'",
      "import './A.css'",
      "export { y } from '../board/Y'",
      "const L = () => import('../board/L')",
      "const r = require('../board/R')",
    ].join("\n"),
  });
  const m = scan(root);
  assert.equal(m.totals.imports, 5);
  assert.equal(m.totals.typeOnlyImports, 1);
  assert.equal(m.edges.length, 1);
  const e = m.edges[0];
  assert.deepEqual([e.from, e.to, e.count, e.typeOnlyCount, e.typeOnly], ["components/archive", "components/board", 3, 1, false]);
});

test("export * from, export * as ns from and export type {…} from count as imports and edges; type-only only for the last", () => {
  const root = tree({
    "components/archive/A.tsx": [
      "export * from '../board/All'",
      "export * as ns from '../board/Ns'",
      "export type { T } from '../board/T'",
      "export type { U, V } from '../../lib/types'",
      "export * from './Local'",
    ].join("\n"),
    "components/archive/Local.ts": "export const l = 1\n",
    "components/board/All.ts": "export const a = 1\n",
    "components/board/Ns.ts": "export const n = 1\n",
    "components/board/T.ts": "export type T = 1\n",
    "lib/types.ts": "export type U = 1\n",
  });
  const m = scan(root);
  assert.equal(m.totals.imports, 5);
  assert.equal(m.totals.typeOnlyImports, 2);
  const toBoard = edge(m, "components/archive", "components/board");
  assert.deepEqual([toBoard.count, toBoard.typeOnlyCount, toBoard.typeOnly], [3, 1, false]);
  const toLib = edge(m, "components/archive", "lib");
  assert.deepEqual([toLib.count, toLib.typeOnlyCount, toLib.typeOnly], [1, 1, true]);
});

test("inline type specifiers: all typed is type-only, mixed is not", () => {
  const all = scan(tree({ "components/archive/A.tsx": "import { type A, type B } from '../board/T'\n" }));
  assert.equal(all.totals.typeOnlyImports, 1);
  assert.equal(all.edges[0].typeOnly, true);
  const mixed = scan(tree({ "components/archive/A.tsx": "import { type A, b } from '../board/T'\n" }));
  assert.equal(mixed.totals.typeOnlyImports, 0);
  assert.equal(mixed.edges[0].typeOnly, false);
});

test("imports inside comments are not counted; strings with // are not comments; line numbers survive", () => {
  const root = tree({
    "components/archive/A.tsx": [
      "/* header",
      "   still header",
      "*/ import a from '../board/A'",
      "// import b from '../board/B'",
      "/* import c from '../board/C' */",
      "const u = 'http://x'; import d from '../board/D'",
    ].join("\n"),
  });
  const m = scan(root);
  assert.equal(m.totals.imports, 2);
  assert.deepEqual(edge(m, "components/archive", "components/board").examples, ["components/archive/A.tsx:3", "components/archive/A.tsx:6"]);
});

test("an import after a 3-line block comment reports line 4", () => {
  const m = scan(tree({ "components/archive/A.tsx": "/*\n note\n*/\nimport b from '../board/B'\n" }));
  assert.deepEqual(m.edges[0].examples, ["components/archive/A.tsx:4"]);
});

test("a multi-line import counts once and reports its first line", () => {
  const m = scan(tree({ "components/archive/A.tsx": "const z = 1\nimport {\n  a,\n  b,\n} from '../board/B'\n" }));
  assert.equal(m.totals.imports, 1);
  assert.deepEqual(m.edges[0].examples, ["components/archive/A.tsx:2"]);
});

test("deep relative imports count from ../../.. and leave root as (outside root)", () => {
  const m = scan(tree({ "components/board/A.tsx": "import t from '../../../shared/t'\nimport u from '../../x'\n" }));
  assert.equal(m.totals.deepRelativeImports, 1);
  assert.ok(edge(m, "components/board", "(outside root)"));
  assert.ok(edge(m, "components/board", "(app)"));
});

test("deep relative forms: three leading `..` segments count, also without a trailing slash", () => {
  const specs = ["../../..", "../../../", "../../../x", "../../../..", "../..", "../../..x", "./../../../y", "../../x/../../../y"];
  const m = scan(tree({ "components/board/A.tsx": specs.map((spec, k) => `import x${k} from '${spec}'\n`).join("") }));
  assert.equal(m.totals.imports, 8);
  assert.equal(m.totals.deepRelativeImports, 4);
  assert.equal(scan(tree({ "components/board/A.tsx": "import x from '../../..'\n" })).totals.deepRelativeImports, 1);
});

test("a folder import resolves to its index file's layer; index.ts is a barrel", () => {
  const m = scan(tree({ "lib/a.ts": "import c from '../components'\n", "components/index.ts": "" }));
  assert.ok(edge(m, "lib", "components/(root)"));
  assert.equal(m.totals.barrelFiles, 1);
});

test("a directory specifier resolves to that directory's index file, never to the file beside it", () => {
  const dir = tree({
    "src.ts": "",
    "src/index.ts": "",
    "src/board.ts": "",
    "src/board/index.ts": "",
    "src/board/b.ts": "import a from '..'\nimport b from '../'\nimport c from './..'\nimport d from '.'\n",
  });
  const m = scan(path.join(dir, "src"));
  assert.equal(m.totals.imports, 4);
  assert.deepEqual(m.edges.map(({ from, to, count }) => ({ from, to, count })), [{ from: "board", to: "(app)", count: 3 }]);
});

test("index.js and index.jsx count as barrels like index.ts and index.tsx; other index names and extensions do not", () => {
  const m = scan(
    tree({
      "components/index.js": "",
      "features/a/index.jsx": "",
      "lib/index.ts": "",
      "hooks/index.tsx": "",
      "lib/indexes.ts": "",
      "lib/my-index.js": "",
      "lib/index.test.js": "",
    }),
  );
  assert.equal(m.totals.files, 6);
  assert.equal(m.totals.barrelFiles, 4);
});

test("an import within one layer makes no edge", () => {
  const m = scan(tree({ "lib/a.ts": "import b from './b'\n", "lib/b.ts": "" }));
  assert.deepEqual(m.edges, []);
  assert.equal(m.totals.imports, 1);
});

test("an edge keeps the first three examples in path order", () => {
  const files = {};
  for (const n of ["D", "B", "A", "C"]) files[`components/archive/${n}.tsx`] = "import b from '../board/B'\n";
  const e = scan(tree(files)).edges[0];
  assert.equal(e.count, 4);
  assert.deepEqual(e.examples, ["components/archive/A.tsx:1", "components/archive/B.tsx:1", "components/archive/C.tsx:1"]);
});

test("edges sort by count descending, then from, then to", () => {
  const m = scan(
    tree({
      "lib/a.ts": "import h from '../hooks/h'\n",
      "lib/b.ts": "import h from '../hooks/h'\n",
      "hooks/h.ts": "import l from '../lib/a'\n",
      "components/a/X.tsx": "import l from '../../lib/a'\n",
    }),
  );
  assert.deepEqual(
    m.edges.map((e) => `${e.from}>${e.to}`),
    ["lib>hooks", "components/a>lib", "hooks>lib"],
  );
});

test("an empty root reports zero totals and no edges", () => {
  const m = scan(tree({}));
  assert.deepEqual(m.totals, { files: 0, imports: 0, typeOnlyImports: 0, deepRelativeImports: 0, barrelFiles: 0 });
  assert.deepEqual(m.edges, []);
});

test("a missing root or a file as root throws an error naming the path", () => {
  const root = tree({ "f.ts": "" });
  const missing = path.join(root, "nope");
  assert.throws(() => scan(missing), (err) => err.message.includes(missing));
  const file = path.join(root, "f.ts");
  assert.throws(() => scan(file), (err) => err.message.includes(file));
});

test("symlinked directories are not followed", () => {
  const root = tree({ "lib/a.ts": "", "hooks/h.ts": "" });
  fs.symlinkSync("..", path.join(root, "lib", "loop"));
  assert.equal(scan(root).totals.files, 2);
});

const pairs = (list) => list.map((e) => `${e.from}>${e.to}`);

test("upward: lower ranked layers importing higher ones, unranked ends never", () => {
  const m = scan(
    tree({
      "lib/x.ts": "import type { T } from '../components/ui/Pill'\n",
      "components/ui/Pill.tsx": "",
      "hooks/useA.ts": "import x from '../lib/x'\n",
      "lib/y.ts": "import a from '../hooks/useA'\n",
      "components/board/B.tsx": "import App from '../../App'\n",
      "App.tsx": "",
      "lib/z.ts": "import V from '../views/V'\n",
      "features/auth/a.ts": "import App from '../../App'\n",
    }),
  );
  assert.deepEqual(pairs(m.upward).sort(), ["components/board>(app)", "features/auth>(app)", "lib>components/ui", "lib>hooks"]);
  assert.equal(m.upward.find((e) => e.to === "components/ui").typeOnly, true);
  assert.ok(edge(m, "hooks", "lib") && edge(m, "lib", "views"));
});

test("upward: hooks rank below components and features, so a hook importing one is upward and the reverse is not", () => {
  const m = scan(
    tree({
      "hooks/useA.ts": "import B from '../components/board/B'\nimport f from '../features/auth/f'\n",
      "hooks/useB.ts": "",
      "components/board/B.tsx": "import b from '../../hooks/useB'\n",
      "features/auth/f.ts": "import b from '../../hooks/useB'\n",
    }),
  );
  assert.deepEqual(pairs(m.upward).sort(), ["hooks>components/board", "hooks>features/auth"]);
  assert.ok(edge(m, "components/board", "hooks") && edge(m, "features/auth", "hooks"));
});

test("upward: utils, shared and types rank with lib, below hooks and components", () => {
  for (const layer of ["utils", "shared", "types"]) {
    const m = scan(
      tree({
        [`${layer}/up.ts`]: "import P from '../components/ui/Pill'\nimport a from '../hooks/useA'\n",
        [`${layer}/level.ts`]: "import l from '../lib/l'\n",
        "lib/l.ts": "",
        "lib/level.ts": `import u from '../${layer}/up'\n`,
        "hooks/useA.ts": "",
        "components/ui/Pill.tsx": "",
      }),
    );
    assert.deepEqual(pairs(m.upward).sort(), [`${layer}>components/ui`, `${layer}>hooks`]);
    assert.ok(edge(m, layer, "lib") && edge(m, "lib", layer), layer);
  }
});

test("cross-feature: two different feature layers; ui and (root) are shared", () => {
  const m = scan(
    tree({
      "components/archive/A.tsx": "import B from '../board/B'\nimport C from '../ui/C'\n",
      "components/ui/X.tsx": "import B from '../board/B'\n",
      "components/board/A.tsx": "import F from '../../features/F'\n",
    }),
  );
  assert.deepEqual(pairs(m.crossFeature), ["components/archive>components/board"]);
});

test("features/<x> is a feature layer: its cross-feature imports and the files only it uses are reported", () => {
  const m = scan(
    tree({
      "features/auth/A.tsx": "import B from '../billing/B'\nimport x from '../../hooks/useX'\n",
      "features/billing/B.tsx": "import C from '../../components/board/C'\n",
      "components/board/C.tsx": "",
      "hooks/useX.ts": "",
    }),
  );
  assert.deepEqual(pairs(m.crossFeature).sort(), ["features/auth>features/billing", "features/billing>components/board"]);
  assert.deepEqual(m.singleFeature, [{ file: "hooks/useX.ts", feature: "features/auth" }]);
});

test("single-feature: hooks and ui files whose importers all sit in one feature layer", () => {
  const base = {
    "hooks/useX.ts": "",
    "components/jira/A.tsx": "import x from '../../hooks/useX'\nimport o from '../../lib/only'\n",
    "components/jira/B.tsx": "import x from '../../hooks/useX'\n",
    "components/ui/P.tsx": "",
    "components/runs/R.tsx": "import P from '../ui/P'\n",
    "lib/only.ts": "",
    "hooks/useLonely.ts": "",
  };
  assert.deepEqual(scan(tree(base)).singleFeature, [
    { file: "components/ui/P.tsx", feature: "components/runs" },
    { file: "hooks/useX.ts", feature: "components/jira" },
  ]);
  for (const [rel, src] of [
    ["components/board/Z.tsx", "import x from '../../hooks/useX'\n"],
    ["App.tsx", "import x from './hooks/useX'\n"],
    ["hooks/useY.ts", "import x from './useX'\n"],
  ]) {
    const files = scan(tree({ ...base, [rel]: src })).singleFeature.map((s) => s.file);
    assert.deepEqual(files, ["components/ui/P.tsx"], rel);
  }
});

test("largest: top 15 by non-blank, non-comment lines, ties by path", () => {
  const code = (n) => Array.from({ length: n }, (_, i) => `const v${i} = ${i}`);
  const files = {
    "lib/c.ts": [...code(10), ...Array.from({ length: 30 }, () => "// note")].join("\n"),
    "lib/d.ts": [...code(20), "", "", "", "", ""].join("\n"),
  };
  for (let i = 0; i < 14; i++) files[`lib/t${String(i).padStart(2, "0")}.ts`] = code(1).join("\n");
  const m = scan(tree(files));
  assert.equal(m.largest.length, 15);
  assert.deepEqual(m.largest[0], { file: "lib/d.ts", lines: 20 });
  assert.deepEqual(m.largest[1], { file: "lib/c.ts", lines: 10 });
  assert.deepEqual(m.largest[2], { file: "lib/t00.ts", lines: 1 });
  assert.equal(m.largest[14].file, "lib/t12.ts");
});

/** A repo dir R holding `files`; the scan root is R/src and the tsconfig search stops at R. */
function aliasScan(files) {
  const R = tree(files);
  return { R, m: scan(path.join(R, "src"), { stopAt: R }) };
}

const usesX = { "src/components/board/A.tsx": "import x from '@/lib/x'\n", "src/lib/x.ts": "" };

test("tsconfig paths: a prefix/* alias resolves to its layer and names the source", () => {
  const { R, m } = aliasScan({ ...usesX, "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }' });
  assert.ok(edge(m, "components/board", "lib"));
  assert.equal(m.aliasSource, `tsconfig ${path.join(R, "tsconfig.json")}`);
});

test("tsconfig paths resolve against baseUrl when set", () => {
  const { m } = aliasScan({ ...usesX, "tsconfig.json": '{ "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["*"] } } }' });
  assert.ok(edge(m, "components/board", "lib"));
});

test("an exact alias key resolves whole", () => {
  const { m } = aliasScan({
    "src/components/board/A.tsx": "import c from '~cfg'\n",
    "src/lib/config.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "paths": { "~cfg": ["src/lib/config.ts"] } } }',
  });
  assert.ok(edge(m, "components/board", "lib"));
});

test("the longest matching alias prefix wins, whatever order paths lists them in", () => {
  const { m } = aliasScan({
    "src/lib/a.ts": "import x from '@/components/x'\n",
    "src/ui/x.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["src/*"], "@/components/*": ["src/ui/*"] } } }',
  });
  assert.ok(edge(m, "lib", "ui"));
});

test("a tsconfig with comments and trailing commas parses", () => {
  const { m } = aliasScan({
    ...usesX,
    "tsconfig.json": '{\n  // paths\n  "compilerOptions": { /* x */ "paths": { "@/*": ["src/*",], }, },\n}\n',
  });
  assert.ok(edge(m, "components/board", "lib"));
});

test("a tsconfig that starts with a byte order mark parses", () => {
  const { R, m } = aliasScan({ ...usesX, "tsconfig.json": '\uFEFF{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }' });
  assert.equal(m.aliasSource, `tsconfig ${path.join(R, "tsconfig.json")}`);
});

test("an unparseable tsconfig warns on stderr and scans without aliases", () => {
  const writes = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk) => (writes.push(String(chunk)), true);
  let R, m;
  try {
    ({ R, m } = aliasScan({ ...usesX, "tsconfig.json": "{ nope" }));
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(m.aliasSource, "none");
  assert.ok(writes.join("").includes(path.join(R, "tsconfig.json")));
  assert.deepEqual(m.edges, []);
});

test("no tsconfig, or one without paths, means no aliases", () => {
  const none = aliasScan(usesX).m;
  assert.equal(none.aliasSource, "none");
  assert.deepEqual(none.edges, []);
  const bare = aliasScan({ ...usesX, "tsconfig.json": '{ "compilerOptions": { "strict": true } }' }).m;
  assert.equal(bare.aliasSource, "none");
  assert.deepEqual(bare.edges, []);
});

test("baseUrl without paths resolves a bare import to its layer and names the tsconfig", () => {
  const { R, m } = aliasScan({
    "src/components/board/A.tsx": "import x from 'lib/x'\n",
    "src/lib/x.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }',
  });
  assert.ok(edge(m, "components/board", "lib"));
  assert.equal(m.aliasSource, `tsconfig ${path.join(R, "tsconfig.json")}`);
});

test("baseUrl without paths never turns a package import into a layer", () => {
  const { m } = aliasScan({
    "src/components/board/A.tsx": "import React from 'react'\nimport debounce from 'lodash/debounce'\nimport p from '@scope/pkg'\nimport x from 'lib/x'\n",
    "src/lib/x.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }',
  });
  assert.equal(m.edges.length, 1);
  assert.ok(edge(m, "components/board", "lib"));
  assert.ok(!m.edges.some((e) => /react|lodash|@scope/.test(e.to)));
});

test("a catch-all \"*\" paths key resolves an existing file and skips a package", () => {
  const { m } = aliasScan({
    "src/components/board/A.tsx": "import React from 'react'\nimport x from 'lib/x'\n",
    "src/lib/x.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "paths": { "*": ["src/*"] } } }',
  });
  assert.equal(m.edges.length, 1);
  assert.ok(edge(m, "components/board", "lib"));
});

test("paths win before baseUrl, and baseUrl still resolves a bare import paths does not match", () => {
  const { m } = aliasScan({
    "src/components/board/A.tsx": "import x from '@/lib/x'\n",
    "src/components/card/B.tsx": "import x from 'src/lib/x'\nimport React from 'react'\n",
    "src/lib/x.ts": "",
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
  });
  assert.ok(edge(m, "components/board", "lib"));
  assert.ok(edge(m, "components/card", "lib"));
  assert.equal(m.edges.length, 2);
});

test("a tsconfig.json above stopAt is never read", () => {
  // The upward search ends at stopAt: an outer project's tsconfig with matching paths must not lend this repo its aliases.
  const outer = tree({
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["repo/src/*"] } } }',
    "repo/src/components/board/A.tsx": "import x from '@/lib/x'\n",
    "repo/src/lib/x.ts": "",
  });
  const R = path.join(outer, "repo");
  const m = scan(path.join(R, "src"), { stopAt: R });
  assert.equal(m.aliasSource, "none");
  assert.deepEqual(m.edges, []);
  // Control: without the bound the same search finds the outer tsconfig, so the assertion above checks the limit.
  assert.notEqual(scan(path.join(R, "src"), { stopAt: outer }).aliasSource, "none");
});

// Five distinct non-zero totals: files 6, imports 9, type-only 2, deep relative 3, barrels 1.
const SIX = {
  "components/index.ts": "",
  "components/ui/Pill.tsx": "",
  "hooks/h.ts": "",
  "lib/x.ts": "import type { T } from '../components/ui/Pill'\n",
  "components/board/A.tsx": [
    "import a from '../../../s1'",
    "import b from '../../../s2'",
    "import c from '../../../s3'",
    "import B from '../archive/B'",
    "import React from 'react'",
    "import './a.css'",
  ].join("\n"),
  "components/archive/B.tsx": "import type { U } from '../../lib/x'\nimport h from '../../hooks/h'\n",
};
const TOTALS_LINE = /^Totals: files (\d+), imports (\d+), type-only (\d+), deep relative \(\.\.\/\.\.\/\.\.\) (\d+), barrels (\d+)$/m;
const SECTIONS = ["Layer edges", "Upward imports", "Cross-feature imports", "Single-feature shared modules", "Largest files (non-comment lines)"];
const run = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });

test("renderText: header, totals, aliases and the five sections in order", () => {
  const root = tree(SIX);
  const m = scan(root);
  assert.deepEqual(m.totals, { files: 6, imports: 9, typeOnlyImports: 2, deepRelativeImports: 3, barrelFiles: 1 });
  const text = renderText(m);
  const lines = text.split("\n");
  assert.equal(lines[0], `fe-metrics — ${root}`);
  assert.deepEqual(text.match(TOTALS_LINE).slice(1).map(Number), [6, 9, 2, 3, 1]);
  assert.equal(lines[lines.indexOf("Aliases: none") + 1], "Skipped by name: none");
  const at = SECTIONS.map((h) => lines.indexOf(h));
  assert.ok(at.every((i) => i > 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.deepEqual(lines.slice(at[1] + 1, at[2]), ["  lib → components/ui ×1 (type-only)  e.g. lib/x.ts:1", ""]);
});

test("renderText: each section prints its own rows, an edge with its count and how much of it is type-only", () => {
  // Every section's rows differ from the others', and no count equals an example's line number.
  const text = renderText(
    scan(
      tree({
        "components/board/A.tsx": "\n\n\nimport B from '../archive/B'\nimport type { T } from '../archive/B'\nimport h from '../../hooks/h'\n",
        "components/archive/B.tsx": "const a = 1\nconst b = 2\n",
        "components/ui/Pill.tsx": "",
        "hooks/h.ts": "const h = 1\n",
        "lib/x.ts": "\n\nimport type { P } from '../components/ui/Pill'\n",
      }),
    ),
  );
  assert.equal(
    text.slice(text.indexOf("Layer edges")),
    [
      "Layer edges",
      "  components/board → components/archive ×2 (1 type-only)  e.g. components/board/A.tsx:4, components/board/A.tsx:5",
      "  components/board → hooks ×1  e.g. components/board/A.tsx:6",
      "  lib → components/ui ×1 (type-only)  e.g. lib/x.ts:3",
      "",
      "Upward imports",
      "  lib → components/ui ×1 (type-only)  e.g. lib/x.ts:3",
      "",
      "Cross-feature imports",
      "  components/board → components/archive ×2 (1 type-only)  e.g. components/board/A.tsx:4, components/board/A.tsx:5",
      "",
      "Single-feature shared modules",
      "  hooks/h.ts — only components/board",
      "",
      "Largest files (non-comment lines)",
      "  components/board/A.tsx  3",
      "  components/archive/B.tsx  2",
      "  hooks/h.ts  1",
      "  lib/x.ts  1",
      "  components/ui/Pill.tsx  0",
      "",
    ].join("\n"),
  );
});

test("renderText names the folders skipped by name on one line after the aliases", () => {
  const lines = renderText(scan(tree({ "out/o.js": "", "lib/coverage/c.js": "" }))).split("\n");
  assert.equal(lines[lines.indexOf("Aliases: none") + 1], "Skipped by name: lib/coverage, out");
});

test("renderText prints none under each empty section", () => {
  const lines = renderText(scan(tree({}))).split("\n");
  for (const h of SECTIONS) assert.equal(lines[lines.indexOf(h) + 1], "  none", h);
});

test("CLI --json carries the same numbers as scan and the text output", () => {
  const root = tree(SIX);
  const json = run(["--root", root, "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed.totals, scan(root).totals);
  const text = run(["--root", root]);
  assert.equal(text.status, 0);
  assert.deepEqual(text.stdout.match(TOTALS_LINE).slice(1).map(Number), Object.values(parsed.totals));
});

test("CLI: a relative root with a trailing slash gives the absolute run's JSON", () => {
  const root = tree(SIX);
  const abs = run(["--root", root, "--json"]).stdout;
  const rel = run(["--root", `${path.basename(root)}/`, "--json"], path.dirname(root));
  assert.equal(rel.status, 0, rel.stderr);
  assert.deepEqual(JSON.parse(rel.stdout), JSON.parse(abs));
});

test("CLI: a missing root or a file root exits 1 naming the path", () => {
  const missing = run(["--root", "/nonexistent-fe-metrics"]);
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes("/nonexistent-fe-metrics"));
  const file = path.join(tree({ "f.ts": "" }), "f.ts");
  assert.equal(run(["--root", file]).status, 1);
});

test("CLI: no root, an unknown flag or a stray positional exits 2 with the usage line", () => {
  const root = tree({});
  for (const args of [[], ["--root", root, "--bogus"], ["--root", root, "extra"]]) {
    const r = run(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.ok(r.stderr.includes("usage: fe-metrics.mjs --root <dir> [--json]"), r.stderr);
  }
});

/** An outer dir whose tsconfig maps `@/*` into repo/src, around a git repo (repo/.git) that has `repoFiles`; returns the outer dir and the repo. */
function nestedRepo(repoFiles) {
  const outer = tree({
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["repo/src/*"] } } }',
    "repo/.git/HEAD": "ref: refs/heads/main\n",
    "repo/src/components/board/A.tsx": "import x from '@/lib/x'\n",
    "repo/src/lib/x.ts": "",
    ...repoFiles,
  });
  return { outer, R: path.join(outer, "repo") };
}

test("CLI: the tsconfig search stops at the repo holding --root, so a tsconfig above it is never read", () => {
  const { outer, R } = nestedRepo({});
  const r = run(["--root", path.join(R, "src"), "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout);
  assert.equal(m.aliasSource, "none");
  assert.deepEqual(m.edges, []);
  // Control: with no .git there is no repo to stop at, so the same search reaches the outer tsconfig and the assertion above checks the bound.
  fs.rmSync(path.join(R, ".git"), { recursive: true });
  assert.equal(JSON.parse(run(["--root", path.join(R, "src"), "--json"]).stdout).aliasSource, `tsconfig ${path.join(outer, "tsconfig.json")}`);
});

test("CLI: a tsconfig at the repo root itself is still read, and a .git file (a linked worktree) marks the repo too", () => {
  const { R } = nestedRepo({ "repo/tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["src/*"] } } }' });
  const m = JSON.parse(run(["--root", path.join(R, "src"), "--json"]).stdout);
  assert.equal(m.aliasSource, `tsconfig ${path.join(R, "tsconfig.json")}`);
  assert.ok(edge(m, "components/board", "lib"));
  fs.rmSync(path.join(R, ".git"), { recursive: true });
  fs.rmSync(path.join(R, "tsconfig.json"));
  fs.writeFileSync(path.join(R, ".git"), "gitdir: /elsewhere/.git/worktrees/repo\n");
  assert.equal(JSON.parse(run(["--root", path.join(R, "src"), "--json"]).stdout).aliasSource, "none");
});

test("CLI: an empty root exits 0 with zero totals", () => {
  const r = run(["--root", tree({})]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.match(TOTALS_LINE).slice(1).map(Number), [0, 0, 0, 0, 0]);
});

test("regex literals and JSX text holding /* do not open a comment", () => {
  const m = scan(
    tree({
      "components/archive/A.tsx": [
        "const a = s.replace(/\\/*$/, '')",
        "const b = /[/*]/.test(s)",
        "const P = () => <p>globs like src/*</p>",
        "const L = () => import('../board/L')",
      ].join("\n"),
    }),
  );
  assert.ok(edge(m, "components/archive", "components/board"));
  assert.deepEqual(m.largest[0], { file: "components/archive/A.tsx", lines: 4 });
});

test("a `/` that divides does not start a regex: a commented import after it is not an edge", () => {
  const m = scan(
    tree({
      "components/archive/A.tsx": ["const a = x / y; // import L from '../board/L'", "const b = (x) / 2; // import M from '../board/M'"].join("\n"),
    }),
  );
  assert.equal(edge(m, "components/archive", "components/board"), undefined);
});

test("a `/` after return, typeof or case opens a regex: a `/*` inside it does not hide the import below", () => {
  for (const kw of ["return", "typeof", "case"]) {
    const m = scan(tree({ "components/archive/A.tsx": [`function f(s) { ${kw} /[/*]/ }`, "const L = () => import('../board/L') /* end */"].join("\n") }));
    assert.ok(edge(m, "components/archive", "components/board"), kw);
  }
});

test("dot dirs, coverage and out are not scanned", () => {
  const m = scan(tree({ "lib/a.ts": "", ".next/server/x.js": "import a from '../../lib/a'\n", "coverage/c.js": "", "out/o.js": "" }));
  assert.equal(m.totals.files, 1);
  assert.deepEqual(m.edges, []);
});

test("a relative .js specifier resolves to its .ts source, so single-feature sees the hook", () => {
  const m = scan(tree({ "hooks/useX.ts": "", "components/jira/A.tsx": "import x from '../../hooks/useX.js'\n" }));
  assert.deepEqual(m.singleFeature, [{ file: "hooks/useX.ts", feature: "components/jira" }]);
});

test("a .js or .jsx specifier maps to .tsx when only the .tsx exists", () => {
  for (const spec of ["../ui/P.js", "../ui/P.jsx"]) {
    const m = scan(tree({ "components/ui/P.tsx": "", "components/runs/R.tsx": `import P from '${spec}'\n` }));
    assert.deepEqual(m.singleFeature, [{ file: "components/ui/P.tsx", feature: "components/runs" }], spec);
  }
});

test("a baseUrl or catch-all fallback .js import resolves to its .ts source and keeps its edge", () => {
  for (const config of ['{ "compilerOptions": { "baseUrl": "src" } }', '{ "compilerOptions": { "paths": { "*": ["src/*"] } } }']) {
    const { m } = aliasScan({ "src/lib/x.ts": "", "src/components/board/A.tsx": "import x from 'lib/x.js'\n", "tsconfig.json": config });
    assert.ok(edge(m, "components/board", "lib"), config);
    assert.equal(m.edges.length, 1, config);
  }
});

test("a real .js file wins over the .ts substitution", () => {
  const m = scan(tree({ "hooks/useX.js": "", "hooks/useX.ts": "", "components/jira/A.tsx": "import x from '../../hooks/useX.js'\n" }));
  assert.deepEqual(m.singleFeature, [{ file: "hooks/useX.js", feature: "components/jira" }]);
});

test("a bare .js package import with no matching file is still dropped under baseUrl", () => {
  const { m } = aliasScan({
    "src/components/board/A.tsx": "import j from 'react/jsx-runtime.js'\n",
    "tsconfig.json": '{ "compilerOptions": { "baseUrl": "src" } }',
  });
  assert.equal(m.edges.length, 0);
});

test("an import of an emitted .mjs or .cjs name is still an edge when its .mts or .cts source is on disk", () => {
  const m = scan(tree({
    "components/a.ts": "import '../lib/x.mjs'\nimport '../lib/y.cjs'\nimport '../lib/x.mts'\n",
    "lib/x.mts": "",
    "lib/y.cts": "",
  }));
  assert.equal(edge(m, "components/(root)", "lib").count, 3);
});
