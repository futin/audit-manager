// dispatch.mjs — assemble the auditor instructions in SKILL.md step 3.
import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "./atomic-write.mjs";
import { DISPATCHED_BUCKETS, SHARD_TARGET_LINES } from "./budget.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS, isScriptDim } from "./dimensions.mjs";
import { dispatchEntry, dispatchStates, listIdentity, loadDispatch, saveDispatch } from "./dispatch-facts.mjs";
import { PAIR_MAX_LINES, blockHeader, pairShards } from "./pairs.mjs";
import { checkFindingIds } from "./reconcile.mjs";
import { hasLineBreak, oneLine } from "./source-paths.mjs";
import { isTestCodeFile } from "./test-paths.mjs";

export const EXCERPT_FIELDS = {
  architecture: ["inventory.fileCount", "inventory.locByLang", "inventory.biggestFiles", "meta.churnTop", "meta.entryPoints", "meta.workspaces", "deadCode"],
  "fe-be": ["boundary"],
  db: ["db"],
  runtime: ["db.deps", "db.dataFiles", "db.schemaPaths", "boundary.feDirs", "boundary.beDirs", "meta.entryPoints", "meta.churnTop"],
  tests: ["tests", "meta.churnTop"],
  docs: ["docs.docs", "docs.plan", "docs.planError"],
  bugs: ["meta.churnTop", "meta.entryPoints", "inventory.fileCount", "deadCode.applicable", "deadCode.tools.knip",
    "deadCode.unlistedDeps", "deadCode.unlistedDepCount"],
  security: ["security", "boundary.feDirs", "boundary.beDirs", "meta.entryPoints"],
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

// JSON.stringify leaves U+0085, U+2028 and U+2029 raw; written as escapes they end no line and parse to the same string.
function json(value) {
  const text = JSON.stringify(value);
  return text && oneLine(text);
}

// Keep long tables readable without spending a line on each property of a row.
function formatJson(value, indent = "") {
  if (value === null || typeof value !== "object") return json(value);
  const next = indent + " ";
  const array = Array.isArray(value);
  const parts = array
    ? value.map((item) => Array.isArray(item) ? formatJson(item, next) : json(item))
    : Object.entries(value).map(([key, item]) => `${json(key)}: ${formatJson(item, next)}`);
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
    const location = typeof line === "number" ? `${file}:${line}` : file; // a record finding with no line number has no `line` key
    return oneLine(`${severity} | ${dimensions.join("+")} | ${location} | ${escaped} | ${evidence || "-"}`); // every field is the committed record's
  }).join("\n") || "none";
}

export function ledgerFileList(scope, k, tier) {
  const lines = [`Tier: ${tier}`];
  if (!scope.shards.length) return lines[0] + "\nthe census found no signals";
  const tags = new Map();
  for (const bucket of DISPATCHED_BUCKETS) {
    const tag = bucket === "unread" || bucket === "stale" ? "backfill" : bucket;
    for (const rel of scope[bucket] ?? []) tags.set(rel, tag);
  }
  const paths = scope.shards[k - 1];
  lines.push(`#### Resolved file list (${paths.length} files)`);
  for (const rel of paths) {
    if (!tags.has(rel)) throw new Error(`no scope bucket for ${rel}`);
    lines.push(`${oneLine(rel)}  [${tags.get(rel)}]`);
  }
  return [...lines, "", TAGS_PARAGRAPH(scope.skipped.length, scope.deferred?.length ?? 0)].join("\n");
}

