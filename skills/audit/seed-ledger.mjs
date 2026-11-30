#!/usr/bin/env node
// Seeds audits/coverage.json from a finished audit session's auditor transcripts (spec D9), so the first incremental run need not be full.
// CLI: node seed-ledger.mjs <session-id> --at <commit> --tier <quick|deep> [--repo .] [--force] [--after <ISO time>]
// Only `read` entries (a past run has no dispatch list to derive `listed` from); versions and line counts are taken at --at; the template hash is
// the current template's (templates edited since that run are treated as unchanged — the plan's accepted risk); dirty is assumed false.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DIMENSIONS, countLines } from "./census.mjs";
import { SCHEMA, makeRunId, serializeLedger, templateHash } from "./ledger.mjs";
import { READ_THRESHOLD, coveredFraction, readSpans } from "./reads.mjs";
import { scopePathOf } from "./scope.mjs";

const DIM_ALT = DIMENSIONS.map((d) => d.replace(/[-]/g, "\\-")).join("|");
const DISPATCH_RE = new RegExp(`dispatch-(${DIM_ALT})(?:-(\\d+)of(\\d+))?\\.md`);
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

/** `{ dim, shard }` from the dispatch file the prompt names, else the `audit <dim> k/m` description; null when neither names a dimension. */
export function agentDimension(prompt, description) {
  const d = DISPATCH_RE.exec(prompt ?? "");
  if (d) return { dim: d[1], shard: d[2] ? `${d[2]}of${d[3]}` : "1of1" };
  const m = DESCRIPTION_RE.exec(description ?? "");
  if (m) return { dim: m[1], shard: m[2] ? `${m[2]}of${m[3]}` : "1of1" };
  return null;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--force") flags.force = true;
    else if (argv[i].startsWith("--")) {
      if (i + 1 >= argv.length) return null;
      flags[argv[i].slice(2)] = argv[++i];
    } else positional.push(argv[i]);
  }
  return { positional, flags };
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  return 1;
}

function main(argv) {
  const args = parseArgs(argv);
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

  const git = (gitArgs) => execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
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
  const seen = new Set();
  for (const a of auditors) {
    const key = `${a.dim}#${a.shard}`;
    if (seen.has(key)) return fail("session holds more than one audit run — pass --after <ISO time>");
    seen.add(key);
  }
  if (auditors.length === 0) return fail(`no auditors found in session ${sessionId} (skipped ${skipped} agents with no dimension)`);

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

  // Spans unioned across a dimension's shards, then the 50% rule per file.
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
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, serializeLedger(ledger));
  process.stdout.write(`seeded ${count} entries from ${auditors.length} auditors; skipped ${skipped} agents (no dimension); dirty assumed false\n`);
  return 0;
}

function resolvedArgv1() {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
}

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
