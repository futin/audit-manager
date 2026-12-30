import type { MissingRun, PackageState, Signal, SignalCode, TraceState } from '../../../shared/coverage';
import { SIGNAL_CODES } from '../../../shared/coverage';

/**
 * The facts the coverage aggregation reads, and the anomaly signals of audit-observability spec §5. Pure: no SQL, filesystem or skill import. The row
 * types mirror the evidence tables (skills/audit/evidence-schema.mjs `TABLES`) column for column in snake_case, without `e` outside the run row, so a
 * `SELECT` fills them as they are; token columns (bigint) must arrive as numbers and times as strings. Everything here is structured-cloneable.
 */

export type RunRow = {
  e: string; run_id: string; commit_sha: string | null; parent_session: string | null; preview_status: string | null; ledger_status: string | null;
  /** Rises when an upgrade package changes the stored run. */
  revision: number;
};
export type FileRow = {
  file_id: number; path: string; version: string | null; byte_sha256: string | null; lines: number | null; inventory_state: string | null;
  version_state: string | null;
};
export type DimensionRow = {
  phase: string; dim: string; mode?: string | null; reason?: string | null; dispatch_state?: string | null; target_lines?: number | null;
  census_only?: boolean | null;
};
export type DecisionRow = {
  phase: string; dim: string; file_id: number; initial_reason?: string | null; bucket?: string | null; cause?: string | null; grep_hit?: boolean | null;
  baseline_state?: string | null;
  budget_units?: number | null; prior_kind?: string | null; prior_run?: string | null; prior_version?: string | null; resulting_kind?: string | null;
  resulting_run?: string | null; ledger_lines?: number | null; expected_disposition?: string | null; exception_code?: string | null;
};
export type ShardRow = { phase: string; dim: string; k: number; dispatch_bytes?: number | null; status?: string | null };
export type AssignmentRow = { phase: string; dim: string; k: number; file_id: number; position: number };
export type AgentRow = {
  agent_id: string; role: string | null; dim: string | null; k: number | null; attempt: number | null; accepted: boolean | null; status: string | null;
  session_id: string | null; input_tokens: number | null; cache_read: number | null; cache_creation: number | null; output_tokens: number | null;
  /** The second shard of a paired auditor and whether its findings were accepted; null for every other agent. `dim`, `k` and `accepted` are the first. */
  pair_dim?: string | null; pair_k?: number | null; pair_accepted?: boolean | null;
};
export type EventRow = { agent_id: string; tool_id: string; ordinal: number; tool_kind: string | null; outcome: string | null; timestamp?: string | null };
export type EventFileRow = { agent_id: string; tool_id: string; file_id: number; kind: string };
export type SpanRow = { agent_id: string; tool_id: string; fragment: number; file_id: number; lo: number; hi: number; confidence: string | null };
export type IssueRow = {
  ordinal: number; code: string; phase: string | null; dim: string | null; k: number | null; file_id: number | null; agent_id: string | null;
};

export type EvidenceRows = {
  run: RunRow; files: FileRow[]; dimensions: DimensionRow[]; decisions: DecisionRow[]; shards: ShardRow[]; assignments: AssignmentRow[];
  agents: AgentRow[]; events: EventRow[]; event_files: EventFileRow[]; spans: SpanRow[]; issues: IssueRow[];
};

export type RunFacts =
  | { runId: string; state: 'ingested'; evidence: EvidenceRows; update?: PackageState | null }
  // `round`: its number in a loop selection. A round no visible report matches has no `runId`, and `file` names what loop.json gave.
  | { runId: string | null; round?: number | null; file?: string | null; state: 'missing' | 'pending' }
  | { runId: string; round?: number | null; file?: string | null; state: 'rejected'; code: string }
  // Its row is stored and its evidence was deleted, at `removedAt`, by the retention pass.
  | { runId: string; round?: number | null; file?: string | null; state: 'removed'; removedAt: string };

export type SelectedFacts = {
  /** The selected deep reports in existing report order (a loop: measured round order), oldest first; the last one is the anchor. */
  runs: RunFacts[];
  loops: { loopId: string; rounds: number }[];
  verificationCommand: string | null;
};

/** Issue codes that mean an agent's transcript was not read whole, so what it did not show cannot be told from what it did not do. */
const PARSE_FAILURES = new Set(['record_malformed', 'tool_id_missing', 'tool_id_conflict']);

