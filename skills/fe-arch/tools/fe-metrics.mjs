// fe-metrics.mjs — measures a frontend source tree for /fe-arch: layers, cross-layer import edges, upward and cross-feature imports, shared modules
// used by one feature, and the largest files. Zero-dependency (built-ins only); read-only.
// CLI:     node fe-metrics.mjs --root <dir> [--json]
// Library: import { scan, renderText, layerOf } from "./fe-metrics.mjs"
import fs from "node:fs";
import path from "node:path";

import { isMain, parseCli } from "../../audit/cli.mjs";
import { gitSafe } from "../../audit/git.mjs";
import { relativeInside } from "../../audit/path-inside.mjs";
import { parseManifest } from "../../audit/repo-json.mjs";
import { skippedDir } from "../../audit/skip-dirs.mjs";
import { importCandidates, isRelativeSpecifier } from "../../audit/source-paths.mjs";

const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx"];
const EDGE_EXTS = new Set(["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
// Dependencies and tests; directories starting with "." (.next, .turbo, .git, …) are skipped too.
const NEVER_ENTERED = new Set(["node_modules", "__tests__"]);
// Build output by name, unless git tracks a file in it and no manifest stands beside it: then it is a source folder that happens to have the name.
const OUTPUT_NAMES = new Set(["dist", "build", "out", "coverage"]);
const OUTSIDE = "(outside root)";
const MAX_EXAMPLES = 3;
const MAX_LARGEST = 15;

// Upward-import ranks: a lower-ranked layer importing a higher-ranked one is upward. Layers not listed here are unranked and never upward.
const BASE_RANKS = { lib: 0, utils: 0, shared: 0, types: 0, hooks: 1, "(app)": 3 };
/** @returns {number | undefined} */
function rankOf(layer) {
  if (layer.startsWith("components/") || layer.startsWith("features/")) return 2;
  return BASE_RANKS[layer];
}

/** A feature layer is `components/<x>` or `features/<x>`, other than the shared `components/ui` and the two `(root)` layers. */
function isFeatureLayer(layer) {
  return /^(components|features)\/[^/]+$/.test(layer) && layer !== "components/ui" && !layer.endsWith("/(root)");
}

// The five counted forms, matched on comment-stripped text: dynamic import('x'), import … from 'x', side-effect import 'x', export … from 'x'.
// The lookbehind keeps `foo.import(…)` and identifiers ending in "import" out.
const IMPORT_RE = new RegExp(
  [
    String.raw`(?<![\w$.])import\s*\(\s*(['"\x60])([^'"\x60\n]+)\1\s*\)`,
    String.raw`(?<![\w$.])import\s+(type\s+)?([\w$*{}\s,]+?)\s*from\s*(['"])([^'"\n]+)\5`,
    String.raw`(?<![\w$.])import\s*(['"])([^'"\n]+)\7`,
    String.raw`(?<![\w$.])export\s+(type\s+)?(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(['"])([^'"\n]+)\11`,
  ].join("|"),
  "g",
);

/**
 * The layer of a root-relative POSIX path: its first segment; under `components/` or `features/` the second (`components/(root)` for a file directly
 * there); `(app)` for a file at root.
 * @param {string} relPath
 * @returns {string}
 */
export function layerOf(relPath) {
  const parts = relPath.split("/");
  if (parts.length === 1) return "(app)";
  if (parts[0] === "components" || parts[0] === "features") return parts.length === 2 ? `${parts[0]}/(root)` : `${parts[0]}/${parts[1]}`;
  return parts[0];
}

// Enough of the copied text to know its last token: the longest keyword regexMayStart looks for has 6 letters, plus the one character before it.
const TAIL_LENGTH = 8;

/**
 * Blanks out block and line comments, keeping string and template-literal contents and every newline, so offsets and line numbers stay true.
 * @param {string} text
 * @returns {string}
 */
export function stripComments(text) {
  let out = "";
  // The end of `out` without its trailing whitespace. Kept apart because reading `out` while it grows copies all of it, for every `/`.
  let tail = "";
  let spaced = false; // whitespace was copied after `tail`
  const copy = (chunk) => {
    out += chunk;
    const solid = chunk.trimEnd();
    if (solid !== "") tail = (tail + (spaced ? " " : "") + solid.slice(-TAIL_LENGTH)).slice(-TAIL_LENGTH);
    spaced = solid.length < chunk.length;
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (text[j] === "\\") j++;
        else if (c !== "`" && text[j] === "\n") break;
        j++;
      }
      copy(text.slice(i, j + 1));
      i = j + 1;
    } else if (c === "/" && next === "/") {
      while (i < n && text[i] !== "\n") {
        copy(" ");
        i++;
      }
    } else if (c === "/" && next === "*" && text.indexOf("*/", i + 2) !== -1) {
      const stop = text.indexOf("*/", i + 2) + 2;
      copy(text.slice(i, stop).replace(/[^\n]/g, " "));
      i = stop;
    } else if (c === "/" && next !== "/" && next !== "*" && regexMayStart(tail)) {
      const end = regexEnd(text, i);
      copy(text.slice(i, end));
      i = end;
    } else {
      copy(c);
      i++;
    }
  }
  return out;
}

