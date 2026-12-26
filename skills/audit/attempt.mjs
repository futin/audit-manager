#!/usr/bin/env node
// attempt.mjs — one subagent's transcript as an Attempt: the evidence rows (agent, events, event_files, spans, issues) of audit-observability spec §3.2,
// taken before the ledger parser merges anything and kept in private state beside, never inside, the ledger's `spans/`.
//
// An Attempt holds ids, kinds, outcomes and line intervals only — no command, tool output, source line, prompt or absolute path ever reaches it. File ids are
// the frozen plan's (`$STATE/plan.json`); a read of a file the plan does not know is an issue, never an invented id. A transcript that cannot be found makes an
// `unavailable` attempt with a `transcript_missing` issue: missing evidence is recorded, not guessed. `attempts/<agentId>.json` is written whole or not at
// all and replaced by a re-run, so a resume never counts an agent twice. Rows carry no `e` and no issue ordinal: the Batch assembler fills both.
//
// CLI: node attempt.mjs --state <dir> --agent <id> --role <auditor|skeptic> --attempt <n> --repo <root> [--dim <dispatchKey>] [--accepted]
//   The transcript is found through findTranscript from the agent id; a path is never taken from the command line.
// Library: import { captureAttempt, persistAttempt, loadAttempts, missingEvidence } from "./attempt.mjs"

import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { loadDispatch } from "./dispatch-facts.mjs";
import { countLines } from "./lines.mjs";
import { readPlan } from "./plan-facts.mjs";
import { readSpans, transcriptUsage } from "./reads.mjs";
import { UUID } from "./evidence-schema.mjs";
import { findTranscript } from "./transcript-path.mjs";

