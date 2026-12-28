#!/usr/bin/env node
// collect.mjs — save the replies of a whole wave of auditors or skeptics with one command.
//
// Every `/audit` session used to write a wrapper of its own around checkpoint.mjs, the agents.json edit, attempt.mjs and the trace beat, or ran them once per
// agent, and each call replays the session's whole context (#427). Per agent this writes, in this order: the block in findings-raw.md or the verdict line in
// findings-verified.md, the spans file, the attempt, the id in agents.json. What stands already is kept and only what is missing beside it is written, so a
// second run repairs one that died between two writes and otherwise changes nothing.
//
// CLI: node collect.mjs --state <dir> --repo <root> [--trace <launch id>] auditor <agentId>[=<key>] …
//      node collect.mjs --state <dir> --repo <root> [--trace <launch id>] skeptic <agentId>=<file>:<line> | <agentId>=<prior id> …
//   An auditor's key is the one its own prompt names, `dispatch-<key>.md` or `pair-<keyA>+<keyB>.md`; `=<key>` is only for a prompt that names none or several.
//   A skeptic's prior id is one of priors-routed.json: a re-check.
//   Prints `<agentId> <key or target> <status>` per agent, `-` for a key that is not known, or not when the agent failed:
//     saved (an auditor's with its number of finding lines) | kept
//     no transcript | no reply (a usage-limit notice is none) | wrong key   nothing is written for that agent
//     bad reply   a skeptic without exactly one verdict line, or a pair without a usable half: only its attempt, not accepted, and its id are written
//     failed      a file could not be read or written, the cause is on stderr; run the command again
//   and `send alone: <key>` for each shard of a pair that still needs an auditor of its own.
//   Exit 0: all saved or kept. 1: an agent has no usable reply, a wrong key or failed. 3: the only trouble is `send alone` lines. 2: a usage error, with
//   nothing written.
// `--trace ""` is no trace; a trace that cannot be beaten only warns.

import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { AGENT_ID, attemptKeys, captureAttempt, loadAttempts, persistAttempt } from "./attempt.mjs";
import { extractReply, fileParts, pairParts, plannedPair, saveAttempt, wholePart } from "./checkpoint.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { blockHeader, plannedShard } from "./pairs.mjs";
import { main as trace } from "./trace.mjs";
import { findTranscript } from "./transcript-path.mjs";

const USAGE = "usage: collect.mjs --state <dir> --repo <root> [--trace <launch id>] auditor <agentId>[=<key>] ...\n" +
  "       collect.mjs --state <dir> --repo <root> [--trace <launch id>] skeptic <agentId>=<file>:<line> | <agentId>=<prior id> ...";
const PROMPT_FILE = /(?<![\w+-])(?:dispatch|pair)-([\w+-]+)\.md\b/g;
/** A line of an auditor's reply that is a finding, whether or not its fields can be told apart. */
export const FINDING_LINE = /^(?:Critical|Important|Minor|still-open)\s*\|/;
const VERDICT_LINE = /^(UPHELD|REFUTED) \|(.*)$/;

/** What a verdict line in findings-verified.md starts with: a finding's `<file>:<line>`, or a re-checked prior's id. */
export const verdictPrefix = (target, isPrior) => (isPrior ? `recheck | ${target} | ` : `${target} | `);

/** The verdict lines that stand in `text` under `prefix`, in order; the first one counts. @returns {{ line: string, verdict: string, reason: string }[]} */
export function verdictLines(text, prefix) {
  return text.split("\n").filter((line) => line.startsWith(prefix)).flatMap((line) => {
    const m = VERDICT_LINE.exec(line.slice(prefix.length));
    return m ? [{ line, verdict: m[1], reason: m[2].trim() }] : [];
  });
}

const readIfThere = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** Appends whole lines, also to a file whose last line was written by hand without its newline. */
function appendLines(file, text) {
  const before = readIfThere(file);
  fs.appendFileSync(file, (before && !before.endsWith("\n") ? "\n" : "") + text);
}

/** An agent's prompt: the text of its transcript's first user message. */
function promptOf(jsonl) {
  for (const line of jsonl.split("\n")) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type !== "user") continue;
    const content = rec.message?.content;
    return Array.isArray(content) ? content.map((c) => c?.text ?? "").join("\n") : String(content ?? "");
  }
  return "";
}

