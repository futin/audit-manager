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
// CLI: node checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"]
// Library: import { findTranscript, extractReply } from "./checkpoint.mjs"

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) {
  const [agentId, out, flag, header] = process.argv.slice(2);
  if (!agentId || !out || (flag && flag !== "--header") || (flag && !header)) {
    console.error('usage: checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"]');
    process.exit(2);
  }
  const transcript = findTranscript(agentId);
  if (!transcript) { console.error(`no transcript for agent ${agentId}`); process.exit(1); }
  const reply = extractReply(fs.readFileSync(transcript, "utf8"));
  if (reply == null) { console.error(`no reply in ${transcript}`); process.exit(1); }
  const block = (header ? `### ${header}\n` : "") + reply.replace(/\s+$/, "") + "\n";
  fs.appendFileSync(out, block);
  console.log(`appended ${reply.split("\n").length} lines from ${agentId}`);
}
