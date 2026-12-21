// dispatch-facts.mjs — what dispatch.mjs actually did, kept apart from the frozen plan (audit-observability spec §3.1). A leaf with built-ins only, so
// dispatch.mjs does not load the census and scope code; plan-facts.mjs re-exports it. Bodies of dispatch files are never stored, only digest and size.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DISPATCH_FACTS_FILE = "dispatch-facts.json";
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/** Writes `file` whole or not at all, owner-only. */
export function writeWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

const idOf = (state) => {
  try {
    return fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim() || null;
  } catch {
    return null;
  }
};

/** The saved `dispatch-facts.json`, or null when there is none, it does not parse or it was written for another evidence id (never read back as this run's). */
export function loadDispatch(state) {
  try {
    const facts = JSON.parse(fs.readFileSync(path.join(state, DISPATCH_FACTS_FILE), "utf8"));
    return (facts.e ?? null) === idOf(state) ? facts : null;
  } catch {
    return null;
  }
}

/** Records what `dispatch.mjs` actually did, apart from the plan, bound to the run's evidence id: whole or not at all. */
export function saveDispatch(state, dispatchFacts) {
  writeWhole(path.join(state, DISPATCH_FACTS_FILE), `${JSON.stringify({ ...dispatchFacts, e: idOf(state) })}\n`);
}

/** The identity of a shard's planned file list: SHA-256 of its paths in order, so a reordered or edited list is a different list. */
export const listIdentity = (paths) => sha256(paths.join("\n"));
/** SHA-256 of dispatch file bytes. */
export const dispatchDigest = (bytes) => sha256(bytes);

/**
 * One dispatch file's record and issue codes. A created file stores the digest of the bytes written and its list's identity once. A kept file is rehashed
 * and checked against that record: `dispatch_edited` (bytes changed since creation), `dispatch_list_mismatch` (the frozen plan's list is not the one the
 * file was made from), `dispatch_unverifiable` (no record: a legacy or foreign file). Kept bytes are never rewritten.
 * @param {{ previous: object | null | undefined, name: string, dim: string, k: number, m: number, kept: boolean, bytes: Buffer, list: string, pathCount: number | null }} a
 * @returns {{ entry: object, issues: string[] }}
 */
export function dispatchEntry({ previous, name, dim, k, m, kept, bytes, list, pathCount }) {
  const hash = dispatchDigest(bytes);
  const now = { dispatch_hash: hash, dispatch_bytes: bytes.length };
  if (!kept) return { entry: { dim, k, m, state: "created", list_digest: list, path_count: pathCount, created_hash: hash, created_bytes: bytes.length, ...now }, issues: [] };
  const was = previous?.dispatches?.[name];
  if (!was?.created_hash) {
    return { entry: { dim, k, m, state: "reused", list_digest: null, path_count: null, created_hash: null, created_bytes: null, ...now }, issues: ["dispatch_unverifiable"] };
  }
  const issues = [];
  if (was.created_hash !== hash) issues.push("dispatch_edited");
  if (was.list_digest !== list) issues.push("dispatch_list_mismatch");
  return { entry: { ...was, state: "reused", ...now }, issues };
}

/** Per dimension: "created" | "reused" | "mixed" over its shard records, "missing" when none exists, "census_filed" for a dimension filed from the census. */
export function dispatchStates(facts) {
  const out = {};
  const byDim = {};
  for (const entry of Object.values(facts.dispatches ?? {})) (byDim[entry.dim] ??= new Set()).add(entry.state);
  for (const [dim, states] of Object.entries(byDim)) out[dim] = states.size > 1 ? "mixed" : [...states][0];
  for (const { dim } of facts.missing ?? []) out[dim] = "missing";
  for (const dim of facts.censusFiled ?? []) out[dim] = "census_filed";
  return out;
}
