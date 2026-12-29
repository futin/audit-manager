// path-inside.mjs: whether a path leaves its root, by the rule every script shares. The cases use POSIX paths, so a target on another Windows drive (for which
// path.relative returns an absolute path) is not covered here: nothing on Linux or macOS can produce one. The module's check for it must stay.
import assert from "node:assert/strict";
import { test } from "node:test";

import { relativeInside } from "../path-inside.mjs";

const CASES = [
  ["/r", "/r", ""],
  ["/r", "/r/a/b", "a/b"],
  ["/r/", "/r/a", "a"],
  ["/r", "/r/..cov.json", "..cov.json"],
  ["/r", "/r/..probe/x", "..probe/x"],
  ["/r", "/r/...", "..."],
  ["/r", "/", null],
  ["/r", "/r2", null],
  ["/r", "/x/y", null],
  ["/r", "/r/a/../..", null],
  ["/", "/a", "a"],
];

for (const [root, target, expected] of CASES) {
  test(`relativeInside(${root}, ${target}) is ${JSON.stringify(expected)}`, () => assert.equal(relativeInside(root, target), expected));
}