/** The dispatch keys an agent's prompt names a file of; each once. */
const promptKeys = (jsonl) => [...new Set([...promptOf(jsonl).matchAll(PROMPT_FILE)].map((m) => m[1]))];

/** The two lists of agent ids in agents.json, from which step 6 sums the run's cost. */
const readAgents = (state) => ({ auditors: [], skeptics: [], ...JSON.parse(readIfThere(path.join(state, "agents.json")) || "{}") });

/**
 * Whether an agent is one of this run's auditors: recorded as one, or sent to a dispatch or pair file inside the state. A file name alone proves nothing: a
 * skeptic's prompt quotes the finding, whose path or evidence can hold `pair-programming.md` or `dispatch-bugs-1of2.md`.
 */
function isAuditor(state, id, jsonl) {
  if (readAgents(state).auditors.includes(id) || loadAttempts(state).some((a) => a.agent.agent_id === id && a.agent.role === "auditor")) return true;
  const prompt = promptOf(jsonl);
  return [...prompt.matchAll(PROMPT_FILE)].some((m) => prompt.slice(0, m.index).endsWith(state + path.sep));
}

/** Adds an agent id to its list in agents.json. */
function addAgent(state, role, id) {
  const agents = readAgents(state);
  if (agents[role].includes(id)) return;
  agents[role].push(id);
  writeAtomic(path.join(state, "agents.json"), JSON.stringify(agents));
}

/** Saves one auditor's reply. @returns {{ target: string, status: string, note?: string, alone?: string[] }} */
function collectAuditor({ id, target: given, jsonl, reply }, { state, repo, scope }) {
  const named = promptKeys(jsonl);
  const key = given ?? (named.length === 1 ? named[0] : null);
  const target = key ?? "-";
  const wrong = (why) => ({ target, status: "wrong key", why });
  if (key === null) return wrong(named.length ? `its prompt names several dispatch files: ${named.join(", ")}` : "its prompt names no dispatch file");
  if (named.length && !named.includes(key)) return wrong(`its prompt names ${named.join(", ")}`);
  const pair = key.includes("+") ? plannedPair(state, key) : null;
  const shard = key.includes("+") ? null : plannedShard(scope, key);
  if (!pair && !shard) return wrong("scope.json plans no such shard");
  if (reply === null) return { target, status: "no reply" };

  const out = path.join(state, "findings-raw.md");
  const headers = new Set(readIfThere(out).split("\n").map((line) => line.trimEnd()));
  const auditors = loadAttempts(state).filter((a) => a.agent.role === "auditor");
  const accepts = (a, k) => attemptKeys(a).some((c) => c.key === k && c.accepted);
  const standing = (part) => {
    if (!headers.has(part.header)) return null;
    return auditors.some((a) => a.agent.agent_id !== id && accepts(a, part.key)) ? "done" : "block";
  };
  const parts = pair ? pairParts(reply, { agentId: id, pair }) : [wholePart(reply, { agentId: id, header: blockHeader(shard), key })];
  const { filed, alone, accepted } = fileParts(jsonl, parts, {
    agentId: id, out, dir: path.join(state, "spans"), repo, standing, append: appendLines, log: () => {},
  });
  const mine = auditors.find((a) => a.agent.agent_id === id);
  // An attempt is due for text filed now, for a shard this agent's saved attempt does not cover yet, and for a pair that came to nothing.
  if (filed.length || parts.some((p, i) => accepted[i] && !(mine && accepts(mine, p.key))) || (alone.length && !mine)) {
    saveAttempt(jsonl, { agentId: id, state, key, repo, accepted });
  }
  addAgent(state, "auditors", id);
  if (alone.length === parts.length) return { target, status: "bad reply", alone };
  if (!filed.length) return { target, status: "kept", alone };
  const count = filed.flatMap((p) => p.text.split("\n")).filter((line) => FINDING_LINE.test(line)).length;
  return { target, status: "saved", note: `${count} finding lines`, alone };
}

