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

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { gitSafe } from "./git.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { isRecordablePath } from "./evidence-schema.mjs";
import { findTool } from "./find-tool.mjs";
import { countLines } from "./lines.mjs";
import { relativeInside } from "./path-inside.mjs";
import { parseManifest, stripBom } from "./repo-json.mjs";
import { NEVER_SOURCE_DIRS, OUTPUT_DIRS, skippedDir } from "./skip-dirs.mjs";
// Static, unlike the docs-sync checker loaded below: a missing docs-sync folder breaks the audit loudly, where a missing checker costs only the docs plan.
import { linkTargets, resolveLinkTarget } from "../docs-sync/tools/md-links.mjs";
import {
  IMPORT_RESOLUTION_EXTS, extractRelativeSpecifiers, hasLineBreak, isDocFile, isSourceFile, resolveRelativeImport, sourceStem, testStem,
} from "./source-paths.mjs";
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

// Lockfiles are noisy, machine-generated, and not source — skip by basename.
// `security.lockfile` names the first of these when one folder holds several.
const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "pdm.lock",
  "Pipfile.lock",
  "go.sum",
  "composer.lock",
  "Gemfile.lock",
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
// Folders the data-file search never enters, at any depth: large output trees (it looks for data, never for source, so their place does not matter), and
// tool indexes and nested checkouts, whose .db files say nothing about app data.
const DATA_DIR_SKIP = new Set([...NEVER_SOURCE_DIRS, ...OUTPUT_DIRS, ".codegraph", ".worktrees"]);
// A quote inside a multi-line query, in three cases that never overlap, so the scan has one way through any text. With a partner on its line and no FROM
// between them, the two are crossed as a unit. With only whitespace and a joining `+`, `.` or `\` before the next quote, it is a query in several strings,
// and the gap is crossed. Any other quote is an apostrophe or part of a longer join, unless it ends its line or a closing bracket, a comma or a colon
// follows, and no join operator carries the expression over the line end: then it closed the string the query is in.
const QUOTE_PARTNER = String.raw`(?:(?!\1|\bSELECT\s|\sFROM\s)[^\n])*\1`;
const STRING_GAP = String.raw`[\s+.\\]*["']`;
const JOIN_GOES_ON = String.raw`(?:(?!\bSELECT\s)[^\n])*(?:[+.\\][^\S\n]*\n|\n\s*(?:\+|\.\s))`;
const STRING_END = String.raw`[^\S\n]*(?:[)\],:]|(?=\n))(?!${JOIN_GOES_ON})`;
const SQL_QUOTE = `(["'])(?:${QUOTE_PARTNER}|(?!${QUOTE_PARTNER})(?:${STRING_GAP}|(?!${STRING_GAP}|${STRING_END})))`;
// A SELECT looks for its FROM in two ways. The first body stays on one line and takes any character. The second may cross lines, so it has to stop where the
// statement does, or it runs into the code after it: at a `;`, at a backtick that does not quote a name, at a quote that closes the query's string, and at a
// brace outside a `${…}` placeholder. Both stop at the next SELECT: read on from each one, a long run of them is quadratic.
const PLACEHOLDER = /\$\{(?:(?!\bSELECT\s)[^{}])*\}/.source;
const QUOTED_NAME = /`[^`\s]+`/.source;
const OTHER_CHAR = /[^;`{}"']/.source;
const ONE_LINE_BODY = String.raw`(?:(?!\bSELECT\s).)+?`;
const MULTI_LINE_BODY = String.raw`(?:(?!\bSELECT\s)(?:${PLACEHOLDER}|${QUOTED_NAME}|${SQL_QUOTE}|${OTHER_CHAR}))+?`;
const QUERY_HIT_PATTERNS = [
  new RegExp(String.raw`\bSELECT\s(?:${ONE_LINE_BODY}|${MULTI_LINE_BODY})\sFROM\s`, "gi"),
  /\.aggregate\(/g,
  /\.find\(\{/g,
];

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
/** Dependency names that make a package a frontend. FE_DEP_RE also matches `eslint-plugin-react` or a description, which say nothing about the package. */
const FE_FRAMEWORK_RE = /^(?:react|react-dom|react-native|vue|svelte|angular|@angular\/core)$/;
/** Dependency names of the frameworks whose package holds server code beside the UI: exact names, and every `@remix-run/` package. */
const FULL_STACK_DEP_RE = /^(?:next|nuxt|@sveltejs\/kit|astro|@remix-run\/.+)$/;

// --- tests + docs heuristics ----------------------------------------------
//
// Same "heuristic, not a parser" tradeoff as above: "source file" means "has
// an extension we treat as code, and isn't a test/config file" — not "an
// AST says this compiles".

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
// so `node --inspect script.js --test` — `--test` there is the script's own argument — is not Node's runner. The text is untrusted, so matching must stay
// linear: a flag can be read one way only (`-[\w-]+`, never `-{1,2}[\w-]+`, which doubles the work per flag), and NODE_MAX_FLAGS bounds each `node`.
const NODE_VALUE_FLAGS = ["--import", "--loader", "--experimental-loader", "-r", "--require", "--env-file", "--conditions", "-C"];
const NODE_MAX_FLAGS = 32;
const NODE_TEST_RE = new RegExp(
  `(?<![\\w-])node(?:\\s+(?:(?:${NODE_VALUE_FLAGS.join("|")})\\s+[^\\s-]\\S*|-[\\w-]+(?:=\\S*)?)){0,${NODE_MAX_FLAGS}}\\s+--test(?![\\w=-])`,
);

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
  "innerHTML",
  "insertAdjacentHTML",
  "postMessage",
  "localStorage",
  "sessionStorage",
  "document.cookie",
];

// Canonical entry-point basenames: exactly one extension segment after the
// name, so "index.ts" matches but "index.test.ts" (two dot-segments)
// doesn't — same "single dot-segment" shape as CONFIG_BASENAME_RE in source-paths.mjs and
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
 * it's missing, unreadable, a symlink, or bigger than MAX_CONTENT_BYTES. Fail-open by
 * design: callers treat null as "no signal from this file", not an error.
 */
function readFileIfSmall(repoPath, relPath) {
  const abs = path.join(repoPath, ...relPath.split("/"));
  try {
    const stat = fs.lstatSync(abs);
    if (!stat.isFile() || stat.size > MAX_CONTENT_BYTES) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/** The parsed JSON of the manifest `relPath` (repo-relative, POSIX), or null when readFileIfSmall gives none or the text is not JSON. */
function readManifest(repoPath, relPath) {
  const content = readFileIfSmall(repoPath, relPath);
  if (content === null) return null;
  try {
    return parseManifest(content);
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

/**
 * The skip rules that need only the path, applied to both the git and fs-walk file sources: never-source folders, lockfiles and binary files. The folders
 * that are build output only by their place are each source's own step.
 */
export function shouldSkipFile(relPosixPath) {
  const segments = relPosixPath.split("/");
  if (segments.some((segment) => NEVER_SOURCE_DIRS.has(segment))) return true;

  const base = segments[segments.length - 1];
  if (LOCKFILE_NAMES.has(base)) return true;

  const ext = path.extname(base).slice(1).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;

  return false;
}

/** True when `abs` is a regular file on disk. Any lstat error means it is not there, ENOTDIR (a parent folder that is now a file) included. */
function isRegularFile(abs) {
  try {
    return fs.lstatSync(abs).isFile();
  } catch {
    return false;
  }
}

/**
 * File source for a git work tree: the regular files on disk that git tracks, skip list still applied. `ls-files` lists the index, which also names what
 * is no such file: one removed with plain `rm`, one a sparse checkout left out, a submodule's folder, a path that is now a directory. Staged additions
 * stay, untracked files stay out. A tracked symlink is not listed, as in the walk below: the checkout is untrusted, and its link could show a file
 * outside the repo, or an untracked one inside it, as repo content.
 *
 * Git lists only what somebody committed, so a tracked `src/coverage/` is source. Tracked build output or vendored code is left out by its place, beside a
 * tracked manifest (skip-dirs.mjs); `skippedDirs` names each such folder that held a file this list would otherwise have.
 * @returns {{ files: string[], skippedDirs: string[] }}
 */
function listFilesGit(repoPath) {
  const tracked = gitSafe(repoPath, ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((p) => p.length > 0);
  const names = new Set(tracked);
  const isTracked = (rel) => names.has(rel);
  const skipped = new Set();
  const files = tracked.filter((rel) => {
    if (shouldSkipFile(rel)) return false;
    const dir = skippedDir(rel, isTracked);
    if (skipped.has(dir) || !isRegularFile(path.join(repoPath, ...rel.split("/")))) return false;
    if (dir !== null) skipped.add(dir);
    return dir === null;
  });
  return { files, skippedDirs: [...skipped].sort() };
}

/**
 * File source for a plain directory: recursive walk, dotfiles included. `outcome.status` (when given) ends as "complete", "partial" (an inner directory
 * could not be read) or "unavailable" (the root could not be read): only the private inventory reads it, the census itself never changes.
 * Nothing here tells output from source, so a folder named like build output is not entered at any depth; `skippedDirs` names each one.
 * @returns {{ files: string[], skippedDirs: string[] }}
 */
function listFilesWalk(repoPath, outcome = {}) {
  const results = [];
  const skippedDirs = [];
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
        if (NEVER_SOURCE_DIRS.has(entry.name)) continue;
        if (OUTPUT_DIRS.has(entry.name)) skippedDirs.push(toPosix(path.relative(repoPath, abs)));
        else walk(abs);
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(repoPath, abs));
        if (shouldSkipFile(rel)) continue;
        results.push(rel);
      }
    }
  }

  walk(repoPath);
  return { files: results, skippedDirs: skippedDirs.sort() };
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

/** First two path segments of a repo-relative POSIX path, or null when the file is not that deep. */
function depth2DirOf(relPath) {
  const second = relPath.indexOf("/", relPath.indexOf("/") + 1);
  return relPath.includes("/") && second !== -1 ? relPath.slice(0, second) : null;
}

/**
 * The packages that sit one level down in a *container*: a parent with no package.json of its own whose child has one. That is what a workspace monorepo
 * looks like — `apps/`, `packages/` and `services/` are containers, and the real packages are one level down. The container test is what keeps this from
 * over-reaching: an ordinary source folder inside a package (`client/api/`) is not a sibling package, and a manifest-less `lib/api/` is not one either.
 */
function containedPackages(ctx) {
  const hasManifest = (dir) => readFileIfSmall(ctx.repoPath, `${dir}/package.json`) !== null;
  const dirs = new Set(ctx.files.map(depth2DirOf).filter((dir) => dir !== null));
  return new Set([...dirs].filter((dir) => !hasManifest(rootOf(dir)) && hasManifest(dir)));
}

/** Says which package a file is in: its folder in `containedPackages`, else its first path segment. */
function packageLookup(ctx) {
  const contained = containedPackages(ctx);
  return (rel) => {
    const dir = depth2DirOf(rel);
    return contained.has(dir) ? dir : rootOf(rel);
  };
}

/** True when a file is in a shared folder: a top-level one, or a package in a container (`packages/shared`). `packageOf` comes from `packageLookup`. */
function isInSharedFolder(rel, packageOf) {
  return rel.includes("/") && packageOf(rel).split("/").some((segment) => SHARED_DIR_NAME_RE.test(segment));
}

/**
 * FE/BE root-dir candidates: dirs whose own name matches the FE/BE dir name
 * patterns, or whose package.json mentions an FE/BE framework dependency.
 * Shared by `buildBoundary` (reports them directly) and `buildMeta`
 * (entryPoints scans file names underneath them).
 *
 * Candidates are depth-1 dirs plus `containedPackages`. A depth-1-only scan
 * tests `apps` (matching no pattern, carrying no manifest) and reports NO
 * boundary at all for a workspace monorepo, which reads downstream as "this
 * repo has no FE/BE seam" rather than "the detector could not see it".
 */
function detectFeBeDirs(ctx) {
  const depth1Dirs = new Set(ctx.files.filter((rel) => rel.includes("/")).map(rootOf));
  const candidates = [...depth1Dirs, ...containedPackages(ctx)];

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
  const packageOf = packageLookup(ctx);

  const sharedTypeFiles = new Set();
  for (const rel of ctx.files) {
    if (isInSharedFolder(rel, packageOf)) {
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

    const fromPackage = packageOf(rel);
    for (const specifier of extractRelativeSpecifiers(content)) {
      const resolved = resolveRelativeImport(rel, specifier, fileSet);
      if (resolved && packageOf(resolved) !== fromPackage) {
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
        if (!DATA_DIR_SKIP.has(entry.name)) walk(abs, depth + 1);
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

/**
 * Committer time (ms) of the last commit touching `relPath` (relative to the audited folder), or null (untracked, outside the repo, git failure, budget
 * spent). A `../` path is asked too: from an audited package it is usually still inside the repo, and git fails on one that is not. Cached per ctx. All
 * calls in one run share a wall-clock budget (docsGitBudgetMs), started by the first call that spawns git: each call may use only what is left, and once
 * the budget is spent or a call times out, the breaker trips — one stderr line says so, and every later call returns null without spawning, so its
 * callers (analyzeDoc, computeManifestAgeDays) fall back to mtimes for the rest of the run.
 */
function lastCommitMs(ctx, relPath) {
  if (!ctx.commitMsCache) ctx.commitMsCache = new Map();
  if (ctx.commitMsCache.has(relPath)) return ctx.commitMsCache.get(relPath);
  let value = null;
  if (!ctx.docsGitTripped) {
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
  process.stderr.write(`census: docs git log over its ${seconds}s budget — staleAgainst and manifestAgeDays fall back to mtimes for the rest of this run\n`);
}

/** One `docs.docs[]` entry: link count, dead links (target doesn't exist),
 * and links whose target's mtime is newer than `relPath`'s own mtime (a
 * staleness hint — the doc may not reflect what it links to any more).
 * Targets come from the shared `linkTargets` parser, which reads the links GitHub renders: a definition that references use counts once, `<a href>` and
 * `<img src>` count, and a link in code or in a comment does not. Links with a scheme (`https:`, `mailto:`, …) or a leading `//` and anchor-only links are
 * not counted, and a leading `/` is the repo root. */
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
 * run outside the docs git-log budget (lastCommitMs): they are bounded by the number of planned docs, two per stamped doc (one more per
 * source for a doc whose diff git refuses).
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

/**
 * The nearest lockfile, as a POSIX path from the censused dir (`../../pnpm-lock.yaml` for a package whose lockfile is at the git root), or false when
 * `dirsUpToGitTop` holds none. A path and not `true`, because a lockfile above the package can belong to another ecosystem. Lockfiles are left out of
 * the walk, so this looks on disk instead of in ctx.files.
 */
function nearestLockfile(ctx) {
  const dirs = dirsUpToGitTop(ctx);
  for (const dir of dirs) {
    for (const name of LOCKFILE_NAMES) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return toPosix(path.relative(dirs[0], file));
    }
  }
  return false;
}

/**
 * Whole days since the last commit of the first manifest found at repo root, checked in MANIFEST_AGE_BASENAMES order (package.json first); null when none
 * exist. A checkout sets mtimes to its own time, so the mtime counts only when there is no commit date: no git, an untracked manifest, or lastCommitMs's
 * budget spent.
 */
function computeManifestAgeDays(ctx) {
  for (const name of MANIFEST_AGE_BASENAMES) {
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(path.join(ctx.repoPath, name)).mtimeMs;
    } catch {
      continue; // Not present (or unreadable): try the next manifest basename.
    }
    const changedMs = (ctx.git ? lastCommitMs(ctx, name) : null) ?? mtimeMs;
    return Math.floor((Date.now() - changedMs) / (1000 * 60 * 60 * 24));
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
 * Committed-secret and dependency-hygiene signals: .env-like files, the
 * nearest lockfile, manifest age, and fixed-needle grep hits.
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
    lockfile: nearestLockfile(ctx),
    manifestAgeDays: computeManifestAgeDays(ctx),
    grepHits: buildGrepHits(ctx),
  };
}

/**
 * The files the main/module/bin values of every package.json in the repo name. `bin` may be a string or an object mapping command names to paths; both
 * shapes are handled. A value resolves as an import written in that manifest would (an extension may be left out, a directory means its index file), and
 * only against `ctx.files`: the manifest of an audited repo is not trusted input, and this way a value outside the repo, a symlink, an ignored bundle or a
 * name the listing leaves out is no entry point, by the listing's own rules.
 */
function manifestEntryPoints(ctx) {
  const found = [];
  const fileSet = new Set(ctx.files);

  for (const rel of ctx.files) {
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (base !== "package.json") continue;

    const manifest = readManifest(ctx.repoPath, rel);
    if (manifest === null || typeof manifest !== "object") continue;

    for (const field of MANIFEST_ENTRY_FIELDS) {
      const value = manifest[field];
      const rawValues =
        typeof value === "string"
          ? [value]
          : value && typeof value === "object"
            ? Object.values(value).filter((v) => typeof v === "string")
            : [];
      for (const raw of rawValues) {
        if (raw.length === 0) continue; // "main": "" names nothing; resolving it would give the folder's index file.
        const resolved = resolveRelativeImport(rel, raw, fileSet);
        if (resolved !== null) found.push(resolved);
      }
    }
  }

  return found;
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

/** The listed files that manifest main/module/bin values resolve to, unioned with conventionally-named entry files under the FE/BE roots, deduped. */
function buildEntryPoints(ctx) {
  const { feDirs, beDirs } = detectFeBeDirs(ctx);
  const fromFileNames = scanEntryPointFiles(ctx, [...feDirs, ...beDirs]);

  return [...new Set([...manifestEntryPoints(ctx), ...fromFileNames])].sort();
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

/** `text`, one line of YAML, up to its comment: the first `#` that starts it or follows whitespace, with that whitespace character. */
function cutYamlComment(text) {
  const at = text.search(/(?:^|\s)#/);
  return at < 0 ? text : text.slice(0, at);
}

/**
 * One `- item` value of a YAML list, comment removed: a quoted value runs to its closing quote, an unquoted one to the first `#` that starts the text or
 * follows whitespace. "" when nothing is left.
 */
function yamlItemValue(text) {
  const quoted = text.match(/^(["'])(.*?)\1/);
  return quoted ? quoted[2] : cutYamlComment(text).trim();
}

/**
 * Pulls the YAML list values under a top-level `packages:` key out of pnpm-workspace.yaml's raw text — a line-based subset parse, not a real YAML parser
 * (same zero-dep tradeoff as every other heuristic in this file). Blank lines, comments and empty items are skipped; any other line that is not a
 * `- item` ends the list. Returns null only when the file plainly names no package: no `packages` key anywhere, or a top-level one with an empty value. A
 * list in any other form, such as the flow form (`packages: [a, b]`), is not read and gives []: it still says that this is a workspace.
 */
function parsePnpmWorkspacePackages(content) {
  const lines = stripBom(content).split(/\r?\n/);
  const isKey = /^(["']?)packages\1\s*:(?=\s|$)/;
  const start = lines.findIndex((line) => isKey.test(line));
  // A `packages` key anywhere else may still be the one: the root mapping can be indented, or be one flow mapping as JSON is.
  if (start === -1) return lines.some((line) => /(^|[{,\s])["']?packages["']?\s*:/.test(cutYamlComment(line))) ? [] : null;

  // What follows the key on its own line, without a comment and without an anchor or a tag, which may stand before a list on the next lines.
  const inline = cutYamlComment(lines[start].replace(isKey, "")).trim().replace(/^[&!]\S*\s*/, "");
  if (inline !== "") return /^(\[\s*\]|~|null)$/.test(inline) ? null : [];

  const packages = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#|$)/.test(line)) continue;
    // `(?!\s)`: the whitespace is read whole. With a shorter run tried after each failure, a lone `\r` in the value would make a long run quadratic.
    const item = line.match(/^\s*-(?:\s+(?!\s)(.*))?$/);
    if (!item) {
      if (packages.length === 0 && /^\s/.test(line)) return [];
      break;
    }
    const value = yamlItemValue(item[1] ?? "");
    if (value !== "") packages.push(value);
  }

  return packages.length > 0 ? packages : null;
}

/**
 * The packages `dir`'s pnpm-workspace.yaml names, [] when it names some in a form that is not read, and null when it names none: the file is missing or holds
 * only settings (pnpm keeps those in the same file).
 */
function pnpmWorkspacePackages(dir) {
  const content = readFileIfSmall(dir, "pnpm-workspace.yaml");
  return content === null ? null : parsePnpmWorkspacePackages(content);
}

/**
 * The package globs `dir`'s package.json lists under `workspaces`, as npm, yarn and bun read it: a list, or an object with the list in `packages`. Items that
 * are no non-empty string are dropped. Null when none is left, when the field has another form, and when the file is missing, too large or not JSON.
 */
function packageJsonWorkspaces(dir) {
  const workspaces = readManifest(dir, "package.json")?.workspaces;
  const list = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
  if (!Array.isArray(list)) return null;
  const globs = list.filter((glob) => typeof glob === "string" && glob !== "");
  return globs.length > 0 ? globs : null;
}

/**
 * Monorepo/workspace marker detection, checked in this order: pnpm -> lerna -> package.json -> cargo -> go. A pnpm-workspace.yaml or a package.json counts
 * only when it names at least one package. A package.json list is type `npm`, whichever of npm, yarn and bun reads it. Only pnpm and package.json have a
 * package-list extraction; the other three report packages as [].
 */
function buildWorkspaces(ctx) {
  const pnpmPackages = pnpmWorkspacePackages(ctx.repoPath);
  if (pnpmPackages !== null) return { type: "pnpm", packages: pnpmPackages };

  if (fs.existsSync(path.join(ctx.repoPath, "lerna.json"))) {
    return { type: "lerna", packages: [] };
  }

  const npmPackages = packageJsonWorkspaces(ctx.repoPath);
  if (npmPackages !== null) return { type: "npm", packages: npmPackages };

  const cargoContent = readFileIfSmall(ctx.repoPath, "Cargo.toml");
  if (cargoContent !== null && /\[workspace\]/.test(cargoContent)) {
    return { type: "cargo", packages: [] };
  }

  if (fs.existsSync(path.join(ctx.repoPath, "go.work"))) {
    return { type: "go", packages: [] };
  }

  return { type: null, packages: [] };
}

/** git log --name-only tally over the last 500 commits that touch the audited directory, top 20 by commit
 * count (ties broken by path). Empty when the repo isn't a git work tree.
 * Churn is restricted to the census's own file list (`ctx.files`): a path that was deleted or moved keeps its history in the log, and counting it
 * would hand the quick tier a file that no longer exists and push a live one out of the top 20, so the filter runs before the slice. Renames are not
 * folded — git's rename detection misses whole-tree moves, and a file's commits at its current path are what sampling wants.
 * Uses gitSafe with an argv array — never a shell string — since
 * repoPath ultimately comes from user input (CLI arg / caller).
 *
 * Three git quirks show up here and each needs an explicit argument; the last two are about history, so `listFilesGit` above (it reads tree state)
 * doesn't have to deal with them:
 *   - `-z` — as in `listFilesGit`: without it, any path with a non-ASCII byte, a `"`, a `\`, or a control char comes back C-quoted (e.g.
 *     `"docs/caf\303\251.md"`), which breaks the repo-relative-POSIX contract and no longer matches that file's path anywhere else in the census.
 *     `git log -z` ends every path with a NUL and puts one more between commits.
 *   - `--relative` — `-C <dir>` alone scopes `ls-files`/`status`-style
 *     commands to that subtree for free, but `git log`'s file list is
 *     always repo-root-relative regardless of `-C`. Without `--relative`,
 *     auditing a subdirectory of a larger repo yields unresolvable
 *     `sub/dir/...`-prefixed paths plus churn entries for sibling
 *     directories outside the audited scope; `--relative` (bare, no `=path`)
 *     re-bases the printed names to `-C`'s directory and leaves out the others.
 *   - `-- .` — `--relative` only filters what is printed; the walk still counts every commit of the whole repo towards `-n`, so in a busy monorepo
 *     the last 500 may hold none of the audited package. The pathspec limits the walk to commits that touch `-C`'s directory. */
function computeChurnTop(ctx) {
  if (!ctx.git) return [];

  let out;
  try {
    out = gitSafe(
      ctx.repoPath,
      [
        "log",
        "--name-only",
        "-z",
        "--relative",
        "--pretty=format:",
        "-n",
        "500",
        "--",
        ".",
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

  // No .trim(): the empty strings this loop skips are the real per-commit
  // separators (`--pretty=format:` with nothing before the file list), and
  // are genuinely empty (length 0) — a filename that legally starts or ends
  // with a space is not empty and must survive untouched, so length is the
  // only correct test.
  const live = new Set(ctx.files);
  const counts = new Map();
  for (const name of out.split("\0")) {
    if (name.length === 0 || !live.has(name)) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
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
const DOCS_GIT_BUDGET_MS = 60_000; // all of one run's `git log -1` calls (docs pass, manifest age); AUDIT_GIT_BUDGET_MS overrides it (tests only)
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
 * In git, the globs for build output that jscpd must not read. Its own `--gitignore` is not enough: it reads no .gitignore below the scanned directory and
 * knows nothing of output that is untracked but not ignored. A name of OUTPUT_DIRS that no folder with source in it bears is left out at any depth, as
 * outside git. A name that source does use is left out folder by folder, as found on disk: each one that holds no JS or TS file of the census, whether the
 * census left it out, git does not track it, or it is a symlink, which git does not follow and jscpd is told not to (`--noSymlinks`).
 */
function outputGlobs(ctx, literal) {
  const sourceDirs = new Set();
  for (const file of ctx.files) {
    if (!JS_TS_EXTENSIONS.has(path.posix.extname(file))) continue;
    for (let dir = path.posix.dirname(file); dir !== "." && !sourceDirs.has(dir); dir = path.posix.dirname(dir)) sourceDirs.add(dir);
  }
  const usedNames = new Set([...sourceDirs].map((dir) => path.posix.basename(dir)).filter((name) => OUTPUT_DIRS.has(name)));
  const globs = [...OUTPUT_DIRS].filter((name) => !usedNames.has(name)).map((name) => `**/${name}/**`);
  if (usedNames.size === 0) return globs;

  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(ctx.repoPath, rel), { withFileTypes: true });
    } catch {
      return; // Unreadable: jscpd cannot read it either.
    }
    for (const entry of entries) {
      const dir = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (usedNames.has(entry.name) && !sourceDirs.has(dir)) globs.push(`${literal(dir)}/**`);
      else if (entry.isDirectory() && !NEVER_SOURCE_DIRS.has(entry.name) && (usedNames.has(entry.name) || !OUTPUT_DIRS.has(entry.name))) walk(dir);
    }
  };
  walk("");
  return globs;
}

/**
 * jscpd's `--ignore` value: what the census itself leaves out, and the tests. Without git the build-output names are left out at any depth, as in the walk;
 * in git `outputGlobs` decides. jscpd matches absolute paths, so every entry starts at `root`: a bare `**\/build/**` would also match a folder above the
 * repo. It splits the value on commas and reads the rest as globs, so a comma or a glob character in a real path is written `?`, which matches any one
 * character.
 */
function jscpdIgnore(ctx, root) {
  const literal = (p) => p.replace(/[,*?[\]{}()|!+@\\]/g, "?");
  const byName = (names) => [...names].map((name) => `**/${name}/**`);
  const output = ctx.git ? outputGlobs(ctx, literal) : byName(OUTPUT_DIRS);
  return [...byName(NEVER_SOURCE_DIRS), ...output, ...JSCPD_TEST_GLOBS].map((glob) => `${literal(root)}/${glob}`).join(",");
}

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
    const rel = relativeInside(root, path.resolve(cwd, name));
    return rel ? rel.split(path.sep).join("/") : name.replace(/^\.\//, "");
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
 * from the scan path, not the cwd. `--noSymlinks`: as with `listFilesGit`, a committed link must not show files outside the repo as its content.
 */
function runJscpd(bin, source, ctx, root) {
  let tmp = null;
  try {
    tmp = realpathOr(fs.mkdtempSync(path.join(os.tmpdir(), "audit-jscpd-")));
    const args = [
      "--reporters", "json", "--output", tmp, "--silent", "--gitignore", "--noSymlinks", "--format", "javascript,jsx,typescript,tsx",
      "--max-lines", "100000", "--max-size", "1mb", "--ignore", jscpdIgnore(ctx, root), root,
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
    if (tmp !== null) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function realpathOr(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** True when `dir` holds a pnpm-workspace.yaml or a package.json that names at least one package. */
function hasWorkspacesManifest(dir) {
  return pnpmWorkspacePackages(dir) !== null || packageJsonWorkspaces(dir) !== null;
}

/** The censused dir and its parents up to the git top level, nearest first, as real paths. Only the censused dir without git, or when git names no top. */
function dirsUpToGitTop(ctx) {
  const start = realpathOr(ctx.repoPath);
  if (!ctx.git) return [start];
  let top;
  try {
    top = realpathOr(gitSafe(ctx.repoPath, ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim());
  } catch {
    return [start];
  }
  if (start !== top && !start.startsWith(`${top}${path.sep}`)) return [start];
  const dirs = [start];
  while (dirs.at(-1) !== top) dirs.push(path.dirname(dirs.at(-1)));
  return dirs;
}

/**
 * The monorepo root knip must run from: the nearest of `dirsUpToGitTop` that hasWorkspacesManifest accepts, or the censused dir itself when none does.
 * Always a real path.
 */
function findWorkspaceRoot(ctx) {
  const dirs = dirsUpToGitTop(ctx);
  return dirs.find(hasWorkspacesManifest) ?? dirs[0];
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
    const found = findTool(name, DEAD_CODE_TOOLS[name], ctx.repoPath);
    if (!found) {
      result.tools[name] = { status: "not-installed" };
      continue;
    }
    if (name === "knip" && !ctx.trusted) {
      result.tools[name] = { status: "untrusted" };
      continue;
    }
    try {
      const { status, fields } = runners[name](found);
      result.tools[name] = status;
      Object.assign(result, fields);
    } catch (err) {
      result.tools[name] = { status: "failed", message: lastChars(err?.message ?? err, TOOL_MESSAGE_MAX) };
    }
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

const sorted = (set) => [...set].sort();

const isUnder = (rel, dir) => rel.startsWith(`${dir}/`);
const dependencyNames = (json) => [...Object.keys(json?.dependencies ?? {}), ...Object.keys(json?.devDependencies ?? {})];

/**
 * The files security reads, sorted: every source file, env file and keyword match, minus the UI code an attacker reaches only through a sink the keywords
 * name. That is a source file that matches no keyword, lies under a frontend folder and under no backend one, and has nothing that says it may be server
 * code. The rule lists what is removed, so a folder nobody detected is still reviewed. Without a backend folder, or when the `boundary` section failed,
 * nothing is removed. `boundary` itself is not changed, because `fe-be` uses it.
 *
 * What says a file may be server code, though `boundary` calls its folder (the innermost one, when they nest) a frontend:
 * - The package.json nearest to the file, up to the audited root's, lists a full-stack framework or cannot be read.
 * - That package.json is in the folder, not above it, and lists a backend framework: a server package inside a frontend workspace. The root's own backend
 *   framework says nothing about a `client/` with no package.json.
 * - The folder's own package.json lists no frontend framework and the folder does not have a frontend's name either: `boundary` searches the raw text, so a
 *   description or a lint plugin is enough for it. A folder named `app` needs that dependency too, being the server in Rails, Laravel and Flask.
 * @param {object} census
 * @param {string[]} source the source files
 * @param {(rel: string) => { exists: boolean, json: object | null }} manifestOf the package.json at a repo-relative path; `json` null: it could not be read
 */
export function securityScope(census, source, manifestOf) {
  const { envFiles, grepHits } = census.security;
  const matched = new Set([...envFiles, ...Object.values(grepHits).flatMap((list) => list.map((h) => h.path))]);
  const { feDirs = [], beDirs = [] } = census.boundary ?? {};
  if (beDirs.length === 0) return sorted(new Set([...source, ...matched]));

  const nearest = new Map();
  /** `{ dir, json }` of the package.json nearest to `dir`, going up to the root (""); null when there is none. */
  const nearestManifest = (dir) => {
    if (!nearest.has(dir)) {
      const { exists, json } = manifestOf(dir === "" ? "package.json" : `${dir}/package.json`);
      const parent = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      nearest.set(dir, exists ? { dir, json } : dir === "" ? null : nearestManifest(parent));
    }
    return nearest.get(dir);
  };
  const lists = (json, re) => dependencyNames(json).some((name) => re.test(name));
  const isFrontend = (dir) => {
    const name = path.posix.basename(dir);
    return (name !== "app" && FE_DIR_NAME_RE.test(name)) || lists(manifestOf(`${dir}/package.json`).json, FE_FRAMEWORK_RE);
  };
  const frontends = new Map([...feDirs].sort((x, y) => y.length - x.length).map((dir) => [dir, isFrontend(dir)]));
  const mayBeServer = (rel) => {
    const folder = [...frontends.keys()].find((dir) => isUnder(rel, dir));
    if (folder === undefined || !frontends.get(folder) || beDirs.some((dir) => isUnder(rel, dir))) return true;
    const manifest = nearestManifest(path.posix.dirname(rel));
    if (manifest === null) return false;
    const inFolder = manifest.dir === folder || isUnder(manifest.dir, folder);
    return manifest.json === null || lists(manifest.json, FULL_STACK_DEP_RE) || (inFolder && lists(manifest.json, BE_DEP_RE));
  };
  return sorted(new Set([...source.filter(mayBeServer), ...matched]));
}

const SCOPE_BUILDERS = {
  architecture: (ctx, census, source) => ({ files: sorted(source) }),
  bugs: (ctx, census, source) => ({ files: sorted(source) }),
  "fe-be": (ctx, census, source) => {
    const { feDirs, beDirs } = census.boundary;
    const roots = [...feDirs, ...beDirs];
    const packageOf = packageLookup(ctx);
    const files = source.filter((rel) => roots.some((d) => rel.startsWith(`${d}/`)) || isInSharedFolder(rel, packageOf));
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
    return { files: sorted(new Set([...source, ...census.meta.entryPoints, ...schemaFiles])) };
  },
  security: (ctx, census, source) => {
    const known = new Set(ctx.files);
    return { files: securityScope(census, source, (rel) => ({ exists: known.has(rel), json: readManifest(ctx.repoPath, rel) })) };
  },
  // A script dimension (dimensions.mjs): dependencies.mjs reads the lockfile at the audited root, which names every workspace package. The walk drops
  // lockfiles, so this looks on disk.
  dependencies: (ctx) => {
    const hasLock = fs.existsSync(path.join(ctx.repoPath, "pnpm-lock.yaml"));
    return { files: hasLock ? sorted(ctx.files.filter((f) => path.posix.basename(f) === "package.json")) : [] };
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
 *   onInventory: called once with `{ paths, status }`, the sorted paths of the walk without the `unrecordable` ones, and "complete" | "partial" |
 *   "unavailable"; it changes nothing in the census.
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
  let skippedDirs = [];
  const walkOutcome = { status: "complete" };
  try {
    ({ files, skippedDirs } = git ? listFilesGit(absRepoPath) : listFilesWalk(absRepoPath, walkOutcome));
  } catch (err) {
    walkOutcome.status = "unavailable";
    // The walk itself is shared infrastructure, not a section — but it must
    // still fail open so a single bad repo can't crash the whole census.
    errors.walk = err && err.message ? err.message : String(err);
  }

  // One path the evidence schema refuses would cost a deep run its whole package, and a name with a line break would write lines of its own into the
  // auditors' prompts, so such files leave the census here, before anything lists them.
  const listable = (rel) => isRecordablePath(rel) && !hasLineBreak(rel);
  const unrecordable = files.filter((rel) => !listable(rel)).sort();
  if (unrecordable.length > 0) files = files.filter(listable);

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
    ...(unrecordable.length > 0 ? { unrecordable } : {}),
    ...(skippedDirs.length > 0 ? { skippedDirs } : {}),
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
  writeAtomic(file, `${JSON.stringify(inventory)}\n`, { mode: 0o600, dirMode: 0o700 });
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
