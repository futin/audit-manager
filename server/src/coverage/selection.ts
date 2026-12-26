import type { CoverageFilters } from '../../../shared/coverage';
import {
  type AgentReads, type AgentRow, type AgentSlot, type EvidenceRows, type FileRow, groupBy, isConfirmed, namedSlots, readCounts, readsOf,
  type RunFacts, slotIn, slotsOf, type SpanRow, versionKey,
} from './signals';

/**
 * Which file versions and reads a selection of spec §5 covers, every filter applied before anything is aggregated, and the interval sweep that counts
 * them.
 */

export type Ingested = Extract<RunFacts, { state: 'ingested' }>;
/** One included fragment with the grouping keys of the four repeat parts. */
type Fragment = { lo: number; hi: number; agent: string; group: string; run: string; call: string; confidence: 'observed' | 'inferred' };
/** The reads of one file (a version, or a run-local file whose version is unconfirmed). */
export type Reads = { path: string; lines: number; fragments: Fragment[]; calls: Set<string>; runs: Set<string> };

export const newReads = (file: FileRow): Reads => ({ path: file.path, lines: file.lines ?? 0, fragments: [], calls: new Set(), runs: new Set() });
function entry(map: Map<string, Reads>, key: string, file: FileRow): Reads {
  let found = map.get(key);
  if (!found) map.set(key, (found = newReads(file)));
  return found;
}

/**
 * T, U, the lines seen more than once, and the unique lengths per agent (A), per dimension and role (D) and per run (B), in one pass over the fragments
 * in line order: each group only needs to remember how far it is already covered.
 */
export function measure(fragments: Fragment[]) {
  const sorted = [...fragments].sort((a, b) => a.lo - b.lo);
  const covered = new Map<string, number>();
  const add = (key: string, lo: number, hi: number) => {
    const to = covered.get(key) ?? 0;
    if (hi <= to) return 0;
    covered.set(key, hi);
    return hi - Math.max(lo - 1, to);
  };
  let [T, A, D, B, U, twice] = [0, 0, 0, 0, 0, 0];
  for (const f of sorted) {
    T += f.hi - f.lo + 1;
    // What this fragment shares with anything before it is now seen twice.
    const reach = Math.min(f.hi, covered.get('') ?? 0);
    if (reach >= f.lo) twice += add('twice', f.lo, reach);
    U += add('', f.lo, f.hi);
    A += add(`a ${f.agent}`, f.lo, f.hi);
    D += add(`d ${f.group}`, f.lo, f.hi);
    B += add(`b ${f.run}`, f.lo, f.hi);
  }
  return { T, A, D, B, U, twice };
}

/** One agent's successful reads by file: the included fragments, and each file touched, an empty one by the read itself. */
export function touchedBy({ spans, empty }: AgentReads, confidence: CoverageFilters['confidence']) {
  const spansByFile = new Map<number, SpanRow[]>();
  let inferred = 0;
  for (const s of spans) {
    if (s.confidence !== 'observed' && confidence !== 'both') {
      inferred += 1;
      continue;
    }
    const list = spansByFile.get(s.file_id);
    if (list) list.push(s);
    else spansByFile.set(s.file_id, [s]);
  }
  return { spansByFile, touched: new Set([...spansByFile.keys(), ...empty.keys()]), inferred };
}

/** Adds what one agent of one run read of a file to that file's reads. `agent` is unique across runs; `group` is `groupOf` it in its run. */
export function addReads(into: Reads, agent: string, group: string, run: string, file: FileRow, spans: SpanRow[], empty: string[]): void {
  for (const s of spans) {
    const hi = Math.min(s.hi, file.lines ?? s.hi);
    if (s.lo > hi) continue;
    const call = `${agent} ${s.tool_id}`;
    into.calls.add(call);
    into.runs.add(run);
    into.fragments.push({ lo: s.lo, hi, agent, group, run, call, confidence: s.confidence === 'observed' ? 'observed' : 'inferred' });
  }
  for (const toolId of empty) {
    into.calls.add(`${agent} ${toolId}`);
    into.runs.add(run);
  }
}

/** Who an agent repeats across dimensions with: its dimension and role in its run. A pair is a reader of its own, so its one read repeats nobody's. */
export const groupOf = (runId: string, a: AgentRow) => `${runId} ${namedSlots(a).map((s) => s.dim).join('+')} ${a.role}`;

/** Whether the role and attempt filters keep what an agent did for one of its shards. */
const keeps = (a: AgentRow, s: AgentSlot, f: CoverageFilters) => (a.role === 'skeptic' ? !!f.verification : s.accepted === true || !!f.attempts);

/** The shards of an agent the agent, dimension and shard filters select, whatever became of them. */
const selectedSlots = (a: AgentRow, f: CoverageFilters): AgentSlot[] =>
  inSelection(a, f) ? slotsOf(a).filter((s) => f.agent !== undefined || f.dim === undefined || s.dim === f.dim) : [];

/** The shards of an agent every filter keeps. Only a pair can have one kept and one not: by the dimension filter, or one half that was not accepted. */
export const eligibleSlots = (a: AgentRow, f: CoverageFilters): AgentSlot[] => selectedSlots(a, f).filter((s) => keeps(a, s, f));

/** Whether the role or attempt filter alone leaves out a shard of this agent: all it did, or one half of a pair, whose other half still counts. */
const isLeftOut = (a: AgentRow, f: CoverageFilters): boolean => selectedSlots(a, f).some((s) => !keeps(a, s, f));

/** The role, attempt, dimension and shard filters. */
export const eligible = (a: AgentRow, f: CoverageFilters): boolean => eligibleSlots(a, f).length > 0;

