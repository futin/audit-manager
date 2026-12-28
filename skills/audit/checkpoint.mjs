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
// Library: import { findTranscript, extractReply, checkpoint } from "./checkpoint.mjs"; collect.mjs, which saves a whole wave, takes the parts it is made of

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
function writeSpans(jsonl, { agentId, dir, dim, repo, name, skip }, log) {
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
  log(`spans: ${path.join(dir, name)}`);
}

/** Saves the auditor's Attempt for `key`, a dispatch key or a pair of them. A failure is a line on stderr: the checkpoint itself has already succeeded. */
export function saveAttempt(jsonl, { agentId, state, key, repo, accepted }) {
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

/** The pair `<keyA>+<keyB>` names in the state's scope.json, or null when it names none. */
export function plannedPair(state, dim) {
  try {
    const [a, b] = splitKey(dim);
    return pairOf(JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8")), a, b);
  } catch {
    return null;
  }
}

/**
 * One shard's share of a reply: its dispatch `key`, the `header` line of its block (null for none), the block's `text` (null when the reply holds no usable
 * one), the `name` of its spans file and the paths to leave out of it (`skip`), and `note`, what to log once the block is appended.
 * @typedef {{ key: string | undefined, header: string | null, text: string | null, name: string, skip: Set<string>, note: string }} ReplyPart
 */

/** The one part of an unpaired auditor's reply. @returns {ReplyPart} */
export function wholePart(reply, { agentId, header, key }) {
  return {
    key, header, text: reply.replace(/\s+$/, ""), name: `${agentId}.json`, skip: new Set(), note: `appended ${reply.split("\n").length} lines from ${agentId}`,
  };
}

/** The two parts of a paired auditor's reply. Text under neither header goes to stderr. @returns {ReplyPart[]} */
export function pairParts(reply, { agentId, pair }) {
  const halves = [["a", pair.a], ["b", pair.b]];
  const { blocks, rest } = splitReply(reply, halves.map(([, half]) => blockHeader(half)));
  if (rest) console.error(`under neither header, filed nowhere:\n${rest}`);
  return halves.map(([side, half], i) => ({
    key: half.key, header: blockHeader(half), text: blocks[i], name: `${agentId}.${half.key}.json`, skip: ownPaths(pair, side),
    note: `appended ${blocks[i]?.split("\n").length} lines from ${agentId} for ${half.key}`,
  }));
}

/**
 * Files the parts of one reply: their blocks in one append to `out`, then a spans file each when `dir` is given. The attempt is the caller's, from `accepted`.
 * `standing(part)` says what is there already: null for nothing, "block" for a block that may lack this agent's spans file, "done" for one another agent
 * has all the evidence for. The checkpoint CLI never looks, so a second run of it appends a second block; collect.mjs does.
 * @param {string} jsonl
 * @param {ReplyPart[]} parts
 * @param {{ agentId: string, out: string, dir?: string, repo: string, standing?: (part: ReplyPart) => "block" | "done" | null,
 *   append?: (file: string, text: string) => void, log?: (line: string) => void }} options
 * @returns {{ filed: ReplyPart[], alone: string[], accepted: boolean[] }} the parts appended now, the keys that still need an auditor of their own, and per
 *   part whether this agent's reply is the one that counts
 */
export function fileParts(jsonl, parts, { agentId, out, dir, repo, standing = () => null, append = fs.appendFileSync, log = console.log }) {
  const there = parts.map(standing);
  const filed = parts.filter((p, i) => !there[i] && p.text !== null);
  if (filed.length) append(out, filed.map((p) => `${p.header ? `${p.header}\n` : ""}${p.text}\n`).join(""));
  parts.forEach((p, i) => {
    if (there[i] === "done" || (there[i] && p.text === null)) return;
    if (p.text === null) return dir && fs.rmSync(path.join(dir, p.name), { force: true });
    if (!there[i]) log(p.note);
    if (dir && !(there[i] && fs.existsSync(path.join(dir, p.name)))) writeSpans(jsonl, { agentId, dir, dim: p.key, repo, name: p.name, skip: p.skip }, log);
  });
  return {
    filed,
    alone: parts.filter((p, i) => !there[i] && p.text === null).map((p) => p.key),
    accepted: parts.map((p, i) => p.text !== null && there[i] !== "done"),
  };
}

/**
 * The checkpoint of one auditor, read from its transcript. Prints what it wrote.
 * @param {{ agentId: string, out: string, header?: string, spans?: string, dim?: string, repo?: string, state?: string }} a the CLI's arguments
 * @returns {{ code: number, error?: string }} the exit code, and the line for stderr when nothing was written
 */
export function checkpoint({ agentId, out, header, spans: dir, dim, repo: root = ".", state: stateDir }) {
  const state = stateDir && path.resolve(stateDir);
  const paired = dim?.includes("+") ?? false;
  if (((dir || state) && !dim) || (paired && (!dir || !state || header !== undefined))) return { code: 2, error: USAGE };
  const pair = paired ? plannedPair(state, dim) : null;
  if (paired && !pair) return { code: 2, error: `--dim ${dim}: not two shards of ${path.join(stateDir, "scope.json")}` };
  const transcript = findTranscript(agentId);
  if (!transcript) return { code: 1, error: `no transcript for agent ${agentId}` };
  const jsonl = fs.readFileSync(transcript, "utf8");
  const reply = extractReply(jsonl);
  if (reply == null) return { code: 1, error: `no reply in ${transcript}` };
  const repo = path.resolve(root);
  const parts = pair ? pairParts(reply, { agentId, pair }) : [wholePart(reply, { agentId, header: header ? `### ${header}` : null, key: dim })];
  const { alone, accepted } = fileParts(jsonl, parts, { agentId, out, dir, repo });
  if (state) saveAttempt(jsonl, { agentId, state, key: pair?.key ?? dim, repo, accepted });
  for (const key of alone) console.log(`send alone: ${key}`);
  return { code: alone.length ? 3 : 0 };
}

const USAGE = 'usage: checkpoint.mjs <agentId> <findings-raw.md> [--header "<dimension>"] [--spans <dir> --dim <dim> [--repo <root>]] [--state <dir>]\n' +
  "       checkpoint.mjs <agentId> <findings-raw.md> --dim <keyA>+<keyB> --spans <dir> --state <dir> [--repo <root>]";

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), {
    header: { type: "string" }, spans: { type: "string" }, dim: { type: "string" }, repo: { type: "string" }, state: { type: "string" },
  });
  const [agentId, out] = args?.positionals ?? [];
  const { code, error } = !args || !agentId || !out || args.positionals.length > 2 ? { code: 2, error: USAGE } : checkpoint({ agentId, out, ...args.values });
  if (error) console.error(error);
  process.exitCode = code;
}