/** What the API says of a selected run without evidence. */
export const missingRun = (r: Exclude<RunFacts, { state: 'ingested' }>): MissingRun => ({
  runId: r.runId, round: r.round ?? null, file: r.file ?? null, state: r.state, code: r.state === 'rejected' ? r.code : null,
  ...(r.state === 'removed' && { removedAt: r.removedAt }),
});

/** The runs with reused evidence counted once, at its first place in the order. */
export function distinctRuns(runs: RunFacts[]): RunFacts[] {
  const seen = new Set<string>();
  return runs.filter((r) => {
    const key = r.state === 'ingested' ? r.evidence.run.e : r.runId === null ? `round ${r.round}` : `run ${r.runId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A version whose bytes finalization confirmed. Any other is run-local effort: never joined across runs, counted as coverage or streaked. */
export const isConfirmed = (f: FileRow) => f.version_state === 'confirmed' && f.byte_sha256 !== null;
export const versionKey = (f: FileRow) => `${f.path}\0${f.byte_sha256}`;
export const fileKey = (e: string, fileId: number) => `${e}:${fileId}`;
/** One shard an agent was given and whether its findings for it were accepted. */
export type AgentSlot = { dim: string | null; k: number; accepted: boolean | null };
/** The shards of an agent: two for a paired auditor, first the one stored first, else one. An unsharded dispatch has no number; its shard row is 1. */
export function slotsOf(a: Pick<AgentRow, 'dim' | 'k' | 'accepted' | 'pair_dim' | 'pair_k' | 'pair_accepted'>): AgentSlot[] {
  const first = { dim: a.dim, k: a.k ?? 1, accepted: a.accepted };
  return a.pair_dim == null ? [first] : [first, { dim: a.pair_dim, k: a.pair_k ?? 1, accepted: a.pair_accepted ?? null }];
}
/** What a reader is called by: its shards in dimension order. A pair is stored with its accepted half first, so the stored order says nothing about who read. */
export const namedSlots = (a: Pick<AgentRow, 'dim' | 'k' | 'pair_dim' | 'pair_k'>) =>
  slotsOf({ ...a, accepted: null, pair_accepted: null }).sort((x, y) => byText(x.dim ?? '', y.dim ?? ''));
/** The agent's shard of one dimension, and of one number when it is given. */
export const slotIn = (a: AgentRow, dim: string | undefined, k?: number): AgentSlot | undefined =>
  slotsOf(a).find((s) => (dim === undefined || s.dim === dim) && (k === undefined || (a.role === 'skeptic' ? a.k : s.k) === k));
export const acceptedSlots = (a: AgentRow) => slotsOf(a).filter((s) => s.accepted === true);

/**
 * Whether an agent's read of a file counts for one of its shards. A paired auditor read some files for its other shard alone: those only that shard was
 * assigned. A file on neither list counts for both, as an unassigned file does for an ordinary auditor.
 */
export function readCounts(rows: EvidenceRows): (agent: AgentRow, own: AgentSlot, fileId: number) => boolean {
  const listed = new Set(rows.assignments.filter((a) => a.phase === 'actual').map((a) => `${slot(a.dim, a.k)}\0${a.file_id}`));
  const lists = (s: AgentSlot, fileId: number) => listed.has(`${slot(s.dim, s.k)}\0${fileId}`);
  return (agent, own, fileId) => {
    const other = slotsOf(agent).find((s) => s.dim !== own.dim);
    return other === undefined || lists(own, fileId) || !lists(other, fileId);
  };
}

export const slot = (dim: string | null, k: number | null) => `${dim}\0${k}`;
export const isPicked = (d: DecisionRow) => !!d.bucket && d.bucket !== 'deferred' && d.bucket !== 'skipped';

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function groupBy<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/** Sorted, merged copy of inclusive intervals. */
export function merged(ranges: { lo: number; hi: number }[]): { lo: number; hi: number }[] {
  const out: { lo: number; hi: number }[] = [];
  for (const { lo, hi } of [...ranges].sort((a, b) => a.lo - b.lo)) {
    const last = out[out.length - 1];
    if (last && lo <= last.hi + 1) last.hi = Math.max(last.hi, hi);
    else out.push({ lo, hi });
  }
  return out;
}
export const lengthOf = (ranges: { lo: number; hi: number }[]) => ranges.reduce((n, r) => n + r.hi - r.lo + 1, 0);

/** Lines both merged lists cover. */
function intersection(a: { lo: number; hi: number }[], b: { lo: number; hi: number }[]): { lo: number; hi: number }[] {
  const out: { lo: number; hi: number }[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const lo = Math.max(a[i].lo, b[j].lo);
    const hi = Math.min(a[i].hi, b[j].hi);
    if (lo <= hi) out.push({ lo, hi });
    if (a[i].hi < b[j].hi) i += 1;
    else j += 1;
  }
  return out;
}

/** The calls that returned something: a failed or unpaired call is an attempt only. */
export function isAttemptOnly(event: EventRow | undefined): boolean {
  return !event || event.outcome === 'failed' || event.outcome === 'unpaired';
}

export type AgentReads = { spans: SpanRow[]; files: Set<number>; empty: Map<number, string[]> };

/**
 * Each agent's successful reads: its fragments, and the files it touched. An empty file has no line to fragment, so a successful `read` of one is its
 * touch; `empty` keeps those calls by file.
 */
export function readsOf(rows: EvidenceRows): Map<string, AgentReads> {
  const events = new Map(rows.events.map((ev) => [`${ev.agent_id}\0${ev.tool_id}`, ev]));
  const empty = new Set(rows.files.filter((f) => f.lines === 0).map((f) => f.file_id));
  const out = new Map(rows.agents.map((a) => [a.agent_id, { spans: [] as SpanRow[], files: new Set<number>(), empty: new Map<number, string[]>() }]));
  for (const s of rows.spans) {
    if (isAttemptOnly(events.get(`${s.agent_id}\0${s.tool_id}`))) continue;
    out.get(s.agent_id)?.spans.push(s);
    out.get(s.agent_id)?.files.add(s.file_id);
  }
  for (const f of rows.event_files) {
    if (f.kind !== 'read' || !empty.has(f.file_id) || isAttemptOnly(events.get(`${f.agent_id}\0${f.tool_id}`))) continue;
    const own = out.get(f.agent_id);
    own?.files.add(f.file_id);
    own?.empty.set(f.file_id, [...(own.empty.get(f.file_id) ?? []), f.tool_id]);
  }
  return out;
}

/**
 * The dimensions of a phase that dispatch nobody (spec §4). The scheduler keeps their raw shards, picks and charges, which count for nothing: no
 * assignment, auditor charge, missed read or reassignment.
 */
export function suppressedDims(rows: EvidenceRows, phase: 'actual' | 'next' = 'actual'): Set<string> {
  return new Set(
    rows.dimensions.filter((d) => d.phase === phase && (d.census_only === true || d.dispatch_state === 'census_filed')).map((d) => d.dim),
  );
}

/** Whether one agent's trace can be trusted to show everything it read. */
export function agentTrace(rows: EvidenceRows, agent: AgentRow): TraceState {
  if (agent.status !== 'captured') return 'unavailable';
  return rows.issues.some((i) => i.agent_id === agent.agent_id && PARSE_FAILURES.has(i.code)) ? 'parse_failed' : 'complete';
}

/** The accepted auditors of one shard and whether any of them left a complete trace. */
export function shardTrace(rows: EvidenceRows, dim: string, k: number): { trace: TraceState; agents: AgentRow[] } {
  const agents = rows.agents.filter((a) => a.role === 'auditor' && slotIn(a, dim, k)?.accepted === true);
  const traces = agents.map((a) => agentTrace(rows, a));
  const trace = agents.length === 0 ? 'missing' : traces.includes('complete') ? 'complete' : traces[0];
  return { trace, agents };
}

export const MISSING_REASON: Record<Exclude<TraceState, 'complete' | 'not_dispatched'>, string> = {
  missing: 'no_accepted_attempt', unavailable: 'transcript_missing', parse_failed: 'parse_failed',
};

/** The assigned files of each shard row expected to have evidence, with the files that are charged, nonempty targets. */
export function expectedShards(rows: EvidenceRows) {
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const suppressed = suppressedDims(rows);
  const assigned = groupBy(rows.assignments.filter((a) => a.phase === 'actual'), (a) => slot(a.dim, a.k));
  const charge = new Map(rows.decisions.filter((d) => d.phase === 'actual').map((d) => [`${d.dim}\0${d.file_id}`, d.budget_units ?? 0]));
  return rows.shards
    .filter((s) => s.phase === 'actual' && !suppressed.has(s.dim))
    .map((s) => {
      const list = (assigned.get(slot(s.dim, s.k)) ?? []).map((a) => files.get(a.file_id)!);
      const targets = list.filter((f) => (f.lines ?? 0) > 0 && (charge.get(`${s.dim}\0${f.file_id}`) ?? 0) > 0);
      return { shard: s, files: list, targets, ...shardTrace(rows, s.dim, s.k) };
    });
}

/** Gap codes that are about the run as a whole. */
const RUN_GAPS = new Set(['dispatch_facts_missing', 'plan_missing']);
const UNIT_GAPS = new Set(['evidence_missing', 'evidence_unavailable']);

/**
 * Everything a run should have evidence for, one list for completeness, the `missing_evidence` signal and the shard counts. `units` are the expected
 * shard rows plus the dispatches that have none (a dimension whose census was unavailable or listed no shard is still dispatched as one file, seen only
 * in its issues and attempts). `gaps` have no shard to sit on: the whole run (dim null), or a dimension with no dispatch record.
 */
export function expectedEvidence(rows: EvidenceRows) {
  const suppressed = suppressedDims(rows);
  const units = expectedShards(rows).map(({ shard, ...rest }) => ({ dim: shard.dim, k: shard.k, ...rest }));
  const sharded = new Set(rows.shards.filter((s) => s.phase === 'actual').map((s) => s.dim));
  const seen = new Set(units.map((u) => slot(u.dim, u.k)));
  const unsharded = (dim: string | null, k: number) => {
    if (dim === null || sharded.has(dim) || suppressed.has(dim) || seen.has(slot(dim, k))) return;
    seen.add(slot(dim, k));
    units.push({ dim, k, files: [], targets: [], ...shardTrace(rows, dim, k) });
  };
  for (const i of rows.issues) if (UNIT_GAPS.has(i.code)) unsharded(i.dim, i.k ?? 1);
  for (const a of rows.agents) if (a.role === 'auditor') for (const s of acceptedSlots(a)) unsharded(s.dim, s.k);

  const gaps: { dim: string | null; code: string }[] = [...new Set(rows.issues.map((i) => i.code))]
    .filter((code) => RUN_GAPS.has(code))
    .map((code) => ({ dim: null, code }));
  for (const d of rows.dimensions) {
    if (d.phase !== 'actual' || d.dispatch_state !== 'missing' || suppressed.has(d.dim)) continue;
    // A shard of it without a trace already says so.
    if (units.some((u) => u.dim === d.dim && u.trace !== 'complete')) continue;
    gaps.push({ dim: d.dim, code: 'dispatch_missing' });
  }
  return { units, gaps };
}

type Draft = Pick<Signal, 'code' | 'reason'> & Partial<Signal>;
type Add = (draft: Draft, file?: FileRow) => void;

/** Signals judged within one run, from its accepted auditors. */
function runSignals(rows: EvidenceRows, add: Add) {
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const reads = readsOf(rows);
  const actual = rows.decisions.filter((d) => d.phase === 'actual');
  const auditors = rows.agents.filter((a) => a.role === 'auditor' && acceptedSlots(a).length > 0);
  const counts = readCounts(rows);
  const assignments = rows.assignments.filter((a) => a.phase === 'actual');
  const assignedTo = groupBy(assignments, (a) => `${a.dim}\0${a.file_id}`);
  const decisionOf = new Map(actual.map((d) => [`${d.dim}\0${d.file_id}`, d]));

  const suppressed = suppressedDims(rows);
  const { units, gaps } = expectedEvidence(rows);
  for (const { dim, code } of gaps) add({ code: 'missing_evidence', reason: code, dim });
  for (const { dim, k, trace, files: list, targets, agents } of units) {
    const at = { dim, shard: k };
    if (trace !== 'complete' && trace !== 'not_dispatched') {
      const draft: Draft = { code: 'missing_evidence', reason: MISSING_REASON[trace], ...at };
      if (list.length === 0) add(draft);
      for (const f of list) add(draft, f);
      continue;
    }
    for (const f of targets) {
      // Observed or inferred alike: the claim is that nothing at all shows this auditor reading the file.
      if (agents.some((a) => reads.get(a.agent_id)!.files.has(f.file_id))) continue;
      add({ code: 'assigned_no_read', reason: 'no_observed_read', agentId: agents[0].agent_id, ...at }, f);
    }
  }

  for (const [, list] of assignedTo) {
    const shards = new Set(list.map((a) => a.k));
    if (shards.size < 2 || suppressed.has(list[0].dim)) continue;
    add({ code: 'overlap', reason: 'assigned', dim: list[0].dim, count: shards.size }, files.get(list[0].file_id));
  }

  // Observed ranges only, the default view: an inferred range would invent repeats.
  const observed = new Map(
    auditors.map((a) => [a.agent_id, groupBy(reads.get(a.agent_id)!.spans.filter((s) => s.confidence === 'observed'), (s) => s.file_id)]),
  );
  const shardReads = new Map<string, { dim: string; fileId: number; byShard: Map<number, SpanRow[]> }>();
  for (const agent of auditors) {
    const own = acceptedSlots(agent);
    const at = (s: AgentSlot) => ({ dim: s.dim, shard: s.dim === null ? null : s.k, agentId: agent.agent_id });
    for (const [fileId, spans] of observed.get(agent.agent_id)!) {
      const file = files.get(fileId)!;
      if (!isConfirmed(file)) continue;
      const counted = own.filter((s) => counts(agent, s, fileId));
      if (counted.length === 0) continue;
      // One transcript read the lines again, so a pair's repeat is one signal, on the first shard the file counts for.
      const repeated = lengthOf(spans) - lengthOf(merged(spans));
      if (repeated > 0) add({ code: 'repeated_within_agent', reason: 'same_lines', count: repeated, ...at(counted[0]) }, file);
      for (const { dim, k } of counted) {
        if (dim === null) continue;
        const key = `${dim}\0${fileId}`;
        const entry = shardReads.get(key) ?? { dim, fileId, byShard: new Map<number, SpanRow[]>() };
        entry.byShard.set(k, [...(entry.byShard.get(k) ?? []), ...spans]);
        shardReads.set(key, entry);
      }
    }
    for (const s of own) {
      if (s.dim === null) continue;
      for (const fileId of reads.get(agent.agent_id)!.files) {
        const shards = assignedTo.get(`${s.dim}\0${fileId}`) ?? [];
        if (shards.some((a) => a.k === s.k) || !counts(agent, s, fileId)) continue;
        const bucket = decisionOf.get(`${s.dim}\0${fileId}`)?.bucket;
        const reason = shards.length > 0 ? 'other_shard' : bucket === 'deferred' || bucket === 'skipped' ? bucket : 'outside_scope';
        add({ code: 'outside_assignment', reason, ...at(s) }, files.get(fileId));
      }
    }
  }
  for (const { dim, fileId, byShard } of shardReads.values()) {
    let seen: { lo: number; hi: number }[] = [];
    const shared: { lo: number; hi: number }[] = [];
    for (const spans of byShard.values()) {
      const own = merged(spans);
      shared.push(...intersection(seen, own));
      seen = merged([...seen, ...own]);
    }
    if (shared.length > 0) add({ code: 'overlap', reason: 'read', dim, count: lengthOf(merged(shared)) }, files.get(fileId));
  }

  const mismatched = new Set<string>();
  const mismatch = (dim: string | null, fileId: number | null) => {
    if (mismatched.has(`${dim}\0${fileId}`)) return;
    mismatched.add(`${dim}\0${fileId}`);
    add({ code: 'ledger_discrepancy', reason: 'outcome_mismatch', dim }, fileId === null ? undefined : files.get(fileId));
  };
  for (const d of actual) {
    const expectation = d.expected_disposition;
    if (!expectation) continue;
    const saved = d.resulting_kind ?? null;
    const differs = expectation === 'absent' ? saved !== null : expectation === 'retained' ? saved === null : saved !== expectation;
    if (differs) mismatch(d.dim, d.file_id);
  }
  for (const i of rows.issues) {
    if (i.code === 'ledger_outcome_mismatch') mismatch(i.dim, i.file_id);
    if (i.code === 'dry_run_stats_changed') add({ code: 'ledger_discrepancy', reason: 'dry_run_stats_changed', dim: i.dim });
  }

  for (const { decision: d, file } of reassignedUnchanged(rows)) {
    add(
      {
        code: 'reassigned_unchanged', reason: d.initial_reason ?? 'unknown', cause: d.cause ?? null, units: d.budget_units ?? null, dim: d.dim,
        shard: assignedTo.get(`${d.dim}\0${d.file_id}`)?.[0].k ?? null,
      },
      file,
    );
  }
}

/** The files a run's plan picked again although their dimension had read the very version the run saw. */
export function reassignedUnchanged(rows: EvidenceRows): { decision: DecisionRow; file: FileRow }[] {
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const suppressed = suppressedDims(rows);
  return rows.decisions.flatMap((decision) => {
    const file = files.get(decision.file_id)!;
    const again = decision.phase === 'actual' && !suppressed.has(decision.dim) && isPicked(decision) && decision.prior_kind === 'read';
    return again && isConfirmed(file) && decision.prior_version === file.version ? [{ decision, file }] : [];
  });
}

const STUCK: Record<string, string> = { deferred: 'deferred_twice', unread: 'unread_twice' };

/**
 * Streaks over consecutive selected reports. Anything that leaves a run silent about the file — no evidence, the dimension not measured, the file absent,
 * an unconfirmed version, other bytes or another outcome — ends the streak; bytes changed and then reverted therefore start a new one. `only` limits the
 * work, and the answer, to one dimension's streaks.
 */
export function stuckSignals(runs: RunFacts[], only?: string): Signal[] {
  type Streak = { dim: string; path: string; sha: string; bucket: string; runIds: string[]; key: string };
  const out: Signal[] = [];
  const close = (s: Streak) => {
    if (s.runIds.length < 2) return;
    out.push({
      code: 'stuck', reason: STUCK[s.bucket], runId: s.runIds[s.runIds.length - 1], path: s.path, fileKey: s.key, version: s.sha, dim: s.dim, shard: null,
      agentId: null, count: s.runIds.length, runIds: s.runIds,
    });
  };
  let open = new Map<string, Streak>();
  for (const run of runs) {
    const next = new Map<string, Streak>();
    if (run.state === 'ingested') {
      const rows = run.evidence;
      const files = new Map(rows.files.map((f) => [f.file_id, f]));
      const suppressed = suppressedDims(rows);
      for (const d of rows.decisions) {
        const file = files.get(d.file_id)!;
        if (d.phase !== 'actual' || (only !== undefined && d.dim !== only)) continue;
        if (suppressed.has(d.dim) || !d.bucket || !Object.hasOwn(STUCK, d.bucket) || !isConfirmed(file)) continue;
        const id = `${d.dim}\0${file.path}`;
        const was = open.get(id);
        const continues = was !== undefined && was.sha === file.byte_sha256 && was.bucket === d.bucket;
        if (continues) open.delete(id);
        next.set(id, {
          dim: d.dim, path: file.path, sha: file.byte_sha256!, bucket: d.bucket, runIds: [...(continues ? was.runIds : []), run.runId],
          key: fileKey(rows.run.e, file.file_id),
        });
      }
    }
    for (const s of open.values()) close(s);
    open = next;
  }
  for (const s of open.values()) close(s);
  return out;
}

const RANK = new Map<SignalCode, number>(SIGNAL_CODES.map((c, i) => [c, i]));

/** Every anomaly of the selection, before any display filter. Ordered by code, then path; repeats by their count first. */
export function signals(facts: SelectedFacts): Signal[] {
  const runs = distinctRuns(facts.runs);
  const out: Signal[] = [];
  for (const run of runs) {
    const add: Add = (draft, file) => {
      out.push({
        runId: run.runId, path: file?.path ?? null, fileKey: file && run.state === 'ingested' ? fileKey(run.evidence.run.e, file.file_id) : null,
        version: file && isConfirmed(file) ? file.byte_sha256 : null, dim: null, shard: null, agentId: null, count: null, ...draft,
      });
    };
    if (run.state === 'ingested') runSignals(run.evidence, add);
    else add({ code: 'missing_evidence', reason: `run_${run.state}` });
  }
  return out.concat(stuckSignals(runs)).sort(
    (a, b) =>
      RANK.get(a.code)! - RANK.get(b.code)! ||
      (a.code === 'repeated_within_agent' ? b.count! - a.count! : 0) ||
      byText(a.path ?? '', b.path ?? '') ||
      byText(a.dim ?? '', b.dim ?? '') ||
      (a.shard ?? 0) - (b.shard ?? 0) ||
      byText(a.runId ?? '', b.runId ?? '') ||
      byText(a.agentId ?? '', b.agentId ?? ''),
  );
}
