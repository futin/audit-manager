// Test-path rules shared by the census and the tests-sync skill. Zero dependencies and no relative imports: tests-sync must not import census.mjs (the
// census loads checkers with a top-level await import(), so that would deadlock).

import path from "node:path";

const TEST_FILE_BASENAME_RE = /\.(test|spec)\.[^.]+$/;
export const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__"]);

export const CODE_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts",
  "py", "rb", "go", "rs", "java", "kt", "kts",
  "c", "h", "cc", "cpp", "hpp", "cs", "php", "swift",
  "scala", "sql", "sh", "bash", "vue", "svelte",
]);

/**
 * True when `relPath` lives in test territory — a `*.test.*`/`*.spec.*` basename, or anything under a `test`/`tests`/`__tests__` dir: tests, helpers and
 * fixtures alike. It answers "not this repo's source", never "is a test": count tests with isTestCodeFile.
 */
export function isTestFile(relPath) {
  const segments = relPath.split("/");
  const base = segments[segments.length - 1];
  if (TEST_FILE_BASENAME_RE.test(base)) return true;
  return segments.slice(0, -1).some((segment) => TEST_DIR_SEGMENTS.has(segment));
}

// SKILL.md step 2's fixture set, matched by whole path segment: `fixture`, `fixtures`, `__fixtures__`, `testdata`, or `data` directly under
// `test`/`tests`. Only directory segments count — the basename is the file itself.
const FIXTURE_DIR_SEGMENTS = new Set(["fixture", "fixtures", "__fixtures__", "testdata"]);

/** True when `relPath` sits under a fixture or test-data directory (see FIXTURE_DIR_SEGMENTS). */
export function isFixturePath(relPath) {
  const dirs = relPath.split("/").slice(0, -1);
  return dirs.some(
    (seg, i) => FIXTURE_DIR_SEGMENTS.has(seg) || (seg === "data" && i > 0 && (dirs[i - 1] === "test" || dirs[i - 1] === "tests")),
  );
}

/**
 * True when `relPath` is this repo's test code: a `*.test.*`/`*.spec.*` basename, or a code file under a test dir (test-support helpers included), and
 * never anything under a fixture dir (isFixturePath, `__snapshots__`, `fixture-*`/`fixtures-*`) — a fixture holds another repo's files, its tests too.
 */
export function isTestCodeFile(relPath) {
  if (isFixturePath(relPath)) return false;
  const segments = relPath.split("/");
  const dirs = segments.slice(0, -1);
  if (dirs.some((seg) => seg === "__snapshots__" || /^fixtures?-/.test(seg))) return false;
  if (TEST_FILE_BASENAME_RE.test(segments[segments.length - 1])) return true;
  const ext = path.posix.extname(relPath).slice(1).toLowerCase();
  return CODE_EXTENSIONS.has(ext) && dirs.some((seg) => TEST_DIR_SEGMENTS.has(seg));
}

/**
 * True when `relPath` is a test input rather than a source: a test file, a fixture path (isFixturePath), or anything under a `__snapshots__` or
 * `fixture-*`/`fixtures-*` directory.
 */
export function isTestSide(relPath) {
  if (isTestFile(relPath) || isFixturePath(relPath)) return true;
  return relPath.split("/").slice(0, -1).some((seg) => seg === "__snapshots__" || /^fixtures?-/.test(seg));
}
