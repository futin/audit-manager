// The one Markdown parser for both skills: docs-sync's provenance.mjs (checkLinks, dead links and anchors) and the audit's census.mjs (docs dead links and
// staleness) and scope-plan.mjs (doc → file dependency edges) all read link targets through it, so the three agree on what a link names. Which lines are code
// and which are headings (`blockLines`) and what a heading renders to (`renderInline`) are read here too. It lives in docs-sync because the docs checker owns
// link reading and the audit already imports it from here; the skills ship together in one plugin, so an import may cross between them either way. This file
// stays a leaf (`node:path` only, no other skill module), so neither direction can form an import cycle.
import path from "node:path";

// A link's target: `(target)` or `(<target>)` after its text, with an optional "title", 'title' or (title) after whitespace. A `<…>` target may hold spaces; a
// bare one holds no whitespace and only balanced parentheses: as in CommonMark, `[a](x y.md)` and `[a](b(c.md)` are not links at all. A backslash escapes the
// next character. The regexes are sticky, so each reads at one index only.
//
// The docs come from checkouts nobody vouches for, so the whole module does work proportional to the length of the text: an attempt that fails must stop
// near where the next one starts. `skills/audit/test/linear-scan.test.mjs` holds each scanner to that.
const LINK_START_RE = /\(\s*/y;
// CommonMark lets a parser cap the nesting; the cap also keeps an untrusted doc of repeated `[a](` from rescanning to its end at each one.
const MAX_PARENS = 32;
const ESCAPE_RE = /\\([!-/:-@[-`{-~])/g;
// An address outside the repo: a leading `//` (the page's own scheme, then a host) or an RFC 3986 scheme (`https:`, `git+ssh:`, `x-man-page:`, `s3:`), but not
// a `path:<line>` editor hint such as `a.ts:12` or `README.md:3#h`.
const EXTERNAL_RE = /^(?:\/\/|[a-z][a-z0-9+.-]*:(?!\d+(?:#|$)))/i;

/**
 * A raw link target or path-shaped span, cleaned to the path it names, or null when it names none: trimmed; null for a URL scheme (`https:`, `mailto:`,
 * `ftp:`, …), a leading `//` or an anchor-only `#…`; cut at the first `#` or `?`, so a query is no part of the path; one leading `<` and one trailing `>`
 * stripped; a trailing `:<digits>` editor hint dropped (`src/a.ts:12` → `src/a.ts`); percent-decoded last, so an escaped `%23` or `%3F` is a character of the
 * name and cuts nothing (kept as is when an escape is malformed); null when nothing is left.
 */
export function cleanTarget(raw) {
  let target = raw.trim();
  if (EXTERNAL_RE.test(target) || target.startsWith("#")) return null;
  target = target.split(/[#?]/, 1)[0].replace(/^</, "").replace(/>$/, "").replace(/:\d+$/, "");
  try {
    target = decodeURIComponent(target);
  } catch {
    // malformed escape: keep the undecoded text
  }
  return target.length > 0 ? target : null;
}

/** `re`'s match at index `at` of `text`, or null; `re` is sticky. */
function matchAt(re, text, at) {
  re.lastIndex = at;
  return re.exec(text);
}

/** The end of the bare link target starting at `from`: the first whitespace or unbalanced `)`; -1 when a `(` stays open or nests past the cap. */
function bareTargetEnd(text, from) {
  let depth = 0;
  let i = from;
  for (; i < text.length && !/\s/.test(text[i]); i++) {
    if (text[i] === "\\" && i + 1 < text.length && !/\s/.test(text[i + 1])) i++;
    else if (text[i] === "(") {
      if (++depth > MAX_PARENS) return -1;
    } else if (text[i] === ")" && depth-- === 0) return i;
  }
  return depth === 0 ? i : -1;
}

/** The index past the first unescaped `close` after the `open` at index `at`; -1 when there is no `open`, or a newline or another unescaped one is first. */
function delimitedEnd(text, at, open, close) {
  if (text[at] !== open) return -1;
  for (let i = at + 1; i < text.length && text[i] !== "\n" && text[i] !== open; i++) {
    if (text[i] === close) return i + 1;
    if (text[i] === "\\" && text[i + 1] !== "\n") i++;
  }
  return -1;
}

/** The index past a link's closing `)`, with its title if it has one, from the end of its target at `at`; -1 when the link does not end there. */
function linkEnd(text, at) {
  const gap = skipSpace(text, at);
  const title = gap > at ? titleEnd(text, gap) : -1;
  const end = title < 0 ? gap : skipSpace(text, title);
  return text[end] === ")" ? end + 1 : -1;
}

/** The link target at index `from`: `{ raw, end }`, `raw` without the brackets of a `<…>` one; null when none stands there. */
function targetAt(text, from) {
  const angle = text[from] === "<";
  const end = angle ? delimitedEnd(text, from, "<", ">") : bareTargetEnd(text, from);
  return end <= from ? null : { raw: (angle ? text.slice(from + 1, end - 1) : text.slice(from, end)).trim(), end };
}

/** The `(target "title")` part at index `at`, just past a link text's `]`: `{ raw, end }`, `end` past the closing `)`; null when it is not one. */
function readTarget(text, at) {
  const open = matchAt(LINK_START_RE, text, at);
  if (!open) return null;
  const target = targetAt(text, at + open[0].length);
  const end = target ? linkEnd(text, target.end) : -1;
  return end < 0 ? null : { raw: target.raw, end };
}

/** A target written in Markdown, as the address it names. Entities go before escapes, as on GitHub, so `\&amp;` is `&`. */
const unescapeTarget = (raw) => decodeEntities(raw).replace(ESCAPE_RE, "$1");

// GitHub shows a Markdown file as source under `?plain=1`, and there an anchor of this shape names lines (`L10`, `L10-L20`, `L1C2-L3C4`), not a heading.
const SOURCE_VIEW_RE = /^[^?#]*\?(?:[^#]*&)?plain=1(?:[&#]|$)/;
const LINE_ANCHOR_RE = /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/;

/**
 * The entry of `parseLinks` for a target written as `raw` that names the address `address`; null when it names none, or one outside the repo. An entity can put
 * a space at the start of the address, which does not count. A line anchor of the source view gives a null anchor: there is no heading to look for.
 */
function linkEntry(line, raw, address) {
  const target = address.trimStart();
  if (target === "" || EXTERNAL_RE.test(target)) return null;
  const hash = target.indexOf("#");
  let anchor = hash >= 0 && hash < target.length - 1 ? target.slice(hash + 1) : null;
  if (anchor !== null) {
    try {
      anchor = decodeURIComponent(anchor);
    } catch {
      // malformed escape: keep the undecoded text, as cleanTarget does for the path
    }
    if (LINE_ANCHOR_RE.test(anchor) && SOURCE_VIEW_RE.test(target)) anchor = null;
  }
  return { line, raw, path: cleanTarget(target), anchor };
}

/**
 * The address in an `<a href>` or `<img src>`, as `{ start, raw, target }`; null for any other tag, and for one of these without a value. The value may run
 * over lines, and `raw` is printed on one.
 *
 * `<source srcset>` names files too, and GitHub loads them. It is left out on purpose, because a `srcset` is a list with a syntax of its own: a dead file in
 * one is not reported. `test/github-cases.mjs` records it as a known difference.
 */
function tagTarget({ name, start, attributes }) {
  const attribute = name === "a" ? "href" : name === "img" ? "src" : null;
  const value = attributes.get(attribute)?.trim();
  return value ? { start, raw: value.replace(/\s+/g, " "), target: decodeEntities(value) } : null;
}

/**
 * The links in `content` that GitHub renders, in document order: `{ line, raw, path, anchor }`, `line` 1-based. These are inline links and images, the
 * definitions that a reference uses, and the `<a href>` and `<img src>` tags, but not `<source srcset>` (see `tagTarget`); none in code or a comment, and no
 * Markdown link in an HTML block. A definition gives one entry however often it is used, with its own `line` and target, because that is the line to correct;
 * the first of two with one label counts.
 *
 * `raw` is the target as written — the bracket content of a `<…>` target, otherwise the bare target (a link title is dropped), or the attribute's value; `path`
 * is `cleanTarget` of it with its entities and backslash escapes resolved (null for an anchor-only link); `anchor` the text after the first `#`,
 * percent-decoded (kept as is when the escape is malformed), or null — so `#%C3%BCberblick` compares equal to the heading slug `überblick`. It is null too
 * for a line of the source view (`a.md?plain=1#L10`), which is no heading. Links with a URL scheme or a leading `//` are dropped entirely.
 *
 * `test/github-cases.mjs` holds what GitHub gives, and names the known differences.
 */
export function parseLinks(content) {
  const blocks = blockLines(content);
  const definitions = new Map(); // label → the first definition of it
  for (const block of blocks) {
    for (const found of block.definitions ?? []) if (!definitions.has(found.label)) definitions.set(found.label, found);
  }
  const used = new Set();
  const out = [];
  blocks.forEach(({ kind, text }, i) => {
    if (text === undefined) return;
    const { links, tags } = renderInline(text, { labels: definitions, html: kind === "html" });
    for (const { label } of links) if (label !== undefined) used.add(definitions.get(label));
    const inline = links.filter((link) => link.raw !== undefined).map((link) => ({ ...link, target: unescapeTarget(link.raw) }));
    let line = i + 1;
    let at = 0;
    for (const { start, raw, target } of [...inline, ...tags.map(tagTarget).filter(Boolean)].sort((a, b) => a.start - b.start)) {
      for (; at < start; at++) if (text[at] === "\n") line++;
      out.push(linkEntry(line, raw, target));
    }
  });
  for (const { line, raw } of used) out.push(linkEntry(line, raw, unescapeTarget(raw)));
  return out.filter(Boolean).sort((a, b) => a.line - b.line);
}

/** The path of every link in `content` that names one, in document order with duplicates kept: the non-null `path`s of `parseLinks(content)`. */
export function linkTargets(content) {
  return parseLinks(content)
    .map((link) => link.path)
    .filter((target) => target !== null);
}

/**
 * The normalized repo-relative POSIX path a cleaned `target` names from the doc at repo-relative `docRel`: a leading `/` is the repo root, anything else is
 * relative to the doc's directory. It may start with `../` (a link out of the repo); the caller decides what that means.
 *
 * `folder` is for a caller whose paths start at a folder inside the repo (an audited package), not at its root: that folder's path from the git root. A
 * leading `/` still names the git root, and the answer is relative to the folder: in `packages/a`, `/docs/g.md` is `../../docs/g.md`.
 */
export function resolveLinkTarget(docRel, target, folder = "") {
  if (!target.startsWith("/")) return path.posix.normalize(path.posix.join(path.posix.dirname(docRel), target));
  const fromRoot = path.posix.normalize(target.slice(1));
  return folder === "" ? fromRoot : path.posix.relative(folder, fromRoot) || ".";
}

// ---------------------------------------------------------------------------
// Block structure: which lines are code, headings or HTML, by CommonMark's rules plus GitHub's tables, footnotes and frontmatter.

// CommonMark sets no limit; this one keeps a line of 100,000 list markers from costing that much again on every line below it.
const MAX_CONTAINERS = 32;
const ATX_RE = /^#{1,6}(?:[ \t]+|$)/;
// The run is read whole (`(?!`)`): with a shorter one tried after each failure, a lone `\r` later in the line would make a long run quadratic.
const FENCE_OPEN_RE = /^(`{3,}(?!`)|~{3,}(?!~))([^\r]*)$/;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const SETEXT_RE = /^(?:=+|-+)[ \t]*$/;
const LIST_MARKER_RE = /^(?:[*+-]|(\d{1,9})[.)])(?=[ \t]|$)/;
// A GitHub footnote, whose content is indented by 4 columns. A label with a space in it makes a link reference definition instead.
const FOOTNOTE_RE = /^\[\^[^\] \t\r\0]+\]:/;
const FOOTNOTE_WIDTH = 4;
// How an HTML block starts, and the line that ends it; without one, a blank line does. A lone tag of any other name starts one too: see `htmlBlock`.
const HTML_BLOCKS = [
  [/^<(?:script|pre|style|textarea)(?:[ \t>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [
    new RegExp(
      "^</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|" +
        "footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|" +
        "section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \\t]|/?>|$)",
      "i",
    ),
    null,
  ],
];

const isGap = (ch) => ch === " " || ch === "\t";

/** `s` without the spaces and tabs at its end. Not `trimEnd()`: a no-break space is text to Markdown. */
function trimGapEnd(s) {
  let end = s.length;
  while (end > 0 && isGap(s[end - 1])) end--;
  return s.slice(0, end);
}

/** The gap at the cursor `at` (`{ line, pos, col }`): the index `pos` where it ends, its `width` in columns, and whether the line ends there too. */
function gapAt(at) {
  let { pos, col } = at;
  for (; isGap(at.line[pos]); pos++) col += at.line[pos] === "\t" ? 4 - (col % 4) : 1;
  return { pos, width: col - at.col, blank: pos === at.line.length };
}

/** Move the cursor `at` on by `columns`. A tab may be used up in part: `pos` then stays on it, and `col` says how much of it is left. */
function advance(at, columns) {
  for (let left = columns; left > 0 && at.pos < at.line.length; ) {
    const width = at.line[at.pos] === "\t" ? 4 - (at.col % 4) : 1;
    at.col += Math.min(width, left);
    if (width <= left) at.pos++;
    left -= width;
  }
}

/** Move the cursor past a quote's `>`, which stands after the gap `gap`, and the one space that belongs to it. */
function eatQuoteMarker(at, gap) {
  advance(at, gap.width + 1);
  if (isGap(at.line[at.pos])) advance(at, 1);
}

/** The text of a `#` heading after its opening run: the closing `#` run goes when a space stands before it. */
function atxText(source) {
  const text = trimGapEnd(source);
  let end = text.length;
  while (text[end - 1] === "#") end--;
  return end === 0 || isGap(text[end - 1]) ? trimGapEnd(text.slice(0, end)) : text;
}

function isRule(rest) {
  if (!/^[*_-]/.test(rest)) return false;
  let marks = 0;
  for (const ch of rest) {
    if (ch === rest[0]) marks++;
    else if (!isGap(ch)) return false;
  }
  return marks >= 3;
}

/** The cells of a table row, its outer pipes left out. */
function tableCells(row) {
  const cells = row.trim().split(/(?<!\\)\|/);
  if (cells[0].trim() === "") cells.shift();
  if (cells.length > 0 && cells.at(-1).trim() === "") cells.pop();
  return cells;
}

/** Whether `rest`, the line under `header`, makes the two a table's head. */
function isTableHead(header, rest) {
  if (!/^[|:-][|: \t-]*$/.test(rest)) return false;
  const cells = tableCells(rest);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim())) && cells.length === tableCells(header).length;
}

/** `{ end }` when `rest` starts an HTML block, `end` the pattern of its last line or null for a blank one; null when it does not. */
function htmlBlock(rest, inParagraph) {
  if (rest[0] !== "<") return null;
  for (const [start, end] of HTML_BLOCKS) if (start.test(rest)) return { end };
  const tag = inParagraph ? null : readTag(rest, 0);
  return tag && trimGapEnd(rest.slice(tag.end)) === "" ? { end: null } : null;
}

/** How many leading lines of `lines` are frontmatter. As in Pandoc, a `---` with a blank line under it is a rule and opens none. */
function frontmatterLines(lines) {
  const isFence = (line) => /^---[ \t]*$/.test(line);
  if (lines.length < 2 || !isFence(lines[0]) || lines[1].trim() === "") return 0;
  return lines.findIndex((line, i) => i > 0 && isFence(line)) + 1;
}

/**
 * One entry per line of `text`: `{ kind, text?, definitions? }`. `kind` is `blank`, `text`, `code`, `html`, `heading` (a setext heading's every line),
 * `rule` or `front` (frontmatter). `text` is on the first line of each heading, paragraph (a table is one) and HTML block, and holds the source of the whole of
 * it, without the markers of the heading and of the quotes, list items and footnotes around it. `definitions` is on the first line of a paragraph that starts
 * with link reference definitions, which are not part of its `text`: `{ label, raw, line }` for each, its target as written and the 1-based line it starts on.
 *
 * Known gap: a footnote that nothing refers to is read like any other, though GitHub drops it.
 */
export function blockLines(text) {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const front = frontmatterLines(lines);
  const out = lines.map((_, i) => ({ kind: i < front ? "front" : "blank" }));
  // The open quotes, list items and footnotes, outermost first: { quote: true }, or { width } with the columns its content is indented by, plus `filled` on a
  // list item that has content, or `footnote: true`.
  const containers = [];
  let leaf = null; // the open block in the innermost one: { type: "paragraph" | "table" | "html" | "fence" | "indented", first, source: its lines }

  // Close the open leaf, and give its first line the source. For a paragraph the answer is the line its text starts on, past any definitions, or -1.
  const closeLeaf = () => {
    const { type, first, source } = leaf ?? {};
    leaf = null;
    if (type === "html") out[first].text = source.join("\n");
    if (type !== "paragraph" && type !== "table") return -1;
    const all = source.join("\n");
    const definitions = [];
    let start = first;
    let end = 0;
    for (let found; (found = readDefinition(all, end)); end = found.end) {
      definitions.push({ label: found.label, raw: found.raw, line: start + 1 });
      for (let i = end; i < found.end; i++) if (all[i] === "\n") start++;
    }
    if (definitions.length > 0) out[first].definitions = definitions;
    if (end === all.length) return -1;
    out[start].text = all.slice(end);
    return start;
  };

  for (let n = front; n < lines.length; n++) {
    const line = lines[n];
    const at = { line, pos: 0, col: 0 };
    let depth = 0; // how many of the containers this line is in
    for (; depth < containers.length; depth++) {
      const { quote, width, filled, footnote } = containers[depth];
      const gap = gapAt(at);
      if (quote && gap.width < 4 && line[gap.pos] === ">") eatQuoteMarker(at, gap);
      else if (!quote && gap.width >= width) advance(at, width);
      // A blank line stays in a footnote only when it is empty: GitHub ends one at a line of 2 spaces, and at the `>` line of a quote around it.
      else if (footnote ? line === "" : !quote && gap.blank && filled) advance(at, gap.width);
      else break;
    }
    const inside = depth === containers.length;
    let gap = gapAt(at);
    let rest = line.slice(gap.pos);

    if (inside && leaf?.type === "fence") {
      const close = gap.width < 4 && FENCE_CLOSE_RE.exec(rest);
      out[n].kind = "code";
      if (close && close[1][0] === leaf.ch && close[1].length >= leaf.size) leaf = null;
      continue;
    }
    if (inside && leaf?.type === "html" && !(gap.blank && leaf.end === null)) {
      out[n].kind = "html";
      leaf.source.push(line.slice(at.pos));
      if (leaf.end?.test(line)) closeLeaf();
      continue;
    }
    if (inside && leaf?.type === "indented" && (gap.blank || gap.width > 3)) {
      if (!gap.blank) out[n].kind = "code";
      continue;
    }

    // A new block closes the open leaf and every container this line is not in.
    const begin = (kind, block = null) => {
      closeLeaf();
      containers.length = depth;
      if (depth > 0) containers[depth - 1].filled = true;
      out[n].kind = kind;
      leaf = block && { first: n, source: [], ...block };
    };
    const enter = (container) => {
      begin("blank");
      containers.push(container);
      depth++;
    };

    let done = false;
    while (!done && !gap.blank) {
      const inParagraph = inside && leaf?.type === "paragraph";
      let found;
      if (gap.width > 3) {
        if (leaf?.type === "paragraph") break;
        begin("code", { type: "indented" });
        done = true;
      } else if (rest[0] === ">" && depth < MAX_CONTAINERS) {
        const marker = gap;
        enter({ quote: true });
        eatQuoteMarker(at, marker);
      } else if ((found = ATX_RE.exec(rest))) {
        begin("heading");
        out[n].text = atxText(rest.slice(found[0].length));
        done = true;
        // A backtick fence's info string may not hold a backtick (CommonMark); such a line is inline code, not a fence.
      } else if ((found = FENCE_OPEN_RE.exec(rest)) && !(rest[0] === "`" && found[2].includes("`"))) {
        begin("code", { type: "fence", ch: rest[0], size: found[1].length });
        done = true;
      } else if ((found = htmlBlock(rest, inParagraph))) {
        begin("html", { type: "html", end: found.end });
        leaf.source.push(line.slice(at.pos));
        if (found.end?.test(rest)) closeLeaf();
        done = true;
      } else if (inParagraph && SETEXT_RE.test(rest)) {
        const start = closeLeaf();
        if (start < 0) break; // only definitions stand above it: the line is a paragraph's
        for (let i = start; i <= n; i++) out[i].kind = "heading";
        done = true;
      } else if (isRule(rest)) {
        begin("rule");
        done = true;
      } else if (depth < MAX_CONTAINERS && (found = FOOTNOTE_RE.exec(rest))) {
        advance(at, gap.width + found[0].length);
        advance(at, gapAt(at).width); // however wide the gap, what follows it is no indented code
        enter({ width: FOOTNOTE_WIDTH, footnote: true });
      } else if (depth < MAX_CONTAINERS && (found = LIST_MARKER_RE.exec(rest)) && !(inParagraph && !interrupts(found, rest))) {
        const marker = gap.width + found[0].length;
        advance(at, marker);
        const after = gapAt(at);
        const pad = after.blank || after.width > 4 ? 1 : after.width;
        advance(at, pad);
        enter({ width: marker + pad, filled: false });
      } else {
        if (inParagraph && isTableHead(leaf.source.at(-1), rest)) leaf.type = "table";
        break;
      }
      gap = gapAt(at);
      rest = line.slice(gap.pos);
    }
    if (done) continue;
    if (gap.blank) {
      closeLeaf();
      containers.length = depth;
      continue;
    }
    // Text goes on with the open paragraph, even from outside its containers (a lazy line), or with the table it is in. Otherwise it starts a paragraph.
    if (leaf?.type !== "paragraph" && !(inside && leaf?.type === "table")) begin("text", { type: "paragraph" });
    out[n].kind = "text";
    leaf.source.push(trimGapEnd(rest));
  }
  closeLeaf();
  return out;
}

/** Whether a list may start on this line though it stands right under a paragraph's text: only with an item that is not empty, and is numbered 1 if at all. */
function interrupts([marker, number], rest) {
  return trimGapEnd(rest) !== marker && (number === undefined || Number(number) === 1);
}

// ---------------------------------------------------------------------------
// Link reference definitions: `[label]: target "title"`.

/** The `[label]` at index `at`: `{ label, end }`, the label as labels are compared and `end` past its `]`; null when none stands there. */
function readLabel(text, at) {
  if (text[at] !== "[") return null;
  for (let i = at + 1; i < text.length && i - at <= 1000 && text[i] !== "["; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "]") {
      const label = text.slice(at + 1, i).trim().replace(/\s+/g, " ").toLowerCase();
      return label === "" ? null : { label, end: i + 1 };
    }
  }
  return null;
}

/** The index past the title at index `at`, which may run over lines; -1 when none stands there. */
function titleEnd(text, at) {
  const close = { '"': '"', "'": "'", "(": ")" }[text[at]];
  if (!close) return -1;
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === close) return i + 1;
    if (text[i] === "\\") i++;
    else if (text[i] === "(" && close === ")") return -1;
  }
  return -1;
}

/** The start of the next line when only a gap stands between index `at` and this one's end; -1 when more does. */
function nextLine(text, at) {
  let i = at;
  while (isGap(text[i])) i++;
  if (i >= text.length) return text.length;
  return text[i] === "\n" ? i + 1 : -1;
}

function skipSpace(text, at) {
  let i = at;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** The definition at index `at`: `{ label, raw, end }`, `raw` its target as written and `end` the start of the line after it; null when none stands there. */
function readDefinition(text, at) {
  const name = readLabel(text, at);
  if (!name || text[name.end] !== ":") return null;
  const target = targetAt(text, skipSpace(text, name.end + 1));
  if (!target) return null;
  const title = skipSpace(text, target.end);
  const close = title > target.end ? titleEnd(text, title) : -1;
  const titled = close < 0 ? -1 : nextLine(text, close);
  const end = titled < 0 ? nextLine(text, target.end) : titled;
  return end < 0 ? null : { label: name.label, raw: target.raw, end };
}

// ---------------------------------------------------------------------------
// Inline content: what a piece of Markdown renders to, and the links and HTML tags in it.

const PLAIN_RE = /[^\\`<&![\]*_~]+/y;
const PLAIN_HTML_RE = /[^<&]+/y;
const PUNCTUATION_RE = /[!-/:-@[-`{-~\p{P}]/u;
const EMPTY_TARGET_RE = /\(\s*\)/y;
const AUTOLINK_RE = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9.-]+)>/iy;
// Markup that shows nothing, by how it starts and what ends it: a comment (`<!-->` and `<!--->` are whole ones), a processing instruction, CDATA and a
// declaration.
const HIDDEN = [[/<!---?>/y, ""], [/<!--/y, "-->"], [/<\?/y, "?>"], [/<!\[CDATA\[/y, "]]>"], [/<![A-Z]/y, ">"]];
const TAG_NAME_RE = /<(\/?)([a-z][a-z0-9-]*)/iy;
const ATTRIBUTE_RE = /\s+([a-z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/iy;
const TAG_END_RE = /\s*\/?>/y;
const ENTITY_RE = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z][a-z\d]{1,31}));/iy;
const ENTITIES_RE = new RegExp(ENTITY_RE.source, "gi");
// The named entities that count here. HTML has 2,000 more, and in text each gives nothing: right for a symbol such as `&copy;`, which no anchor keeps, and
// wrong for a letter: GitHub anchors `a&eacute;b` as `aéb`. That limit is accepted.
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** The HTML tag at index `at`: `{ name, closing, attributes, end }`, names in lower case and `attributes` a Map; null when none stands there. */
function readTag(text, at) {
  const open = matchAt(TAG_NAME_RE, text, at);
  if (!open) return null;
  const attributes = new Map();
  let end = at + open[0].length;
  for (let found; !open[1] && (found = matchAt(ATTRIBUTE_RE, text, end)); end += found[0].length) {
    const name = found[1].toLowerCase();
    if (!attributes.has(name)) attributes.set(name, found[2] ?? found[3] ?? found[4] ?? "");
  }
  const close = matchAt(TAG_END_RE, text, end);
  return close && { name: open[2].toLowerCase(), closing: open[1] !== "", attributes, end: end + close[0].length };
}

/** The text of an entity's match; null for a name that `ENTITIES` does not hold. */
function entityText([, decimal, hex, name]) {
  if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : null; // `&constructor;` names a member of every object
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code === 0 || code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
}

/** `s` with its entities as the characters they stand for; one we do not know stays as written, so a dead target still shows what is wrong with it. */
const decodeEntities = (s) => s.replace(ENTITIES_RE, (...match) => entityText(match) ?? match[0]);

/** The run of `*`, `_` or `~` from index `from` to `to`, and whether CommonMark lets it open or close emphasis. `left` counts what is still literal. */
function emphasisRun(text, from, to, index) {
  const ch = text[from];
  const low = text.charCodeAt(from - 1);
  const before = from === 0 ? "\n" : text.slice(low >= 0xdc00 && low < 0xe000 ? from - 2 : from - 1, from);
  const after = to === text.length ? "\n" : String.fromCodePoint(text.codePointAt(to));
  const [spaceBefore, spaceAfter] = [before, after].map((c) => /\s/.test(c));
  const [punctBefore, punctAfter] = [before, after].map((c) => PUNCTUATION_RE.test(c));
  const opens = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
  const closes = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
  const size = to - from;
  const usable = ch !== "~" || size < 3;
  return {
    ch, size, index, left: size,
    open: usable && opens && (ch !== "_" || !closes || punctBefore),
    close: usable && closes && (ch !== "_" || !opens || punctAfter),
  };
}

function pairs(opener, closer) {
  if (opener.ch !== closer.ch) return false;
  if (closer.ch === "~") return opener.size === closer.size;
  // CommonMark's rule of three: `*a**b*` is one emphasis, not two.
  const mixed = opener.close || closer.open;
  return !mixed || (opener.size + closer.size) % 3 !== 0 || (opener.size % 3 === 0 && closer.size % 3 === 0);
}

/** Pair the emphasis `runs`, lowering `left` of each by what its pairs use. A search that finds no opener is not repeated over the same runs. */
function pairEmphasis(runs) {
  const openers = [];
  const searched = new Map(); // a closer's kind → the index of the run below which none of its openers is left
  for (const run of runs) {
    const kind = `${run.ch}${run.open}${run.ch === "~" ? run.size : run.size % 3}`;
    while (run.close && run.left > 0) {
      const floor = searched.get(kind) ?? -1;
      let k = openers.length - 1;
      while (k >= 0 && openers[k].index >= floor && !pairs(openers[k], run)) k--;
      if (k < 0 || openers[k].index < floor) {
        searched.set(kind, run.index);
        break;
      }
      const opener = openers[k];
      const used = run.ch === "~" ? run.size : Math.min(opener.left, run.left, 2);
      opener.left -= used;
      run.left -= used;
      openers.length = opener.left > 0 ? k + 1 : k;
    }
    if (run.open && run.left > 0) openers.push(run);
  }
}

/**
 * What the Markdown `source`, one heading or paragraph, renders to: `{ text, links, tags }`. In `text`, emphasis markers, tags, comments and images give
 * nothing; a link gives its text, a code span its content and an autolink its address. `links` holds the links and images, but none that stands in an image's
 * text: `{ start, raw }` with the target as written, or `{ start, label }` for a reference. `tags` holds the HTML tags, each what `readTag` gives plus its
 * `start`. The option `labels` holds the labels of the document's link reference definitions (see `blockLines`), in a Set or as a Map's keys. With `html`,
 * `source` is an HTML block instead: only tags, comments and entities are read in it, and an unclosed comment runs to its end.
 *
 * Known gap: a bare `https://…` is not read as an address, so an `_x_` between its slashes loses its underscores, which GitHub keeps.
 */
export function renderInline(source, { labels = new Set(), html = false } = {}) {
  const out = []; // strings and emphasis runs
  const links = [];
  const tags = [];
  const runs = [];
  const brackets = []; // the `[` and `![` still open: { image, at, out, runs, links, tags }, the last four the lengths of those lists at that point
  let spent = 0; // the `[` among the first `spent` brackets hold a link already, so they open none
  const nearest = new Map(); // a closing string → where it stands next, or -1: each stretch of text is searched for it once
  const find = (close, from) => {
    const known = nearest.get(close);
    if (known === undefined || (known >= 0 && known < from)) nearest.set(close, source.indexOf(close, from));
    return nearest.get(close);
  };
  let ticks = null; // a backtick run's length → the starts of the runs of that length, last first
  const closingTicks = (size, from) => {
    if (!ticks) {
      ticks = new Map();
      for (const { 0: { length }, index } of source.matchAll(/`+/g)) {
        if (!ticks.has(length)) ticks.set(length, []);
        ticks.get(length).push(index);
      }
      for (const starts of ticks.values()) starts.reverse();
    }
    const starts = ticks.get(size) ?? [];
    while (starts.length > 0 && starts.at(-1) < from) starts.pop();
    return starts.at(-1) ?? -1;
  };

  /** The markup at the `<` at index `i`: `{ end, text?, tag? }`; null when the `<` is text. */
  const readMarkup = (i) => {
    const address = html ? null : matchAt(AUTOLINK_RE, source, i);
    if (address) return { end: i + address[0].length, text: address[1] };
    for (const [open, close] of HIDDEN) {
      const start = matchAt(open, source, i);
      if (!start) continue;
      const from = i + start[0].length;
      const end = close === "" ? from : find(close, from);
      if (end >= 0) return { end: end + close.length };
      return html ? { end: source.length } : null;
    }
    const tag = find(">", i) < 0 ? null : readTag(source, i);
    return tag && { end: tag.end, tag: { ...tag, start: i } };
  };

  /** The rest of the link or image whose text is between the brackets at `open` and `close`: `{ end, raw?, label? }`; null when they make none. */
  const linkTail = (open, close) => {
    const inline = readTarget(source, close + 1);
    if (inline) return inline;
    const empty = matchAt(EMPTY_TARGET_RE, source, close + 1);
    if (empty) return { end: close + 1 + empty[0].length };
    const second = readLabel(source, close + 1);
    if (second) return labels.has(second.label) ? second : null;
    const own = readLabel(source, open);
    if (own?.end !== close + 1 || !labels.has(own.label)) return null;
    return { label: own.label, end: source.startsWith("[]", close + 1) ? close + 3 : close + 1 };
  };

  for (let i = 0; i < source.length; ) {
    const plain = matchAt(html ? PLAIN_HTML_RE : PLAIN_RE, source, i);
    const ch = source[i];
    let end = i + (plain ? plain[0].length : 1);
    let piece = source.slice(i, end);
    if (plain) {
      // text up to the next character that can mean something
    } else if (ch === "\\" && PUNCTUATION_RE.test(source[i + 1] ?? "") && source.charCodeAt(i + 1) < 128) {
      piece = source[i + 1];
      end = i + 2;
    } else if (ch === "`") {
      while (source[end] === "`") end++;
      const close = closingTicks(end - i, end);
      piece = source.slice(i, end);
      if (close >= 0) {
        const code = source.slice(end, close).replaceAll("\n", " ");
        piece = code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code) ? code.slice(1, -1) : code;
        end = close + end - i;
      }
    } else if (ch === "<") {
      const markup = readMarkup(i);
      if (markup) {
        piece = markup.text ?? "";
        end = markup.end;
        if (markup.tag) tags.push(markup.tag);
      }
    } else if (ch === "&") {
      const entity = matchAt(ENTITY_RE, source, i);
      if (entity) {
        piece = entityText(entity) ?? "";
        end = i + entity[0].length;
      }
    } else if (ch === "[" || (ch === "!" && source[i + 1] === "[")) {
      const image = ch === "!";
      brackets.push({ image, at: image ? i + 1 : i, out: out.length, runs: runs.length, links: links.length, tags: tags.length });
      if (image) end++;
      piece = source.slice(i, end);
    } else if (ch === "]" && brackets.length > 0) {
      const opener = brackets.pop();
      const usable = opener.image || brackets.length >= spent;
      spent = Math.min(spent, brackets.length);
      const tail = usable ? linkTail(opener.at, i) : null;
      if (tail) {
        pairEmphasis(runs.splice(opener.runs));
        if (opener.image) {
          out.length = opener.out;
          links.length = opener.links;
          tags.length = opener.tags;
        } else {
          out[opener.out] = "";
          spent = brackets.length;
        }
        links.push({ start: opener.at, raw: tail.raw, label: tail.label });
        piece = "";
        end = tail.end;
      }
    } else if (ch === "*" || ch === "_" || ch === "~") {
      while (source[end] === ch) end++;
      piece = emphasisRun(source, i, end, runs.length);
      runs.push(piece);
    }
    out.push(piece);
    i = end;
  }
  pairEmphasis(runs);
  return { text: out.map((piece) => (typeof piece === "string" ? piece : piece.ch.repeat(piece.left))).join(""), links, tags };
}
