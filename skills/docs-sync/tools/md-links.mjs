// The one markdown-link parser for both skills: docs-sync's provenance.mjs (checkLinks, dead links and anchors) and the audit's census.mjs (docs dead
// links and staleness) and scope-plan.mjs (doc → file dependency edges) all read link targets through it, so the three agree on what a link names. It lives
// in docs-sync because docs-sync also ships standalone and must stay self-contained, while the audit already depends on docs-sync. A leaf module:
// `node:path` only, no other skill module.
import path from "node:path";

// Inline markdown links: [text](target) or [text](<target>), with an optional "title", 'title' or (title) after whitespace. Image syntax (`![alt](src)`)
// matches too; the "!" sits outside the match. The text may nest brackets, so a linked image (`[![alt](src)](target)`) is two links. A `<…>` target may
// hold spaces; a bare one holds no whitespace and only balanced parentheses: as in CommonMark, `[a](x y.md)` and `[a](b(c.md)` are not links at all. A
// backslash escapes the next character. The regexes are sticky, so each reads at one index only.
//
// The docs come from checkouts nobody vouches for, so the whole module does work proportional to the length of the text: an attempt that fails must stop
// near where the next one starts. `skills/audit/test/linear-scan.test.mjs` holds each scanner to that.
const LINK_START_RE = /\(\s*/y;
const LINK_END_RE = /(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/y;
const PAREN_TITLE_START_RE = /\s+(?=\()/y;
const PAREN_TITLE_LINK_END_RE = /\s*\)/y;
// CommonMark lets a parser cap the nesting; the cap also keeps an untrusted doc of repeated `[a](` from rescanning to its end at each one.
const MAX_PARENS = 32;
const ESCAPE_RE = /\\([!-/:-@[-`{-~])/g;
// An RFC 3986 scheme (`https:`, `git+ssh:`, `x-man-page:`, `s3:`), but not a `path:<line>` editor hint such as `a.ts:12` or `README.md:3#h`.
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\d+(?:#|$))/i;
// The run is read whole (`(?!`)`): with a shorter one tried after each failure, a lone `\r` later in the line would make a long run quadratic.
const FENCE_OPEN_RE = /^ {0,3}(`{3,}(?!`)|~{3,}(?!~))([^\r]*)\r?$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;
// A newline that ends a paragraph: the next line holds only whitespace (or the text ends). Sticky, so it tests at one index.
const BLANK_LINE_RE = /\n[ \t\r]*(?:\n|$)/y;

const blank = (s) => s.replace(/[^\n]/g, " ");

/** `text` with every inline code span (a backtick run closed by a run of the same length, not across a blank line) blanked; an unclosed run is text. */
function stripSpans(text) {
  const out = [];
  let i = 0;
  let from = 0;
  // What the last scan that found no closing run saw: where its paragraph ends, and the start of the last run of each length in it.
  let scannedTo = -1;
  let lastRuns = new Map();
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (text[j] === "`") j++;
    const run = j - i;
    if (i < scannedTo && !(lastRuns.get(run) >= j)) {
      i = j;
      continue;
    }
    let close = -1;
    let k = j;
    const runs = new Map();
    while (k < text.length) {
      if (text[k] === "`") {
        let m = k;
        while (text[m] === "`") m++;
        if (m - k === run) {
          close = k;
          break;
        }
        runs.set(m - k, k);
        k = m;
        continue;
      }
      if (text[k] === "\n") {
        BLANK_LINE_RE.lastIndex = k;
        if (BLANK_LINE_RE.test(text)) break;
      }
      k++;
    }
    if (close < 0) {
      scannedTo = k;
      lastRuns = runs;
      i = j;
      continue;
    }
    const end = close + run;
    out.push(text.slice(from, i), blank(text.slice(i, end)));
    from = i = end;
  }
  out.push(text.slice(from));
  return out.join("");
}

/**
 * `content` with its code blanked to spaces, newlines kept, so offsets and line numbers do not move: every fenced block (a ``` or ~~~ fence of 3+ chars,
 * closed by a fence of the same char at least as long, else running to EOF) and every inline code span (CommonMark-style: a backtick run closed by a run
 * of the same length). An unclosed backtick run is literal text, not a span.
 */
export function stripCode(content) {
  const lines = content.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(FENCE_CLOSE_RE);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      lines[i] = blank(line);
      continue;
    }
    const open = line.match(FENCE_OPEN_RE);
    // A backtick fence's info string may not hold a backtick (CommonMark); such a line is inline code, not a fence.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = { ch: open[1][0], len: open[1].length };
      lines[i] = blank(line);
    }
  }
  return stripSpans(lines.join("\n"));
}

/**
 * A raw link target or path-shaped span, cleaned to the path it names, or null when it names none: trimmed; null for a URL scheme (`https:`, `mailto:`,
 * `ftp:`, …) or an anchor-only `#…`; cut at the first `#`; one leading `<` and one trailing `>` stripped; a trailing `:<digits>` editor hint dropped
 * (`src/a.ts:12` → `src/a.ts`); percent-decoded (kept as is when the escape is malformed); null when nothing is left.
 */
export function cleanTarget(raw) {
  let target = raw.trim();
  if (SCHEME_RE.test(target) || target.startsWith("#")) return null;
  target = target.split("#")[0].replace(/^</, "").replace(/>$/, "").replace(/:\d+$/, "");
  try {
    target = decodeURI(target);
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
  const plain = matchAt(LINK_END_RE, text, at);
  if (plain) return at + plain[0].length;
  const gap = matchAt(PAREN_TITLE_START_RE, text, at);
  const titleEnd = gap ? delimitedEnd(text, at + gap[0].length, "(", ")") : -1;
  const close = titleEnd < 0 ? null : matchAt(PAREN_TITLE_LINK_END_RE, text, titleEnd);
  return close ? titleEnd + close[0].length : -1;
}

/** The `(target "title")` part at index `at`, just past a link text's `]`: `{ target, end }`, `end` past the closing `)`; null when it is not one. */
function readTarget(text, at) {
  const open = matchAt(LINK_START_RE, text, at);
  if (!open) return null;
  const from = at + open[0].length;
  const angleEnd = delimitedEnd(text, from, "<", ">");
  const to = angleEnd < 0 ? bareTargetEnd(text, from) : angleEnd;
  if (to <= from) return null;
  const end = linkEnd(text, to);
  return end < 0 ? null : { target: angleEnd < 0 ? text.slice(from, to) : text.slice(from + 1, to - 1), end };
}

/** The index of each `[` in `text` mapped to that of its matching `]`: nested pairs counted, backslash-escaped brackets skipped. */
function bracketPairs(text) {
  const pairs = new Map();
  const open = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "[") open.push(i);
    else if (text[i] === "]" && open.length > 0) pairs.set(open.pop(), i);
  }
  return pairs;
}

