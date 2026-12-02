// The audit skill's one markdown-link parser: census.mjs (docs dead links and staleness) and scope.mjs (doc → file dependency edges) both read link
// targets through it, so the two agree on what a link names. A leaf module: `node:path` only, no other skill module.
import path from "node:path";

// Inline markdown links: [text](target). Image syntax (`![alt](src)`) matches too; the "!" sits outside the match. Module-private, because a /g regex
// carries `lastIndex` between calls.
const MD_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;
const SCHEME_RE = /^[a-z]+:/i;

/**
 * A raw link target or path-shaped span, cleaned to the path it names, or null when it names none: trimmed; null for a URL scheme (`https:`, `mailto:`,
 * `ftp:`, …) or an anchor-only `#…`; cut at the first `#`; one leading `<` and one trailing `>` stripped; percent-decoded (kept as is when the escape is
 * malformed); null when nothing is left.
 */
export function cleanTarget(raw) {
  let target = raw.trim();
  if (SCHEME_RE.test(target) || target.startsWith("#")) return null;
  target = target.split("#")[0].replace(/^</, "").replace(/>$/, "");
  try {
    target = decodeURI(target);
  } catch {
    // malformed escape: keep the undecoded text
  }
  return target.length > 0 ? target : null;
}

/** Every inline-link target in `content`, in document order with duplicates kept, each passed through `cleanTarget`; the ones naming no path dropped. */
export function linkTargets(content) {
  const out = [];
  for (const match of content.matchAll(MD_LINK_RE)) {
    const target = cleanTarget(match[1]);
    if (target !== null) out.push(target);
  }
  return out;
}

/**
 * The normalized repo-relative POSIX path a cleaned `target` names from the doc at repo-relative `docRel`: a leading `/` is the repo root, anything else is
 * relative to the doc's directory. It may start with `../` (a link out of the repo); the caller decides what that means.
 */
export function resolveLinkTarget(docRel, target) {
  const joined = target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(docRel), target);
  return path.posix.normalize(joined);
}
