#!/usr/bin/env node
// Turns legacy markdown-only audit reports into schema-1 run records beside them, oldest first along each repo's chain, and registers the repo.
// CLI: node import-legacy.mjs --repo <path> [--repo <path> …] [--write] [--no-register]
// Dry run by default: prints what it would write and writes nothing. The spec's *CLI* and *A prior outside `<repo>/audits/`* sections are the
// contract (docs/superpowers/specs/2026-11-30-import-legacy-audits-design.md).
// Streams: stdout carries each report's line and its indented warnings; stderr carries errors, `prior … not found` and registry warnings.
// Exit: 0 when every report converted or was skipped; 1 when any repo's chain stopped on a failure; 2 on a usage error.
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { isMain } from "./cli.mjs";
import { identityOf } from "./identity.mjs";
import { buildRecord, chainRunIds, orderKey, orderReports, warnings } from "./legacy-chain.mjs";
import { parseHeader, parseReport } from "./legacy-parse.mjs";
import { readRegistry, registryFile, saveRegistry, upsertEntry } from "./register.mjs";
import { parseReportName } from "./report-name.mjs";
import { STATUSES, validateRun } from "./run-schema.mjs";

const USAGE = "usage: import-legacy.mjs --repo <path> [--repo <path> …] [--write] [--no-register]";
/** A markdown report by report-name.mjs's grammar — the one the board reads records by. */
const isReportMd = (name) => parseReportName(name)?.ext === "md";

const say = (msg) => process.stdout.write(`${msg}\n`);
const warn = (msg) => process.stderr.write(`import-legacy.mjs: ${msg}\n`);

const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** The report names in `dir` (plain files only); none when the folder is missing. */
function reportsIn(dir) {
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
    throw err;
  }
  return list.filter((e) => e.isFile() && isReportMd(e.name)).map((e) => e.name);
}

/** One hop of the chain: the report, the folder its record is relative to (`root`, holding its `audits/`), that folder's scope, and its runId. */
const hop = (md, root, scope, runId) => ({ md, name: path.basename(md), root, scope, runId });

/**
 * The out-of-folder priors before the oldest root report, oldest first. Each is named by its successor's `Prior report:` — a link target resolves
 * against the successor's folder, a bare path against `repo` — and followed until a report names none, names one already in the chain, or names
 * one that cannot be used (warned).
 */
function scopedPriors(repo, oldest) {
  const found = [];
  const seen = new Set([oldest]);
  let md = oldest;
  for (;;) {
    let header;
    try {
      header = parseHeader(fs.readFileSync(md, "utf8"));
    } catch {
      break; // an unreadable report fails in its own hop
    }
    if (!header.priorLink) break;
    const target = path.resolve(header.priorLinked ? path.dirname(md) : repo, header.priorLink);
    const shown = path.relative(repo, target);
    let real = null;
    try {
      real = fs.realpathSync(target);
    } catch {
      // no such file
    }
    if (!real || !real.startsWith(repo + path.sep) || !fs.statSync(real).isFile()) {
      warn(`prior ${shown} not found`);
      break;
    }
    const auditsDir = path.dirname(real);
    if (auditsDir === path.join(repo, "audits") || seen.has(real)) break;
    if (!isReportMd(path.basename(real)) || path.basename(auditsDir) !== "audits") {
      warn(`prior ${shown} is not a <date>-audit[-N].md (or legacy <date>-N-audit.md) in an audits/ folder — ignored`);
      break;
    }
    seen.add(real);
    const root = path.dirname(auditsDir);
    found.unshift(hop(real, root, path.relative(repo, root), null));
    md = real;
  }
  return found;
}

/** The record at `file`: `{ record }`, or `{ unreadable: <cause> }` when it cannot be read as one. */
function readRecord(file) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { unreadable: err instanceof SyntaxError ? "invalid JSON" : err.message };
  }
  if (record === null || typeof record !== "object" || !Array.isArray(record.findings)) return { unreadable: "not a run record" };
  return { record };
}

function build(h, parsed, predecessor, runId, importedAt) {
  return buildRecord({ parsed, name: h.name, date: orderKey(h.name).date, runId, repo: identityOf(h.root), scope: h.scope,
    reportPath: path.relative(h.root, h.md), priorReport: predecessor ? path.relative(h.root, predecessor.md) : null, predecessor, importedAt });
}

/**
 * The aids of a skipped imported record: its `.md` rebuilt with the same predecessor and runId, keeping aids only for ids the record on disk holds.
 * A failure is one stderr warning naming the `.md` and its cause, and gives no aids: the chain carries on, since only an unreadable predecessor
 * `.json` stops it (the record on disk is still the predecessor's findings).
 */
function recoverAids(h, predecessor, record, importedAt, repo) {
  const none = (cause) => (warn(`aids not recovered from ${path.relative(repo, h.md)}: ${cause}`), new Map());
  try {
    const parsed = parseReport(fs.readFileSync(h.md, "utf8"));
    if (parsed.error) return none(parsed.error);
    const runId = typeof record.runId === "string" ? record.runId : h.runId;
    if (!runId) return none(`more than 100 reports on ${orderKey(h.name).date}`);
    const onDisk = new Set(record.findings.map((f) => f?.id));
    return new Map([...build(h, parsed, predecessor, runId, importedAt).aids].filter(([id]) => onDisk.has(id)));
  } catch (err) {
    return none(err.message);
  }
}

