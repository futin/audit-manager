import assert from "node:assert/strict";
import { test } from "node:test";

import { blockLines, cleanTarget, linkTargets, parseLinks, resolveLinkTarget } from "./md-links.mjs";
import { GITHUB_CASES } from "./test/github-cases.mjs";

const BT = "```";

test("cleanTarget: trims, drops scheme and anchor-only links, cuts anchors, unwraps <…>, decodes", () => {
  const cases = [
    ["  docs/a.md  ", "docs/a.md"],
    ["mailto:a@b.c", null],
    ["https://x.y/z.md", null],
    ["FTP://h/x", null],
    ["//h/x.md", null],
    ["/docs/a.md", "/docs/a.md"],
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

test("cleanTarget: cuts a query", () => {
  const cases = [
    ["README.md?plain=1", "README.md"],
    ["shot.png?raw=true", "shot.png"],
    ["docs/a.md?x=1#sec", "docs/a.md"],
    ["docs/a.md#sec?x", "docs/a.md"],
    ["src/a.ts:12?plain=1", "src/a.ts"],
    ["<docs/a b.md?raw=true>", "docs/a b.md"],
    ["?plain=1", null],
  ];
  for (const [raw, want] of cases) assert.equal(cleanTarget(raw), want, JSON.stringify(raw));
});

test("cleanTarget: decodes every escape, after the cut; a malformed one leaves the whole path as written", () => {
  const cases = [
    ["C%23.md", "C#.md"],
    ["a%2Bb.md", "a+b.md"],
    ["%40x/y.md", "@x/y.md"],
    ["what%3F.md", "what?.md"],
    ["a%20b.md", "a b.md"],
    ["100%.md", "100%.md"],
    ["C%23 100%.md", "C%23 100%.md"],
  ];
  for (const [raw, want] of cases) assert.equal(cleanTarget(raw), want, JSON.stringify(raw));
});

// The guard for the whole class: a character that is special in a URL, or to this module, must not be special once it is escaped.
test("cleanTarget: any file name survives encodeURIComponent", () => {
  const ascii = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).filter((c) => c !== "/");
  const failing = [...ascii, "é", "日", "🚀"].filter((c) => cleanTarget(encodeURIComponent(`a${c}b.md`)) !== `a${c}b.md`);
  assert.deepEqual(failing, [], `misread when escaped: ${failing.join(" ")}`);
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

test("resolveLinkTarget with the audited folder: a leading / is answered relative to that folder, a doc-relative target does not change", () => {
  const cases = [
    ["/docs/guide.md", "../../docs/guide.md"],
    ["/packages/a/src/x.ts", "src/x.ts"],
    ["/packages/b/x.ts", "../b/x.ts"],
    ["src/x.ts", "docs/src/x.ts"],
    ["../../b/x.ts", "../b/x.ts"],
  ];
  for (const [target, want] of cases) assert.equal(resolveLinkTarget("docs/g.md", target, "packages/a"), want, target);
  assert.equal(resolveLinkTarget("docs/g.md", "/docs/guide.md", ""), "docs/guide.md");
});

test("cleanTarget: a trailing :<digits> editor hint is dropped (src/a.ts:12 → src/a.ts)", () => {
  assert.equal(cleanTarget("src/a.ts:12"), "src/a.ts");
  assert.equal(cleanTarget("src/a.ts:12#h"), "src/a.ts");
  assert.equal(cleanTarget("src/a:b.ts"), "src/a:b.ts");
});

test("linkTargets: a code span hides its link, also one of two backticks that holds a backtick", () => {
  assert.deepEqual(linkTargets("a `[x](y.md)` b"), []);
  assert.deepEqual(linkTargets("a ``x ` [l](m.md)`` b [k](n.md)"), ["n.md"]);
});

test("linkTargets: an unclosed backtick run is literal text, so its link stays", () => {
  assert.deepEqual(linkTargets("a `[x](y.md) b"), ["y.md"]);
});

test("linkTargets: ``` and ~~~ fenced blocks hide their links, and a link below one keeps its line", () => {
  for (const fence of ["```", "~~~"]) {
    const src = `before [a](a.md)\n${fence}sh\n[x](inside.md)\n${fence}\nafter [b](b.md)\n`;
    assert.deepEqual(parseLinks(src).map((l) => [l.line, l.path]), [[1, "a.md"], [5, "b.md"]], fence);
  }
});

test("linkTargets: a fence closes only on the same char at least as long; an unclosed fence runs to the end", () => {
  assert.deepEqual(linkTargets("````\n```\n~~~~\n[x](in.md)\n````\n[y](out.md)\n"), ["out.md"]);
  assert.deepEqual(linkTargets("[a](a.md)\n```\n[x](x.md)\n\n[y](y.md)\n"), ["a.md"]);
});

// The blank line inside each block matters: without it a backtick fence that failed to open would still be hidden, as an inline code span.
test("linkTargets: a fence indented 1-3 spaces opens and closes a block", () => {
  for (const fence of ["```", "~~~"]) {
    for (const pad of [" ", "  ", "   "]) {
      const src = `- item\n\n${pad}${fence}md\n${pad}[x](x.md)\n\n${pad}[y](y.md)\n${pad}${fence}\n[z](out.md)\n`;
      assert.deepEqual(linkTargets(src), ["out.md"], JSON.stringify(pad + fence));
    }
  }
});

test("linkTargets: a fence indented 4 spaces neither opens nor closes a block", () => {
  for (const fence of ["```", "~~~"]) {
    assert.deepEqual(linkTargets(`    ${fence}\n\n[x](x.md)\n`), ["x.md"], fence);
    assert.deepEqual(linkTargets(`${fence}\n[x](in.md)\n    ${fence}\n[y](still-in.md)\n${fence}\n[z](out.md)\n`), ["out.md"], fence);
  }
});

test("linkTargets: a backtick fence whose info string holds a backtick does not open a fence", () => {
  assert.deepEqual(linkTargets("```a`b`\n[x](dead.md)\n"), ["dead.md"]);
  // the same info string on a tilde fence is legal, so that fence does open and hides the link
  assert.deepEqual(linkTargets("~~~a`b`\n[x](dead.md)\n~~~\n"), []);
});

test("linkTargets: a closing fence with trailing text does not close the fence", () => {
  assert.deepEqual(linkTargets("```\n[x](in.md)\n``` x\n[y](still-in.md)\n```\n[z](out.md)\n"), ["out.md"]);
});

test("linkTargets: a code span does not run across a blank line", () => {
  assert.deepEqual(linkTargets("a `open\n\n[x](x.md) `b`"), ["x.md"]);
});

test("linkTargets: unclosed runs of two lengths around a closed one: only the closed run is a span", () => {
  assert.deepEqual(linkTargets("[a](a.md) ` [b](b.md) ``` [c](c.md) ``[d](d.md)`` [e](e.md)"), ["a.md", "b.md", "c.md", "e.md"]);
  // An unclosed run says nothing about the next paragraph, where a run of its length does close.
  assert.deepEqual(linkTargets("a ` b\n\nc `[d](d.md)` [e](e.md)"), ["e.md"]);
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

test("parseLinks: line, raw, path and anchor per link; <…> keeps spaces; a title is dropped", () => {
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

// The GitHub cases cannot show this: they compare paths, and what went wrong was an entry with an anchor and no path.
test("parseLinks: an address outside the repo is dropped with its anchor, also when it starts with a space written as an entity", () => {
  for (const address of ["https://e.com/p#h", "//e.com/p#h", "&#32;https://e.com/p#h", "&#32;//e.com/p#h", "&#9;&#10;https://e.com/p#h"]) {
    for (const content of [`<a href="${address}">t</a>`, `<img src="${address}">`, `[t](${address})`, `[r]\n\n[r]: ${address}`]) {
      assert.deepEqual(parseLinks(content), [], JSON.stringify(content));
    }
  }
  assert.deepEqual(parseLinks('<a href="&#32;x.md#h">t</a> <a href="&#32;#top">t</a> <a href="&#32;">t</a>'), [
    { line: 1, raw: "&#32;x.md#h", path: "x.md", anchor: "h" },
    { line: 1, raw: "&#32;#top", path: null, anchor: "top" },
  ]);
});

test("parseLinks: a hex entity is read as hex, in either case, in the path and in the anchor", () => {
  assert.deepEqual(parseLinks("[t](&#x41;&#X4a;.md#h&#x69;)"), [{ line: 1, raw: "&#x41;&#X4a;.md#h&#x69;", path: "AJ.md", anchor: "hi" }]);
  assert.deepEqual(parseLinks("[t](a&#x23;b.md)"), [{ line: 1, raw: "a&#x23;b.md", path: "a", anchor: "b.md" }]);
});

// String.fromCodePoint throws a RangeError past U+10FFFF, and any doc of an untrusted repo may hold such an entity.
test("parseLinks: entity 0 and a code above U+10FFFF read as U+FFFD and never throw; U+10FFFF itself is kept", () => {
  for (const entity of ["&#0;", "&#x0;", "&#1114112;", "&#9999999;", "&#x110000;", "&#xffffff;"]) {
    assert.deepEqual(parseLinks(`${entity} text [t](a${entity}b.md)`), [{ line: 1, raw: `a${entity}b.md`, path: "a\ufffdb.md", anchor: null }], entity);
  }
  for (const entity of ["&#1114111;", "&#x10ffff;"]) assert.deepEqual(linkTargets(`[t](a${entity}b.md)`), [`a\u{10ffff}b.md`], entity);
});

test("parseLinks: the anchor is percent-decoded, raw stays as written; a malformed escape keeps the raw anchor", () => {
  assert.deepEqual(parseLinks("[a](doc.md#%C3%BCberblick)"), [{ line: 1, raw: "doc.md#%C3%BCberblick", path: "doc.md", anchor: "überblick" }]);
  assert.deepEqual(parseLinks("[m](#%E0%A4%A)"), [{ line: 1, raw: "#%E0%A4%A", path: null, anchor: "%E0%A4%A" }]);
});

// `?plain=1` opens a Markdown file as source on GitHub, where `#L10` is a line. Without it the page is rendered and only a heading can answer.
test("parseLinks: a line anchor of the source view is no heading anchor; any other anchor is kept", () => {
  const cases = [
    ["README.md?plain=1#L10", "README.md", null],
    ["README.md?plain=1#L10-L20", "README.md", null],
    ["README.md?plain=1#L1C2-L3C4", "README.md", null],
    ["README.md?raw=true&plain=1#L3", "README.md", null],
    ["README.md?plain=1#install", "README.md", "install"],
    ["README.md?plain=10#L3", "README.md", "L3"],
    ["README.md#L10", "README.md", "L10"],
    ["?plain=1#L10", null, null],
  ];
  for (const [raw, path, anchor] of cases) assert.deepEqual(parseLinks(`[a](${raw})`), [{ line: 1, raw, path, anchor }], raw);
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

test("parseLinks: a used definition gives one entry, on its own line, however often it is used", () => {
  assert.deepEqual(parseLinks('x\n\n[t][r] and [r]\n\n[r]: a.md#h "T"'), [{ line: 5, raw: "a.md#h", path: "a.md", anchor: "h" }]);
  // Definitions and the text under them are one paragraph, and the entries stand in document order.
  assert.deepEqual(parseLinks("> [r]:\n>   <a\\_b.md>\n> [s]: s.md\n> [x](x.md) [s]\n\n[r]").map((l) => [l.line, l.raw, l.path]), [
    [1, "a\\_b.md", "a_b.md"], [3, "s.md", "s.md"], [4, "x.md", "x.md"],
  ]);
});

test("parseLinks: <a href> and <img src> stand on their tag's line, and raw is the attribute's value on one line", () => {
  assert.deepEqual(parseLinks('<p>\n<img src="a.png">\n</p>'), [{ line: 2, raw: "a.png", path: "a.png", anchor: null }]);
  assert.deepEqual(parseLinks('a\n<a\nhref=" b&amp;c.md#h ">t</a> [x](x.md)'), [
    { line: 2, raw: "b&amp;c.md#h", path: "b&c.md", anchor: "h" },
    { line: 3, raw: "x.md", path: "x.md", anchor: null },
  ]);
  assert.deepEqual(parseLinks('<a href="a\nb.md">t</a>'), [{ line: 1, raw: "a b.md", path: "a\nb.md", anchor: null }]);
  assert.deepEqual(parseLinks('<a href="https://e.com">t</a> <a href>t</a> <a href="">t</a> <a name="n">t</a> <a href="#top">t</a>'), [
    { line: 1, raw: "#top", path: null, anchor: "top" },
  ]);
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

// What GitHub links to, case by case; provenance.test.mjs holds the anchors of the same cases.
for (const { name, markdown, links, ours } of GITHUB_CASES) {
  if (!links) continue;
  test(`parseLinks reads what GitHub links to: ${name}`, () => {
    const found = parseLinks(markdown);
    const targets = new Set(found.filter((link) => link.path !== null).map(({ path, anchor }) => (anchor === null ? path : `${path}#${anchor}`)));
    assert.deepEqual(targets, new Set(ours?.links ?? links));
    assert.deepEqual(parseLinks(markdown.replace(/\n/g, "\r\n")), found, "CRLF");
  });
}

test("the GitHub cases: names are unique, and each value of `ours` differs from GitHub's and has a reason", () => {
  assert.equal(new Set(GITHUB_CASES.map((c) => c.name)).size, GITHUB_CASES.length);
  for (const { name, links, slugs, ids, ours, why } of GITHUB_CASES) {
    assert.ok(links || slugs, `${name}: checks nothing`);
    assert.equal(Boolean(why), Boolean(ours), `${name}: \`ours\` and \`why\` go together`);
    for (const [field, value] of Object.entries(ours ?? {})) {
      const github = { links, slugs, ids }[field];
      assert.ok(github, `${name}: ours.${field} stands beside no value of GitHub's`);
      const [mine, theirs] = field === "slugs" ? [value, github] : [new Set(value), new Set(github)];
      assert.notDeepEqual(mine, theirs, `${name}: ours.${field} is GitHub's value, so the exception can go`);
    }
  }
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
