#!/usr/bin/env node
// census.mjs — deterministic repo census. No dependencies of its own (Node built-ins only); optionally invokes knip/jscpd if installed.
//
// Walks a repo once (git ls-files when it's a git work tree, a recursive fs
// walk otherwise), then runs a set of independent "sections" over the shared
// file list. Each section is wrapped in its own try/catch so one section
// throwing never takes down the rest: the failure is recorded under
// `errors.<section>` and every other section still prints. The only thing
// that exits the process non-zero is the repo path not existing at all.
//
// This file defines eight sections (`inventory`, `boundary`, `db`, `tests`,
// `docs`, `security`, `meta`, `deadCode`) — the full census schema (the output
// contract is SKILL.md §1's census table, with `loc` and `scope`). Each one receives the same shared `ctx` (repo
// root, discovered file list, git flag) so the walk only ever runs once.
//
// CLI: node census.mjs [repoPath] [--trusted] [--tests-coverage <file>]   (default ".", prints JSON to stdout; --trusted lets knip run, see deadCode below;
// --tests-coverage names a `tests-sync measure --json` file the tests section uses instead of the committed stamp)
// Library: import { runCensus } from "./census.mjs"

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isMain, parseCli } from "./cli.mjs";
import { gitSafe } from "./git.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { countLines } from "./lines.mjs";
// Static, unlike the docs-sync checker loaded below: a missing docs-sync folder breaks the audit loudly, where a missing checker costs only the docs plan.
import { linkTargets, resolveLinkTarget } from "../docs-sync/tools/md-links.mjs";
import { CODE_EXTENSIONS, TEST_DIR_SEGMENTS, isFixturePath, isTestCodeFile, isTestFile } from "./test-paths.mjs";

export { isFixturePath, isTestCodeFile, isTestFile };

// The docs-sync checker beside this skill (both ship in the plugin), loaded once. Its `snapshot(gitRoot, { git })` judges the repo's docs-sync plan;
// a failed load leaves null, and a repo with a plan file then audits its docs as if it had none, with `docs.planError` saying why (buildDocs).
let docsSyncSnapshot = null;
try {
  const checker = await import("../docs-sync/tools/provenance.mjs");
  if (typeof checker.snapshot === "function") docsSyncSnapshot = checker.snapshot;
} catch {
  docsSyncSnapshot = null;
}

// The tests-sync checker beside this skill, loaded the same way: `snapshot` reads the committed stamp, `freshSnapshot` a `measure --json` file. A failed
// load leaves null, and a repo with a tests-sync plan then reports `tests.planError`.
let testsSyncChecker = null;
try {
  const checker = await import("../tests-sync/tools/tests-sync.mjs");
  if (typeof checker.snapshot === "function" && typeof checker.freshSnapshot === "function") {
    testsSyncChecker = { snapshot: checker.snapshot, freshSnapshot: checker.freshSnapshot };
  }
} catch {
  testsSyncChecker = null;
}

const DOCS_SYNC_PLAN = "docs/.docs-sync.yml";
const TESTS_SYNC_PLAN = ".tests-sync/plan.json";

// The runner the census hands the docs-sync snapshot, so its git calls run hardened like every other census git call: provenance's runner contract
// (stdout trimmed on exit 0, null on a non-zero exit) over gitSafe, except that a spawn failure is null here too, never provenance's thrown GitError: the
// census degrades rather than halts. 64 MiB as listFilesGit's ls-files; the 1 MiB default would truncate a big repo.
function docsSyncGit(repo, args) {
  try {
    return gitSafe(repo, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch {
    return null;
  }
}

// Directory names the walker never enters, regardless of file source.
const DIR_SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "vendor",
  "coverage",
  ".next",
  ".venv",
  "target",
]);

// Lockfiles are noisy, machine-generated, and not source — skip by basename.
const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "poetry.lock",
]);

// Binary-ish extensions: never worth walking into content stats.
const BINARY_EXTENSIONS = new Set([
  // images
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "svg", "webp", "tiff", "tif", "avif",
  // fonts
  "woff", "woff2", "ttf", "otf", "eot",
  // archives
  "zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz",
  // media
  "mp3", "mp4", "wav", "avi", "mov", "mkv", "flac", "ogg", "webm",
  // misc binary/generated
  "pdf", "wasm", "map",
]);

const MAX_CONTENT_BYTES = 1024 * 1024; // 1 MB — content scans skip anything bigger.
const MAX_BIGGEST_FILES = 20;

// --- boundary + db heuristics --------------------------------------------
//
// These are deliberately simple substring/regex checks over raw text, not a
// real parser — census.mjs stays zero-dependency, so "detects an import" or
// "detects a dependency" means "the text looks like one", not "an AST says
// so". False positives/negatives are an accepted tradeoff for a
// dependency-free heuristic tool.

const FE_DIR_NAME_RE = /^(client|frontend|web|ui|app)$/;
const BE_DIR_NAME_RE = /^(server|backend|api|srv)$/;
const SHARED_DIR_NAME_RE = /^(shared|common|types)$/;
const EXPORT_TYPE_RE = /\bexport\s+(?:type|interface)\b/;

// Extensions the cross-import resolver will both scan for import/require
// statements and try when resolving a specifier to a file on disk.
const IMPORT_RESOLUTION_EXTS = [".ts", ".tsx", ".js", ".mjs"];
const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g, // import ... from "..."; export ... from "..."
  /\bimport\s+['"]([^'"]+)['"]/g, // side-effect import "..."
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, // require("...")
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic import("...")
];
const CROSS_IMPORT_CAP = 50;