function section(md, name) {
  const text = md.replaceAll("\r\n", "\n").split(/^## /m).slice(1).find((part) => part.startsWith(name + "\n"));
  if (!text) throw new Error(`dimensions.md has no ## ${name} section`);
  return "## " + text.trimEnd();
}

const placeholders = {
  excerpt: [
    "*The orchestrator inserts the actual JSON excerpt for these fields below this paragraph.*",
    "*The orchestrator inserts the actual JSON excerpt for this field below this paragraph.*",
  ],
  "file list": [
    "*The orchestrator tells you which tier is active this run and inserts the resolved file list for that tier below. " +
    "The other tier's rule is shown here for context.*",
  ],
  "known findings": ['*The orchestrator inserts this dimension\'s known findings (or "none") below this paragraph.*'],
};

// Locate all three paragraphs in the template before inserting any repo-supplied text.
function template(md, dim) {
  if (!DIMENSIONS.includes(dim)) throw new Error(`unknown dimension ${dim}`);
  const paragraphs = section(md, dim).split("\n\n");
  const indexes = Object.entries(placeholders).map(([name, accepted]) => {
    const index = paragraphs.findIndex((p) => accepted.includes(p.replace(/\s+/g, " ")));
    if (index < 0) throw new Error(`template ${dim} has no ${name} placeholder`);
    return index;
  });
  return { paragraphs, indexes };
}

/** The code index line of an agent's prompt, for a repo that has one. */
export function codegraphLine(repo) {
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

/** The files on `mine`'s list only, for the auditor to judge for that dimension alone; "" when the other list holds them all. */
function oneListOnly(mine, paths) {
  return paths.length && [
    `### Only on the ${mine.dim} list`,
    `These files are on the ${mine.dim} list and not on the other one. Judge them for ${mine.dim} alone:\n`,
    ...paths.map((rel) => `- ${oneLine(rel)}`),
  ].join("\n");
}

/** The instructions for one auditor that reads two shards (`pair`, from pairs.mjs). The two dispatch files stay the task; this says how to do both at once. */
export function assemblePair({ repo, tier, pair, fileOf }) {
  const { a, b } = pair;
  const budget = Math.min(PAIR_MAX_LINES, Math.max(SHARD_TARGET_LINES, pair.lines)).toLocaleString("en-US");
  return [
    [`Repo: ${repo}`, `Tier: ${tier}`, `Two shards, one auditor: ${[a, b].map((s) => blockHeader(s).slice("### ".length)).join(" and ")}`].join("\n"),
    `Read both dispatch files in full before anything else. Together they are your task, and where this file says something else, this file wins:\n
- ${a.dim}: ${fileOf(a.key)}
- ${b.dim}: ${fileOf(b.key)}`,
    `### Reading
Read each source file once and judge it against both rubrics before you move on. Do not read it a second time for the other dimension.
Known findings of both dispatch files come first. Then the files of both lists as one list, in the order \`[changed]\`, \`[dependents]\`, \`[backfill]\`,
\`[sample]\`. When the two lists tag a file differently, the tag that comes first in that order sets the file's place.
A defect that both rubrics cover goes in both blocks, once in each.
Your budget is one budget for both shards: stop reading at about ${budget} lines of file content, or at about 30 messages that carry tool calls.`,
    oneListOnly(a, pair.onlyA), oneListOnly(b, pair.onlyB),
    `### Reply
Reply with exactly two blocks, in this order, each opening with its header line exactly as written here:

    ${blockHeader(a)}
    <the ${a.dim} reply>
    ${blockHeader(b)}
    <the ${b.dim} reply>

Each block obeys its own dispatch file's output contract by itself: its own line limit, its own dimension tag, and the single line \`No findings.\` when that
dimension has nothing to report. Write nothing before, between or after the two blocks.`,
  ].filter(Boolean).join("\n\n") + "\n";
}

/** Writes the pair files of a run started with `paired` and prints one line for each. `written` holds the names of this run's dispatch files. */
function writePairs({ state, repo, tier, scope, existing }, written) {
  const fileOf = (key) => path.resolve(state, `dispatch-${key}.md`);
  const pairs = pairShards(scope).filter(({ a, b }) => [a, b].every(({ key }) => written.has(`dispatch-${key}.md`)));
  if (!pairs.length) console.log("pair none");
  for (const pair of pairs) {
    const name = `pair-${pair.key}.md`;
    const file = path.join(state, name);
    if (!existing.includes(name)) writeAtomic(file, assemblePair({ repo, tier, pair, fileOf }));
    console.log(`pair ${pair.key} ${file} ${fs.statSync(file).size}`);
  }
}

function readJson(file) {
  const text = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

function readBody(file) {
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) throw new Error(`empty ${file}`);
  return text;
}

function readLists(state, dim) {
  const dir = path.join(state, "lists");
  const plain = `${dim}.txt`;
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) =>
    name === plain || (name.startsWith(dim + "-") && name.endsWith(".txt"))) : [];
  if (!names.length) throw new Error(`missing ${path.join(dir, plain)}`);
  if (names.length === 1 && names[0] === plain) return { numbered: false, lists: [readBody(path.join(dir, plain))] };

  // A complete set has exactly m names. Check every one before reading or writing a shard.
  const expected = names.map((_, i) => `${dim}-${i + 1}of${names.length}.txt`);
  if (!expected.every((name) => names.includes(name))) throw new Error(`mis-numbered lists in ${dir}: ${names.join(", ")}`);
  return { numbered: true, lists: expected.map((name) => readBody(path.join(dir, name))) };
}

