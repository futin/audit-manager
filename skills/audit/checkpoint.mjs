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
//
// CLI, an auditor that read two shards: node checkpoint.mjs <agentId> <findings-raw.md> --dim <keyA>+<keyB> --spans <dir> --state <dir> [--repo <root>]
//   The reply is taken apart by its two header lines (`### <dim>` or `### <dim> · shard <k>/<m>`, from <state>/scope.json). A half whose header stands there
//   exactly once with text below it is appended and gets <dir>/<agentId>.<key>.json: its read spans without the files only the partner's list holds. Text
//   under no half's header goes to stderr and into no block, because which dimension it belongs to would be a guess. One attempt is saved for both halves.
//   Exit 0 when both halves were usable. Exit 3 when not, with a `send alone: <key>` line per shard that still needs an auditor of its own.
// Library: import { findTranscript, extractReply } from "./checkpoint.mjs"

import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { attemptNumber, captureAttempt, persistAttempt } from "./attempt.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { countLines } from "./lines.mjs";
import { blockHeader, ownPaths, pairOf, splitKey } from "./pairs.mjs";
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

/**
 * A paired reply taken apart: the text under each of `headers`, or null for a header that is not there exactly once or has nothing under it, and `rest`, the
 * text under none of them. Any other `### ` line ends a block too, so findings under a mistyped header never land in the block above it.
 */
export function splitReply(reply, headers) {
  const parts = [{ header: null, lines: [] }];
  for (const line of reply.split("\n")) {
    if (line.startsWith("### ")) parts.push({ header: line.trimEnd(), lines: [] });
    else parts.at(-1).lines.push(line);
  }
  const textOf = (part) => part.lines.join("\n").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const blocks = headers.map((header) => {
    const found = parts.filter((p) => p.header === header);
    return found.length === 1 && textOf(found[0]) ? textOf(found[0]) : null;
  });
  const used = (p) => blocks.some((b, i) => b !== null && headers[i] === p.header);
  const rest = parts.filter((p) => !used(p)).map((p) => [p.header, textOf(p)].filter(Boolean).join("\n")).filter(Boolean).join("\n");
  return { blocks, rest };
}

/** Writes `<dir>/<name>` with the agent's read spans for `dim`, without the paths in `skip`; line counts come from the working tree of `repo`. */
function writeSpans(jsonl, { agentId, dir, dim, repo, name = `${agentId}.json`, skip = new Set() }) {
  const lineCount = (rel) => {
    try {
      return countLines(fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8"));
    } catch {
      return 0;
    }
  };
  const files = {};
  for (const [rel, e] of [...readSpans(jsonl, { repoRoot: repo, lineCount })].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) if (!skip.has(rel)) files[rel] = e;
  writeAtomic(path.join(dir, name), JSON.stringify({ agentId, dim, files }, null, 2) + "\n");
  console.log(`spans: ${path.join(dir, name)}`);
}

/** Saves the auditor's Attempt for `key`, a dispatch key or a pair of them. A failure is a line on stderr: the checkpoint itself has already succeeded. */
function saveAttempt(jsonl, { agentId, state, key, repo, accepted }) {
  try {
    const [dispatchKey, pairKey = null] = splitKey(key);
    persistAttempt(state, captureAttempt({
      state, agentId, role: "auditor", dispatchKey, attempt: attemptNumber(state, key, agentId), accepted: accepted[0], repo, jsonl, pairKey,
      pairAccepted: accepted[1] ?? false,
    }));
  } catch (error) {
    console.error(`attempt evidence not saved for ${agentId}: ${error.message}`);
  }
}

/** The pair `--dim <keyA>+<keyB>` names in the state's scope.json, or null when it names none. */
function plannedPair(state, dim) {
  try {
    const [a, b] = splitKey(dim);
    return pairOf(JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8")), a, b);
  } catch {
    return null;
  }
}

/** The checkpoint of an auditor that read two shards; returns the exit code. */
function checkpointPair(jsonl, reply, { agentId, out, pair, dir, state, repo }) {
  const halves = [["a", pair.a], ["b", pair.b]];
  const { blocks, rest } = splitReply(reply, halves.map(([, half]) => blockHeader(half)));
  if (rest) console.error(`under neither header, filed nowhere:\n${rest}`);
  const text = halves.map(([, half], i) => (blocks[i] === null ? "" : `${blockHeader(half)}\n${blocks[i]}\n`)).join("");
  if (text) fs.appendFileSync(out, text);
  halves.forEach(([side, { key }], i) => {
    const name = `${agentId}.${key}.json`;
    if (blocks[i] === null) return fs.rmSync(path.join(dir, name), { force: true });
    console.log(`appended ${blocks[i].split("\n").length} lines from ${agentId} for ${key}`);
    writeSpans(jsonl, { agentId, dir, dim: key, repo, name, skip: ownPaths(pair, side) });
  });
  saveAttempt(jsonl, { agentId, state, key: pair.key, repo, accepted: blocks.map((b) => b !== null) });
  const alone = halves.filter((_, i) => blocks[i] === null).map(([, { key }]) => key);
  for (const key of alone) console.log(`send alone: ${key}`);
  return alone.length ? 3 : 0;
}

const USAGE = 'usage: checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]] [--state <dir>]\n' +
  "       checkpoint.mjs <agentId> <findings-raw.md> --dim <keyA>+<keyB> --spans <dir> --state <dir> [--repo <root>]";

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
  const paired = flags.dim?.includes("+") ?? false;
  if (paired && (!flags.spans || !flags.state || flags.header !== undefined)) {
    console.error(USAGE);
    process.exit(2);
  }
  const pair = paired ? plannedPair(path.resolve(flags.state), flags.dim) : null;
  if (paired && !pair) {
    console.error(`--dim ${flags.dim}: not two shards of ${path.join(flags.state, "scope.json")}`);
    process.exit(2);
  }
  const transcript = findTranscript(agentId);
  if (!transcript) { console.error(`no transcript for agent ${agentId}`); process.exit(1); }
  const jsonl = fs.readFileSync(transcript, "utf8");
  const reply = extractReply(jsonl);
  if (reply == null) { console.error(`no reply in ${transcript}`); process.exit(1); }
  const repo = path.resolve(flags.repo ?? ".");
  if (pair) process.exit(checkpointPair(jsonl, reply, { agentId, out, pair, dir: flags.spans, state: path.resolve(flags.state), repo }));
  const header = flags.header;
  const block = (header ? `### ${header}\n` : "") + reply.replace(/\s+$/, "") + "\n";
  fs.appendFileSync(out, block);
  console.log(`appended ${reply.split("\n").length} lines from ${agentId}`);
  if (flags.spans) writeSpans(jsonl, { agentId, dir: flags.spans, dim: flags.dim, repo });
  if (flags.state) saveAttempt(jsonl, { agentId, state: path.resolve(flags.state), key: flags.dim, repo, accepted: [true] });
}