const DB_DEP_TOKENS = [
  "prisma", "mongoose", "typeorm", "knex", "pg", "mysql2", "sequelize",
  "drizzle-orm", "sqlalchemy", "gorm", "diesel", "mongodb", "redis",
];
const DB_MANIFEST_BASENAME_RE = /^(package\.json|requirements.*\.txt|pyproject\.toml|go\.mod|Cargo\.toml)$/;
// Schema/migration modules by exact basename; a `migrations/` dir is caught separately below.
const SCHEMA_FILE_BASENAME_RE = /^(schema\.(sql|prisma|ts|js|mjs)|migrations?\.(sql|ts|js|mjs))$/;
// Local datastore files. Gitignored on purpose in most repos, so they are found by
// their own fs walk, never through ctx.files. Size is the only scale signal the
// census can take with zero deps; the -wal sidecar is reported beside its file.
const DATA_FILE_RE = /\.(sqlite3?|db)$/i;
const DATA_FILE_MAX_DEPTH = 6;
const DATA_FILE_CAP = 20;
// Tool indexes and nested checkouts hold .db files that say nothing about app data.
const DATA_DIR_SKIP = new Set([".codegraph", ".worktrees"]);
const QUERY_HIT_PATTERNS = [/\bSELECT\s.+?\sFROM\s/gi, /\.aggregate\(/g, /\.find\(\{/g];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Source string for a lookaround-bounded literal match of `token`, used
 * instead of \b: \b only works when the character on that side is a word
 * character, so it never matches at the start of a token like
 * "@nestjs/core" (both the quote before it and the "@" itself are
 * non-word characters — there is no \w/\W transition for \b to find).
 */
function tokenBoundarySource(token) {
  return `(?<![A-Za-z0-9_])${escapeRegex(token)}(?![A-Za-z0-9_])`;
}

function buildTokenSetRegex(tokens) {
  return new RegExp(tokens.map(tokenBoundarySource).join("|"));
}

function containsToken(text, token) {
  return new RegExp(tokenBoundarySource(token)).test(text);
}

const FE_DEP_RE = buildTokenSetRegex(["react", "vue", "svelte", "angular"]);
const BE_DEP_RE = buildTokenSetRegex(["express", "fastify", "@nestjs/core", "koa", "hapi"]);

// --- tests + docs heuristics ----------------------------------------------
//
// Same "heuristic, not a parser" tradeoff as above: "source file" means "has
// an extension we treat as code, and isn't a test/config file" — not "an
// AST says this compiles".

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

// Runner detection: a basename match against a known config-file shape, or
// (npm-ecosystem runners only) the runner's name appearing as a token
// somewhere in a package.json's raw text — same substring-with-boundaries
// trick as FE_DEP_RE/BE_DEP_RE above, deliberately not a real package.json
// field parse. Node's built-in runner has neither a config nor a dependency, so
// it is `node:test` when a package.json holds a `node … --test` invocation
// (NODE_TEST_RE). Every runner check skips files under a fixture dir
// (isFixturePath): `tests.runners` is path-less, so neither SKILL.md step 2 nor
// the tests auditor can discount a fixture's config after the fact.
const RUNNER_CONFIG_PATTERNS = [
  { name: "vitest", re: /^vitest\.config\.[^.]+$/ },
  { name: "jest", re: /^jest\.config\.[^.]+$/ },
  { name: "playwright", re: /^playwright\.config\.[^.]+$/ },
  { name: "mocha", re: /^\.mocharc(\.[^.]+)?$/ },
];
const RUNNER_DEP_NAMES = ["vitest", "jest", "playwright", "mocha"];
// `node`, then any flags, then `--test` as a whole flag: not `--test-reporter=…`, `--testPathPattern`, nor a `nodemon`/`node_modules` prefix. Only the
// common value-taking flags (NODE_VALUE_FLAGS) may carry a space-separated value (`--import tsx`); any other flag followed by a bare word ends the match,
// so `node --inspect script.js --test` — `--test` there is the script's own argument — is not Node's runner.
const NODE_VALUE_FLAGS = ["--import", "--loader", "--experimental-loader", "-r", "--require", "--env-file", "--conditions", "-C"];
const NODE_TEST_RE = new RegExp(
  `(?<![\\w-])node(?:\\s+(?:(?:${NODE_VALUE_FLAGS.join("|")})\\s+[^\\s-]\\S*|-{1,2}[\\w-]+(?:=\\S*)?))*\\s+--test(?![\\w=-])`,
);

const README_BASENAME_RE = /^readme/i;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
// Doc dirs the docs section never scans, as consecutive path segments matched at any depth: records of a moment that are pruned in time, not reference
// docs. superpowers' specs and plans are one branch's scaffolding; auditing them for drift files findings on documents that are meant to go stale, and
// counting their lines in loc.docs dilutes the docs grade.
const IGNORED_DOC_DIRS = [["docs", "superpowers"]];

// --- security + meta heuristics -------------------------------------------
//
// Same "heuristic, not a parser" tradeoff as above: security reports counts and files only, and the judgment is the auditor's.

const ENV_FILE_BASENAME_RE = /^\.env/;
const ENV_FILE_EXCEPTIONS = new Set([".env.example", ".env.sample", ".env.template"]);

// Checked in this order; first one present at repo root wins.
const MANIFEST_AGE_BASENAMES = ["package.json", "pyproject.toml", "go.mod", "Cargo.toml"];

// Fixed needle list, literal substrings (not regex) — order matches the
// `grepHits` keys of the output contract (SKILL.md §1's census table).
const GREP_NEEDLES = [
  "eval(",
  "child_process",
  "exec(",
  "dangerouslySetInnerHTML",
  "pickle.loads",
  "yaml.load(",
];

// Canonical entry-point basenames: exactly one extension segment after the
// name, so "index.ts" matches but "index.test.ts" (two dot-segments)
// doesn't — same "single dot-segment" shape as CONFIG_BASENAME_RE/
// TEST_FILE_BASENAME_RE in test-paths.mjs, which is what keeps test files out here
// without a separate isTestFile check.
const ENTRY_POINT_BASENAME_RE = /^(index|main|app)\.[^.]+$/;
const ENTRY_POINT_MAX_DEPTH = 3;
const MANIFEST_ENTRY_FIELDS = ["main", "module", "bin"];

const AUDITS_DIR = "audits";

/** Non-overlapping literal-substring occurrence count of `needle` in `text`. */
function countLiteralOccurrences(text, needle) {
  let count = 0;
  let idx = text.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = text.indexOf(needle, idx + needle.length);
  }
  return count;
}

/**
 * Reads `relPath` (repo-relative, POSIX) as utf8 text, or returns null when
 * it's missing, unreadable, or bigger than MAX_CONTENT_BYTES. Fail-open by
 * design: callers treat null as "no signal from this file", not an error.
 */
function readFileIfSmall(repoPath, relPath) {
  const abs = path.join(repoPath, ...relPath.split("/"));
  try {
    const stat = fs.statSync(abs);
    if (stat.size > MAX_CONTENT_BYTES) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/** First path segment of a repo-relative POSIX path, or the whole path when
 * it has no "/" (a root-level file is its own distinct "root" for the
 * cross-import boundary check). */
function rootOf(relPath) {
  const idx = relPath.indexOf("/");
  return idx === -1 ? relPath : relPath.slice(0, idx);
}

/** Pulls every relative (`./` or `../`) import/require specifier out of a
 * source file's text. */
export function extractRelativeSpecifiers(content) {
  const specifiers = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(content)) !== null) {
      const spec = match[1];
      if (spec.startsWith("./") || spec.startsWith("../")) {
        specifiers.push(spec);
      }
    }
  }
  return specifiers;
}

/**
 * Resolves a relative import `specifier` written in `fromRelPath` against
 * `fileSet` (the full repo-relative file list), trying the specifier as
 * given, then swapping/appending each of IMPORT_RESOLUTION_EXTS, then
 * index-file resolution — mirrors Node/TS resolution closely enough to
 * follow the common "source imports './foo.js', real file is './foo.ts'"
 * pattern. Returns the resolved repo-relative path, or null.
 */
export function resolveRelativeImport(fromRelPath, specifier, fileSet) {
  const fromDir = path.posix.dirname(fromRelPath);
  const joined = path.posix.join(fromDir, specifier);
  const ext = path.posix.extname(joined);
  const withoutExt = ext ? joined.slice(0, -ext.length) : joined;

  const candidates = [joined];
  for (const e of IMPORT_RESOLUTION_EXTS) candidates.push(withoutExt + e);
  for (const e of IMPORT_RESOLUTION_EXTS) candidates.push(path.posix.join(withoutExt, "index" + e));

  return candidates.find((candidate) => fileSet.has(candidate)) || null;
}

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

/** True when `repoPath` is inside a git work tree (git CLI required). */
function isGitWorkTree(repoPath) {
  try {
    const out = gitSafe(repoPath, ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out === "true";
  } catch {
    return false;
  }
}

/** Shared skip predicate applied to both the git and fs-walk file sources. */
export function shouldSkipFile(relPosixPath) {
  const segments = relPosixPath.split("/");
  if (segments.some((segment) => DIR_SKIP.has(segment))) return true;

  const base = segments[segments.length - 1];
  if (LOCKFILE_NAMES.has(base)) return true;

  const ext = path.extname(base).slice(1).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;

  return false;
}

/**
 * File source for a git work tree: tracked files present in the work tree, skip list still applied. `ls-files` lists the index, so a file removed
 * with plain `rm` (not yet staged) is dropped via `ls-files --deleted`; staged additions stay, untracked files stay out.
 */
function listFilesGit(repoPath) {
  const lsFiles = (...extra) =>
    gitSafe(repoPath, ["ls-files", "-z", ...extra], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter((p) => p.length > 0);
  const deleted = new Set(lsFiles("--deleted"));
  return lsFiles()
    .filter((p) => !deleted.has(p))
    .filter((p) => !shouldSkipFile(p));
}

/**
 * File source for a plain directory: recursive walk, dotfiles included. `outcome.status` (when given) ends as "complete", "partial" (an inner directory
 * could not be read) or "unavailable" (the root could not be read): only the private inventory reads it, the census itself never changes.
 */
function listFilesWalk(repoPath, outcome = {}) {
  const results = [];
  outcome.status = "complete";

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // Unreadable directory: skip it silently rather than crash the walk.
      outcome.status = dir === repoPath ? "unavailable" : "partial";
      return;
    }

    for (const entry of entries) {
      // Symlinks are neither followed into nor listed as files, to avoid
      // cycles and to keep the census reflecting real on-disk content.
      if (entry.isSymbolicLink()) continue;

      const abs = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (DIR_SKIP.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(repoPath, abs));
        if (shouldSkipFile(rel)) continue;
        results.push(rel);
      }
    }
  }

  walk(repoPath);
  return results;
}

function buildInventory(ctx) {
  const locByLang = {};
  const biggestCandidates = [];
  let skippedForSize = 0;

  for (const rel of ctx.files) {
    const abs = path.join(ctx.repoPath, ...rel.split("/"));
    try {
      const stat = fs.statSync(abs);
      if (stat.size > MAX_CONTENT_BYTES) {
        skippedForSize += 1;
        continue;
      }

      const content = fs.readFileSync(abs, "utf8");
      const loc = countLines(content);
      const ext = path.extname(rel).slice(1).toLowerCase();
      locByLang[ext] = (locByLang[ext] || 0) + loc;
      biggestCandidates.push({ path: rel, loc });
    } catch {
      // Unreadable file (permissions, race, non-utf8, ...): fail open by
      // leaving it out of content stats. It is still counted in fileCount
      // because it was already found by the walker above.
    }
  }

  biggestCandidates.sort((a, b) => b.loc - a.loc);

  return {
    fileCount: ctx.files.length,
    locByLang,
    biggestFiles: biggestCandidates.slice(0, MAX_BIGGEST_FILES),
    skippedForSize,
  };
}

/**
 * FE/BE root-dir candidates: dirs whose own name matches the FE/BE dir name
 * patterns, or whose package.json mentions an FE/BE framework dependency.
 * Shared by `buildBoundary` (reports them directly) and `buildMeta`
 * (entryPoints scans file names underneath them).
 *
 * Candidates are depth-1 dirs, plus depth-2 dirs sitting inside a *container*:
 * a parent with no package.json of its own whose child has one. That second
 * case is what a workspace monorepo looks like — `apps/`, `packages/` and
 * `services/` are containers, and the real FE/BE packages are one level down.
 * A depth-1-only scan tests `apps` (matching no pattern, carrying no manifest)
 * and reports NO boundary at all for the whole repo, which reads downstream as
 * "this repo has no FE/BE seam" rather than "the detector could not see it".
 * The container test is what keeps this from over-reaching: an ordinary source
 * folder inside a package (`client/api/`) is not a sibling package, and a
 * manifest-less `lib/api/` is not one either.
 */
