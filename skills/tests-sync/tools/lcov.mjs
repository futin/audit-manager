// Parses lcov text into per-file line and branch hit counts, and unions several suites' results over the plan's source files. Zero dependencies.

import path from "node:path";
import { relativeInside } from "../../audit/path-inside.mjs";

/** Repo-relative POSIX key for an lcov `SF:` path, or `null` when it lies outside `gitRoot` or is `gitRoot` itself. */
function repoKey(sf, gitRoot) {
  const rel = relativeInside(gitRoot, path.resolve(gitRoot, sf));
  return rel ? rel.split(path.sep).join("/") : null;
}

/** Parses one lcov text. Records stay separate per `SF:`; a repeated `DA` line keeps the larger count; `BRDA` taken `-` counts as 0. */
export function parseLcov(text, gitRoot) {
  const files = new Map();
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const key = repoKey(line.slice(3), gitRoot);
      if (key === null) {
        current = null;
      } else {
        current = files.get(key) ?? { lines: new Map(), branches: new Map() };
        files.set(key, current);
      }
    } else if (line === "end_of_record") {
      current = null;
    } else if (current && line.startsWith("DA:")) {
      const [ln, count] = line.slice(3).split(",");
      const n = Number(ln);
      const hits = Number(count);
      if (Number.isInteger(n) && Number.isFinite(hits)) current.lines.set(n, Math.max(current.lines.get(n) ?? 0, hits));
    } else if (current && line.startsWith("BRDA:")) {
      const [ln, block, branch, taken] = line.slice(5).split(",");
      const n = Number(ln);
      if (!Number.isInteger(n)) continue;
      const key = `${n}:${block}:${branch}`;
      const hits = taken === "-" ? 0 : Number(taken) || 0;
      const prev = current.branches.get(key);
      current.branches.set(key, { line: n, taken: Math.max(prev?.taken ?? 0, hits) });
    }
  }
  return files;
}

/** Sorted, deduplicated line numbers with runs of two or more written as `a-b`: `[3,1,2,7]` becomes `"1-3,7"`. */
export function formatRanges(lines) {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i ? `${sorted[i]}-${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return parts.join(",");
}

/**
 * Branches of one file, unioned only across suites that numbered them alike. A `BRDA` key (`line:block:branch`) is the instrumenter's own numbering: V8
 * (`node --test`) and Jest give the same file different blocks, so a plain union counts every branch once per instrumenter and halves the ratio. Suites
 * whose key sets for the file are identical are unioned (a branch taken by any of them is taken); of the resulting groups the one with the highest hit
 * ratio stands for the file (ties: more branches found, then the first suite's).
 */
function fileBranches(present) {
  const groups = [];
  for (const file of present) {
    const keys = [...file.branches.keys()].sort().join("|");
    let group = groups.find((g) => g.keys === keys);
    if (!group) groups.push((group = { keys, branches: new Map() }));
    for (const [key, b] of file.branches) group.branches.set(key, { line: b.line, taken: Math.max(group.branches.get(key)?.taken ?? 0, b.taken) });
  }
  const ratio = (g) => {
    const found = g.branches.size;
    const hit = [...g.branches.values()].filter((b) => b.taken > 0).length;
    return { hit, found, r: found === 0 ? -1 : hit / found };
  };
  let best = null;
  for (const g of groups) {
    const s = ratio(g);
    if (!best || s.r > best.s.r || (s.r === best.s.r && s.found > best.s.found)) best = { g, s };
  }
  return best ? best.g.branches : new Map();
}

/** One entry per `sources` path, unioned across suites: a line is hit if any suite hit it; branches as `fileBranches` picks them. */
export function reduceCoverage(parsed, sources) {
  const out = {};
  for (const source of sources) {
    const present = parsed.filter((p) => p.has(source)).map((p) => p.get(source));
    if (present.length === 0) {
      out[source] = { loaded: false, lines: [0, 0], branches: [0, 0], uncovered: "" };
      continue;
    }
    const lines = new Map();
    for (const file of present) {
      for (const [n, hits] of file.lines) lines.set(n, Math.max(lines.get(n) ?? 0, hits));
    }
    const branches = fileBranches(present);
    const uncovered = [];
    for (const [n, hits] of lines) if (hits === 0) uncovered.push(n);
    let branchesHit = 0;
    for (const b of branches.values()) {
      if (b.taken > 0) branchesHit++;
      else uncovered.push(b.line);
    }
    const linesHit = [...lines.values()].filter((h) => h > 0).length;
    out[source] = { loaded: true, lines: [linesHit, lines.size], branches: [branchesHit, branches.size], uncovered: formatRanges(uncovered) };
  }
  return out;
}
