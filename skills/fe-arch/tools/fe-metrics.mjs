// fe-metrics.mjs — measures a frontend source tree for /fe-arch: layers, cross-layer import edges, totals. Zero-dependency (built-ins only).
// Library: import { scan, layerOf } from "./fe-metrics.mjs"
import fs from "node:fs";
import path from "node:path";

const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx"];
const EDGE_EXTS = new Set(["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "__tests__"]);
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

/**
 * Blanks out block and line comments, keeping string and template-literal contents and every newline, so offsets and line numbers stay true.
 * @param {string} text
 * @returns {string}
 */
export function stripComments(text) {
  let out = "";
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
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && next === "/") {
      while (i < n && text[i] !== "\n") {
        out += " ";
        i++;
      }
    } else if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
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

/** Sorted root-relative POSIX paths of the source files under `dir`, skipping symlinks, skipped dirs and test files. */
function walk(root) {
  const files = [];
  const visit = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) visit(abs);
      } else if (ent.isFile() && SOURCE_EXTS.includes(path.extname(ent.name)) && !/\.(test|spec)\./.test(ent.name)) {
        files.push(path.relative(root, abs).split(path.sep).join("/"));
      }
    }
  };
  visit(root);
  return files.sort();
}

/**
 * Resolves `base` the way a bundler would: the exact file, then each source extension, then `index` with each. `found` is false when nothing exists,
 * and `abs` is then `base` itself (the layer is still taken from it).
 */
function resolveFile(base, isFile) {
  if (isFile(base)) return { abs: base, found: true };
  for (const ext of SOURCE_EXTS) if (isFile(base + ext)) return { abs: base + ext, found: true };
  for (const ext of SOURCE_EXTS) {
    const idx = path.join(base, `index${ext}`);
    if (isFile(idx)) return { abs: idx, found: true };
  }
  return { abs: base, found: false };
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

  const files = walk(absRoot);
  const totals = { files: files.length, imports: 0, typeOnlyImports: 0, deepRelativeImports: 0, barrelFiles: 0 };
  const edgeMap = new Map();
  const importers = new Map(); // target root-relative path → Set of importer layers
  const sizes = [];

  for (const rel of files) {
    if (/^index\.tsx?$/.test(path.posix.basename(rel))) totals.barrelFiles++;
    const abs = path.join(absRoot, rel);
    const fromLayer = layerOf(rel);
    const text = stripComments(fs.readFileSync(abs, "utf8"));
    sizes.push({ file: rel, lines: text.split("\n").filter((l) => l.trim() !== "").length });
    for (const imp of findImports(text)) {
      totals.imports++;
      if (imp.typeOnly) totals.typeOnlyImports++;
      if (imp.spec.startsWith("../../../")) totals.deepRelativeImports++;
      const relative = imp.spec === "." || imp.spec === ".." || imp.spec.startsWith("./") || imp.spec.startsWith("../");
      if (!relative) continue;
      const target = resolveFile(path.resolve(path.dirname(abs), imp.spec), isFile);
      if (!EDGE_EXTS.has(path.extname(target.abs))) continue;
      const targetRel = path.relative(absRoot, target.abs).split(path.sep).join("/");
      const toLayer = targetRel.startsWith("../") || targetRel === ".." || path.isAbsolute(targetRel) ? OUTSIDE : layerOf(targetRel);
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
  return { root: absRoot, aliasSource: "none", totals, edges, upward, crossFeature, singleFeature, largest };
}