function checkExisting(names, dim, m) {
  const pattern = new RegExp(`^dispatch-${dim}(?:-\\d+of(\\d+))?\\.md$`);
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const count = Number(match[1] ?? 1);
    if (count !== m) throw new Error(`existing dispatch files are for m=${count}, inputs give m=${m}`);
  }
}

function shardExcerpt(census, dim, shards, k, known) {
  const excerpt = censusExcerpt(census, dim);
  if (dim !== "tests" || !shards || shards.length <= 1 || !Array.isArray(excerpt.tests?.coverage)) return serializeExcerpt(excerpt);
  const { rows, kept, total } = trimCoverage(excerpt.tests.coverage, shards[k - 1], known.map((f) => f.file));
  excerpt.tests = { ...excerpt.tests, coverage: rows, coverageScope: { kept, total } };
  return serializeExcerpt(excerpt) + "\n\n" + TESTS_TRIM_NOTE;
}

function planDimension(run, dim) {
  const { state, tier, scope, census, routed, findings, existing } = run;
  const ledger = tier === "deep" ? scope.dims?.[dim] : null;
  if (tier === "deep" && !ledger) throw new Error("missing from scope.json");
  const shards = ledger?.shards;
  const { lists, numbered } = shards
    ? { lists: Array.from({ length: Math.max(1, shards.length) }, (_, i) => ledgerFileList(ledger, i + 1, tier)), numbered: shards.length > 1 }
    : readLists(state, dim);
  const m = lists.length;
  checkExisting(existing, dim, m);
  return lists.map((fileList, i) => {
    const k = i + 1;
    const name = numbered ? `dispatch-${dim}-${k}of${m}.md` : `dispatch-${dim}.md`;
    const file = path.join(state, name);
    const own = shards?.[i];
    const base = { file, name, dim, k, m, list: listIdentity(own ?? [fileList]), pathCount: own ? own.length : null };
    if (existing.includes(name)) return base;
    const known = selectKnown(routed, findings, dim, k, m);
    const text = assembleDispatch({
      ...run, dim, k, m, numbered, fileList, known: knownFindingLines(known), excerpt: shardExcerpt(census, dim, shards, k, known),
    });
    return { ...base, text };
  });
}

function writeDispatch({ file, text }) {
  if (text !== undefined) writeAtomic(file, text);
  console.log(`${text === undefined ? "kept" : "wrote"} ${file} ${fs.statSync(file).size}`);
}

function usage() {
  console.error("usage: dispatch.mjs --state <dir> [--prior <run.json>] [--census-filed <dim>]...");
  return 2;
}

