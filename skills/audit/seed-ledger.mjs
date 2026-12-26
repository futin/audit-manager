#!/usr/bin/env node
// Seeds audits/coverage.json from a finished audit session's auditor transcripts (spec D9), so the first incremental run need not be full.
// CLI: node seed-ledger.mjs <session-id> --at <commit> --tier <quick|deep> [--repo .] [--force] [--after <ISO time>]
// Only `read` entries (a past run has no dispatch list to derive `listed` from); versions and line counts are taken at --at; the template hash is
// the current template's (templates edited since that run are treated as unchanged — the plan's accepted risk); dirty is assumed false.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, parseCli } from "./cli.mjs";
import { DIMENSIONS } from "./dimensions.mjs";
import { gitSafe } from "./git.mjs";
import { SCHEMA, makeRunId, serializeLedger, templateHash, writeLedgerFile } from "./ledger.mjs";
import { countLines } from "./lines.mjs";
import { READ_THRESHOLD, coveredFraction, readSpans } from "./reads.mjs";
import { scopePathOf } from "./scope-plan.mjs";

const DIM_ALT = DIMENSIONS.map((d) => d.replace(/[-]/g, "\\-")).join("|");
const DISPATCH_RE = new RegExp(`dispatch-(${DIM_ALT})(?:-(\\d+)of(\\d+))?\\.md`);
// One agent here is one dimension's reader; a paired auditor (pairs.mjs) read for two, and which files for which is not in its prompt.
const PAIR_RE = new RegExp(`pair-(?:${DIM_ALT})(?:-\\d+of\\d+)?\\+(?:${DIM_ALT})(?:-\\d+of\\d+)?\\.md`);
const DESCRIPTION_RE = new RegExp(`^audit (${DIM_ALT})(?: (\\d+)/(\\d+))?\\b`);

