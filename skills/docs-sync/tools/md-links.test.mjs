import assert from "node:assert/strict";
import { test } from "node:test";

import { blockLines, cleanTarget, linkTargets, parseLinks, resolveLinkTarget, stripCode } from "./md-links.mjs";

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
    ["src/a.ts:12", "src/a.ts"],
    ["<src/a.ts:12>", "src/a.ts"],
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

test("cleanTarget: a trailing :<digits> editor hint is dropped (src/a.ts:12 → src/a.ts)", () => {
  assert.equal(cleanTarget("src/a.ts:12"), "src/a.ts");
  assert.equal(cleanTarget("src/a.ts:12#h"), "src/a.ts");
  assert.equal(cleanTarget("src/a:b.ts"), "src/a:b.ts");
});

test("stripCode: an inline code span becomes spaces, same length, no link left", () => {
  const src = "a `[x](y.md)` b";
  const out = stripCode(src);
  assert.equal(out.length, src.length);
  assert.equal(out, "a             b");
  assert.deepEqual(linkTargets(src), []);
});

test("stripCode: a double-backtick span holding a backtick and a link is stripped", () => {
  const src = "a ``x ` [l](m.md)`` b [k](n.md)";
  const out = stripCode(src);
  assert.equal(out.length, src.length);
  assert.doesNotMatch(out, /m\.md/);
  assert.deepEqual(linkTargets(src), ["n.md"]);
});

test("stripCode: an unclosed backtick run is literal text, so its link stays", () => {
  const src = "a `[x](y.md) b";
  assert.equal(stripCode(src), src);
  assert.deepEqual(linkTargets(src), ["y.md"]);
});

test("stripCode: ``` and ~~~ fenced blocks are blanked, line count unchanged", () => {
  for (const fence of ["```", "~~~"]) {
    const src = `before [a](a.md)\n${fence}sh\n[x](inside.md)\n${fence}\nafter [b](b.md)\n`;
    const out = stripCode(src);
    assert.equal(out.length, src.length, fence);
    assert.equal(out.split("\n").length, src.split("\n").length, fence);
    assert.deepEqual(linkTargets(src), ["a.md", "b.md"], fence);
  }
});

test("stripCode: a fence closes only on the same char at least as long; an unclosed fence strips to EOF", () => {
  assert.deepEqual(linkTargets("````\n```\n~~~~\n[x](in.md)\n````\n[y](out.md)\n"), ["out.md"]);
  const src = "[a](a.md)\n```\n[x](x.md)\n\n[y](y.md)\n";
  assert.deepEqual(linkTargets(src), ["a.md"]);
  assert.equal(stripCode(src).split("\n").length, src.split("\n").length);
});

// The blank line inside each block matters: without it a backtick fence that failed to open would still be hidden, as an inline code span.
test("stripCode: a fence indented 1-3 spaces opens and closes a block", () => {
  for (const fence of ["```", "~~~"]) {
    for (const pad of [" ", "  ", "   "]) {
      const src = `- item\n\n${pad}${fence}md\n${pad}[x](x.md)\n\n${pad}[y](y.md)\n${pad}${fence}\n[z](out.md)\n`;
      assert.deepEqual(linkTargets(src), ["out.md"], JSON.stringify(pad + fence));
    }
  }
});

test("stripCode: a fence indented 4 spaces neither opens nor closes a block", () => {
  for (const fence of ["```", "~~~"]) {
    assert.deepEqual(linkTargets(`    ${fence}\n\n[x](x.md)\n`), ["x.md"], fence);
    assert.deepEqual(linkTargets(`${fence}\n[x](in.md)\n    ${fence}\n[y](still-in.md)\n${fence}\n[z](out.md)\n`), ["out.md"], fence);
  }
});

test("stripCode: a backtick fence whose info string holds a backtick does not open a fence", () => {
  assert.deepEqual(linkTargets("```a`b`\n[x](dead.md)\n"), ["dead.md"]);
  // the same info string on a tilde fence is legal, so that fence does open and hides the link
  assert.deepEqual(linkTargets("~~~a`b`\n[x](dead.md)\n~~~\n"), []);
});

test("stripCode: a closing fence with trailing text does not close the fence", () => {
  assert.deepEqual(linkTargets("```\n[x](in.md)\n``` x\n[y](still-in.md)\n```\n[z](out.md)\n"), ["out.md"]);
});

test("stripCode: a code span does not run across a blank line", () => {
  assert.deepEqual(linkTargets("a `open\n\n[x](x.md) `b`"), ["x.md"]);
});