export const ATTEMPTS_DIR = "attempts";
export const ATTEMPT_VERSION = 1;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ROLES = ["auditor", "skeptic"];
/** The run's evidence id from `evidence-id.txt`, or null. Never created here: a mistyped `--state` must not start a new run. */
function existingEvidenceId(state) {
  try {
    const id = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
    return UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/** `{ dim, k }` of a dispatch key: `db-2of3` is dimension db, shard 2; a plain `docs` is the whole dimension (k null). */
function parseKey(key) {
  const m = /^(.+)-(\d+)of(\d+)$/.exec(key);
  return m ? { dim: m[1], k: Number(m[2]) } : { dim: key, k: null };
}

/** The first `sessionId` a transcript names, or null. */
function sessionOf(jsonl) {
  for (const line of jsonl.split("\n")) {
    const m = /"sessionId":"([^"\\]{1,100})"/.exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * The Attempt of one agent: its table rows plus `dispatchKey`. Throws on an agent id that is not a plain token, an unknown role or a bad attempt number.
 * @param {{ state: string, agentId: string, role: string, dispatchKey?: string | null, attempt: number, accepted: boolean, repo: string,
 *   jsonl: string | null }} a
 */
export function captureAttempt({ state, agentId, role, dispatchKey = null, attempt, accepted, repo, jsonl }) {
  if (typeof agentId !== "string" || !AGENT_ID.test(agentId)) throw new Error("attempt: invalid agent id");
  if (!ROLES.includes(role)) throw new Error(`attempt: role must be ${ROLES.join(" or ")}`);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error("attempt: attempt must be a positive integer");
  const e = existingEvidenceId(state);
  if (e === null) throw new Error("attempt: the state has no evidence id (wrong --state?)");
  const plan = readPlan(state);
  const ids = new Map((plan?.facts?.files ?? []).map((f) => [f.path, f.file_id]));
  const { dim, k } = dispatchKey ? parseKey(dispatchKey) : { dim: null, k: null };
  const issues = new Map();
  const note = (code, rel = null, count = 1) => {
    const file_id = rel === null ? null : ids.get(rel) ?? null;
    const key = `${code}\0${file_id}`;
    const row = issues.get(key) ?? { code, dim, k, file_id, agent_id: agentId, count: 0 };
    row.count += count;
    issues.set(key, row);
  };
  const agent = {
    agent_id: agentId, role, dim, k, attempt, accepted: accepted === true, status: "unavailable", session_id: null, input_tokens: null, cache_read: null,
    cache_creation: null, output_tokens: null, peak_context: null, messages: null,
  };
  const out = { version: ATTEMPT_VERSION, e, dispatchKey: dispatchKey ?? null, agent, events: [], event_files: [], spans: [], issues: [] };
  if (jsonl === null || jsonl === undefined) {
    note("transcript_missing");
    out.issues = [...issues.values()];
    return out;
  }
  if (!plan) note("plan_missing");

  const lineCount = (rel) => {
    try {
      return countLines(fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8"));
    } catch {
      return 0;
    }
  };
  const onEvent = (ev) => {
    const ordinal = out.events.length + 1;
    out.events.push({
      agent_id: agentId, tool_id: ev.toolId, ordinal, tool_kind: ev.toolKind, outcome: ev.outcome,
      timestamp: ISO_TIME.test(ev.timestamp ?? "") ? ev.timestamp : null,
    });
    for (const f of ev.files) {
      const id = ids.get(f.rel);
      if (id === undefined) {
        if (f.kind !== "search") note("file_not_in_plan", null);
        continue;
      }
      out.event_files.push({ agent_id: agentId, tool_id: ev.toolId, file_id: id, kind: f.kind });
    }
    let fragment = 0;
    for (const f of ev.fragments) {
      const id = ids.get(f.rel);
      if (id === undefined) continue;
      out.spans.push({ agent_id: agentId, tool_id: ev.toolId, fragment: ++fragment, file_id: id, lo: f.lo, hi: f.hi, confidence: f.confidence });
    }
  };
  readSpans(jsonl, { repoRoot: repo, lineCount, onEvent, onIssue: ({ code, rel }) => note(code, rel) });

  const usage = transcriptUsage(jsonl);
  Object.assign(agent, {
    status: "captured", session_id: sessionOf(jsonl), input_tokens: usage.input, cache_read: usage.cacheRead, cache_creation: usage.cacheCreation,
    output_tokens: usage.output, peak_context: usage.peakContext, messages: usage.messages,
  });
  out.issues = [...issues.values()];
  return out;
}

/** Writes `<state>/attempts/<agentId>.json` whole or not at all; a second write for the same agent replaces the first. */
export function persistAttempt(state, attempt) {
  const id = attempt?.agent?.agent_id;
  if (typeof id !== "string" || !AGENT_ID.test(id)) throw new Error("attempt: invalid agent id");
  writeAtomic(path.join(state, ATTEMPTS_DIR, `${id}.json`), `${JSON.stringify(attempt)}\n`, { mode: 0o600, dirMode: 0o700 });
}

/** Every saved attempt of this run, by agent id; a file that does not parse or is of another evidence id is skipped (never read back as this run's). */
export function loadAttempts(state) {
  const dir = path.join(state, ATTEMPTS_DIR);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const e = existingEvidenceId(state);
  if (e === null) return [];
  const out = [];
  for (const name of names) {
    try {
      const a = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (a?.version === ATTEMPT_VERSION && a.e === e && name === `${a.agent?.agent_id}.json`) out.push(a);
    } catch {
      // not an attempt
    }
  }
  return out;
}

/**
 * The gaps between what was dispatched and what has evidence: per dispatched shard (or whole dimension) with no accepted auditor attempt, `evidence_missing`
 * when no attempt exists for it at all, `evidence_unavailable` when its accepted attempt has no transcript. A skeptic or an unaccepted attempt never fills a
 * shard, and an incidental read never does either. No dispatch facts is itself one gap, `dispatch_facts_missing`.
 * @returns {{ code: string, dim: string | null, k: number | null }[]}
 */
export function missingEvidence(state) {
  const facts = loadDispatch(state);
  if (!facts) return [{ code: "dispatch_facts_missing", dim: null, k: null }];
  const accepted = new Map();
  for (const a of loadAttempts(state)) {
    if (a.agent.role === "auditor" && a.agent.accepted && a.dispatchKey) accepted.set(a.dispatchKey, a);
  }
  const gaps = [];
  for (const [name, d] of Object.entries(facts.dispatches ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    const key = name.replace(/^dispatch-/, "").replace(/\.md$/, "");
    const found = accepted.get(key);
    const numbered = /-\d+of\d+$/.test(key);
    if (!found) gaps.push({ code: "evidence_missing", dim: d.dim, k: numbered ? d.k : null });
    else if (found.agent.status !== "captured") gaps.push({ code: "evidence_unavailable", dim: d.dim, k: numbered ? d.k : null });
  }
  return gaps;
}

const USAGE = "usage: attempt.mjs --state <dir> --agent <id> --role <auditor|skeptic> --attempt <n> --repo <root> [--dim <dispatchKey>] [--accepted]";

if (isMain(import.meta.url)) {
  const args = parseCli(process.argv.slice(2), {
    state: { type: "string" }, agent: { type: "string" }, role: { type: "string" }, attempt: { type: "string" }, dim: { type: "string" },
    accepted: { type: "boolean" }, repo: { type: "string" },
  });
  const v = args?.values ?? {};
  const n = /^[1-9]\d{0,8}$/.test(v.attempt ?? "") ? Number(v.attempt) : null;
  if (!args || args.positionals.length || !v.state || !v.agent || !v.repo || !AGENT_ID.test(v.agent) || !ROLES.includes(v.role) || n === null) {
    console.error(USAGE);
    process.exit(2);
  }
  const transcript = findTranscript(v.agent);
  const attempt = captureAttempt({
    state: path.resolve(v.state), agentId: v.agent, role: v.role, dispatchKey: v.dim ?? null, attempt: n, accepted: v.accepted === true,
    repo: path.resolve(v.repo), jsonl: transcript ? fs.readFileSync(transcript, "utf8") : null,
  });
  persistAttempt(path.resolve(v.state), attempt);
  console.log(`attempt ${v.agent}: ${attempt.agent.status}, ${attempt.events.length} events, ${attempt.issues.length} issue kinds`);
}