/**
 * True when a `/` starts a regex literal rather than a division: at the start of the text, after an operator, an opening bracket or a keyword.
 * `before` is the end of the text copied so far, without trailing whitespace.
 * `<`, `>` and `}` do not count, `=>` apart: in a .tsx file they stand before a `/` that closes a tag (`</b>`, `<A b={x} />`) or is text (`<b>/`), and in real
 * code a regex follows one of them only as a statement of its own right after a block.
 */
function regexMayStart(before) {
  if (before === "" || /(?:[(,=:[!&|?{;+\-*%~^]|=>)$/.test(before)) return true;
  return /(?<![\w$])(return|typeof|case|yield|await|throw|void|delete|in|of)$/.test(before);
}

/** The index just past a regex literal opening at `start` (escapes and `[…]` classes honoured), or `start + 1` when it does not close on its line. */
function regexEnd(text, start) {
  let inClass = false;
  for (let j = start + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\n") break;
    if (ch === "\\") j++;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return j + 1;
  }
  return start + 1;
}

/** True when a braced specifier list names at least one specifier and every one carries an inline `type`. */
function allInlineTypes(clause) {
  const body = clause.trim();
  if (!body.startsWith("{") || !body.endsWith("}")) return false;
  const specs = body
    .slice(1, -1)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return specs.length > 0 && specs.every((s) => /^type\s/.test(s));
}

/**
 * Every counted import in comment-stripped `text`, in text order: `{ spec, line, typeOnly }`, `line` 1-based where the statement starts.
 * @param {string} text
 * @returns {{ spec: string, line: number, typeOnly: boolean }[]}
 */
function findImports(text) {
  const found = [];
  let line = 1;
  let pos = 0;
  for (const m of text.matchAll(IMPORT_RE)) {
    for (; pos < m.index; pos++) if (text.charCodeAt(pos) === 10) line++;
    let spec;
    let typeOnly = false;
    if (m[2] !== undefined) spec = m[2];
    else if (m[6] !== undefined) {
      spec = m[6];
      typeOnly = Boolean(m[3]) || allInlineTypes(m[4]);
    } else if (m[8] !== undefined) spec = m[8];
    else {
      spec = m[12];
      typeOnly = Boolean(m[9]) || allInlineTypes(m[10]);
    }
    found.push({ spec, line, typeOnly });
  }
  return found;
}

/**
 * Whether the folder `rel` under `root`, named like build output, is source: git lists a file below it, and no manifest stands beside it on disk. Git is
 * asked once, at the first folder that needs it; without git, or when it fails, no such folder is source.
 * @param {string} root
 * @param {(abs: string) => boolean} isFile
 * @returns {(rel: string) => boolean}
 */
function outputDirCheck(root, isFile) {
  let tracked;
  return (rel) => {
    if (skippedDir(`${rel}/`, (p) => isFile(path.join(root, p)), OUTPUT_NAMES) !== null) return false;
    if (tracked === undefined) {
      try {
        tracked = gitSafe(root, ["ls-files", "-z"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).split("\0");
      } catch {
        tracked = [];
      }
    }
    return tracked.some((p) => p.startsWith(`${rel}/`));
  };
}

/**
 * The source files under `root` and the folders skipped for a build-output name, both as sorted root-relative POSIX paths. Symlinks, NEVER_ENTERED and dot
 * folders, and test files are left out unnamed.
 * @param {string} root
 * @param {(abs: string) => boolean} isFile
 * @returns {{ files: string[], skippedDirs: string[] }}
 */
function walk(root, isFile) {
  const files = [];
  const skippedDirs = [];
  const isSource = outputDirCheck(root, isFile);
  const relative = (abs) => path.relative(root, abs).split(path.sep).join("/");
  const visit = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (NEVER_ENTERED.has(ent.name) || ent.name.startsWith(".")) continue;
        if (OUTPUT_NAMES.has(ent.name) && !isSource(relative(abs))) skippedDirs.push(relative(abs));
        else visit(abs);
      } else if (ent.isFile() && SOURCE_EXTS.includes(path.extname(ent.name)) && !/\.(test|spec)\./.test(ent.name)) {
        files.push(relative(abs));
      }
    }
  };
  visit(root);
  return { files: files.sort(), skippedDirs: skippedDirs.sort() };
}

/**
 * The file an import of `spec` lands on, where `base` is the absolute path it names: the first of `importCandidates` that exists. The exact file comes
 * first there, so a real `.js` file still wins over its `.ts` namesake in an allowJs tree. A `.mjs`/`.cjs` name lands on its `.mts`/`.cts` source, which
 * `walk` never lists: the import counts as an edge, the file itself is not measured. `found` is false when nothing exists, and `abs` is then `base` itself
 * (the layer is still taken from it).
 */
function resolveFile(base, spec, isFile) {
  const abs = importCandidates(base, spec, SOURCE_EXTS).find(isFile);
  return { abs: abs ?? base, found: abs !== undefined };
}

/**
 * The path aliases of the nearest `tsconfig.json` at or above `root` (not above `stopAt`): `{ source, resolve }`, where `resolve(spec)` returns
 * `{ base, fallback }` — the unresolved absolute base for an aliased specifier — or null. TypeScript's order: an exact or `prefix/*` `paths` key first,
 * then the catch-all `"*"` key, then `baseUrl` alone. The last two are `fallback`: they count only when `base` lands on an existing file, since TypeScript
 * falls through to `node_modules` otherwise (`react` must not become a `<baseUrl>/react` layer). `extends` and `tsconfig.app.json` are not followed; an
 * unparseable file warns on stderr.
 */
function loadAliases(root, stopAt) {
  const none = { source: "none", resolve: () => null };
  const limit = stopAt === undefined ? undefined : path.resolve(stopAt);
  let dir = root;
  let file;
  for (;;) {
    const candidate = path.join(dir, "tsconfig.json");
    if (fs.existsSync(candidate)) {
      file = candidate;
      break;
    }
    const parent = path.dirname(dir);
    if (dir === limit || parent === dir) return none;
    dir = parent;
  }
  let config;
  try {
    config = parseManifest(stripComments(fs.readFileSync(file, "utf8")).replace(/,(\s*[}\]])/g, "$1"));
  } catch (err) {
    process.stderr.write(`fe-metrics: cannot parse ${file} (${err.message}); scanning without aliases\n`);
    return none;
  }
  const options = config?.compilerOptions ?? {};
  const paths = options.paths && typeof options.paths === "object" ? options.paths : null;
  const hasBaseUrl = typeof options.baseUrl === "string";
  if (!paths && !hasBaseUrl) return none;
  const base = hasBaseUrl ? path.resolve(dir, options.baseUrl) : dir;
  const exact = new Map();
  const prefixes = [];
  let catchAll = null;
  for (const [key, targets] of Object.entries(paths ?? {})) {
    if (!Array.isArray(targets) || typeof targets[0] !== "string") continue;
    if (key === "*") catchAll = targets[0];
    else if (key.endsWith("/*")) prefixes.push([key.slice(0, -1), targets[0]]);
    else if (!key.includes("*")) exact.set(key, targets[0]);
  }
  prefixes.sort((a, b) => b[0].length - a[0].length);
  const resolve = (spec) => {
    if (exact.has(spec)) return { base: path.resolve(base, exact.get(spec)), fallback: false };
    for (const [prefix, target] of prefixes) {
      if (spec.startsWith(prefix)) return { base: path.resolve(base, target.replace("*", spec.slice(prefix.length))), fallback: false };
    }
    if (catchAll !== null) return { base: path.resolve(base, catchAll.replace("*", spec)), fallback: true };
    if (hasBaseUrl) return { base: path.resolve(base, spec), fallback: true };
    return null;
  };
  return { source: `tsconfig ${file}`, resolve };
}

