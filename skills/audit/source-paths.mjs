// source-paths.mjs — path and import predicates over repo-relative paths: what counts as source or as a doc, a file's stem, where a relative import
// lands, and how the report and the prompts print what a checkout names. Shared by the census, scope, reconcile and /fe-arch's fe-metrics.mjs, so a census
// that fails to load leaves the others working. Its one relative import is test-paths.mjs (module-graph.test.mjs pins it); these are not in that file because
// tests-sync loads it and test-paths.test.mjs pins it to none.

import path from "node:path";

import { CODE_EXTENSIONS, isTestFile } from "./test-paths.mjs";

// Extensions the cross-import resolver will both scan for import/require statements and, in this order, append to a specifier when resolving it to a file.
export const IMPORT_RESOLUTION_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
// What a specifier naming TypeScript's emitted file may stand for on disk.
const EMITTED_EXT_SOURCES = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g, // import ... from "..."; export ... from "..."
  /\bimport\s+['"]([^'"]+)['"]/g, // side-effect import "..."
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, // require("...")
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic import("...")
];

// "*.config.*" (e.g. vitest.config.ts, jest.config.js) — config, not source.
const CONFIG_BASENAME_RE = /\.config\.[^.]+$/;

/** True when `relPath` counts as a source file: a code extension, and
 * neither a test file nor a `*.config.*` file. */
export function isSourceFile(relPath) {
  if (isTestFile(relPath)) return false;
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  if (CONFIG_BASENAME_RE.test(base)) return false;
  const ext = path.posix.extname(relPath).slice(1).toLowerCase();
  return CODE_EXTENSIONS.has(ext);
}

const README_BASENAME_RE = /^readme/i;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
// Doc dirs the docs section never scans, as consecutive path segments matched at any depth: records of a moment that are pruned in time, not reference
// docs. superpowers' specs and plans are one branch's scaffolding; auditing them for drift files findings on documents that are meant to go stale, and
// counting their lines in loc.docs dilutes the docs grade.
const IGNORED_DOC_DIRS = [["docs", "superpowers"]];

/** True when `relPath` sits where docs live: `README*` at any depth, or any
 * markdown file under a `docs/` dir — markdown only in both cases, since link
 * extraction is a markdown-syntax regex. Ignored doc dirs included: reconcile
 * uses this to retire old docs findings on docs that left the scope. */
export function isDocPath(relPath) {
  if (!MARKDOWN_EXT_RE.test(relPath)) return false;
  const segments = relPath.split("/");
  if (README_BASENAME_RE.test(segments[segments.length - 1])) return true;
  return segments.slice(0, -1).includes("docs");
}

/** True when `relPath` is a doc the docs section should scan: an isDocPath
 * file that does not sit under an IGNORED_DOC_DIRS dir. */
export function isDocFile(relPath) {
  if (!isDocPath(relPath)) return false;
  const dirs = relPath.split("/").slice(0, -1);
  return !IGNORED_DOC_DIRS.some((ignored) => dirs.some((_, i) => ignored.every((seg, j) => dirs[i + j] === seg)));
}

/** `name.test.ts` → `name`; null when the basename is not a test-shaped name. */
export function testStem(rel) {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  const m = base.match(/^(.*)\.(test|spec)\.[^.]+$/);
  return m ? m[1] : null;
}

export function sourceStem(rel) {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  const ext = path.posix.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

/** True when an import specifier is relative: `.`, `..`, or anything that starts with `./` or `../`. */
export function isRelativeSpecifier(spec) {
  return spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");
}

/** Pulls every relative import/require specifier (`isRelativeSpecifier`) out of a
 * source file's text. */
export function extractRelativeSpecifiers(content) {
  const specifiers = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(content)) !== null) {
      if (isRelativeSpecifier(match[1])) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

/**
 * The paths an import of `specifier` may stand for, best first, where `base` is the path the specifier names: `base` exactly as written; TypeScript's
 * emitted-extension substitution (`./foo.js` for a `foo.ts` or `foo.tsx`, `./foo.jsx` for a `foo.tsx`, `./foo.mjs` for a `foo.mts`, `./foo.cjs` for a
 * `foo.cts`); each of `exts` appended to the full path; then `index` with each. No other extension is ever cut: in `./agents.client` the `.client` is part
 * of the name. A specifier that ends in `/`, or whose last segment is `.` or `..`, names a directory, so only the index files are candidates: `..` is never
 * the `src.ts` beside `src/`.
 * @param {string} base
 * @param {string} specifier
 * @param {string[]} [exts]
 * @returns {string[]}
 */
export function importCandidates(base, specifier, exts = IMPORT_RESOLUTION_EXTS) {
  const indexFiles = exts.map((e) => path.posix.join(base, "index" + e));
  if (/(^|\/)\.{0,2}$/.test(specifier)) return indexFiles;
  const ext = path.posix.extname(base);
  const emitted = (EMITTED_EXT_SOURCES[ext] ?? []).map((e) => base.slice(0, -ext.length) + e);
  return [base, ...emitted, ...exts.map((e) => base + e), ...indexFiles];
}

/**
 * Resolves a relative import `specifier` written in `fromRelPath` against `fileSet` (the full repo-relative file list): the first of `importCandidates`
 * that is listed, or null.
 */
export function resolveRelativeImport(fromRelPath, specifier, fileSet) {
  const base = path.posix.join(path.posix.dirname(fromRelPath), specifier);
  return importCandidates(base, specifier).find((candidate) => fileSet.has(candidate)) ?? null;
}

// Every character a reader of a prompt or a report may take for the end of a line, and how each is written instead.
const LINE_BREAKS = {
  "\n": "\\n", "\r": "\\r", "\v": "\\v", "\f": "\\f", "\u0085": "\\u0085", "\u2028": "\\u2028", "\u2029": "\\u2029",
};
const LINE_BREAK_RE = new RegExp(`[${Object.keys(LINE_BREAKS).join("")}]`, "g");

/** True when `text` holds a character that ends a line. */
export function hasLineBreak(text) {
  return text.search(LINE_BREAK_RE) >= 0;
}

/** `text` on one line, each line break written visibly: what an audited checkout names or records must not start a line of its own in a prompt. */
export function oneLine(text) {
  return text.replace(LINE_BREAK_RE, (ch) => LINE_BREAKS[ch]);
}

// Keep each path in a single Markdown code span, even when it contains backticks or line breaks.
export function pathSpan(rel) {
  const text = oneLine(rel);
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)));
  const pad = /^[` ]|[` ]$/.test(text) ? " " : "";
  return fence + pad + text + pad + fence;
}