function failure(error, dim) {
  const cause = error.message.replace(/[\r\n]+/g, " ");
  console.error("dispatch: " + (dim ? dim + ": " : "") + cause);
  return 1;
}

function main(argv) {
  const args = parseCli(argv, { state: { type: "string" }, prior: { type: "string" }, "census-filed": { type: "string", multiple: true } });
  if (!args || args.positionals.length || !args.values.state) return usage();
  const { state, prior, "census-filed": filed = [] } = args.values;
  try {
    const { repo, tier, dimensions, paired } = readJson(path.join(state, "manifest.json"));
    if (filed.some((dim) => !dimensions.includes(dim))) return usage();
    if (typeof repo !== "string") throw new Error("manifest.json has no repo path");
    if (hasLineBreak(repo)) throw new Error(`the repo path holds a line break: ${oneLine(repo)}`); // every dispatch file names it
    const census = readJson(path.join(state, "census.json"));
    const scope = readJson(path.join(state, "scope.json"));
    const routed = readJson(path.join(state, "priors-routed.json"));
    const conventions = readBody(path.join(state, "conventions.md"));
    const findings = prior === undefined ? [] : readJson(prior).findings ?? [];
    checkFindingIds(routed, findings);
    const auditors = routed.filter((r) => r.route === "auditor");
    if (auditors.length && !prior) throw new Error(`--prior is required: ${auditors.length} findings routed to auditors`);
    for (const { id } of auditors) lookupFinding(findings, id);

    // A broken template invalidates the run even if an earlier dimension could be written or kept.
    const dimensionsMd = fs.readFileSync(new URL("./references/dimensions.md", import.meta.url), "utf8");
    section(dimensionsMd, "Severity rubric");
    for (const dim of dimensions) if (!filed.includes(dim) && !isScriptDim(dim)) template(dimensionsMd, dim);

    const codegraph = fs.statSync(path.join(repo, ".codegraph"), { throwIfNoEntry: false })?.isDirectory();
    const run = { state, repo, tier, census, scope, routed, findings, conventions, dimensionsMd, codegraph, existing: fs.readdirSync(state) };
    // What was actually done, kept apart from the frozen plan: built from this run's outputs only (`previous` is a lookup for kept files), written even when
    // only some dimensions complete.
    const previous = loadDispatch(state);
    const facts = { version: 1, dispatches: {}, missing: [], censusFiled: [], issues: [] };
    let status = 0;
    for (const dim of dimensions) {
      if (isScriptDim(dim)) {
        // Not in scope.json when its script could not check: then nothing was filed.
        console.log(`skip ${dim} script-filed`);
        if (scope.dims?.[dim]) facts.censusFiled.push(dim);
        continue;
      }
      if (filed.includes(dim)) {
        console.log(`skip ${dim} census-filed`);
        facts.censusFiled.push(dim);
        continue;
      }
      try {
        for (const dispatch of planDimension(run, dim)) {
          writeDispatch(dispatch);
          const { entry, issues } = dispatchEntry({ previous, ...dispatch, kept: dispatch.text === undefined, bytes: fs.readFileSync(dispatch.file) });
          facts.dispatches[dispatch.name] = entry;
          for (const code of issues) facts.issues.push({ code, dim, k: dispatch.k, m: dispatch.m });
        }
      } catch (error) {
        status = failure(error, dim);
        facts.missing.push({ dim });
      }
    }
    facts.dims = dispatchStates(facts);
    // The facts are observability only: a failed save warns and never turns written dispatch files into exit 1.
    try {
      saveDispatch(state, facts);
    } catch (error) {
      console.error(`dispatch: dispatch facts not saved: ${error && error.message ? error.message : error}`);
    }
    if (paired === true) writePairs(run, new Set(Object.keys(facts.dispatches)));
    return status;
  } catch (error) {
    return failure(error);
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