/** The session's `subagents` directory under any project, or null. */
function sessionDir(sessionId, projectsDir) {
  let projects = [];
  try {
    projects = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const project of projects) {
    const dir = path.join(projectsDir, project, sessionId, "subagents");
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

/** First record's timestamp and prompt text of a transcript. */
function firstPrompt(jsonl) {
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const content = rec.message?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : "";
    return { ts: rec.timestamp ?? null, text };
  }
  return { ts: null, text: "" };
}

/**
 * `{ dim, shard }` from the dispatch file the prompt names, else the `audit <dim> k/m` description; null when neither names a dimension, and for a prompt
 * that names a pair file.
 */
export function agentDimension(prompt, description) {
  if (PAIR_RE.test(prompt ?? "")) return null;
  const d = DISPATCH_RE.exec(prompt ?? "");
  if (d) return { dim: d[1], shard: d[2] ? `${d[2]}of${d[3]}` : "1of1" };
  const m = DESCRIPTION_RE.exec(description ?? "");
  if (m) return { dim: m[1], shard: m[2] ? `${m[2]}of${m[3]}` : "1of1" };
  return null;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 1;
}

function main(argv) {
  const parsed = parseCli(argv, {
    at: { type: "string" }, tier: { type: "string" }, repo: { type: "string" }, after: { type: "string" }, force: { type: "boolean" },
  });
  const args = parsed && { positional: parsed.positionals, flags: parsed.values };
  if (!args || args.positional.length !== 1 || !args.flags.at || !["quick", "deep"].includes(args.flags.tier)) {
    process.stderr.write("usage: seed-ledger.mjs <session-id> --at <commit> --tier <quick|deep> [--repo .] [--force] [--after <ISO time>]\n");
    return 2;
  }
  const [sessionId] = args.positional;
  const { tier } = args.flags;
  const repoRoot = path.resolve(args.flags.repo ?? ".");
  const ledgerFile = path.join(repoRoot, "audits", "coverage.json");
  if (fs.existsSync(ledgerFile) && !args.flags.force) return fail("coverage.json exists — pass --force to replace it");
  const after = args.flags.after ? Date.parse(args.flags.after) : null;
  if (args.flags.after && Number.isNaN(after)) return fail(`--after is not an ISO time: ${args.flags.after}`);

  const git = (gitArgs) => gitSafe(repoRoot, gitArgs, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  let commit;
  try {
    commit = git(["rev-parse", "--verify", `${args.flags.at}^{commit}`]).trim();
  } catch {
    return fail(`not a commit in ${repoRoot}: ${args.flags.at}`);
  }

  const dir = sessionDir(sessionId, path.join(os.homedir(), ".claude", "projects"));
  if (!dir) return fail(`no session ${sessionId} under ~/.claude/projects`);
  const auditors = [];
  let skipped = 0;
  for (const name of fs.readdirSync(dir).filter((n) => /^agent-.+\.jsonl$/.test(n)).sort()) {
    const jsonl = fs.readFileSync(path.join(dir, name), "utf8");
    const { ts, text } = firstPrompt(jsonl);
    if (after !== null && !(ts && Date.parse(ts) > after)) continue;
    let description = "";
    try {
      description = JSON.parse(fs.readFileSync(path.join(dir, name.replace(/\.jsonl$/, ".meta.json")), "utf8")).description ?? "";
    } catch {
      // no meta file: the dispatch file is the only source
    }
    const id = agentDimension(text, description);
    if (!id) {
      skipped++;
      continue;
    }
    auditors.push({ ...id, ts, jsonl });
  }
  if (auditors.length === 0) return fail(`no auditors found in session ${sessionId} (skipped ${skipped} agents with no dimension)`);
  // Every shard repeated is the whole audit run twice; only some repeated are retries of one run, whose reads the union below merges.
  const perShard = new Map();
  for (const a of auditors) perShard.set(`${a.dim}#${a.shard}`, (perShard.get(`${a.dim}#${a.shard}`) ?? 0) + 1);
  const repeated = [...perShard].filter(([, count]) => count > 1);
  if (repeated.length === perShard.size) return fail("session holds more than one audit run — pass --after <ISO time>");
  for (const [key, count] of repeated) {
    process.stderr.write(`${key}: ${count} auditors, reads unioned (a retry; pass --after <ISO time> if the session holds two runs)\n`);
  }

  // Versions and line counts at --at; `./` keeps the path relative to repoRoot (package scope).
  const atCommit = new Map();
  const at = (rel) => {
    if (!atCommit.has(rel)) {
      try {
        atCommit.set(rel, { v: git(["rev-parse", `${commit}:./${rel}`]).trim(), lines: countLines(git(["show", `${commit}:./${rel}`])) });
      } catch {
        atCommit.set(rel, null);
      }
    }
    return atCommit.get(rel);
  };

  const firstTs = auditors.map((a) => a.ts).filter(Boolean).sort()[0];
  const started = firstTs ? new Date(firstTs) : new Date();
  const runId = makeRunId(started, commit);
  const date = started.toISOString().slice(0, 10);
  const dimensionsMd = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "references", "dimensions.md"), "utf8");

  // Spans unioned across a dimension's shards and their retries, then the 50% rule per file.
  const byDim = new Map();
  for (const a of auditors) {
    const spans = readSpans(a.jsonl, { repoRoot, lineCount: (rel) => at(rel)?.lines ?? 0 });
    if (!byDim.has(a.dim)) byDim.set(a.dim, new Map());
    const merged = byDim.get(a.dim);
    for (const [rel, e] of spans) {
      const prior = merged.get(rel) ?? { spans: [], okReads: 0, errored: 0 };
      merged.set(rel, { spans: [...prior.spans, ...e.spans], okReads: prior.okReads + e.okReads, errored: prior.errored + Number(e.errored) });
    }
  }
  const entries = {};
  let count = 0;
  for (const [dim, files] of byDim) {
    const tpl = templateHash(dimensionsMd, dim);
    for (const [rel, e] of files) {
      const meta = at(rel);
      if (!meta || coveredFraction(e, meta.lines) < READ_THRESHOLD) continue;
      entries[rel] ??= {};
      entries[rel][dim] = { v: meta.v, tier, date, run: runId, tpl, kind: "read" };
      count++;
    }
  }
  const ledger = { schema: SCHEMA, scope: scopePathOf(repoRoot), lastFull: null, runs: { [runId]: { date, commit, dirty: false } }, entries };
  try {
    writeLedgerFile(repoRoot, serializeLedger(ledger));
  } catch (err) {
    return fail(err.message);
  }
  process.stdout.write(`seeded ${count} entries from ${auditors.length} auditors; skipped ${skipped} agents (no dimension); dirty assumed false\n`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
