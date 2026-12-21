// The one markdown-link parser for both skills: docs-sync's provenance.mjs (checkLinks, dead links and anchors) and the audit's census.mjs (docs dead
// links and staleness) and scope.mjs (doc → file dependency edges) all read link targets through it, so the three agree on what a link names. It lives
// in docs-sync because docs-sync also ships standalone and must stay self-contained, while the audit already depends on docs-sync. A leaf module:
// `node:path` only, no other skill module.
import path from "node:path";

// Inline markdown links: [text](target) or [text](<target>), with an optional "title", 'title' or (title) after whitespace. Image syntax (`![alt](src)`)
// matches too; the "!" sits outside the match. Group 1 is a `<…>` target (spaces allowed), group 2 a bare one (no whitespace): as in CommonMark,
// `[a](x y.md)` is not a link at all. Module-private, because a /g regex carries `lastIndex` between calls.
const MD_LINK_RE = /\[[^\]]*\]\(\s*(?:<([^>\n]*)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
// An RFC 3986 scheme (`https:`, `git+ssh:`, `x-man-page:`, `s3:`), but not a `path:<line>` editor hint such as `a.ts:12` or `README.md:3#h`.
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\d+(?:#|$))/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;
// A newline that ends a paragraph: the next line holds only whitespace (or the text ends). Sticky, so it tests at one index.
const BLANK_LINE_RE = /\n[ \t\r]*(?:\n|$)/y;

const blank = (s) => s.replace(/[^\n]/g, " ");

/** `text` with every inline code span (a backtick run closed by a run of the same length, not across a blank line) blanked; an unclosed run is text. */
function stripSpans(text) {
  const out = [];
  let i = 0;
  let from = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (text[j] === "`") j++;
    const run = j - i;
    let close = -1;
    for (let k = j; k < text.length; ) {
      if (text[k] === "`") {
        let m = k;
        while (text[m] === "`") m++;
        if (m - k === run) {
          close = k;
          break;
        }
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

/**
 * Every inline link in `content` outside code (see `stripCode`), in document order: `{ line, raw, path, anchor }`, `line` 1-based. `raw` is the target as
 * written — the bracket content of a `<…>` target, otherwise the text up to the first whitespace (a link title is dropped); `path` is `cleanTarget(raw)`
 * (null for an anchor-only link); `anchor` the text after the first `#`, percent-decoded (kept as is when the escape is malformed), or null — so
 * `#%C3%BCberblick` compares equal to the heading slug `überblick`. Links with a URL scheme are dropped entirely.
 */
export function parseLinks(content) {
  const out = [];
  let line = 1;
  let at = 0;
  for (const match of stripCode(content).matchAll(MD_LINK_RE)) {
    for (; at < match.index; at++) if (content[at] === "\n") line++;
    const raw = (match[1] ?? match[2]).trim();
    if (SCHEME_RE.test(raw)) continue;
    const hash = raw.indexOf("#");
    let anchor = hash >= 0 && hash < raw.length - 1 ? raw.slice(hash + 1) : null;
    if (anchor !== null) {
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        // malformed escape: keep the undecoded text, as cleanTarget does for the path
      }
    }
    out.push({ line, raw, path: cleanTarget(raw), anchor });
  }
  return out;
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
