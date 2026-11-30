#!/usr/bin/env node
// checkpoint.mjs — copy one auditor's reply into findings-raw.md straight from its transcript.
//
// The orchestrator used to re-type every reply into a heredoc, so each reply sat in its context twice and was paid for again as output tokens
// (2026-10-24 backlog-manager deep run, ~/.claude/session-analytics-log.md). The reply is already on disk in the subagent's own transcript, so this
// reads it from there and appends it verbatim — the orchestrator only emits the agent id.
//
// The reply is the subagent's last `SubagentHandback` tool call's `message`; a harness without that tool ends on a plain assistant text turn, so the
// last such text is the fallback. Exits non-zero, writing nothing, when no transcript or no reply is found — the caller then re-types it by hand.
//
// CLI: node checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]]
//   --spans also writes <dir>/<agentId>.json = { agentId, dim, files: { <rel>: { spans, okReads, errored } } } — the auditor's read spans (spec D3).
//   No transcript or no reply → exit 1 and no spans file: an auditor whose reply is re-typed by hand records no coverage.
// Library: import { findTranscript, extractReply } from "./checkpoint.mjs"

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { countLines } from "./census.mjs";
import { readSpans } from "./reads.mjs";

/** Path of `agent-<agentId>.jsonl` under any `<projects>/<project>/<session>/subagents/`, or null. */
export function findTranscript(agentId, projectsDir = path.join(os.homedir(), ".claude", "projects")) {
  const name = `agent-${agentId}.jsonl`;
  for (const project of safeReaddir(projectsDir)) {
    for (const session of safeReaddir(path.join(projectsDir, project))) {
      const p = path.join(projectsDir, project, session, "subagents", name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

/** The reply text in a subagent transcript's JSONL source, or null. */
export function extractReply(jsonl) {
  let handback = null;
  let lastText = null;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== "assistant") continue;
    // A usage-limit notice ("You've hit your session limit · resets …") is an assistant text record flagged isApiErrorMessage. It is not a reply,
    // and text before it is unfinished work, so the agent has no reply unless a real one follows.
    if (rec.isApiErrorMessage) { lastText = null; continue; }
    const content = Array.isArray(rec.message?.content) ? rec.message.content : [];
    const texts = [];
    for (const c of content) {
      if (c.type === "tool_use" && c.name === "SubagentHandback" && typeof c.input?.message === "string") handback = c.input.message;
      else if (c.type === "text" && c.text.trim()) texts.push(c.text);
    }
    if (texts.length) lastText = texts.join("\n");
  }
  return handback ?? lastText;
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// import.meta.url is the realpath, argv[1] is whatever was typed — through the ~/.claude/skills symlink the two differ, and an unresolved compare made
// the CLI a silent no-op that exited 0 (2026-10-31 backlog-manager audit). Same guard as census.mjs.
function resolvedArgv1() {
  try { return fs.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); }
}

/** `{ positional: string[], flags: { [name]: string } }`; every `--flag` takes one value. Null on a flag with no value. */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      if (i + 1 >= argv.length) return null;
      flags[argv[i].slice(2)] = argv[++i];
    } else positional.push(argv[i]);
  }
  return { positional, flags };
}

/** Writes `<dir>/<agentId>.json` with the agent's read spans for `dim`; line counts come from the working tree of `repo`. */
function writeSpans(jsonl, { agentId, dir, dim, repo }) {
  const lineCount = (rel) => {
    try {
      return countLines(fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8"));
    } catch {
      return 0;
    }
  };
  const files = {};
  for (const [rel, e] of [...readSpans(jsonl, { repoRoot: repo, lineCount })].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) files[rel] = e;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${agentId}.json`), JSON.stringify({ agentId, dim, files }, null, 2) + "\n");
}

const USAGE = 'usage: checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]]';
const KNOWN_FLAGS = new Set(["header", "spans", "dim", "repo"]);

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const [agentId, out] = args?.positional ?? [];
  const flags = args?.flags ?? {};
  if (!args || !agentId || !out || args.positional.length > 2 || Object.keys(flags).some((f) => !KNOWN_FLAGS.has(f)) || (flags.spans && !flags.dim)) {
    console.error(USAGE);
    process.exit(2);
  }
  const transcript = findTranscript(agentId);
  if (!transcript) { console.error(`no transcript for agent ${agentId}`); process.exit(1); }
  const jsonl = fs.readFileSync(transcript, "utf8");
  const reply = extractReply(jsonl);
  if (reply == null) { console.error(`no reply in ${transcript}`); process.exit(1); }
  const header = flags.header;
  const block = (header ? `### ${header}\n` : "") + reply.replace(/\s+$/, "") + "\n";
  fs.appendFileSync(out, block);
  console.log(`appended ${reply.split("\n").length} lines from ${agentId}`);
  if (flags.spans) {
    writeSpans(jsonl, { agentId, dir: flags.spans, dim: flags.dim, repo: path.resolve(flags.repo ?? ".") });
    console.log(`spans: ${path.join(flags.spans, `${agentId}.json`)}`);
  }
}
