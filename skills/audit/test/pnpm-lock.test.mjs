import assert from "node:assert/strict";
import { test } from "node:test";

import { parsePnpmLock, UnsupportedLock } from "../pnpm-lock.mjs";

/** A whole lockfile from its body: the version line plus whatever sections the case is about. */
const lock = (body, version = "'9.0'") => `lockfileVersion: ${version}\n\n${body}`;

/** One root importer whose `dependencies` hold the given entry lines. */
const rootDeps = (entries) => lock(`importers:\n\n  .:\n    dependencies:\n${entries}`);

const TWO_IMPORTERS = lock(`settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      '@scope/a':
        specifier: ^1.0.0
        version: 1.0.1
      eslint:
        specifier: ^9.0.0
        version: 9.39.5

  apps/web:
    dependencies:
      react:
        specifier: ^18.0.0
        version: 18.3.1
    optionalDependencies:
      fsevents:
        specifier: ^2.3.0
        version: 2.3.3
    devDependencies:
      vite:
        specifier: ^5.4.0
        version: 5.4.21
    someFutureDependencies:
      ghost:
        specifier: ^4.0.0
        version: 4.0.4

packages:

  react@18.3.1:
    resolution: {integrity: sha512-x==}
`);

test("parsePnpmLock: every importer's direct dependencies, with dev only for devDependencies and unknown groups left out", () => {
  const { version, importers } = parsePnpmLock(TWO_IMPORTERS);
  assert.equal(version, "9.0");
  assert.deepEqual(importers, [
    {
      dir: ".",
      deps: [
        { name: "@scope/a", pkg: "@scope/a", version: "1.0.1", dev: true },
        { name: "eslint", pkg: "eslint", version: "9.39.5", dev: true },
      ],
    },
    {
      dir: "apps/web",
      deps: [
        { name: "react", pkg: "react", version: "18.3.1", dev: false },
        { name: "fsevents", pkg: "fsevents", version: "2.3.3", dev: false },
        { name: "vite", pkg: "vite", version: "5.4.21", dev: true },
      ],
    },
  ]);
});

test("parsePnpmLock: a peer suffix is not part of the version", () => {
  const { importers } = parsePnpmLock(
    rootDeps("      zustand:\n        specifier: ^18.0.0\n        version: 18.3.1(react@18.3.1)(zod@3.0.0)\n"),
  );
  assert.deepEqual(importers[0].deps, [{ name: "zustand", pkg: "zustand", version: "18.3.1", dev: false }]);
});

for (const version of [
  "link:../x",
  "file:x.tgz",
  "https://codeload.github.com/futin/ui-kit/tar.gz/f4992bba(react@18.3.1)",
  "git+ssh://git@github.com/o/r.git#abc",
]) {
  test(`parsePnpmLock: ${version.split(":")[0]}: is no registry version`, () => {
    const { importers } = parsePnpmLock(rootDeps(`      x:\n        specifier: any\n        version: ${version}\n`));
    assert.deepEqual(importers[0].deps, [{ name: "x", pkg: "x", version: null, dev: false }]);
  });
}

test("parsePnpmLock: an npm alias keeps its manifest key as name and the registry name as pkg", () => {
  const { importers } = parsePnpmLock(
    rootDeps(`      foo:
        specifier: npm:bar@^1
        version: bar@1.2.3
      sfoo:
        specifier: npm:@s/bar@^1
        version: '@s/bar@1.2.4(react@18.3.1)'
`),
  );
  assert.deepEqual(importers[0].deps, [
    { name: "foo", pkg: "bar", version: "1.2.3", dev: false },
    { name: "sfoo", pkg: "@s/bar", version: "1.2.4", dev: false },
  ]);
});

const DEP_A = "      a:\n        specifier: ^1.0.0\n        version: 1.0.0\n";

test("parsePnpmLock: deprecated messages come out as one line, whatever scalar style they use", () => {
  const { deprecated } = parsePnpmLock(
    `${rootDeps(DEP_A)}
packages:

  a@1.0.0:
    resolution: {integrity: sha512-a==}
    engines: {node: '>=12'}
    deprecated: Use b: it is better
    hasBin: true

  a@2.0.0:
    resolution: {integrity: sha512-b==}

  '@s/quoted@1.0.0':
    deprecated: 'It''s over: use c'

  double@1.0.0:
    deprecated: "say \\"no\\""

  folded@1.0.0:
    deprecated: >-
      first line

      second line
    hasBin: true

  literal@1.0.0:
    deprecated: |-
      one
      two: three

snapshots:

  ghost@1.0.0:
    deprecated: not a packages entry
`,
  );
  assert.deepEqual(
    [...deprecated],
    [
      ["a@1.0.0", "Use b: it is better"],
      ["@s/quoted@1.0.0", "It's over: use c"],
      ["double@1.0.0", 'say "no"'],
      ["folded@1.0.0", "first line second line"],
      ["literal@1.0.0", "one two: three"],
    ],
  );
});

test("parsePnpmLock: a document that holds only pnpm itself is ignored, its packages too", () => {
  const text = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies: {}
    packageManagerDependencies:
      pnpm:
        specifier: 12.3.4
        version: 12.3.4

packages:

  pnpm@12.3.4:
    deprecated: from the first document

---
${rootDeps(DEP_A)}
packages:

  a@1.0.0:
    deprecated: from the second document
`;
  const { importers, deprecated } = parsePnpmLock(text);
  assert.deepEqual(importers, [{ dir: ".", deps: [{ name: "a", pkg: "a", version: "1.0.0", dev: false }] }]);
  assert.deepEqual([...deprecated], [["a@1.0.0", "from the second document"]]);
});

test("parsePnpmLock: any 9.x is read, anything else is unsupported", () => {
  assert.equal(parsePnpmLock(lock("importers: {}\n", "9.1")).version, "9.1");
  const refuses = (text, message) => assert.throws(() => parsePnpmLock(text), (e) => e instanceof UnsupportedLock && e.message === message);
  refuses(lock("importers: {}\n", "'6.0'"), "6.0");
  refuses("", "no lockfileVersion");
});

test("parsePnpmLock: CRLF reads as LF does", () => {
  const text = `${TWO_IMPORTERS}\n  old@1.0.0:\n    deprecated: >-\n      gone\n      now\n`;
  const lf = parsePnpmLock(text);
  assert.deepEqual([...lf.deprecated], [["old@1.0.0", "gone now"]]);
  assert.deepEqual(parsePnpmLock(text.replace(/\n/g, "\r\n")), lf);
});

test("parsePnpmLock: no importers, and an importer without dependencies, are both fine", () => {
  assert.deepEqual(parsePnpmLock(lock("importers: {}\n")), { version: "9.0", importers: [], deprecated: new Map() });
  assert.deepEqual(parsePnpmLock(lock(`importers:\n\n  .: {}\n\n  apps/a:\n    dependencies:\n${DEP_A}`)).importers, [
    { dir: ".", deps: [] },
    { dir: "apps/a", deps: [{ name: "a", pkg: "a", version: "1.0.0", dev: false }] },
  ]);
});