function detectFeBeDirs(ctx) {
  const depth1Dirs = new Set();
  const depth2Dirs = new Set();
  for (const rel of ctx.files) {
    const first = rel.indexOf("/");
    if (first === -1) continue;
    depth1Dirs.add(rel.slice(0, first));
    const second = rel.indexOf("/", first + 1);
    if (second !== -1) depth2Dirs.add(rel.slice(0, second));
  }

  const hasManifest = (dir) =>
    readFileIfSmall(ctx.repoPath, `${dir}/package.json`) !== null;

  const candidates = [...depth1Dirs];
  for (const dir of depth2Dirs) {
    const parent = dir.slice(0, dir.indexOf("/"));
    if (!hasManifest(parent) && hasManifest(dir)) candidates.push(dir);
  }

  const feDirs = [];
  const beDirs = [];
  for (const dir of candidates) {
    const pkgContent = readFileIfSmall(ctx.repoPath, `${dir}/package.json`) || "";
    // Match the dir's own name, not its path, so `apps/web` tests as `web`.
    const name = dir.slice(dir.lastIndexOf("/") + 1);
    if (FE_DIR_NAME_RE.test(name) || FE_DEP_RE.test(pkgContent)) feDirs.push(dir);
    if (BE_DIR_NAME_RE.test(name) || BE_DEP_RE.test(pkgContent)) beDirs.push(dir);
  }
  feDirs.sort();
  beDirs.sort();

  return { feDirs, beDirs };
}

/**
 * FE/BE root dirs, shared-type files, and cross-boundary relative imports.
 * Regex over import/require lines: counts and a file list, no AST.
 */
function buildBoundary(ctx) {
  const fileSet = new Set(ctx.files);
  const { feDirs, beDirs } = detectFeBeDirs(ctx);
  const feBeDirs = new Set([...feDirs, ...beDirs]);

  const sharedTypeFiles = new Set();
  for (const rel of ctx.files) {
    const idx = rel.indexOf("/");
    const root = idx === -1 ? null : rel.slice(0, idx);

    if (root !== null && SHARED_DIR_NAME_RE.test(root)) {
      const content = readFileIfSmall(ctx.repoPath, rel);
      if (content !== null && EXPORT_TYPE_RE.test(content)) {
        sharedTypeFiles.add(rel);
      }
    }
    // feBeDirs can hold nested paths ("apps/web"), so compare by path prefix
    // rather than by depth-1 root, or a package's own .d.ts reads as shared.
    const underFeBe = [...feBeDirs].some((d) => rel.startsWith(`${d}/`));
    if (rel.endsWith(".d.ts") && !underFeBe) {
      sharedTypeFiles.add(rel);
    }
  }

  const crossImports = [];
  for (const rel of ctx.files) {
    if (!IMPORT_RESOLUTION_EXTS.includes(path.posix.extname(rel))) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;

    const fromRoot = rootOf(rel);
    for (const specifier of extractRelativeSpecifiers(content)) {
      const resolved = resolveRelativeImport(rel, specifier, fileSet);
      if (resolved && rootOf(resolved) !== fromRoot) {
        crossImports.push({ from: rel, to: resolved });
      }
    }
  }
  crossImports.sort((a, b) =>
    a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from),
  );

  return {
    feDirs,
    beDirs,
    sharedTypeFiles: [...sharedTypeFiles].sort(),
    crossImports: crossImports.slice(0, CROSS_IMPORT_CAP),
    crossImportCount: crossImports.length,
  };
}

/**
 * DB-flavored dependencies, schema/migration paths, `.sql` files, and
 * per-file query-shape hit counts.
 */
function buildDb(ctx) {
  const deps = new Set();
  for (const rel of ctx.files) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (!DB_MANIFEST_BASENAME_RE.test(base)) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;
    for (const token of DB_DEP_TOKENS) {
      if (containsToken(content, token)) deps.add(token);
    }
  }

  const schemaPaths = new Set();
  const sqlFiles = [];
  for (const rel of ctx.files) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (SCHEMA_FILE_BASENAME_RE.test(base)) schemaPaths.add(rel);
    if (rel.endsWith(".sql")) sqlFiles.push(rel);

    const segments = rel.split("/");
    const migrationsIdx = segments.indexOf("migrations");
    if (migrationsIdx !== -1) {
      schemaPaths.add(segments.slice(0, migrationsIdx + 1).join("/"));
    }
  }

  const queryHits = [];
  for (const rel of ctx.files) {
    if (isTestFile(rel)) continue;
    const ext = path.posix.extname(rel).slice(1).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;

    let count = 0;
    for (const pattern of QUERY_HIT_PATTERNS) {
      pattern.lastIndex = 0;
      const matches = content.match(pattern);
      if (matches) count += matches.length;
    }
    if (count > 0) queryHits.push({ path: rel, count });
  }
  queryHits.sort((a, b) => a.path.localeCompare(b.path));

  return {
    deps: [...deps].sort(),
    schemaPaths: [...schemaPaths].sort(),
    sqlFiles: sqlFiles.sort(),
    queryHits,
    dataFiles: findDataFiles(ctx.repoPath),
  };
}

/**
 * SQLite-style data files anywhere under the repo, gitignored ones included,
 * largest first: `{path, bytes, walBytes}`. Gives the db and runtime auditors
 * the data volume to judge query cost at, instead of fixture size.
 */
function findDataFiles(repoPath) {
  const found = [];
  function walk(dir, depth) {
    if (depth > DATA_FILE_MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!DIR_SKIP.has(entry.name) && !DATA_DIR_SKIP.has(entry.name)) walk(abs, depth + 1);
      } else if (entry.isFile() && DATA_FILE_RE.test(entry.name)) {
        let bytes;
        try {
          bytes = fs.statSync(abs).size;
        } catch {
          continue; // Gone (or unreadable) since the readdir: leave it out, like an unreadable directory.
        }
        let walBytes = 0;
        try {
          walBytes = fs.statSync(`${abs}-wal`).size;
        } catch {
          // No sidecar: WAL off, or checkpointed and removed.
        }
        found.push({ path: toPosix(path.relative(repoPath, abs)), bytes, walBytes });
      }
    }
  }
  walk(repoPath, 0);
  found.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return found.slice(0, DATA_FILE_CAP);
}

/**
 * Test vs source file counts, detected test runners, and the depth-1 dirs
 * that do/don't have test coverage.
 */
function buildTests(ctx) {
  const testFileCount = ctx.files.filter(isTestCodeFile).length;
  const sourceFileCount = ctx.files.filter(isSourceFile).length;

  const runners = new Set();
  const runnerFiles = ctx.files.filter((rel) => !isFixturePath(rel));
  for (const rel of runnerFiles) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);

    for (const { name, re } of RUNNER_CONFIG_PATTERNS) {
      if (re.test(base)) runners.add(name);
    }

    if (base === "package.json") {
      const content = readFileIfSmall(ctx.repoPath, rel) || "";
      for (const name of RUNNER_DEP_NAMES) {
        if (containsToken(content, name)) runners.add(name);
      }
      if (NODE_TEST_RE.test(content)) runners.add("node:test");
    }

    if (base === "pytest.ini" || base === "conftest.py") runners.add("pytest");
  }
  const hasGoMod = runnerFiles.some((rel) => rel.slice(rel.lastIndexOf("/") + 1) === "go.mod");
  const hasGoTest = runnerFiles.some((rel) => rel.endsWith("_test.go"));
  if (hasGoMod && hasGoTest) runners.add("go");

  // Directories using the test/tests/__tests__ naming convention (the
  // dir-segment half of isTestFile) — distinct from zeroTestDirs below,
  // which is about coverage, not naming convention. A repo that co-locates
  // *.test.* files next to their source (like this fixture) legitimately
  // has no entries here.
  const testDirs = new Set();
  for (const rel of ctx.files) {
    const segments = rel.split("/");
    for (let i = 0; i < segments.length - 1; i++) {
      if (TEST_DIR_SEGMENTS.has(segments[i])) {
        testDirs.add(segments.slice(0, i + 1).join("/"));
      }
    }
  }

  const depth1Dirs = new Set();
  for (const rel of ctx.files) {
    const idx = rel.indexOf("/");
    if (idx !== -1) depth1Dirs.add(rel.slice(0, idx));
  }

  // A depth-1 dir has tests when test code sits beneath it, or when test code elsewhere credits it by one of three signals:
  //   1. a root test|tests|__tests__/<dir>/ mirror — test/client/x.test.tsx credits client (only the first level under the test dir);
  //   2. a relative import from test code that resolves to a source file under the dir — test/server/a.test.ts importing ../../shared/types credits shared;
  //   3. a path-tail mirror — test/<sub…>/<stem>.test.<ext> credits D when D/<sub…>/<stem>.<any code ext> is a source file
  //      (test/design/render-mocks.test.ts credits docs via docs/design/render-mocks.mjs); a bare basename-stem match credits nothing.
  // Only isTestCodeFile files count, so a fixture never credits anything; signals 2 and 3 also need a test-shaped basename (*.test.* / *.spec.*), so a
  // helper under the test dir (test/helpers.ts) credits nothing either, and a file directly in the root test dir earns no mirror credit (signal 1).
  // Still out of scope: a test that reaches its subject only by a computed path whose tail does not match the subject's path.
  const mirroredTestDirs = new Set();
  const fileSet = new Set(ctx.files);
  const sourceByTail = new Map();
  for (const rel of ctx.files) {
    if (!isSourceFile(rel)) continue;
    const idx = rel.indexOf("/");
    if (idx === -1) continue;
    const tail = path.posix.join(path.posix.dirname(rel.slice(idx + 1)), sourceStem(rel));
    if (!sourceByTail.has(tail)) sourceByTail.set(tail, new Set());
    sourceByTail.get(tail).add(rel.slice(0, idx));
  }
  for (const rel of ctx.files) {
    if (!isTestCodeFile(rel)) continue;
    const segments = rel.split("/");
    const stem = testStem(rel);
    if (segments.length >= 3 && TEST_DIR_SEGMENTS.has(segments[0])) {
      mirroredTestDirs.add(segments[1]);
      if (stem !== null) {
        for (const dir of sourceByTail.get([...segments.slice(1, -1), stem].join("/")) || []) mirroredTestDirs.add(dir);
      }
    }
    if (stem === null) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;
    for (const specifier of extractRelativeSpecifiers(content)) {
      const resolved = resolveRelativeImport(rel, specifier, fileSet);
      if (resolved && resolved.includes("/") && isSourceFile(resolved)) mirroredTestDirs.add(rootOf(resolved));
    }
  }

  const zeroTestDirs = [];
  for (const dir of depth1Dirs) {
    const prefix = `${dir}/`;
    const filesUnder = ctx.files.filter((rel) => rel.startsWith(prefix));
    const hasSource = filesUnder.some(isSourceFile);
    const hasTest = filesUnder.some(isTestCodeFile) || mirroredTestDirs.has(dir);
    if (hasSource && !hasTest) zeroTestDirs.push(dir);
  }
  zeroTestDirs.sort();

  return {
    testFileCount,
    sourceFileCount,
    runners: [...runners].sort(),
    testDirs: [...testDirs].sort(),
    zeroTestDirs,
    ...testsSyncState(ctx),
  };
}