test("stripCode: unclosed runs of two lengths around a closed one: only the closed run is a span", () => {
  assert.equal(stripCode("a ` b ``` c ``d`` e"), "a ` b ``` c       e");
  // An unclosed run says nothing about the next paragraph, where a run of its length does close.
  assert.equal(stripCode("a ` b\n\nc `d` e"), "a ` b\n\nc     e");
});

test("linkTargets: <…> targets and (…) titles end where CommonMark ends them", () => {
  const cases = [
    ["[a](<b c.md>)", ["b c.md"]],
    ["[a](x.md (t))", ["x.md"]],
    ["[a](<b\\>c.md>)", ["b>c.md"]],
    ["[a](x.md (t\\)u))", ["x.md"]],
    ["[a](x (t(u)))", []],
    ["[a](<b\nc.md>)", []],
  ];
  for (const [content, want] of cases) assert.deepEqual(linkTargets(content), want, JSON.stringify(content));
});

test("parseLinks: line, raw, path and anchor per inline link; <…> keeps spaces; a title is dropped", () => {
  assert.deepEqual(parseLinks('l1\n[a](<b c.md#h>) [d](e.md "t")\n'), [
    { line: 2, raw: "b c.md#h", path: "b c.md", anchor: "h" },
    { line: 2, raw: "e.md", path: "e.md", anchor: null },
  ]);
});

test("parseLinks: a target ending in a bare # keeps its path and has a null anchor, not an empty one", () => {
  assert.deepEqual(parseLinks("[x](a.md#)"), [{ line: 1, raw: "a.md#", path: "a.md", anchor: null }]);
});

test("parseLinks: a bare target with a space and no quoted title is not a link (CommonMark); single-quoted and (…) titles are dropped", () => {
  assert.deepEqual(parseLinks("[a](x y.md)"), []);
  assert.deepEqual(linkTargets("[a](x.md 't') [b](y.md (t)) [c]( z.md )"), ["x.md", "y.md", "z.md"]);
});

test("parseLinks: scheme links are dropped; an anchor-only link has a null path", () => {
  assert.deepEqual(parseLinks("[x](https://e.com)"), []);
  assert.deepEqual(parseLinks("[x](#top)"), [{ line: 1, raw: "#top", path: null, anchor: "top" }]);
});

test("parseLinks: the anchor is percent-decoded, raw stays as written; a malformed escape keeps the raw anchor", () => {
  assert.deepEqual(parseLinks("[a](doc.md#%C3%BCberblick)"), [{ line: 1, raw: "doc.md#%C3%BCberblick", path: "doc.md", anchor: "überblick" }]);
  assert.deepEqual(parseLinks("[m](#%E0%A4%A)"), [{ line: 1, raw: "#%E0%A4%A", path: null, anchor: "%E0%A4%A" }]);
});

test("parseLinks: links inside code spans and fences are not links", () => {
  assert.deepEqual(parseLinks("`[t](shared/types.ts)`\n```\n[u](u.md)\n```\n[v](v.md:3)"), [{ line: 5, raw: "v.md:3", path: "v.md", anchor: null }]);
});

test("parseLinks: any RFC 3986 scheme is dropped (git+ssh:, x-man-page:, s3:), but a path:line editor hint is not a scheme", () => {
  assert.deepEqual(linkTargets("[r](git+ssh://h/r.git) [t](x-man-page://ls) [u](s3://b/k) [v](ms-settings:display)"), []);
  assert.deepEqual(linkTargets("[a](a.ts:12) [b](README.md:3#h) [c](src/a.ts:7)"), ["a.ts", "README.md", "src/a.ts"]);
  assert.equal(cleanTarget("git+ssh://h/r.git"), null);
  assert.equal(cleanTarget("a.ts:12"), "a.ts");
});

test("parseLinks: a bare target keeps its balanced parentheses (a Next.js route group); an unbalanced ( is not a link", () => {
  assert.deepEqual(parseLinks("[p](app/(app)/page.tsx)"), [{ line: 1, raw: "app/(app)/page.tsx", path: "app/(app)/page.tsx", anchor: null }]);
  assert.deepEqual(linkTargets("[p](a(b(c)).md 'title') [q](q.md)"), ["a(b(c)).md", "q.md"]);
  assert.deepEqual(parseLinks("[p](a(b.md)"), []);
});