/** Saves one skeptic's verdict. @returns {{ target: string, status: string }} */
function collectSkeptic({ id, target, jsonl, reply }, { state, repo, priors }) {
  if (!priors.has(target) && !/^.+:\d\S*$/.test(target)) return { target, status: "wrong key", why: "neither <file>:<line> nor an id in priors-routed.json" };
  // Its attempt would replace the auditor's own, and with it that shard's evidence.
  if (isAuditor(state, id, jsonl)) return { target, status: "wrong key", why: "it is an auditor of this run" };
  if (reply === null) return { target, status: "no reply" };

  const out = path.join(state, "findings-verified.md");
  const prefix = verdictPrefix(target, priors.has(target));
  const verdicts = reply.split("\n").map((line) => VERDICT_LINE.exec(line.trimEnd())).filter(Boolean);
  const line = verdicts.length === 1 ? `${prefix}${verdicts[0][1]} | ${verdicts[0][2].trim()}` : null;
  const standing = verdictLines(readIfThere(out), prefix).map((v) => v.line);
  if (line && !standing.length) appendLines(out, `${line}\n`);

  const accepted = line !== null && (!standing.length || standing.includes(line));
  if (!loadAttempts(state).some((a) => a.agent.agent_id === id && a.agent.accepted === accepted)) {
    try {
      persistAttempt(state, captureAttempt({ state, agentId: id, role: "skeptic", attempt: 1, accepted, repo, jsonl }));
    } catch (error) {
      console.error(`attempt evidence not saved for ${id}: ${error.message}`);
    }
  }
  addAgent(state, "skeptics", id);
  return { target, status: standing.length ? "kept" : line ? "saved" : "bad reply" };
}

/** `<id>=<target>` split at its first `=`; the target is null without one. */
function parseAgent(arg) {
  const at = arg.indexOf("=");
  return at < 0 ? { id: arg, target: null } : { id: arg.slice(0, at), target: arg.slice(at + 1) };
}

const isDir = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The parsed command line, or what is wrong with it. */
function parse(argv) {
  const args = parseCli(argv, { state: { type: "string" }, repo: { type: "string" }, trace: { type: "string" } });
  if (!args) return { error: "an unknown flag, or one without its value" };
  const { state, repo, trace: launch } = args.values;
  const [mode, ...rest] = args.positionals;
  const agents = rest.map(parseAgent);
  if (!state || !repo) return { error: "--state and --repo are required" };
  if (mode !== "auditor" && mode !== "skeptic") return { error: "the mode is auditor or skeptic" };
  if (!agents.length) return { error: "no agents" };
  const bad = agents.find((a) => !AGENT_ID.test(a.id) || a.target === "" || (mode === "skeptic" && a.target === null));
  if (bad) return { error: `not an agent${mode === "skeptic" ? " with its target" : ""}: ${rest[agents.indexOf(bad)]}` };
  if (new Set(agents.map((a) => a.id)).size !== agents.length) return { error: "an agent is named twice" };
  for (const dir of [state, repo]) if (!isDir(dir)) return { error: `no such directory: ${dir}` };
  return { mode, agents, state: path.resolve(state), repo: path.resolve(repo), launch };
}

/** Runs the CLI and returns its exit code. */
function main(argv) {
  const { error, mode, agents, state, repo, launch } = parse(argv);
  if (error) return console.error(`${USAGE}\ncollect.mjs: ${error}`), 2;
  const run = { state, repo };
  try {
    if (mode === "auditor") run.scope = JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8"));
    else run.priors = new Set(JSON.parse(readIfThere(path.join(state, "priors-routed.json")) || "[]").map((p) => p.id));
  } catch (cause) {
    return console.error(`${USAGE}\ncollect.mjs: ${cause.message}`), 2;
  }
  const codes = agents.map(({ id, target }) => {
    let result;
    try {
      const transcript = findTranscript(id);
      if (!transcript) {
        result = { target: target ?? "-", status: "no transcript" };
      } else {
        const jsonl = fs.readFileSync(transcript, "utf8");
        const reply = extractReply(jsonl);
        const agent = { id, target, jsonl, reply: reply?.trim() ? reply : null };
        result = mode === "auditor" ? collectAuditor(agent, run) : collectSkeptic(agent, run);
      }
    } catch (cause) {
      result = { target: target ?? "-", status: "failed", why: cause.message };
    }
    const { status, note, why, alone = [] } = result;
    console.log([id, result.target, status, note].filter(Boolean).join(" "));
    if (why) console.error(`collect.mjs: ${id}: ${why}`);
    for (const key of alone) console.log(`send alone: ${key}`);
    return alone.length ? 3 : status === "saved" || status === "kept" ? 0 : 1;
  });
  if (launch) trace(["beat", "--launch", launch]);
  return codes.includes(1) ? 1 : Math.max(...codes);
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