/**
 * The repo's tests-sync plan as the tests section uses it: `{}` when there is no plan file at the git root (or no git), so the section is exactly what it
 * was before tests-sync. `{ planError }` when the file is there but the checker cannot judge it (not loaded, no plan, any throw, an unusable coverage
 * file). Otherwise `{ plan, coverage }`: the checker's rows inside the audited directory that the census lists, re-based to it and sorted, with `plan`
 * summarising the stamp (or, with `ctx.testsCoverage`, the fresh coverage file, the stamp then unread) and counting those rows.
 */
function testsSyncState(ctx) {
  if (!ctx.git) return {};
  let root;
  let prefix;
  try {
    const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
    root = gitSafe(ctx.repoPath, ["rev-parse", "--show-toplevel"], opts).trim();
    prefix = gitSafe(ctx.repoPath, ["rev-parse", "--show-prefix"], opts).trim();
  } catch {
    return {};
  }
  if (!fs.existsSync(path.join(root, TESTS_SYNC_PLAN))) return {};
  const checker = ctx.testsSync;
  if (!checker || typeof checker.snapshot !== "function" || typeof checker.freshSnapshot !== "function") {
    return { planError: "tests-sync checker could not be loaded" };
  }

  const fresh = typeof ctx.testsCoverage === "string";
  let snap;
  try {
    snap = fresh ? checker.freshSnapshot(root, ctx.testsCoverage, { git: docsSyncGit }) : checker.snapshot(root, { git: docsSyncGit });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return { planError: message.split("\n")[0] };
  }
  if (!snap?.plan) return { planError: "tests-sync checker found no plan" };
  if (snap.unusable) return { planError: `coverage file unusable: ${snap.unusable}` };

  const listed = new Set(ctx.files);
  const coverage = snap.files
    .filter((row) => row.path.startsWith(prefix))
    .map((row) => ({ ...row, path: row.path.slice(prefix.length) }))
    .filter((row) => listed.has(row.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const counts = { covered: 0, below: 0, stale: 0, unmeasured: 0 };
  for (const row of coverage) if (row.state in counts) counts[row.state]++;

  const stamp = snap.stamp ?? null;
  const suitesFailed = (stamp?.suites ?? []).filter((suite) => !suite.ok).map((suite) => suite.name);
  const plan = {
    path: TESTS_SYNC_PLAN,
    measured: stamp?.measured ?? null,
    ...(fresh ? { source: "fresh" } : {}),
    planChanged: stamp?.planChanged ?? false,
    inputsChanged: stamp?.inputsChanged ?? [],
    inputsChangedCount: stamp?.inputsChangedCount ?? 0,
    suitesFailed,
    threshold: snap.plan.threshold,
    counts,
    ...(!fresh && stamp?.unreadable ? { snapshotError: stamp.unreadable } : {}),
  };
  return { plan, coverage };
}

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

/**
 * Committer time (ms) of the last commit touching repo-relative `relPath`, or null (untracked, outside the repo, git failure, budget spent). Cached per
 * ctx. All calls in one run share a wall-clock budget (docsGitBudgetMs), started by the first call that spawns git: each call may use only what is left,
 * and once the budget is spent or a call times out, the breaker trips — one stderr line says so, and every later call returns null without spawning, so
 * analyzeDoc falls back to mtimes for the rest of the run.
 */
function lastCommitMs(ctx, relPath) {
  if (!ctx.commitMsCache) ctx.commitMsCache = new Map();
  if (ctx.commitMsCache.has(relPath)) return ctx.commitMsCache.get(relPath);
  let value = null;
  if (!relPath.startsWith("../") && !ctx.docsGitTripped) {
    if (ctx.docsGitDeadline === undefined) {
      ctx.docsGitBudgetMs = docsGitBudgetMs();
      ctx.docsGitDeadline = Date.now() + ctx.docsGitBudgetMs;
    }
    const remaining = ctx.docsGitDeadline - Date.now();
    if (remaining <= 0) {
      tripDocsGitBreaker(ctx);
    } else {
      try {
        const out = gitSafe(ctx.repoPath, ["log", "-1", "--format=%ct", "--", `:(literal)${relPath}`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: remaining,
        }).trim();
        if (out) value = Number(out) * 1000;
      } catch (err) {
        if (err?.code === "ETIMEDOUT") tripDocsGitBreaker(ctx);
        value = null;
      }
    }
  }
  ctx.commitMsCache.set(relPath, value);
  return value;
}

function docsGitBudgetMs() {
  const fromEnv = Number(process.env.AUDIT_GIT_BUDGET_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DOCS_GIT_BUDGET_MS;
}

/** Trips the docs-pass git breaker; the stderr line is written once per run. */
function tripDocsGitBreaker(ctx) {
  if (ctx.docsGitTripped) return;
  ctx.docsGitTripped = true;
  const seconds = Number((ctx.docsGitBudgetMs / 1000).toFixed(1));
  process.stderr.write(`census: docs git log over its ${seconds}s budget — staleAgainst falls back to mtimes for the rest of this run\n`);
}

/** One `docs.docs[]` entry: link count, dead links (target doesn't exist),
 * and links whose target's mtime is newer than `relPath`'s own mtime (a
 * staleness hint — the doc may not reflect what it links to any more).
 * Targets come from the shared `linkTargets` parser: scheme links (`https:`, `mailto:`, …) and
 * anchor-only links are not counted, and a leading `/` is the repo root. */
function analyzeDoc(ctx, relPath) {
  const content = readFileIfSmall(ctx.repoPath, relPath) || "";
  const docAbs = path.join(ctx.repoPath, ...relPath.split("/"));

  let docMtimeMs = null;
  try {
    docMtimeMs = fs.statSync(docAbs).mtimeMs;
  } catch {
    docMtimeMs = null;
  }

  const targets = linkTargets(content);
  const deadLinks = [];
  const staleAgainst = [];

  const docCommitMs = ctx.git ? lastCommitMs(ctx, relPath) : null;

  for (const target of targets) {
    const resolvedRel = resolveLinkTarget(relPath, target);
    const resolvedAbs = path.join(ctx.repoPath, ...resolvedRel.split("/"));

    let stat;
    try {
      stat = fs.statSync(resolvedAbs);
    } catch {
      stat = null;
    }

    if (stat === null) {
      deadLinks.push(resolvedRel);
      continue;
    }
    // In git, compare last-commit dates so the result is the same on every checkout (mtimes are checkout times). A side with no commit (untracked)
    // falls back to the mtime comparison for that pair.
    const targetCommitMs = docCommitMs !== null ? lastCommitMs(ctx, resolvedRel) : null;
    if (docCommitMs !== null && targetCommitMs !== null) {
      if (targetCommitMs > docCommitMs) staleAgainst.push(resolvedRel);
    } else if (docMtimeMs !== null && stat.mtimeMs > docMtimeMs) {
      staleAgainst.push(resolvedRel);
    }
  }

  return { path: relPath, links: targets.length, deadLinks, staleAgainst };
}

/**
 * README/docs inventory with per-doc link/dead-link/staleness info (a link's target is a file-exists check only, no anchor parsing).
 */
function buildDocs(ctx) {
  const sync = docsSyncState(ctx);
  if (sync?.plan) {
    const docs = sync.entries.map(({ rel, entry }) => {
      const { path: _path, deadLinks, lines, budget, overBudget, ...state } = entry;
      // The budget fields sit beside `sync`, like the dead links, and only when the snapshot gave them (an unplanned or missing doc has none).
      return {
        ...analyzeDoc(ctx, rel), sync: state, syncDeadLinks: deadLinks,
        ...(lines !== undefined ? { lines } : {}), ...(budget !== undefined ? { budget } : {}), ...(overBudget !== undefined ? { overBudget } : {}),
      };
    });
    return { docs, plan: sync.plan };
  }

  const docs = ctx.files
    .filter(isDocFile)
    .sort()
    .map((rel) => analyzeDoc(ctx, rel));

  return sync?.planError ? { docs, planError: sync.planError } : { docs };
}

/**
 * The repo's docs-sync plan as the docs section uses it. null when there is no plan file at the git root (or no git): the section is then exactly what
 * it was before docs-sync. `{ planError }` when the file is there but the checker cannot judge it — not loaded, a malformed plan, or any other throw.
 * Otherwise `{ plan, entries }`: the plan's docs inside the audited directory that the census lists, re-based to it, each with its snapshot entry.
 * The snapshot is taken at the git root, because the plan is the repository's; `sync.sources` / `sync.changed` stay git-root-relative. Its git calls
 * run outside the docs git-log budget (lastCommitMs): they are bounded by the number of planned docs, two per stamped doc.
 */
function docsSyncState(ctx) {
  if (!ctx.git) return null;
  let root;
  let prefix;
  try {
    const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
    root = gitSafe(ctx.repoPath, ["rev-parse", "--show-toplevel"], opts).trim();
    prefix = gitSafe(ctx.repoPath, ["rev-parse", "--show-prefix"], opts).trim();
  } catch {
    return null;
  }
  if (!fs.existsSync(path.join(root, DOCS_SYNC_PLAN))) return null;
  if (typeof ctx.docsSync !== "function") return { planError: "docs-sync checker could not be loaded" };

  let snap;
  try {
    snap = ctx.docsSync(root, { git: docsSyncGit });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return { planError: message.split("\n")[0] };
  }
  if (!snap?.plan) return { planError: "docs-sync checker found no plan" };

  const planned = new Set(snap.plan.docs.map((d) => d.path));
  const listed = new Set(ctx.files);
  const entries = snap.docs
    .filter((entry) => planned.has(entry.path) && entry.path.startsWith(prefix))
    .map((entry) => ({ rel: entry.path.slice(prefix.length), entry }))
    .filter(({ rel }) => listed.has(rel))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  return {
    plan: {
      path: DOCS_SYNC_PLAN,
      layout: snap.plan.layout,
      planned: entries.length,
      outOfScope: snap.plan.outOfScope.length,
      violations: snap.violations,
    },
    entries,
  };
}

/** True when any Global-Constraints lockfile basename exists at repo root.
 * Lockfiles are excluded from the walk (LOCKFILE_NAMES), so this checks the
 * filesystem directly instead of ctx.files. */
function hasLockfileAtRoot(repoPath) {
  for (const name of LOCKFILE_NAMES) {
    if (fs.existsSync(path.join(repoPath, name))) return true;
  }
  return false;
}

/** Days since the mtime of the first manifest found at repo root, checked in
 * MANIFEST_AGE_BASENAMES order (package.json first); null when none exist. */
function computeManifestAgeDays(repoPath) {
  for (const name of MANIFEST_AGE_BASENAMES) {
    try {
      const stat = fs.statSync(path.join(repoPath, name));
      const ageMs = Date.now() - stat.mtimeMs;
      return Math.floor(ageMs / (1000 * 60 * 60 * 24));
    } catch {
      // Not present (or unreadable): try the next manifest basename.
    }
  }
  return null;
}

/** Fixed-needle literal substring counts, one file list per needle, only
 * files with count > 0 listed. Scans every non-test source file (reuses
 * isSourceFile, which already excludes test files and *.config.* files). */
function buildGrepHits(ctx) {
  const hits = {};
  for (const needle of GREP_NEEDLES) hits[needle] = [];

  for (const rel of ctx.files) {
    if (!isSourceFile(rel)) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;

    for (const needle of GREP_NEEDLES) {
      const count = countLiteralOccurrences(content, needle);
      if (count > 0) hits[needle].push({ path: rel, count });
    }
  }

  for (const needle of GREP_NEEDLES) {
    hits[needle].sort((a, b) => a.path.localeCompare(b.path));
  }

  return hits;
}

/**
 * Committed-secret and dependency-hygiene signals: .env-like files, lockfile
 * presence, manifest age, and fixed-needle grep hits.
 */
function buildSecurity(ctx) {
  const envFiles = [];
  for (const rel of ctx.files) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (!ENV_FILE_BASENAME_RE.test(base)) continue;
    if (ENV_FILE_EXCEPTIONS.has(base)) continue;
    envFiles.push(rel);
  }
  envFiles.sort();

  return {
    envFiles,
    lockfile: hasLockfileAtRoot(ctx.repoPath),
    manifestAgeDays: computeManifestAgeDays(ctx.repoPath),
    grepHits: buildGrepHits(ctx),
  };
}

/** True when normalized repo-relative path `rel` stays inside the repo root
 * — i.e. isn't exactly ".." and doesn't start with "../". `path.posix
 * .normalize` fully resolves every ".." it can, so any leading ".." left
 * over after normalizing is a genuine escape past the root, and always
 * appears at the very start of the string (either the whole string, or
 * "../..."). Manifest main/module/bin values are attacker-controlled
 * content — a package.json in an audited repo is not trusted input — so
 * this is the containment guard for that source specifically; the
 * file-name-scan source never needs it, since everything it returns is
 * already drawn from `ctx.files`. */
function isContainedRelPath(rel) {
  return rel !== ".." && !rel.startsWith("../");
}

/** main/module/bin values from every package.json in the repo, resolved
 * relative to that manifest's own directory and filtered to ones that stay
 * inside the repo root. `bin` may be a string or an object mapping command
 * names to paths — both shapes are handled. Returns resolved paths, not yet
 * filtered by existence. */
function manifestEntryPointCandidates(ctx) {
  const candidates = [];

  for (const rel of ctx.files) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (base !== "package.json") continue;

    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;

    let manifest;
    try {
      manifest = JSON.parse(content);
    } catch {
      continue;
    }
    if (manifest === null || typeof manifest !== "object") continue;

    const manifestDir = path.posix.dirname(rel);
    for (const field of MANIFEST_ENTRY_FIELDS) {
      const value = manifest[field];
      const rawValues =
        typeof value === "string"
          ? [value]
          : value && typeof value === "object"
            ? Object.values(value).filter((v) => typeof v === "string")
            : [];
      for (const raw of rawValues) {
        if (raw.length === 0) continue; // "main": "" resolves to a bare dir; not a candidate.
        const resolved = path.posix.normalize(path.posix.join(manifestDir, raw));
        if (!isContainedRelPath(resolved)) continue;
        candidates.push(resolved);
      }
    }
  }

  return candidates;
}

/** Files named "index.*", "main.*", or "app.*" at depth <= ENTRY_POINT_MAX_DEPTH
 * under any of `roots` (repo-relative dir names — boundary's feDirs/beDirs). */
function scanEntryPointFiles(ctx, roots) {
  const found = [];
  for (const root of roots) {
    const prefix = `${root}/`;
    for (const rel of ctx.files) {
      if (!rel.startsWith(prefix)) continue;
      const segments = rel.slice(prefix.length).split("/");
      if (segments.length > ENTRY_POINT_MAX_DEPTH) continue;
      if (ENTRY_POINT_BASENAME_RE.test(segments[segments.length - 1])) found.push(rel);
    }
  }
  return found;
}

/** Manifest main/module/bin values that exist on disk, unioned with
 * conventionally-named entry files under the FE/BE roots, deduped. */
function buildEntryPoints(ctx) {
  const fromManifests = manifestEntryPointCandidates(ctx).filter((rel) =>
    fs.existsSync(path.join(ctx.repoPath, ...rel.split("/"))),
  );

  const { feDirs, beDirs } = detectFeBeDirs(ctx);
  const fromFileNames = scanEntryPointFiles(ctx, [...feDirs, ...beDirs]);

  return [...new Set([...fromManifests, ...fromFileNames])].sort();
}

/** Direct children of audits/ matching *.md, sorted descending by name. */
function buildPriorAudits(ctx) {
  const audits = ctx.files.filter((rel) => {
    const idx = rel.indexOf("/");
    if (idx === -1 || rel.slice(0, idx) !== AUDITS_DIR) return false;
    const rest = rel.slice(idx + 1);
    return rest.endsWith(".md") && !rest.includes("/");
  });
  audits.sort((a, b) => b.localeCompare(a));
  return audits;
}

/** Pulls the YAML list values under a top-level `packages:` key out of
 * pnpm-workspace.yaml's raw text — a line-based subset parse, not a real
 * YAML parser (same zero-dep tradeoff as every other heuristic in this
 * file). Stops at the first line that's neither a `- item` list entry nor
 * blank. */
function parsePnpmWorkspacePackages(content) {
  const packages = [];
  let inPackages = false;

  for (const line of content.split(/\r?\n/)) {
    if (!inPackages) {
      if (/^packages:\s*(#.*)?$/.test(line)) inPackages = true;
      continue;
    }
    const item = line.match(/^\s*-\s*(.+?)\s*$/);
    if (item) {
      packages.push(item[1].trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    if (line.trim().length === 0) continue;
    break;
  }

  return packages;
}

/** Monorepo/workspace marker detection, checked in this order: pnpm ->
 * lerna -> cargo -> go. Only the pnpm branch has a documented package-list
 * extraction; the brief gives no extraction heuristic for the other three,
 * so they report packages as []. */
function buildWorkspaces(ctx) {
  const pnpmContent = readFileIfSmall(ctx.repoPath, "pnpm-workspace.yaml");
  if (pnpmContent !== null) {
    return { type: "pnpm", packages: parsePnpmWorkspacePackages(pnpmContent) };
  }

  if (fs.existsSync(path.join(ctx.repoPath, "lerna.json"))) {
    return { type: "lerna", packages: [] };
  }

  const cargoContent = readFileIfSmall(ctx.repoPath, "Cargo.toml");
  if (cargoContent !== null && /\[workspace\]/.test(cargoContent)) {
    return { type: "cargo", packages: [] };
  }

  if (fs.existsSync(path.join(ctx.repoPath, "go.work"))) {
    return { type: "go", packages: [] };
  }

  return { type: null, packages: [] };
}

/** git log --name-only tally over the last 500 commits, top 20 by commit
 * count (ties broken by path). Empty when the repo isn't a git work tree.
 * Churn is restricted to the census's own file list (`ctx.files`): a path that was deleted or moved keeps its history in the log, and counting it
 * would hand the quick tier a file that no longer exists and push a live one out of the top 20, so the filter runs before the slice. Renames are not
 * folded — git's rename detection misses whole-tree moves, and a file's commits at its current path are what sampling wants.
 * Uses gitSafe with an argv array — never a shell string — since
 * repoPath ultimately comes from user input (CLI arg / caller).
 *
 * Two git quirks `listFilesGit` above doesn't have to deal with (it reads
 * tree state, not history) show up here and both need explicit opt-outs:
 *   - `-c core.quotePath=false` — without it, any path with a non-ASCII
 *     byte, a `"`, a `\`, or a control char comes back C-quoted (e.g.
 *     `"docs/caf\303\251.md"`), which breaks the repo-relative-POSIX
 *     contract and no longer matches that file's path anywhere else in the
 *     census. `listFilesGit` sidesteps this with `-z` (NUL-delimited, raw
 *     bytes); `git log` has no `-z` for `--name-only`, so the config
 *     override is the equivalent fix.
 *   - `--relative` — `-C <dir>` alone scopes `ls-files`/`status`-style
 *     commands to that subtree for free, but `git log`'s file list is
 *     always repo-root-relative regardless of `-C`. Without `--relative`,
 *     auditing a subdirectory of a larger repo yields unresolvable
 *     `sub/dir/...`-prefixed paths plus churn entries for sibling
 *     directories outside the audited scope; `--relative` (bare, no `=path`)
 *     both re-bases the output to `-C`'s directory and restricts the log
 *     walk to that subtree, matching `ls-files -C <dir>` exactly. */
function computeChurnTop(ctx) {
  if (!ctx.git) return [];

  let out;
  try {
    out = gitSafe(
      ctx.repoPath,
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--name-only",
        "--relative",
        "--pretty=format:",
        "-n",
        "500",
      ],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  } catch {
    // A git work tree with zero commits (or any other transient git
    // failure) fails open to no churn data, same as the non-git case.
    return [];
  }

  // No .trim(): the blank lines this loop skips are the real per-commit
  // separators (`--pretty=format:` with nothing before the file list), and
  // are genuinely empty (length 0) — a filename that legally starts or ends
  // with a space is not empty and must survive untouched, so length is the
  // only correct test.
  const live = new Set(ctx.files);
  const counts = new Map();
  for (const line of out.split("\n")) {
    if (line.length === 0 || !live.has(line)) continue;
    counts.set(line, (counts.get(line) || 0) + 1);
  }

  return [...counts.entries()]
    .map(([filePath, commits]) => ({ path: filePath, commits }))
    .sort((a, b) => b.commits - a.commits || a.path.localeCompare(b.path))
    .slice(0, 20);
}

/**
 * Churn top-20, entry-point candidates, prior audit reports, and
 * workspace/monorepo markers.
 */
function buildMeta(ctx) {
  return {
    churnTop: computeChurnTop(ctx),
    entryPoints: buildEntryPoints(ctx),
    priorAudits: buildPriorAudits(ctx),
    workspaces: buildWorkspaces(ctx),
  };
}

// --- deadCode ---------------------------------------------------------------
//
// Runs knip (unused files / exports / dependencies) and jscpd (copy-paste) when they are ALREADY installed — found through the env seam or PATH,
// never the audited repo's own node_modules (#17), never npx or any fetch-and-run — and returns capped candidate lists for the architecture
// auditor. Each tool's own failure lands in its status object, never a throw, so one tool breaking never hides the other.
// knip runs only on a trusted checkout (`--trusted`, `runCensus(repo, { trusted: true })`): it imports the repo's own knip config and every config its
// plugins detect (vite, vitest, eslint, …), so on any other checkout it would execute that checkout's code, and no knip flag turns that off (#54).
// Untrusted, it reports `{ status: "untrusted" }` whatever AUDIT_KNIP_BIN names, except "" which still means not installed. jscpd always runs, from a
// census-owned temp dir with the censused dir passed by path, so it reads none of the checkout's jscpd config (`.jscpd.json`, `package.json`'s `jscpd`
// key), which could otherwise turn on `blame` (an unhardened `git blame` that runs the checkout's filter drivers) or name a `store` module to require (#71).
// The output contract is the `deadCode` row of SKILL.md §1's census table.

const DEAD_CODE_TOOLS = { knip: "AUDIT_KNIP_BIN", jscpd: "AUDIT_JSCPD_BIN" };
const TOOL_TIMEOUT_MS = 120_000; // per tool; AUDIT_TOOL_TIMEOUT_MS overrides it (tests only)
const DOCS_GIT_BUDGET_MS = 60_000; // all of one run's docs-pass `git log -1` calls; AUDIT_GIT_BUDGET_MS overrides it (tests only)
const TOOL_VERSION_TIMEOUT_MS = 10_000;
const TOOL_MAX_BUFFER = 64 * 1024 * 1024; // knip's JSON on a ~3k-file repo runs to several MB
const TOOL_MESSAGE_MAX = 300;
const DEAD_CODE_CAPS = { unusedFiles: 50, unusedExports: 50, unlistedDeps: 20, dupes: 30 };

/** A tool printed output whose shape the parser does not recognise — reported as `unrecognised <tool> <version> output`. */
class ToolShapeError extends Error {}

function toolTimeoutMs() {
  const fromEnv = Number(process.env.AUDIT_TOOL_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : TOOL_TIMEOUT_MS;
}

/** `<bin> --version`, trimmed; null when it fails, hangs or prints nothing. */
function toolVersion(bin) {
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: TOOL_VERSION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function lastChars(text, max) {
  const trimmed = String(text).trim();
  return trimmed.length > max ? trimmed.slice(trimmed.length - max) : trimmed;
}

/**
 * Runs one tool and turns the outcome into its status object. `parse(stdout)` returns the fields to merge into deadCode, or throws
 * (ToolShapeError for an unknown shape). Never throws itself.
 * @returns {{status: object, fields: object}}
 */
function runDeadCodeTool(name, bin, source, args, cwd, parse) {
  const version = toolVersion(bin);
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 100) / 10;
  let stdout;
  try {
    stdout = execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      timeout: toolTimeoutMs(),
      maxBuffer: TOOL_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (err && err.code === "ETIMEDOUT") {
      return { status: { status: "timed-out", secs: secs() }, fields: {} };
    }
    const stderr = err && err.stderr ? String(err.stderr).trim() : "";
    const message = stderr || (err && err.message) || String(err);
    return { status: { status: "failed", message: lastChars(message, TOOL_MESSAGE_MAX) }, fields: {} };
  }
  try {
    const fields = parse(stdout, version);
    return { status: { status: "ran", source, version, secs: secs() }, fields };
  } catch (err) {
    const message = err instanceof ToolShapeError
      ? `unrecognised ${name} ${version ?? "unknown"} output`
      : (err && err.message) || String(err);
    return { status: { status: "failed", message: lastChars(message, TOOL_MESSAGE_MAX) }, fields: {} };
  }
}

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Rewrites a path printed relative to the workspace root to one relative to the censused dir; null when it lies outside it. */
function rebasePath(file, prefix) {
  if (prefix === null) return file;
  return file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : null;
}

/**
 * Maps knip 5.x JSON (`{files, issues: [{file, dependencies, devDependencies, unlisted, exports, types, …}]}`) onto the deadCode fields.
 * `prefix` = censused dir relative to knip's cwd (posix), or null when they are the same dir.
 */
function parseKnip(stdout, prefix) {
  const json = JSON.parse(stdout);
  const isNamed = (item) => item && typeof item.name === "string";
  const isLined = (item) => isNamed(item) && typeof item.line === "number";
  const LISTS = ["dependencies", "devDependencies", "unlisted", "exports", "types"];
  if (!json || !Array.isArray(json.files) || !json.files.every((f) => typeof f === "string") || !Array.isArray(json.issues)) {
    throw new ToolShapeError();
  }
  // knip omits the key of every category the repo's own knip config turns off (`rules: {types: "off"}`, `exclude: [...]`): absent = empty.
  const list = (issue, key) => issue[key] ?? [];
  for (const issue of json.issues) {
    if (!issue || typeof issue.file !== "string" || !LISTS.every((key) => Array.isArray(list(issue, key)))) throw new ToolShapeError();
    if (![...list(issue, "dependencies"), ...list(issue, "devDependencies"), ...list(issue, "unlisted")].every(isNamed)) throw new ToolShapeError();
    if (![...list(issue, "exports"), ...list(issue, "types")].every(isLined)) throw new ToolShapeError();
  }

  const unusedFiles = json.files.map((f) => rebasePath(f, prefix)).filter((f) => f !== null).sort(byString);
  const unusedExports = [];
  const unusedDeps = [];
  const unlistedDeps = [];
  for (const issue of json.issues) {
    const file = rebasePath(issue.file, prefix);
    if (file === null) continue;
    for (const item of [...list(issue, "exports"), ...list(issue, "types")]) unusedExports.push({ path: file, name: item.name, line: item.line });
    for (const item of list(issue, "dependencies")) unusedDeps.push({ name: item.name, manifest: file, dev: false });
    for (const item of list(issue, "devDependencies")) unusedDeps.push({ name: item.name, manifest: file, dev: true });
    for (const item of list(issue, "unlisted")) unlistedDeps.push({ name: item.name, path: file });
  }
  unusedExports.sort((a, b) => byString(a.path, b.path) || a.line - b.line || byString(a.name, b.name));
  unusedDeps.sort((a, b) => byString(a.manifest, b.manifest) || byString(a.name, b.name));
  unlistedDeps.sort((a, b) => byString(a.name, b.name) || byString(a.path, b.path));

  return {
    unusedFiles: unusedFiles.slice(0, DEAD_CODE_CAPS.unusedFiles),
    unusedFileCount: unusedFiles.length,
    unusedExports: unusedExports.slice(0, DEAD_CODE_CAPS.unusedExports),
    unusedExportCount: unusedExports.length,
    unusedDeps,
    unlistedDeps: unlistedDeps.slice(0, DEAD_CODE_CAPS.unlistedDeps),
    unlistedDepCount: unlistedDeps.length,
  };
}

/**
 * Runs knip with cwd = the workspace root, narrowed to the censused package with --workspace when it sits below that root.
 * @param {{root: string, flag: string | null}} workspace
 */
function runKnip(bin, source, ctx, workspace) {
  const args = ["--reporter", "json", "--no-progress", "--no-exit-code"];
  if (workspace.flag !== null) args.push("--workspace", workspace.flag);
  return runDeadCodeTool("knip", bin, source, args, workspace.root, (stdout) => parseKnip(stdout, workspace.flag));
}

const JS_TS_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"]);
const JSCPD_TEST_GLOBS = ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**"];

/**
 * Maps jscpd 4.x JSON (`{statistics: {total: {percentage}}, duplicates: [{lines, firstFile, secondFile}]}`) onto the deadCode fields. jscpd prints a
 * name relative to its own cwd (4.3.0) or absolute; one that resolves, against `cwd`, inside `root` becomes `root`-relative. Any other name is kept as
 * printed, less a leading `./`.
 * @param {string} root  the censused dir's real path
 * @param {string} cwd  the real path jscpd ran in
 */
function parseJscpd(json, root, cwd) {
  const isSpan = (file) => file && typeof file.name === "string" && typeof file.start === "number" && typeof file.end === "number";
  if (!json || !json.statistics || !json.statistics.total || typeof json.statistics.total.percentage !== "number" || !Array.isArray(json.duplicates)) {
    throw new ToolShapeError();
  }
  if (!json.duplicates.every((d) => d && typeof d.lines === "number" && isSpan(d.firstFile) && isSpan(d.secondFile))) throw new ToolShapeError();

  const rebase = (name) => {
    const rel = path.relative(root, path.resolve(cwd, name));
    return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : name.replace(/^\.\//, "");
  };
  const span = (file) => ({ path: rebase(file.name), start: file.start, end: file.end });
  const dupes = json.duplicates
    .map((d) => ({ lines: d.lines, a: span(d.firstFile), b: span(d.secondFile) }))
    .sort((x, y) => y.lines - x.lines || byString(x.a.path, y.a.path));
  return {
    dupes: dupes.slice(0, DEAD_CODE_CAPS.dupes),
    dupeCount: json.duplicates.length,
    dupePercent: Math.round(json.statistics.total.percentage * 10) / 10,
  };
}

/**
 * Runs jscpd on the censused dir (`root`, its real path) from a private temp dir that also takes the report and is removed on every path. The temp
 * cwd holds no `.jscpd.json` or `package.json`, so none of the checkout's jscpd config is read (#71); `--gitignore` still applies, as jscpd walks up
 * from the scan path, not the cwd.
 */
function runJscpd(bin, source, ctx, root) {
  const tmp = realpathOr(fs.mkdtempSync(path.join(os.tmpdir(), "audit-jscpd-")));
  try {
    const ignore = [...[...DIR_SKIP].map((dir) => `**/${dir}/**`), ...JSCPD_TEST_GLOBS].join(",");
    const args = [
      "--reporters", "json", "--output", tmp, "--silent", "--gitignore", "--format", "javascript,jsx,typescript,tsx",
      "--max-lines", "100000", "--max-size", "1mb", "--ignore", ignore, root,
    ];
    return runDeadCodeTool("jscpd", bin, source, args, tmp, () => {
      const report = path.join(tmp, "jscpd-report.json");
      if (!fs.existsSync(report)) {
        // jscpd writes no report when it finds nothing to scan — fine for a repo with no non-test JS/TS, a failure otherwise.
        const hasJsTs = ctx.files.some((rel) => JS_TS_EXTENSIONS.has(path.extname(rel)) && !isTestFile(rel));
        if (hasJsTs) throw new Error("jscpd wrote no report");
        return { dupes: [], dupeCount: 0, dupePercent: 0 };
      }
      return parseJscpd(JSON.parse(fs.readFileSync(report, "utf8")), root, tmp);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function realpathOr(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function hasWorkspacesManifest(dir) {
  if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return true;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    return manifest !== null && typeof manifest === "object" && manifest.workspaces !== undefined;
  } catch {
    return false;
  }
}

/**
 * The monorepo root knip must run from: the nearest dir from the censused dir up to the git top level (both inclusive) holding
 * pnpm-workspace.yaml or a package.json with `workspaces`. Without git, or with no such dir, the censused dir itself. Always a real path.
 */
function findWorkspaceRoot(ctx) {
  const start = realpathOr(ctx.repoPath);
  if (!ctx.git) return start;
  let top;
  try {
    top = realpathOr(gitSafe(ctx.repoPath, ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim());
  } catch {
    return start;
  }
  if (start !== top && !start.startsWith(`${top}${path.sep}`)) return start;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (hasWorkspacesManifest(dir)) return dir;
    if (dir === top || path.dirname(dir) === dir) return start;
  }
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds an installed `name` binary. The env seam (AUDIT_KNIP_BIN / AUDIT_JSCPD_BIN), when set, wins outright: a path → that binary, "" → not
 * installed. Then each PATH entry (source "path"); only an executable file counts. Returns null when nothing is found. Never the audited repo's own
 * `node_modules`: a checkout can commit an executable there, and the census would run it (#17).
 * @returns {{bin: string, source: "path"|"env"} | null}
 */
function findTool(name) {
  const seam = process.env[DEAD_CODE_TOOLS[name]];
  if (seam !== undefined) return seam === "" ? null : { bin: seam, source: "env" };
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, name);
    if (isExecutable(candidate)) return { bin: candidate, source: "path" };
  }
  return null;
}

/** knip and jscpd as measured dead-code candidates. */
function buildDeadCode(ctx) {
  if (!fs.existsSync(path.join(ctx.repoPath, "package.json"))) {
    return { applicable: false, reason: "no package.json at repo root" };
  }
  const result = { applicable: true, tools: {} };
  const workspaceRoot = findWorkspaceRoot(ctx);
  const censused = realpathOr(ctx.repoPath);
  // Below the workspace root knip runs from that root, narrowed with --workspace; the flag doubles as the prefix its printed paths carry.
  const flag = workspaceRoot === censused ? null : path.relative(workspaceRoot, censused).split(path.sep).join("/");
  const runners = {
    knip: (found) => runKnip(found.bin, found.source, ctx, { root: workspaceRoot, flag }),
    jscpd: (found) => runJscpd(found.bin, found.source, ctx, censused),
  };
  for (const name of Object.keys(DEAD_CODE_TOOLS)) {
    const found = findTool(name);
    if (!found) {
      result.tools[name] = { status: "not-installed" };
      continue;
    }
    if (name === "knip" && !ctx.trusted) {
      result.tools[name] = { status: "untrusted" };
      continue;
    }
    const { status, fields } = runners[name](found);
    result.tools[name] = status;
    Object.assign(result, fields);
  }
  return result;
}

// Section registry. Every section receives the same shared `ctx`
// ({ repoPath, files, git, trusted }) built once per run — the full eight-section
// schema (the output contract is SKILL.md §1's census table).
const SECTIONS = {
  inventory: buildInventory,
  boundary: buildBoundary,
  db: buildDb,
  tests: buildTests,
  docs: buildDocs,
  security: buildSecurity,
  meta: buildMeta,
  deadCode: buildDeadCode,
};

// --- per-dimension deep scope + LOC denominators ----------------------------------------------------------------------------------------------------
//
// The coverage ledger needs a file list per dimension, so the census computes what each dimension's deep template would have the auditor enumerate.
// One deterministic rule per dimension (the templates' prose is not computable as written); SKILL.md §1 gives the `scope` and `loc` shape, and
// docs/subsystems/coverage-json.md the ledger that consumes it.

// The runtime deep rule's grep tokens (references/dimensions.md runtime §Sampling), matched as literal substrings.
const RUNTIME_TOKENS = ["pragma", "Worker", "setInterval", "spawn", "cache", "queue"];

/** `paths` with every entry that names a directory (a prefix of some file) expanded to the files under it. */
function expandDirs(paths, files) {
  const out = new Set();
  for (const p of paths) {
    if (files.includes(p)) out.add(p);
    const prefix = `${p}/`;
    for (const f of files) if (f.startsWith(prefix)) out.add(f);
  }
  return out;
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

const sorted = (set) => [...set].sort();

const SCOPE_BUILDERS = {
  architecture: (ctx, census, source) => ({ files: sorted(source) }),
  bugs: (ctx, census, source) => ({ files: sorted(source) }),
  "fe-be": (ctx, census, source) => {
    const { feDirs, beDirs } = census.boundary;
    const roots = [...feDirs, ...beDirs];
    const files = source.filter((rel) => roots.some((d) => rel.startsWith(`${d}/`)) || SHARED_DIR_NAME_RE.test(rootOf(rel)) && rel.includes("/"));
    return { files: sorted(files) };
  },
  tests: (ctx, census, source) => {
    const files = new Set(ctx.files.filter(isTestCodeFile));
    for (const rel of ctx.files) {
      const base = rel.slice(rel.lastIndexOf("/") + 1);
      if (RUNNER_CONFIG_PATTERNS.some(({ re }) => re.test(base)) || base === "pytest.ini" || base === "conftest.py") files.add(rel);
    }
    for (const dir of census.tests.zeroTestDirs) for (const rel of source) if (rel.startsWith(`${dir}/`)) files.add(rel);
    const stems = new Set(ctx.files.map(testStem).filter((x) => x !== null));
    for (const rel of source) if (stems.has(sourceStem(rel))) files.add(rel);
    return { files: sorted(files) };
  },
  // With a docs-sync plan the dimension covers the planned docs only (buildDocs lists exactly those); without one, every README and docs/ markdown file.
  docs: (ctx, census) => (census.docs?.plan ? { files: census.docs.docs.map((d) => d.path) } : { files: sorted(ctx.files.filter(isDocFile)) }),
  db: (ctx, census, source) => {
    const { sqlFiles, schemaPaths, queryHits } = census.db;
    const hits = new Set([...sqlFiles, ...expandDirs(schemaPaths, ctx.files), ...queryHits.map((h) => h.path)]);
    return { files: sorted(new Set([...source, ...hits])), hits: sorted(hits) };
  },
  runtime: (ctx, census, source) => {
    const schemaFiles = expandDirs(census.db.schemaPaths, ctx.files);
    const hits = new Set([...census.meta.entryPoints, ...schemaFiles]);
    for (const rel of source) {
      const content = readFileIfSmall(ctx.repoPath, rel);
      if (content !== null && RUNTIME_TOKENS.some((t) => content.includes(t))) hits.add(rel);
    }
    return { files: sorted(new Set([...source, ...census.meta.entryPoints, ...schemaFiles])), hits: sorted(hits) };
  },
  security: (ctx, census, source) => {
    const grepPaths = Object.values(census.security.grepHits).flatMap((list) => list.map((h) => h.path));
    const hits = new Set([...census.security.envFiles, ...grepPaths]);
    return { files: sorted(new Set([...source, ...hits])), hits: sorted(hits) };
  },
};

/** `{ [dim]: { files, hits? } }`; a dimension whose builder throws (its census section errored) is left out. */
function buildScope(ctx, census) {
  const source = ctx.files.filter(isSourceFile);
  const scope = {};
  for (const dim of DIMENSIONS) {
    try {
      scope[dim] = SCOPE_BUILDERS[dim](ctx, census, source);
    } catch {
      // The section this dimension's scope comes from errored; census.errors already names it and scope.mjs maps it to "census unavailable".
    }
  }
  return scope;
}

/** `{ source, docs }` — summed line counts over isSourceFile and isDocFile files (D6 grading denominators). */
function buildLoc(ctx) {
  let source = 0;
  let docs = 0;
  for (const rel of ctx.files) {
    const isSource = isSourceFile(rel);
    const isDoc = isDocFile(rel);
    if (!isSource && !isDoc) continue;
    const content = readFileIfSmall(ctx.repoPath, rel);
    if (content === null) continue;
    const n = countLines(content);
    if (isSource) source += n;
    if (isDoc) docs += n;
  }
  return { source, docs };
}

/**
 * Runs the full census over `repoPath` and returns the census object.
 * Throws only when `repoPath` does not exist — every other failure is
 * caught per-section and recorded under the returned object's `errors`.
 *
 * @param {string} repoPath
 * @param {{ trusted?: boolean, docsSync?: Function | null, testsSync?: { snapshot: Function, freshSnapshot: Function } | null,
 *   testsCoverage?: string }} [options] trusted: the checkout is the user's own, so knip may run (it executes the
 *   repo's config files). docsSync: test seam for the docs-sync checker: omitted → the one loaded at module load; null → as if that load had failed;
 *   a function → called instead of `snapshot` with `(gitRoot, { git })`, git being the hardened runner over gitSafe (a one-argument fake still works).
 *   testsSync: the same seam for the tests-sync checker: omitted → the loaded `{ snapshot, freshSnapshot }`; null → as if the load had failed; an object
 *   → its two functions are called instead. testsCoverage: a `tests-sync measure --json` file the tests section reads instead of the committed stamp.
 *   onInventory: called once with `{ paths, status }`, the sorted paths of the walk and "complete" | "partial" | "unavailable"; it changes nothing in the census.
 * @returns {object} census
 */
export function runCensus(repoPath, { trusted = false, docsSync, testsSync, testsCoverage, onInventory } = {}) {
  const absRepoPath = path.resolve(repoPath);
  if (!fs.existsSync(absRepoPath)) {
    throw new Error(`repo path does not exist: ${absRepoPath}`);
  }

  const git = isGitWorkTree(absRepoPath);

  const errors = {};
  let files = [];
  const walkOutcome = { status: "complete" };
  try {
    files = git ? listFilesGit(absRepoPath) : listFilesWalk(absRepoPath, walkOutcome);
  } catch (err) {
    walkOutcome.status = "unavailable";
    // The walk itself is shared infrastructure, not a section — but it must
    // still fail open so a single bad repo can't crash the whole census.
    errors.walk = err && err.message ? err.message : String(err);
  }

  // The private inventory: the same sorted paths the census works from, with how completely the walk saw them. Never part of the census itself.
  if (onInventory) onInventory({ paths: [...files].sort(), status: walkOutcome.status });

  const ctx = {
    repoPath: absRepoPath,
    files,
    git,
    trusted,
    docsSync: docsSync === undefined ? docsSyncSnapshot : docsSync,
    testsSync: testsSync === undefined ? testsSyncChecker : testsSync,
    testsCoverage,
  };

  const census = {
    repo: absRepoPath,
    generatedAt: new Date().toISOString(),
    git,
  };

  for (const [name, run] of Object.entries(SECTIONS)) {
    try {
      census[name] = run(ctx);
    } catch (err) {
      errors[name] = err && err.message ? err.message : String(err);
    }
  }

  // loc and scope ride on the walk and inventory: without a file list there is nothing to count or scope.
  if (!errors.walk && !errors.inventory) {
    census.loc = buildLoc(ctx);
    census.scope = buildScope(ctx, census);
  }

  if (Object.keys(errors).length > 0) {
    census.errors = errors;
  }

  return census;
}

/** Writes the private inventory beside the run's state, owner-only, whole or not at all. */
function writeInventory(file, inventory) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(inventory)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function main() {
  const cli = parseCli(process.argv.slice(2), { trusted: { type: "boolean" }, "tests-coverage": { type: "string" }, "inventory-out": { type: "string" } });
  if (!cli || cli.positionals.length > 1) {
    console.error("usage: census.mjs [<repo>] [--trusted] [--tests-coverage <file>] [--inventory-out <file>]");
    process.exit(2);
  }
  const repoArg = cli.positionals[0] || ".";
  const inventoryOut = cli.values["inventory-out"];
  try {
    let inventory = null;
    const census = runCensus(repoArg, {
      trusted: Boolean(cli.values.trusted),
      testsCoverage: cli.values["tests-coverage"] === undefined ? undefined : path.resolve(cli.values["tests-coverage"]),
      onInventory: inventoryOut === undefined ? undefined : (found) => { inventory = found; },
    });
    // The inventory is private evidence: a failed write warns and never costs the census on stdout.
    if (inventory) {
      try {
        writeInventory(inventoryOut, inventory);
      } catch (err) {
        console.error(`census: inventory not saved: ${err && err.message ? err.message : err}`);
      }
    }
    console.log(JSON.stringify(census, null, 2));
  } catch (err) {
    console.error(`census: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

if (isMain(import.meta.url)) {
  main();
}
