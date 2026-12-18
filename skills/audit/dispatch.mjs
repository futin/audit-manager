// dispatch.mjs — assemble the auditor instructions in SKILL.md step 3.
import path from "node:path";
import { DIMENSIONS } from "./dimensions.mjs";
import { isTestCodeFile } from "./test-paths.mjs";

export const EXCERPT_FIELDS = {
  architecture: ["inventory.fileCount", "inventory.locByLang", "inventory.biggestFiles", "meta.churnTop", "meta.entryPoints", "meta.workspaces", "deadCode"],
  "fe-be": ["boundary"],
  db: ["db"],
  runtime: ["db.deps", "db.dataFiles", "db.schemaPaths", "boundary.beDirs", "meta.entryPoints", "meta.churnTop"],
  tests: ["tests", "meta.churnTop"],
  docs: ["docs.docs", "docs.plan", "docs.planError"],
  bugs: ["meta.churnTop", "meta.entryPoints", "inventory.fileCount", "deadCode.applicable", "deadCode.tools.knip", "deadCode.unlistedDeps", "deadCode.unlistedDepCount"],
  security: ["security", "meta.entryPoints"],
};

export function censusExcerpt(census, dim) {
  const out = {};
  if ("git" in census) out.git = census.git;
  for (const field of EXCERPT_FIELDS[dim]) {
    const keys = field.split(".");
    const section = keys[0];
    if (census.errors?.[section] !== undefined) (out.errors ??= {})[section] = census.errors[section];
    const value = keys.reduce((obj, key) => obj?.[key], census);
    if (value === undefined) continue;
    const leaf = keys.pop();
    let target = out;
    for (const key of keys) target = target[key] ??= {};
    target[leaf] = value;
  }
  return out;
}

// Keep long tables readable without spending a line on each property of a row.
function formatJson(value, indent = "") {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const next = indent + " ";
  const array = Array.isArray(value);
  const parts = array
    ? value.map((item) => Array.isArray(item) ? formatJson(item, next) : JSON.stringify(item))
    : Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${formatJson(item, next)}`);
  if (!parts.length) return array ? "[]" : "{}";
  const body = "\n" + next + parts.join(",\n" + next) + "\n" + indent;
  return array ? `[${body}]` : `{${body}}`;
}

export function serializeExcerpt(obj) {
  return "```json\n" + formatJson(obj) + "\n```";
}

export function stem(rel) {
  return path.posix.basename(rel).split(".")[0].toLowerCase();
}

export function trimCoverage(coverage, listPaths, knownFiles) {
  const files = new Set([...listPaths, ...knownFiles]);
  const pairs = new Set(listPaths.filter(isTestCodeFile).map(stem));
  const rows = coverage.filter(({ path }) => files.has(path) || pairs.has(stem(path)));
  return { rows, kept: rows.length, total: coverage.length };
}

export const TESTS_TRIM_NOTE = [
  "> `tests.coverage` above is cut to this shard: it keeps the rows for your listed files, for the sources your listed test files pair with by name, and",
  "> for your known findings' files (`kept` of `total` rows). A file on your list that `tests.coverage` does not list is outside the tests-sync plan, as",
  "> the template says. Files off your list are not your scope.",
].join("\n");

export function TAGS_PARAGRAPH(S, D) {
  return [
    "> The tags say why each file is on your list. Read every `[changed]` file whole.",
    "> Read each `[dependents]` file for its relation to a change in something it imports, tests or documents.",
    "> After `[changed]` and `[dependents]`, read each `[backfill]` file whole like `[changed]` because this run needs a review at this version and rubric.",
    "> Read `[sample]` files as a fresh look at code reviewed before. " + S + " more files have valid coverage and are off your list.",
    `> ${D} more files are deferred to a later run and are not on your list. Do not go looking for either group.`,
    "> When your reading budget runs out first, stop there: files you did not reach are picked up by a later run.",
  ].join("\n");
}

function lookupFinding(priorFindings, id) {
  const finding = priorFindings.find((f) => f.id === id);
  if (!finding) throw new Error(`prior has no finding ${id}`);
  return finding;
}

export function selectKnown(routed, priorFindings, dim, k, m) {
  const shard = m === 1 ? 1 : k;
  return routed.filter((r) => r.route === "auditor" && r.dim === dim && (r.shard === undefined || r.shard === shard))
    .map(({ id }) => lookupFinding(priorFindings, id));
}

export function knownFindingLines(findings) {
  return findings.map(({ severity, dimensions, file, line, claim, evidence }) => {
    const escaped = claim.replace(/`[^`]*`|\|/g, (match) => match === "|" ? "\\|" : match);
    return `${severity} | ${dimensions.join("+")} | ${file}:${line} | ${escaped} | ${evidence || "-"}`;
  }).join("\n") || "none";
}