/** What the filters leave of an agent's reads: a pair's file that only a left-out shard was assigned is not part of the selection. */
export function eligibleReads(rows: EvidenceRows): (a: AgentRow, f: CoverageFilters, reads: AgentReads) => AgentReads {
  const counts = readCounts(rows);
  return (a, f, reads) => {
    const kept = eligibleSlots(a, f);
    if (kept.length === slotsOf(a).length) return reads;
    const wanted = (fileId: number) => kept.some((s) => counts(a, s, fileId));
    return {
      spans: reads.spans.filter((s) => wanted(s.file_id)), files: new Set([...reads.files].filter(wanted)),
      empty: new Map([...reads.empty].filter(([fileId]) => wanted(fileId))),
    };
  };
}

/** The dimension, shard and agent selectors alone: what "all attempts" still respects. An unassigned skeptic belongs to no shard. */
export function inSelection(a: AgentRow, f: CoverageFilters): boolean {
  if (f.agent !== undefined) return a.agent_id === f.agent;
  return slotIn(a, f.dim, f.shard) !== undefined;
}

/**
 * The files a run has in scope. With `dim`, the ones that dimension decided on. Without it, the scoped files some dimension decided on: a dimension an
 * auditor reads for decides on each of its files, skipped and deferred included, while a script dimension (`dependencies`) measures files and decides on
 * none, because nobody is ever to read them. A run with no dimension rows has no plan to tell them apart, so all its scoped files count.
 */
export function scopeOf(rows: EvidenceRows, dim: string | undefined): FileRow[] {
  const decided = new Set(rows.decisions.filter((d) => d.phase === 'actual' && (dim === undefined || d.dim === dim)).map((d) => d.file_id));
  if (dim !== undefined) return rows.files.filter((f) => decided.has(f.file_id));
  return rows.files.filter((f) => f.inventory_state === 'scoped' && (rows.dimensions.length === 0 || decided.has(f.file_id)));
}

/** Every filter applied before anything is aggregated: the versions in the denominator and the reads of each, with what was set aside and why. */
export function select(runs: Ingested[], anchor: Ingested | null, filters: CoverageFilters) {
  const anchorMode = (filters.versions ?? 'anchor') === 'anchor';
  const scope = new Map<string, Reads>();
  /** Paths with an unconfirmed version, run-locally. */
  const excluded = new Set<string>();
  /** Every version each path has in scope, whatever the version mode. */
  const versionsOf = new Map<string, Set<string>>();
  for (const run of runs) {
    for (const file of scopeOf(run.evidence, filters.dim)) {
      if (!isConfirmed(file)) {
        excluded.add(file.path);
        continue;
      }
      const key = versionKey(file);
      let seen = versionsOf.get(file.path);
      if (!seen) versionsOf.set(file.path, (seen = new Set()));
      seen.add(key);
      if (!anchorMode || run === anchor) entry(scope, key, file);
    }
  }
  const anchorPaths = new Set([...scope.values()].map((r) => r.path));

  const outside = new Map<string, Reads>();
  const older = new Map<string, Reads>();
  const uncertain = new Map<string, Reads>();
  const agents = new Set<string>();
  const runIds = new Set<string>();
  let [failedCalls, unsupportedCalls, inferred] = [0, 0, 0];
  const left = { retries: 0, skeptics: 0 };
  for (const run of runs) {
    const rows = run.evidence;
    const e = rows.run.e;
    const files = new Map(rows.files.map((f) => [f.file_id, f]));
    const reads = readsOf(rows);
    const within = eligibleReads(rows);
    const events = groupBy(rows.events, (ev) => ev.agent_id);
    const inRunScope = new Set(scopeOf(rows, filters.dim).map((f) => f.file_id));
    for (const agent of rows.agents) {
      if (isLeftOut(agent, filters)) {
        if (agent.role === 'skeptic') left.skeptics += 1;
        else left.retries += 1;
      }
      if (!eligible(agent, filters)) continue;
      const id = `${e} ${agent.agent_id}`;
      for (const ev of events.get(agent.agent_id) ?? []) {
        if (ev.outcome === 'failed') failedCalls += 1;
        if (ev.outcome === 'unsupported') unsupportedCalls += 1;
      }
      const target = (file: FileRow): Reads => {
        // Scope before version: the skill never measures an out-of-scope file, so its missing hash says nothing. "Uncertain" is for scoped files.
        if (!isConfirmed(file)) return entry(inRunScope.has(file.file_id) ? uncertain : outside, `${e} ${file.file_id}`, file);
        const key = versionKey(file);
        const inScope = scope.get(key);
        if (inScope) return inScope;
        return entry(anchorMode && anchorPaths.has(file.path) ? older : outside, key, file);
      };
      const own = within(agent, filters, reads.get(agent.agent_id)!);
      const { spansByFile, touched, inferred: skipped } = touchedBy(own, filters.confidence);
      inferred += skipped;
      for (const fileId of touched) {
        const file = files.get(fileId)!;
        addReads(target(file), id, groupOf(run.runId, agent), run.runId, file, spansByFile.get(fileId) ?? [], own.empty.get(fileId) ?? []);
        if (isConfirmed(file) && scope.has(versionKey(file))) {
          agents.add(id);
          runIds.add(run.runId);
        }
      }
    }
  }
  return {
    scope, excluded, versionsOf, outside, older, uncertain, agents: agents.size, runs: runIds.size, failedCalls, unsupportedCalls,
    left: { retryAgents: left.retries, skepticAgents: left.skeptics, inferredFragments: inferred },
  };
}