test("parseLinks: a bare target may nest 32 parentheses; one more and it is not a link", () => {
  const nested = (depth) => `${"(".repeat(depth)}a${")".repeat(depth)}`;
  assert.deepEqual(linkTargets(`[p](${nested(32)})`), [nested(32)]);
  assert.deepEqual(linkTargets(`[p](${nested(33)}) [q](q.md)`), ["q.md"]);
});

test("parseLinks: a linked image gives both targets, the outer link first", () => {
  assert.deepEqual(parseLinks("[![ci](b.svg)](docs/ci.md)"), [
    { line: 1, raw: "docs/ci.md", path: "docs/ci.md", anchor: null },
    { line: 1, raw: "b.svg", path: "b.svg", anchor: null },
  ]);
  // The inner one is on its own line, and a link after the pair is still counted from the right place.
  assert.deepEqual(parseLinks("[\n![ci](b.svg)\n](ci.md)\n[z](z.md)").map((l) => [l.line, l.raw]), [[1, "ci.md"], [2, "b.svg"], [4, "z.md"]]);
});

test("parseLinks: brackets nest in the link text; an escaped or unclosed one does not count", () => {
  assert.deepEqual(linkTargets("[a [b] c](x.md)"), ["x.md"]);
  assert.deepEqual(linkTargets("[a \\] b](x.md) [a [b](y.md)"), ["x.md", "y.md"]);
  assert.deepEqual(linkTargets("\\[a](x.md)"), []);
});

test("parseLinks: brackets inside a target are part of it, not another link", () => {
  assert.deepEqual(linkTargets("[p](app/[id](x)/page.tsx)"), ["app/[id](x)/page.tsx"]);
});

test("parseLinks: a backslash escape in a target names the plain character in path and anchor; raw stays as written", () => {
  assert.deepEqual(parseLinks("[p](a\\(b.md#c\\_d)"), [{ line: 1, raw: "a\\(b.md#c\\_d", path: "a(b.md", anchor: "c_d" }]);
});

test("parseLinks: a CRLF doc's fenced block is a fence, as in its LF copy", () => {
  const lf = "# t\n\n```sh\n# one\n\n# two\n[x](nope.md)\n```\n[y](y.md)\n";
  assert.deepEqual(parseLinks(lf.replace(/\n/g, "\r\n")), parseLinks(lf));
  assert.deepEqual(linkTargets(lf.replace(/\n/g, "\r\n")), ["y.md"]);
});