const byEdgeOrder = (a, b) => b.count - a.count || cmp(a.from, b.from) || cmp(a.to, b.to);
function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Measures the source tree under `root`. Throws when root is missing or not a directory. `opts.stopAt` bounds the upward tsconfig search.
 * @param {string} root
 * @param {{ stopAt?: string }} [opts]
 */
export function scan(root, opts = {}) {
  const absRoot = path.resolve(root);
  let stat;
  try {
    stat = fs.statSync(absRoot);
  } catch {
    throw new Error(`fe-metrics: root not found: ${absRoot}`);
  }
  if (!stat.isDirectory()) throw new Error(`fe-metrics: root is not a directory: ${absRoot}`);

  const fileCache = new Map();
  const isFile = (p) => {
    if (!fileCache.has(p)) {
      let ok = false;
      try {
        ok = fs.statSync(p).isFile();
      } catch {}
      fileCache.set(p, ok);
    }
    return fileCache.get(p);
  };

  const aliases = loadAliases(absRoot, opts.stopAt);
  const { files, skippedDirs } = walk(absRoot, isFile);
  const totals = { files: files.length, imports: 0, typeOnlyImports: 0, deepRelativeImports: 0, barrelFiles: 0 };
  const edgeMap = new Map();
  const importers = new Map(); // target root-relative path → Set of importer layers
  const sizes = [];

  for (const rel of files) {
    if (/^index\.[jt]sx?$/.test(path.posix.basename(rel))) totals.barrelFiles++;
    const abs = path.join(absRoot, rel);
    const fromLayer = layerOf(rel);
    const text = stripComments(fs.readFileSync(abs, "utf8"));
    sizes.push({ file: rel, lines: text.split("\n").filter((l) => l.trim() !== "").length });
    for (const imp of findImports(text)) {
      totals.imports++;
      if (imp.typeOnly) totals.typeOnlyImports++;
      if (/^\.\.\/\.\.\/\.\.(\/|$)/.test(imp.spec)) totals.deepRelativeImports++;
      const hit = isRelativeSpecifier(imp.spec) ? { base: path.resolve(path.dirname(abs), imp.spec), fallback: false } : aliases.resolve(imp.spec);
      if (hit === null) continue;
      const target = resolveFile(hit.base, imp.spec, isFile);
      if (hit.fallback && !target.found) continue;
      if (!EDGE_EXTS.has(path.extname(target.abs))) continue;
      const targetRel = relativeInside(absRoot, target.abs)?.split(path.sep).join("/") ?? null;
      const toLayer = targetRel === null ? OUTSIDE : layerOf(targetRel);
      if (toLayer !== OUTSIDE) {
        if (!importers.has(targetRel)) importers.set(targetRel, new Set());
        importers.get(targetRel).add(fromLayer);
      }
      if (toLayer === fromLayer) continue;
      const key = `${fromLayer}\0${toLayer}`;
      let e = edgeMap.get(key);
      if (!e) edgeMap.set(key, (e = { from: fromLayer, to: toLayer, count: 0, typeOnlyCount: 0, typeOnly: false, examples: [] }));
      e.count++;
      if (imp.typeOnly) e.typeOnlyCount++;
      if (e.examples.length < MAX_EXAMPLES) e.examples.push(`${rel}:${imp.line}`);
    }
  }

  const edges = [...edgeMap.values()].sort(byEdgeOrder);
  for (const e of edges) e.typeOnly = e.typeOnlyCount === e.count;
  const upward = edges.filter((e) => rankOf(e.from) !== undefined && rankOf(e.to) !== undefined && rankOf(e.from) < rankOf(e.to));
  const crossFeature = edges.filter((e) => isFeatureLayer(e.from) && isFeatureLayer(e.to));
  const singleFeature = [];
  for (const rel of files) {
    if (!rel.startsWith("hooks/") && !rel.startsWith("components/ui/")) continue;
    const layers = [...(importers.get(rel) ?? [])];
    if (layers.length === 1 && isFeatureLayer(layers[0])) singleFeature.push({ file: rel, feature: layers[0] });
  }
  const largest = sizes.sort((a, b) => b.lines - a.lines || cmp(a.file, b.file)).slice(0, MAX_LARGEST);
  return { root: absRoot, aliasSource: aliases.source, skippedDirs, totals, edges, upward, crossFeature, singleFeature, largest };
}