/**
 * Every inline link in `text` as `{ index, target, close, end }`, by start offset: `close` is the index of its text's `]`, `end` the one past its closing
 * `)`. A link's text is scanned for links of its own; its target is not.
 */
function scanLinks(text) {
  const pairs = bracketPairs(text);
  const links = [];
  const targetEnds = new Map(); // a found link's `]` → the index past its closing `)`
  for (let i = 0; i < text.length; ) {
    const close = pairs.get(i);
    const link = close === undefined ? null : readTarget(text, close + 1);
    if (link) {
      links.push({ index: i, target: link.target, close, end: link.end });
      targetEnds.set(close, link.end);
    }
    i = targetEnds.get(i) ?? i + 1;
  }
  return links;
}

/**
 * Every inline link in `content` outside code (see `stripCode`), in document order: `{ line, raw, path, anchor }`, `line` 1-based. `raw` is the target as
 * written — the bracket content of a `<…>` target, otherwise the bare target (a link title is dropped); `path` is `cleanTarget` of it with its backslash
 * escapes resolved (null for an anchor-only link); `anchor` the text after the first `#`, percent-decoded (kept as is when the escape is malformed), or
 * null — so `#%C3%BCberblick` compares equal to the heading slug `überblick`. Links with a URL scheme are dropped entirely.
 */
export function parseLinks(content) {
  const out = [];
  let line = 1;
  let at = 0;
  for (const link of scanLinks(stripCode(content))) {
    for (; at < link.index; at++) if (content[at] === "\n") line++;
    const raw = link.target.trim();
    if (SCHEME_RE.test(raw)) continue;
    const target = raw.replace(ESCAPE_RE, "$1");
    const hash = target.indexOf("#");
    let anchor = hash >= 0 && hash < target.length - 1 ? target.slice(hash + 1) : null;
    if (anchor !== null) {
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        // malformed escape: keep the undecoded text, as cleanTarget does for the path
      }
    }
    out.push({ line, raw, path: cleanTarget(target), anchor });
  }
  return out;
}

/** `text` with every inline link, nested ones too, replaced by its link text. Code is not looked for: `text` is one heading, not a document. */
export function linkText(text) {
  const cuts = scanLinks(text).flatMap(({ index, close, end }) => [[index, index + 1], [close, end]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  let from = 0;
  for (const [start, end] of cuts) {
    out.push(text.slice(from, start));
    from = end;
  }
  out.push(text.slice(from));
  return out.join("");
}

/** Every inline-link target in `content` outside code, in document order with duplicates kept: the non-null `path`s of `parseLinks(content)`. */
export function linkTargets(content) {
  return parseLinks(content)
    .map((link) => link.path)
    .filter((target) => target !== null);
}

/**
 * The normalized repo-relative POSIX path a cleaned `target` names from the doc at repo-relative `docRel`: a leading `/` is the repo root, anything else is
 * relative to the doc's directory. It may start with `../` (a link out of the repo); the caller decides what that means.
 */
export function resolveLinkTarget(docRel, target) {
  const joined = target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(docRel), target);
  return path.posix.normalize(joined);
}