// Which links GitHub renders. The live ones are read off its renderer's output: `gh api markdown -f mode=markdown -F text=@<file>`, which stores nothing. Add a
// case the same way, by asking GitHub and not by reasoning.
const BT = "```";
const TILDE = "~~~";
const BLOCK_CASES = [
  ...[BT, TILDE].flatMap((f) => [
    [`${f} under a two-digit ordered item`, `10. x\n\n    ${f}md\n    [l](no.md)\n\n    [l2](no2.md)\n    ${f}\n\n[o](out.md)\n`, ["out.md"]],
    [`${f} under a second-level bullet`, `- a\n  - b\n\n    ${f}\n    [l](no.md)\n\n    [l2](no2.md)\n    ${f}\n    [i](in.md)\n`, ["in.md"]],
    [`${f} on the marker's own line`, `- ${f}md\n  [l](no.md)\n\n  [l2](no2.md)\n  ${f}\n- [o](out.md)\n`, ["out.md"]],
    [`${f} in a quote, ended by the quote's end`, `> ${f}md\n> [l](no.md)\n>\n> [l2](no2.md)\n[o](out.md)\n`, ["out.md"]],
    [`${f} unclosed in an item, then the margin`, `- a\n\n  ${f}\n  [l](no.md)\n\nout [o](out.md)\n`, ["out.md"]],
    [`${f} at the margin ends the item above it`, `- a\n${f}\n[l](no.md)\n\n[l2](no2.md)\n${f}\n- b\n\n   [o](out.md)\n`, ["out.md"]],
    [`${f} indented by tabs`, `-\ta\n\n\t${f}\n\t[l](no.md)\n\n\t[l2](no2.md)\n\t${f}\n\n\t[i](in.md)\n`, ["in.md"]],
  ]),
  ["indented code at the margin and in an item", "p\n\n    [l](no.md)\n\n[o](out.md)\n\n- a\n\n      [l](no2.md)\n\n    [i](in.md)\n", ["out.md", "in.md"]],
  ["indented code by tabs, in an item and a quote", "-\ta\n\n\t\t[c](no.md)\n\n>\t\t[d](no2.md)\n\n\t[e](no3.md)\n\nx [o](out.md)\n", ["out.md"]],
  ["4 spaces continue a paragraph", "para\n    [l](live.md)\n\n- a\n        [m](live2.md)\n", ["live.md", "live2.md"]],
  ["lazy lines continue a quote's paragraph", "> a\n[l](live.md)\n    [m](live2.md)\n", ["live.md", "live2.md"]],
  ["an item that starts with a blank line", "-\n\n  [a](live.md)\n\n-\n      [b](no.md)\n\n-     [c](no2.md)\n", ["live.md"]],
  ["indented lines in an HTML block are not code", "<div>\n    [a](in.md)\n</div>\n", ["in.md"]],
  // GitHub drops a footnote that nothing refers to, so each of these documents refers to its own.
  ["a footnote's second paragraph", "x[^1]\n\n[^1]: note\n\n    more [l](live.md)\n\n\tand [m](live2.md)\n", ["live.md", "live2.md"]],
  ["code in a footnote", `x[^1]\n\n[^1]: note\n\n        [l](no.md)\n\n    ${BT}\n    [l](no2.md)\n    ${BT}\n    [i](in.md)\n`, ["in.md"]],
  ["a footnote's own line: any gap, or no text", "x[^1] y[^2]\n\n[^1]:      [l](live.md)\n\n[^2]:\n\n    [m](live2.md)\n", ["live.md", "live2.md"]],
  ["a footnote right under a paragraph, and in an item", "x[^1] y[^2]\n[^1]: a\n\n    [l](live.md)\n\n- [^2]: b\n\n      [m](live2.md)\n", ["live.md", "live2.md"]],
  ["a list in a footnote", "x[^1]\n\n[^1]: - a\n\n      [l](live.md)\n\n          [m](no.md)\n", ["live.md"]],
  ["text at 3 columns ends a footnote", "x[^1]\n\n[^1]: note\n\n   [l](live.md)\n\n    [m](no.md)\n", ["live.md"]],
  ["a blank line of 2 spaces ends a footnote, one of 4 does not", "x[^1] y[^2]\n\n[^1]: a\n    \n    [l](live.md)\n\n[^2]: b\n  \n    [m](no.md)\n", ["live.md"]],
  ["a quote's blank line ends a footnote in it", "x[^1]\n\n> [^1]: note\n>\n>     [l](no.md)\n", []],
  ["a label with a space is a link's, not a footnote's", "x[^a b]\n\n[^a b]: note\n\n    [l](no.md)\n", []],
];

test("parseLinks: code is found by CommonMark's containers, not by the margin", () => {
  for (const [name, content, want] of BLOCK_CASES) assert.deepEqual(linkTargets(content), want, name);
});

test("parseLinks: the same documents in CRLF give the same links on the same lines", () => {
  for (const [name, content] of BLOCK_CASES) assert.deepEqual(parseLinks(content.replace(/\n/g, "\r\n")), parseLinks(content), name);
});

test("blockLines: one entry per line; the first line of a heading, a paragraph and an HTML block holds its source without markers", () => {
  const lines = (text) => blockLines(text).map(({ kind, text: source }) => (source === undefined ? kind : [kind, source]));
  const cases = [
    ["# a #\n\npara\nmore\n---\n***", [["heading", "a"], "blank", ["heading", "para\nmore"], "heading", "heading", "rule"]],
    ["> - ## a\n>   b\n> c", [["heading", "a"], ["text", "b\nc"], "text"]],
    [`${BT}\n\nx\n${BT}\n    y`, ["code", "code", "code", "code", "code"]],
    ["<div>\n## a\n\n<!--\n\n## b -->\nc", [["html", "<div>\n## a"], "html", "blank", ["html", "<!--\n\n## b -->"], "html", "html", ["text", "c"]]],
    ["---\ntitle: x\n---\ny", ["front", "front", "front", ["text", "y"]]],
    // Not frontmatter: a blank line follows the opening rule, or nothing closes it.
    ["---\n\n# a\n\n---", ["rule", "blank", ["heading", "a"], "blank", "rule"]],
    ["---\n# a", ["rule", ["heading", "a"]]],
  ];
  for (const [text, want] of cases) assert.deepEqual(lines(text), want, JSON.stringify(text));
});

test("blockLines: a marker nested past 32 containers is plain text", () => {
  assert.deepEqual(blockLines(`${"> ".repeat(32)}# a`).map((l) => [l.kind, l.text]), [["heading", "a"]]);
  assert.deepEqual(blockLines(`${"> ".repeat(33)}# a`).map((l) => [l.kind, l.text]), [["text", "> # a"]]);
});
