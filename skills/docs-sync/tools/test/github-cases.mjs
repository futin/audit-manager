// What GitHub makes of a set of small documents: the one table that docs-sync's Markdown reader is held to. Every value was read off GitHub's own renderer and
// not derived from a spec. To add a case, write its `name` and `markdown` with empty values and run `node test/github-markdown-check.mjs` at the repo root: it
// asks GitHub, and prints each value that differs from the recorded one.
//
// A case holds any of these; what it leaves out is not checked:
//   links   the targets GitHub links to or loads, in any order and each once, percent-decoded: no URL with a scheme or a leading `//`, no anchor on the page
//   slugs   the anchors of its headings, in the page's order
//   ids     the anchors that come from an `id` or a `name`, in any order; none when a case has `slugs` and no `ids`
//   ours    `{ links?, slugs?, ids? }`: what we read instead, where we differ on purpose, with the reason in `why`. A test fails when it equals GitHub's value,
//           so an exception goes away once it is fixed.
//
// Not here: frontmatter. GitHub hides it in a file, but the API reads it as Markdown.
const BT = "```";
const TILDE = "~~~";
const R = "\n\n[r]: http://e.com\n";
const D = "\n\n[r]: a.md\n";

export const GITHUB_CASES = [
  // Which anchors a document has.
  { name: "emphasis in a heading", markdown: "# _Foo_ bar", slugs: ["foo-bar"] },
  { name: "strong in a heading", markdown: "# __init__ file", slugs: ["init-file"] },
  { name: "underscores inside a word", markdown: "# snake_case_name", slugs: ["snake_case_name"] },
  { name: "an underscore that opens nothing", markdown: "# _foo_bar", slugs: ["_foo_bar"] },
  { name: "strong that cannot close inside a word", markdown: "# __a__b _c_", slugs: ["__a__b-c"] },
  { name: "strong emphasis and a leading underscore", markdown: "# ***x*** _y_z", slugs: ["x-_y_z"] },
  { name: "a code span keeps its underscores", markdown: "# `_code_` x", slugs: ["_code_-x"] },
  { name: "escaped underscores", markdown: "# \\_esc\\_ y", slugs: ["_esc_-y"] },
  { name: "three kinds of emphasis", markdown: "# *a* **b** ~~c~~", slugs: ["a-b-c"] },
  { name: "an entity in a heading", markdown: "# A &amp; B", slugs: ["a--b"] },
  { name: "a no-break space, a symbol and a numeric entity", markdown: "# x&nbsp;y &copy; &#65;", slugs: ["xy--a"] },
  { name: "angle brackets that are no tag", markdown: "# 1 < 2 > 0", slugs: ["1--2--0"] },
  { name: "a tag inside a word", markdown: "# ci-fix-r<n>.json", slugs: ["ci-fix-rjson"] },
  { name: "an id at a heading's end", markdown: "# Foo <a id=\"in\"></a>", slugs: ["foo-"], ids: ["in"] },
  { name: "a name at a heading's start", markdown: "# <a name=\"lead\"></a>Lead", slugs: ["lead"], ids: ["lead"] },
  { name: "an image in a heading", markdown: "# ![alt](x.png) Pic", slugs: ["-pic"] },
  { name: "a reference in a heading", markdown: "# [Ref][r] t" + R, slugs: ["ref-t"] },
  { name: "a reference with no definition in a heading", markdown: "# [no][such] w" + R, slugs: ["nosuch-w"] },
  { name: "nested brackets and parentheses in a heading", markdown: "# [a [b]](u(v)) c", slugs: ["a-b-c"] },
  { name: "an autolink in a heading", markdown: "# <https://x.y/z>", slugs: ["httpsxyz"] },
  { name: "an emoji's short name", markdown: "# :rocket: Go", slugs: ["rocket-go"] },
  { name: "a closing run after a kept #", markdown: "# C# #", slugs: ["c"] },
  { name: "an underlined heading of two lines", markdown: "Two\nlines\n-----", slugs: ["twolines"] },
  { name: "a repeated slug, one of them taken", markdown: "# Notes\n# Notes-1\n# Notes", slugs: ["notes", "notes-1", "notes-2"] },
  { name: "a raw heading", markdown: "<h2>Raw Html_x</h2>", slugs: ["raw-html_x"] },
  { name: "a raw heading with an id", markdown: "<h2 id=\"own\">Own one</h2>", slugs: ["own-one"], ids: ["own"] },
  // Emphasis: which `_` pairs with which, across `*`, `~~`, a link's text and a run that is only partly used.
  { name: "`_` across `*`", markdown: "# *a _b* c_", slugs: ["a-_b-c_"] },
  { name: "`_` across `~~`", markdown: "# ~~a _b~~ c_", slugs: ["a-_b-c_"] },
  { name: "a run that is only partly used, at the start", markdown: "# __a_ b", slugs: ["_a-b"] },
  { name: "a run that is only partly used, at the end", markdown: "# ___a__ b_", slugs: ["a-b"] },
  { name: "underscores beside quotes", markdown: "# a_\"b\"_c", slugs: ["a_b_c"] },
  { name: "an underscore that opens inside a link's text", markdown: "# [_a](http://u.com) b_", slugs: ["_a-b_"] },
  { name: "an underscore that closes inside a link's text", markdown: "# _a [b_](http://u.com) c_", slugs: ["a-b_-c"] },
  // Links and images.
  { name: "images in headings, one with no definition", markdown: "# ![alt]() a\n# ![alt][r] b\n# ![r] c\n# ![no] d" + R, slugs: ["-a", "-b", "-c", "no-d"] },
  { name: "a link in a link's text in a heading", markdown: "# [a [b](http://u.com) c](http://v.com) d", slugs: ["a-b-chttpvcom-d"] },
  { name: "a linked image in a heading", markdown: "# [![i](x.png)](http://v.com) e", slugs: ["-e"] },
  {
    name: "collapsed and full references, the definition in a list in a quote",
    markdown: "# [Foo][] x\n# [t][FOO  bar] y\n\n> - [foo bar]: http://e.com\n",
    slugs: ["foo-x", "t-y"],
  },
  // Code spans, tags and characters.
  { name: "code spans in headings, closed or not", markdown: "# a `` `x` `` b\n# a ` b\n# \\`` a `\n# a ` ` b", slugs: ["a-x-b", "a--b", "a", "a---b"] },
  { name: "a code span over the lines of a heading", markdown: "a `b\nc` d\n---", slugs: ["a-b-c-d"] },
  {
    name: "an address, a comment, a declaration, and tags that are none",
    markdown: "# <me@x.yz> k\n# a <!-- x --> d\n# a <1b> d\n# a <br/> d\n# a <b c=\"<x>\"> d\n# a <b c=> d\n# a<!x y> b",
    slugs: ["mexyz-k", "a--d", "a-1b-d", "a--d-1", "a--d-2", "a-b-c-d", "ax-y-b"],
  },
  {
    name: "a tab, no-break spaces and digits that are not decimal",
    markdown: "# a\tb\n# a\u00a0b\n# \u00a0 lead\n# x² ½ ⅷ",
    slugs: ["ab", "ab-1", "-lead", "x--ⅷ"],
  },
  // Which lines are headings.
  {
    name: "headings indented, in a quote and in lists",
    markdown: "   ## Three\n\n    ## Four\n\n> ## Quoted\n\n- ## In list\n\n1. ## In ol",
    slugs: ["three", "quoted", "in-list", "in-ol"],
  },
  { name: "empty headings", markdown: "# t\n\n#\n\n##   \n\n# #", slugs: ["t"] },
  { name: "underlined headings, and rules that are none", markdown: "Setup\n=\n\nTwo\n-\n\nx\n\n---\n\n- item\n---\n\n> quote\n---", slugs: ["setup", "two"] },
  { name: "underlined headings in a list", markdown: "- foo\n  ---\n\n- a\n\n  b\n  ===", slugs: ["foo", "b"] },
  { name: "a heading under a table", markdown: "| a | b |\n|---|---|\n| c | d |\n---\n\nafter\n---", slugs: ["after"] },
  { name: "a row that is no table", markdown: "| a |\n---", slugs: ["-a-"] },
  { name: "a definition over a rule", markdown: "[r]: http://e.com\n---", slugs: [] },
  { name: "a definition with a title over lines, then a heading", markdown: "[r]: http://e.com\n'multi\nline'\nHead\n===", slugs: ["head"] },
  { name: "an HTML block hides a heading until a blank line", markdown: "<div>\n## no\n</div>\n\n<div>\n\n## yes\n\n</div>", slugs: ["yes"] },
  { name: "a comment block hides headings until it closes", markdown: "<!--\n## no\n\n## no2\n--> t\n## yes", slugs: ["yes"] },
  { name: "a <pre> block hides headings until it closes", markdown: "<pre>\n## no\n\n## no2\n</pre>\n## yes", slugs: ["yes"] },
  { name: "which ordered items end a paragraph", markdown: "para\n2. ## no\n\npara\n1. ## yes", slugs: ["yes"] },
  { name: "which list items hold a heading", markdown: "- a\n<b>\n## no\n\n- \n      \n    ## yes", slugs: ["yes"] },
  {
    name: "headings and an id in a footnote",
    markdown: "x[^1]\n\n[^1]: ## first\n\n    ## in\n\n    <a id=\"q\"></a>\n\n    Two\n    ---\n\n        ## code\n\n## out",
    slugs: ["out", "first", "in", "two"], ids: ["q"],
    ours: { slugs: ["first", "in", "two", "out"] },
    why: "GitHub moves the footnotes to the end of the page; the order matters only to headings of the same text, for which one gets the `-1`",
  },
  {
    name: "raw headings in an HTML block and in text",
    markdown: "<div align=\"center\">\n  <h1>Title `x` _y_ &amp; z</h1>\n</div>\n\ntext <h2>mid _a_ b</h2>\n\n<h3> pad </h3>",
    slugs: ["title-x-_y_--z", "mid-a-b", "-pad-"],
  },

  // Which lines are code, by CommonMark's containers and not by the margin.
  ...[BT, TILDE].flatMap((f) => [
    {
      name: `${f} under a two-digit ordered item`,
      markdown: `10. x\n\n    ${f}md\n    [l](no.md)\n\n    [l2](no2.md)\n    ${f}\n\n[o](out.md)\n`,
      links: ["out.md"],
    },
    {
      name: `${f} under a second-level bullet`,
      markdown: `- a\n  - b\n\n    ${f}\n    [l](no.md)\n\n    [l2](no2.md)\n    ${f}\n    [i](in.md)\n`,
      links: ["in.md"],
    },
    { name: `${f} on the marker's own line`, markdown: `- ${f}md\n  [l](no.md)\n\n  [l2](no2.md)\n  ${f}\n- [o](out.md)\n`, links: ["out.md"] },
    { name: `${f} in a quote, ended by the quote's end`, markdown: `> ${f}md\n> [l](no.md)\n>\n> [l2](no2.md)\n[o](out.md)\n`, links: ["out.md"] },
    { name: `${f} unclosed in an item, then the margin`, markdown: `- a\n\n  ${f}\n  [l](no.md)\n\nout [o](out.md)\n`, links: ["out.md"] },
    { name: `${f} at the margin ends the item above it`, markdown: `- a\n${f}\n[l](no.md)\n\n[l2](no2.md)\n${f}\n- b\n\n   [o](out.md)\n`, links: ["out.md"] },
    { name: `${f} indented by tabs`, markdown: `-\ta\n\n\t${f}\n\t[l](no.md)\n\n\t[l2](no2.md)\n\t${f}\n\n\t[i](in.md)\n`, links: ["in.md"] },
  ]),
  {
    name: "indented code at the margin and in an item",
    markdown: "p\n\n    [l](no.md)\n\n[o](out.md)\n\n- a\n\n      [l](no2.md)\n\n    [i](in.md)\n",
    links: ["out.md", "in.md"],
  },
  {
    name: "indented code by tabs, in an item and a quote",
    markdown: "-\ta\n\n\t\t[c](no.md)\n\n>\t\t[d](no2.md)\n\n\t[e](no3.md)\n\nx [o](out.md)\n",
    links: ["out.md"],
  },
  { name: "4 spaces continue a paragraph", markdown: "para\n    [l](live.md)\n\n- a\n        [m](live2.md)\n", links: ["live.md", "live2.md"] },
  { name: "lazy lines continue a quote's paragraph", markdown: "> a\n[l](live.md)\n    [m](live2.md)\n", links: ["live.md", "live2.md"] },
  { name: "an item that starts with a blank line", markdown: "-\n\n  [a](live.md)\n\n-\n      [b](no.md)\n\n-     [c](no2.md)\n", links: ["live.md"] },
  { name: "indented lines in an HTML block", markdown: "<div>\n    [a](in.md)\n</div>\n", links: [] },
  // GitHub drops a footnote that nothing refers to, so each of these documents refers to its own.
  { name: "a footnote's second paragraph", markdown: "x[^1]\n\n[^1]: note\n\n    more [l](live.md)\n\n\tand [m](live2.md)\n", links: ["live.md", "live2.md"] },
  {
    name: "code in a footnote",
    markdown: `x[^1]\n\n[^1]: note\n\n        [l](no.md)\n\n    ${BT}\n    [l](no2.md)\n    ${BT}\n    [i](in.md)\n`,
    links: ["in.md"],
  },
  {
    name: "a footnote's own line: any gap, or no text",
    markdown: "x[^1] y[^2]\n\n[^1]:      [l](live.md)\n\n[^2]:\n\n    [m](live2.md)\n",
    links: ["live.md", "live2.md"],
  },
  {
    name: "a footnote right under a paragraph, and in an item",
    markdown: "x[^1] y[^2]\n[^1]: a\n\n    [l](live.md)\n\n- [^2]: b\n\n      [m](live2.md)\n",
    links: ["live.md", "live2.md"],
  },
  { name: "a list in a footnote", markdown: "x[^1]\n\n[^1]: - a\n\n      [l](live.md)\n\n          [m](no.md)\n", links: ["live.md"] },
  { name: "text at 3 columns ends a footnote", markdown: "x[^1]\n\n[^1]: note\n\n   [l](live.md)\n\n    [m](no.md)\n", links: ["live.md"] },
  {
    name: "a blank line of 2 spaces ends a footnote, one of 4 does not",
    markdown: "x[^1] y[^2]\n\n[^1]: a\n    \n    [l](live.md)\n\n[^2]: b\n  \n    [m](no.md)\n",
    links: ["live.md"],
  },
  { name: "a quote's blank line ends a footnote in it", markdown: "x[^1]\n\n> [^1]: note\n>\n>     [l](no.md)\n", links: [] },
  { name: "a label with a space is a link's, not a footnote's", markdown: "x[^a b]\n\n[^a b]: note\n\n    [l](no.md)\n", links: ["note"] },

  // References. The definition may stand anywhere in the document.
  { name: "a full reference", markdown: "[t][r]" + D, links: ["a.md"] },
  { name: "a collapsed reference", markdown: "[r][]" + D, links: ["a.md"] },
  { name: "a shortcut reference", markdown: "[r]" + D, links: ["a.md"] },
  { name: "a reference as an image", markdown: "![i][r]" + D, links: ["a.md"] },
  { name: "a reference in a heading's text", markdown: "# [t][r]" + D, links: ["a.md"], slugs: ["t"] },
  { name: "a reference in a task list box", markdown: "- [x] t\n\n[x]: a.md\n", links: ["a.md"] },
  { name: "a reference in a table", markdown: "| h |\n|---|\n| [r] |" + D, links: ["a.md"] },
  { name: "a reference in a footnote", markdown: "x[^1]\n\n[^1]: n [r]" + D, links: ["a.md"] },
  { name: "a reference in a link's text", markdown: "[a [r] b](x.md)" + D, links: ["a.md"] },
  { name: "a definition in a list item", markdown: "[r]\n\n- [r]: a.md\n", links: ["a.md"] },
  { name: "a definition in a quote", markdown: "[r]\n\n> [r]: a.md\n", links: ["a.md"] },
  { name: "a definition over lines, its target in angle brackets", markdown: "[r]\n\n[r]:\n  <a b.md#h>\n  'multi\nline'\n", links: ["a b.md#h"] },
  { name: "a label in another case, its space over a line", markdown: "[R  r]\n\n[r\nr]: a.md\n", links: ["a.md"] },
  { name: "a reference before parentheses that make no target", markdown: "[r](not a link)" + D, links: ["a.md"] },
  { name: "two references in a row", markdown: "[a][r][s]\n\n[r]: a.md\n[s]: b.md\n", links: ["a.md", "b.md"] },
  { name: "the first of two definitions wins", markdown: "[r]: a.md\n[r]: b.md\n\n[r]", links: ["a.md"] },
  { name: "a definition that nothing uses", markdown: "[t](x.md)" + D, links: ["x.md"] },
  { name: "a definition cannot interrupt a paragraph", markdown: "text\n[r]: no.md\n\n[r]", links: [] },
  { name: "a definition in a fence", markdown: `[r]\n\n${BT}\n[r]: a.md\n${BT}\n`, links: [] },
  { name: "a reference in a code span", markdown: "`[r]`" + D, links: [] },
  { name: "an escaped reference", markdown: "\\[r]" + D, links: [] },
  { name: "a reference to a label with no definition, though its text has one", markdown: "[r][zz]" + D, links: [] },
  { name: "a reference with no definition", markdown: "[no][such]", links: [] },
  // Comments and other markup that shows nothing.
  { name: "a comment block", markdown: "<!--\n[t](x.md)\n-->\n\n[o](out.md)", links: ["out.md"] },
  { name: "a comment block that never closes", markdown: "<!--\n[t](x.md)\n\n[u](y.md)\n", links: [] },
  { name: "a comment in text", markdown: "text <!-- [c](c.md) --> tail", links: [] },
  { name: "a comment in text ends with its paragraph", markdown: "a <!-- [l](l.md)\n\n[m](m.md) --> b", links: ["l.md", "m.md"] },
  { name: "a comment that holds a link's closing bracket", markdown: "[a <!-- ] --> b](x.md)", links: ["x.md"] },
  { name: "a processing instruction, a declaration and CDATA in text", markdown: "a <?p [t](x.md) ?> <!X [t](y.md)> <![CDATA[ [t](z.md) ]]> b", links: [] },
  // HTML.
  { name: "a <div> block", markdown: "<div>\n[t](x.md)\n</div>\n", links: [] },
  { name: "a <script> block", markdown: "<script>\n[t](x.md)\n</script>\n", links: [] },
  { name: "a <pre> block", markdown: "<pre>\n[t](x.md)\n</pre>\n", links: [] },
  { name: "a lone tag on its line starts a block, a tag before text does not", markdown: "<b>\n[t](no.md)\n</b>\n\n<b>[t](x.md)</b>", links: ["x.md"] },
  { name: "a <summary>, then a paragraph", markdown: "<details>\n<summary>S [s](s.md)</summary>\n\n[l](l.md)\n\n</details>", links: ["l.md"] },
  { name: "a link in a tag's attribute", markdown: "a <b title=\"[t](x.md)\">c</b>", links: [] },
  { name: "<a href> and <img src> in text", markdown: "a <a href=\"x.md\">t</a> <img src=\"x.png\">", links: ["x.md", "x.png"] },
  { name: "<a href> and <img src> in an HTML block", markdown: "<div>\n<a href=\"x.md\">t</a>\n<img src=\"x.png\">\n</div>\n", links: ["x.md", "x.png"] },
  {
    name: "<a href> in a <script> block, which GitHub shows as text around a link",
    markdown: "<script>\n<a href=\"x.md\">t</a>\n</script>\n",
    links: ["x.md"],
  },
  {
    name: "the spellings of an attribute",
    markdown: "<A HREF=x.md>t</A> <a href = 'y z.md'>t</a> <a href=\"1.md\" href=\"2.md\">t</a>",
    links: ["x.md", "y z.md", "1.md"],
  },
  { name: "an entity and a backslash in an attribute", markdown: "<a href=\"a&amp;b.md\">t</a> <a href=\"a\\_b.md\">t</a>", links: ["a&b.md", "a\\_b.md"] },
  { name: "<a href> in a code span", markdown: "`<a href=\"x.md\">`", links: [] },
  { name: "<a href> in a comment", markdown: "a <!-- <a href=\"x.md\">t</a> --> b", links: [] },
  { name: "<a href> in a link's text", markdown: "[a <a href=\"x.md\">b</a>](y.md)", links: ["x.md", "y.md"] },
  { name: "a closing tag with an attribute", markdown: "a </a href=\"x.md\"> b", links: [] },
  { name: "a tag whose name is one that every object has", markdown: "The <constructor> runs. [a](a.md)", links: ["a.md"] },
  { name: "such a tag in an HTML block", markdown: "<div>\n<constructor>\n<img src=\"x.png\">\n</div>\n", links: ["x.png"] },
  {
    name: "an address that starts with //",
    markdown: "<a href=\"//e.com/x\">e</a> <img src=\"//e.com/x.png\"> [a](//e.com/a) [r] [b](b.md)\n\n[r]: //e.com/r\n",
    links: ["b.md"],
  },
  {
    name: "an address that starts with a space written as an entity",
    markdown: "<a href=\"&#32;https://e.com/p#h\">a</a> <a href=\"&#32;//e.com/p#h\">b</a> <a href=\"&#32;x.md\">c</a> [d](&#32;https://e.com/p#h)",
    links: ["x.md"],
  },
  // Links in links, titles and targets.
  { name: "a link in a link's text", markdown: "[a [b](in.md) c](out.md)", links: ["in.md"] },
  { name: "an image in a link's text", markdown: "[![i](x.png)](o.md)", links: ["x.png", "o.md"] },
  { name: "references for an image and for the link around it", markdown: "[![i][r]][s]\n\n[r]: a.md\n[s]: b.md\n", links: ["a.md", "b.md"] },
  { name: "a link, an image and a reference in an image's text", markdown: "![a [b](b.md) ![c](c.png) [r]](x.png)" + D, links: ["x.png"] },
  {
    name: "titles over lines and with an escaped quote",
    markdown: "[a](x.md \"t\nu\") [b](y.md \"t \\\" u\") [c](z.md (t\nu))",
    links: ["x.md", "y.md", "z.md"],
  },
  { name: "entities in a target", markdown: "[x](a&amp;b.md) [y](a&#35;b.md) [z](a&nosuch;.md)", links: ["a&b.md", "a#b.md", "a&nosuch;.md"] },
  { name: "an escaped entity in a target", markdown: "[a](x\\&amp;y.md)", links: ["x&y.md"] },
  { name: "a target in angle brackets, padded, and one that never closes", markdown: "[a](< b.md >) [c](<d.md)", links: ["b.md"] },
  { name: "an escaped pipe in a table", markdown: "| h |\n|---|\n| [a](x\\|y.md) |", links: ["x|y.md"] },
  // Known differences.
  {
    name: "a named entity we do not know",
    markdown: "# a&eacute;b\n\n[y](a&copy;.md)",
    links: ["a©.md"], slugs: ["aéb"],
    ours: { links: ["a&copy;.md"], slugs: ["ab"] },
    why: "HTML has 2,000 names, and we know the six that Markdown itself makes people write; a list of the rest is not worth keeping",
  },
  {
    name: "a <source srcset>",
    markdown: "<picture>\n<source srcset=\"d.png\">\n<img src=\"l.png\">\n</picture>",
    links: ["d.png", "l.png"],
    ours: { links: ["l.png"] },
    why: "a srcset is a list with a syntax of its own; only <a href> and <img src> are read",
  },
  {
    name: "case folding of labels",
    markdown: "[ẞ]\n\n[SS]: a.md\n",
    links: ["a.md"],
    ours: { links: [] },
    why: "labels are compared in lower case, which is not Unicode's case folding",
  },
  {
    name: "a footnote that nothing refers to",
    markdown: "x\n\n[^1]: n [l](l.md)\n",
    links: [],
    ours: { links: ["l.md"] },
    why: "GitHub drops the whole footnote, but its author still wants the link in it to work",
  },
  {
    name: "a comment that an HTML block leaves open",
    markdown: "<div>\n<!--\n\n[l](l.md)\n\n-->\n</div>\n",
    links: [],
    ours: { links: ["l.md"] },
    why: "to Markdown the block ends at the blank line; only a browser, reading the finished page, lets the comment run on over the next blocks",
  },
  {
    name: "cells of a table",
    markdown: "| h |\n|---|\n| [a | b](x.md) |\n| c | [d](y.md) |",
    links: [],
    ours: { links: ["x.md", "y.md"] },
    why: "a table is read as one piece of text, so a link may run over two cells or stand in one past the table's last column",
  },
  {
    name: "a definition right above a table",
    markdown: "[r]: a.md\n| h |\n|---|\n| [r] |",
    links: [],
    ours: { links: ["a.md"] },
    why: "GitHub's tables turn the line above their head into a plain paragraph, a definition too",
  },
  {
    name: "a bare address",
    markdown: "# https://e.com/_x_\n\nwww.e.com/[a](x.md)",
    links: [], slugs: ["httpsecom_x_"],
    ours: { links: ["x.md"], slugs: ["httpsecomx"] },
    why: "a bare address is read as text, so the markup in it counts",
  },
];