/** One edge as a text line: `  <from> → <to> ×<count>[ (type-only)]  e.g. <file:line>, …`. */
function edgeLine(e) {
  const kind = e.typeOnly ? " (type-only)" : e.typeOnlyCount > 0 ? ` (${e.typeOnlyCount} type-only)` : "";
  return `  ${e.from} → ${e.to} ×${e.count}${kind}  e.g. ${e.examples.join(", ")}`;
}

/**
 * The readable summary of a scan: a header, the totals, alias and skipped-folder lines, then five sections; an empty section prints `  none`.
 * @param {ReturnType<typeof scan>} m
 * @returns {string}
 */
export function renderText(m) {
  const t = m.totals;
  const out = [
    `fe-metrics — ${m.root}`,
    `Totals: files ${t.files}, imports ${t.imports}, type-only ${t.typeOnlyImports}, ` +
      `deep relative (../../..) ${t.deepRelativeImports}, barrels ${t.barrelFiles}`,
    `Aliases: ${m.aliasSource}`,
    `Skipped by name: ${m.skippedDirs.join(", ") || "none"}`,
  ];
  const section = (title, lines) => out.push("", title, ...(lines.length ? lines : ["  none"]));
  section("Layer edges", m.edges.map(edgeLine));
  section("Upward imports", m.upward.map(edgeLine));
  section("Cross-feature imports", m.crossFeature.map(edgeLine));
  section("Single-feature shared modules", m.singleFeature.map((s) => `  ${s.file} — only ${s.feature}`));
  section("Largest files (non-comment lines)", m.largest.map((f) => `  ${f.file}  ${f.lines}`));
  return out.join("\n") + "\n";
}

const USAGE = "usage: fe-metrics.mjs --root <dir> [--json]";

/**
 * The CLI's tsconfig search bound: the nearest directory at or above `root` holding `.git` (a directory, or a linked worktree's file), so a tsconfig
 * outside the repository never lends it aliases; undefined (unbounded) outside any repository.
 * @param {string} root
 */
function repoBound(root) {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), { root: { type: "string" }, json: { type: "boolean" } });
  if (!args || args.positionals.length > 0 || !args.values.root) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  let m;
  try {
    m = scan(args.values.root, { stopAt: repoBound(args.values.root) });
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  process.stdout.write(args.values.json ? `${JSON.stringify(m, null, 2)}\n` : renderText(m));
}
