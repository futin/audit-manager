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
// CLI: node checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]] [--state <dir>]
//   --spans also writes <dir>/<agentId>.json = { agentId, dim, files: { <rel>: { spans, okReads, errored } } } — the auditor's read spans (spec D3).
//   --state <dir> (needs --dim) also saves the auditor's accepted Attempt as <dir>/attempts/<agentId>.json (attempt.mjs); attempt number = earlier
//   attempts for the same dispatch key + 1, kept on a re-run. A failed capture warns on stderr and never fails the checkpoint.
//   No transcript or no reply → exit 1 and no spans file: an auditor whose reply is re-typed by hand records no coverage.
// Library: import { findTranscript, extractReply } from "./checkpoint.mjs"

import fs from "node:fs";
import path from "node:path";

import { captureAttempt, persistAttempt, loadAttempts } from "./attempt.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { countLines } from "./lines.mjs";
import { readSpans } from "./reads.mjs";
import { findTranscript } from "./transcript-path.mjs";

export { findTranscript };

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

const USAGE = 'usage: checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]] [--state <dir>]';

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), {
    header: { type: "string" }, spans: { type: "string" }, dim: { type: "string" }, repo: { type: "string" }, state: { type: "string" },
  });
  const [agentId, out] = args?.positionals ?? [];
  const flags = args?.values ?? {};
  if (!args || !agentId || !out || args.positionals.length > 2 || ((flags.spans || flags.state) && !flags.dim)) {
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
  if (flags.state) {
    try {
      const state = path.resolve(flags.state);
      const same = loadAttempts(state).filter((a) => a.dispatchKey === flags.dim && a.agent.role === "auditor");
      const mine = same.find((a) => a.agent.agent_id === agentId);
      const attempt = mine?.agent.attempt ?? same.length + 1;
      persistAttempt(state, captureAttempt({
        state, agentId, role: "auditor", dispatchKey: flags.dim, attempt, accepted: true, repo: path.resolve(flags.repo ?? "."), jsonl,
      }));
    } catch (error) {
      console.error(`attempt evidence not saved for ${agentId}: ${error.message}`);
    }
  }
}
