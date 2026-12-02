import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanTarget, linkTargets, resolveLinkTarget } from "../md-links.mjs";

test("cleanTarget: trims, drops scheme and anchor-only links, cuts anchors, unwraps <…>, decodes", () => {
  const cases = [
    ["  docs/a.md  ", "docs/a.md"],
    ["mailto:a@b.c", null],
    ["https://x.y/z.md", null],
    ["FTP://h/x", null],
    ["#top", null],
    ["docs/a.md#sec", "docs/a.md"],
    ["<docs/a b.md>", "docs/a b.md"],
    ["docs/a%20b.md", "docs/a b.md"],
    ["docs/100%.md", "docs/100%.md"],
    ["httpdocs/x.md", "httpdocs/x.md"],
    ["", null],
  ];
  for (const [raw, want] of cases) assert.equal(cleanTarget(raw), want, JSON.stringify(raw));
});

test("linkTargets: document order, duplicates kept, non-path links dropped, no shared regex state", () => {
  const content = "[a](x.md) [b](mailto:q@r.s) [c](x.md) [d](#h) [e](<y z.md>)";
  assert.deepEqual(linkTargets(content), ["x.md", "x.md", "y z.md"]);
  assert.deepEqual(linkTargets(content), ["x.md", "x.md", "y z.md"]);
});

test("resolveLinkTarget: leading / is the repo root, anything else is doc-relative, normalized", () => {
  const cases = [
    ["docs/sub/g.md", "/docs/run-json.md", "docs/run-json.md"],
    ["docs/sub/g.md", "../run-json.md", "docs/run-json.md"],
    ["README.md", "docs/x.md", "docs/x.md"],
    ["docs/g.md", "./a/../b.md", "docs/b.md"],
    ["README.md", "../out.md", "../out.md"],
  ];
  for (const [docRel, target, want] of cases) assert.equal(resolveLinkTarget(docRel, target), want, `${docRel} → ${target}`);
});