export function ledgerFileList(scope, k, tier) {
  const lines = [`Tier: ${tier}`];
  if (!scope.shards.length) return lines[0] + "\nthe census found no signals";
  const tags = new Map();
  for (const bucket of ["changed", "dependents", "unread", "stale", "sample"]) {
    const tag = bucket === "unread" || bucket === "stale" ? "backfill" : bucket;
    for (const rel of scope[bucket] ?? []) tags.set(rel, tag);
  }
  const paths = scope.shards[k - 1];
  lines.push(`#### Resolved file list (${paths.length} files)`);
  for (const rel of paths) {
    if (!tags.has(rel)) throw new Error(`no scope bucket for ${rel}`);
    lines.push(`${rel}  [${tags.get(rel)}]`);
  }
  return [...lines, "", TAGS_PARAGRAPH(scope.skipped.length, scope.deferred.length)].join("\n");
}

function section(md, name) {
  const text = md.split(/^## /m).slice(1).find((part) => part.startsWith(name + "\n"));
  if (!text) throw new Error(`dimensions.md has no ## ${name} section`);
  return "## " + text.trimEnd();
}

const placeholders = [
  ["excerpt", "*The orchestrator inserts the actual JSON excerpt for th"],
  ["file list", "*The orchestrator tells you which tier is active"],
  ["known findings", "*The orchestrator inserts this dimension's known findings"],
];

// Locate all three paragraphs in the template before inserting any repo-supplied text.
function template(md, dim) {
  if (!DIMENSIONS.includes(dim)) throw new Error(`unknown dimension ${dim}`);
  const paragraphs = section(md, dim).split("\n\n");
  const indexes = placeholders.map(([name, start]) => {
    const index = paragraphs.findIndex((p) => p.startsWith(start) && p.endsWith("*"));
    if (index < 0) throw new Error(`template ${dim} has no ${name} placeholder`);
    return index;
  });
  return { paragraphs, indexes };
}

function codegraphLine(repo) {
  return "This repo has a CodeGraph index. Before grep or reading a file to find a symbol, its callers or a call path, " +
    "run `codegraph explore \"<symbols or question>\" -p " + repo + "` (Bash) — one call returns the symbols' source plus who calls them. " +
    "Use grep for literal strings, Read for a line range you already know.";
}

export function assembleDispatch({ repo, tier, dim, k, m, conventions, dimensionsMd, excerpt, fileList, known, codegraph, numbered = m > 1 }) {
  const frame = [`Repo: ${repo}`, `Tier: ${tier}`, `Dimension: ${dim}`];
  if (numbered) frame.push(`Shard ${k} of ${m}`);
  const { paragraphs, indexes } = template(dimensionsMd, dim);
  const splices = [excerpt, fileList, known];
  indexes.forEach((index, i) => { paragraphs[index] += "\n\n" + splices[i]; });
  const parts = [
    frame.join("\n"), "### Documented conventions — NOT defects\n" + conventions,
    section(dimensionsMd, "Severity rubric"), paragraphs.join("\n\n"),
  ];
  if (codegraph) parts.push(codegraphLine(repo));
  return parts.join("\n\n") + "\n";
}