function summary(run) {
  const counts = STATUSES.map((s) => [s, run.findings.filter((f) => f.status === s).length]).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`);
  const names = (list) => list.join(",") || "none";
  return [`overall ${run.overall.grade ?? "?"}${run.overall.bump ? " (bumped)" : ""}`, `run ${names(run.dims.run)}`,
    `skipped ${names(run.dims.skipped.map((s) => s.dim))}`, counts.join(", ") || "no findings", `unparsed ${run.unparsed.length}`].join(" · ");
}

/** Atomic write: temp file in the same folder, then rename. Throws on failure. */
function writeRecord(file, run) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** One hop: `{ predecessor }` for the next hop, or `{ error }`. An existing `.json` is loaded, never rewritten. */
function convert(h, predecessor, repo, opts) {
  if (predecessor?.unreadable) return { error: `its predecessor ${predecessor.json} could not be read — ${predecessor.unreadable}` };
  const json = h.md.replace(/\.md$/, ".json");
  const shown = path.relative(repo, h.md);
  if (exists(json)) {
    say(`  ${shown} → skip — ${path.basename(json)} exists`);
    const { record, unreadable } = readRecord(json);
    if (unreadable) return { predecessor: { json, unreadable } };
    const aids = record.imported ? recoverAids(h, predecessor, record, opts.importedAt, repo) : new Map();
    return { predecessor: { md: h.md, date: record.date, findings: record.findings, aids } };
  }
  if (!h.runId) return { error: `more than 100 reports on ${orderKey(h.name).date}` };
  let text;
  try {
    text = fs.readFileSync(h.md, "utf8");
  } catch (err) {
    return { error: `cannot be read — ${err.message}` };
  }
  const parsed = parseReport(text);
  if (parsed.error) return { error: parsed.error };
  const { run, aids, unmatched } = build(h, parsed, predecessor, h.runId, opts.importedAt);
  const errors = validateRun(run);
  if (errors.length) return { error: `its record fails validateRun — ${errors.join("; ")}` };
  say(`  ${shown} → ${opts.write ? "wrote" : "would write"} ${path.relative(repo, json)} · ${summary(run)}`);
  for (const w of warnings(run, parsed, unmatched)) say(`      warning: ${w}`);
  if (opts.write) {
    try {
      writeRecord(json, run);
    } catch (err) {
      return { error: `could not write ${json} — ${err.message}` };
    }
  }
  return { predecessor: { md: h.md, date: run.date, findings: run.findings, aids } };
}

/**
 * Registers `repo`'s identity (`identity.mjs`: a linked worktree maps to its main checkout, as `register.mjs` does) with scope `.`; a registry that
 * cannot be read or saved is one warning line and changes nothing else.
 */
function register(worktree, env) {
  const repo = identityOf(worktree);
  const file = registryFile(env);
  const read = readRegistry(file);
  if (read.unreadable !== undefined) return warn(`registry.json could not be read — ${read.unreadable} — ${repo} not registered`);
  try {
    saveRegistry(file, upsertEntry(read.registry, { path: repo, scope: "." }, new Date()));
    say(`  registered in ${file}`);
  } catch (err) {
    warn(`could not save registry.json — ${err.message} — ${repo} not registered`);
  }
}

/** One `--repo`: true when its whole chain converted or was skipped. */
function importRepo(arg, opts) {
  const abs = path.resolve(arg);
  let repo;
  try {
    repo = fs.realpathSync(abs);
  } catch {
    warn(`${abs} does not exist`);
    return false;
  }
  if (!fs.statSync(repo).isDirectory()) {
    warn(`${abs} is not a folder`);
    return false;
  }
  const registers = opts.write && opts.register;
  say(`${repo}${opts.write ? "" : " (dry run — nothing written)"}`);
  const auditsDir = path.join(repo, "audits");
  const names = orderReports(reportsIn(auditsDir));
  if (!names.length) {
    say("  no legacy reports");
    if (registers) register(repo, opts.env);
    return true;
  }
  const roots = names.map((n) => hop(path.join(auditsDir, n), repo, ".", null));
  // runIds are numbered over the whole chain (scoped priors first, then roots), so no two hops of a repo share one.
  const chain = [...scopedPriors(repo, roots[0].md), ...roots];
  const ids = chainRunIds(chain.map((h) => h.name));
  chain.forEach((h, k) => {
    h.runId = ids[k];
  });

  let predecessor = null;
  let rootsDone = 0; // a chain stopped before any root report has a record is not registered: it would be a board row with no record
  for (const [k, h] of chain.entries()) {
    let next;
    try {
      next = convert(h, predecessor, repo, opts);
    } catch (err) {
      next = { error: err.message };
    }
    if (next.error) {
      const later = chain.length - k - 1;
      warn(`${h.md}: ${next.error}${later ? ` — chain stopped, ${later} later report(s) not converted` : ""}`);
      if (registers && rootsDone) register(repo, opts.env);
      return false;
    }
    predecessor = next.predecessor;
    if (h.root === repo) rootsDone++;
  }
  if (registers) register(repo, opts.env);
  return true;
}

/** Runs the CLI and returns its exit code. */
export function main(argv, env = process.env) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { repo: { type: "string", multiple: true }, write: { type: "boolean" },
      "no-register": { type: "boolean" } } }));
  } catch (err) {
    warn(`${err.message.split(". ")[0]}\n${USAGE}`);
    return 2;
  }
  if (!values.repo?.length || values.repo.some((r) => !r)) {
    warn(USAGE);
    return 2;
  }
  const opts = { write: Boolean(values.write), register: !values["no-register"], importedAt: new Date().toISOString(), env };
  let ok = true;
  for (const repo of values.repo) {
    try {
      ok = importRepo(repo, opts) && ok;
    } catch (err) {
      warn(`${repo}: ${err.message}`);
      ok = false;
    }
  }
  return ok ? 0 : 1;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
