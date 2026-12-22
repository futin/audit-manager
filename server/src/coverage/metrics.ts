import {
  type AgentRow as AgentDto, type Band, type Bucket, type CoverageFilters, type CoverageStatus, type CoverageSummary, type DimensionRow as DimensionDto,
  type Effort, type MissingRun, PLAN_BUCKETS, type PlanBucket, type PreviewSummary, type ShardRow as ShardDto, type Signal, SIGNAL_CODES,
  type SignalCode, type Totals, type Usage,
} from '../../../shared/coverage';
import {
  type AgentRow, agentTrace, distinctRuns, type EvidenceRows, expectedShards, type FileRow, groupBy, isConfirmed, isPicked, lengthOf, merged, readsOf,
  type RunFacts, type SelectedFacts, shardOf, signals, slot, type SpanRow, suppressedDims, versionKey,
} from './signals';

/**
 * The coverage counting rules of audit-observability spec §5 and the summary of §6. Pure and interval-based: no array grows with a file's length, and
 * numerators and denominators are summed over file versions, never percentages averaged.
 */

/** One included fragment of one call, on one file version. */
export type Span = { lo: number; hi: number; reader: string; run: string };

/** `security · 1`, `security · 1 · retry 2`, `security · skeptic`: one reader across the runs of a range. */
export function readerLabel(a: Pick<AgentRow, 'role' | 'dim' | 'k' | 'attempt'>): string {
  const parts = a.role === 'skeptic' ? [a.dim, 'skeptic'] : a.dim === null ? [a.role ?? 'auditor'] : [a.dim, String(a.k ?? 1)];
  if ((a.attempt ?? 1) > 1) parts.push(`retry ${a.attempt}`);
  return parts.filter((p) => p !== null).join(' · ');
}

const bump = (counts: Map<string, number>, key: string, by: number) => {
  const n = (counts.get(key) ?? 0) + by;
  if (n === 0) counts.delete(key);
  else counts.set(key, n);
};

/** The whole file as inclusive bands, zero-frequency gaps included; a band ends where the count or the set of readers changes. */
export function bands(lines: number, spans: Span[]): Band[] {
  if (lines <= 0) return [];
  const edges = new Map<number, { span: Span; by: 1 | -1 }[]>([[1, []]]);
  const edge = (at: number, span: Span, by: 1 | -1) => {
    const list = edges.get(at);
    if (list) list.push({ span, by });
    else edges.set(at, [{ span, by }]);
  };
  for (const span of spans) {
    const lo = Math.max(1, span.lo);
    const hi = Math.min(lines, span.hi);
    if (lo > hi) continue;
    edge(lo, span, 1);
    edge(hi + 1, span, -1);
  }
  const at = [...edges.keys()].filter((p) => p <= lines).sort((a, b) => a - b);
  const readers = new Map<string, number>();
  const runs = new Map<string, number>();
  const out: Band[] = [];
  let last = '';
  at.forEach((lo, i) => {
    for (const { span, by } of edges.get(lo)!) {
      bump(readers, span.reader, by);
      bump(runs, span.run, by);
    }
    const hi = (at[i + 1] ?? lines + 1) - 1;
    const list = [...readers]
      .map(([reader, occurrences]) => ({ reader, occurrences }))
      .sort((a, b) => b.occurrences - a.occurrences || (a.reader < b.reader ? -1 : a.reader > b.reader ? 1 : 0));
    const signature = JSON.stringify([runs.size, list]);
    if (signature === last) out[out.length - 1].hi = hi;
    else out.push({ lo, hi, occurrences: list.reduce((n, r) => n + r.occurrences, 0), runs: runs.size, readers: list });
    last = signature;
  });
  return out;
}

/** For a file with missing evidence: a line with no read is unknown, not never-read. */
export function unknownBands(list: Band[]): Band[] {
  return list.map((b) => (b.occurrences === 0 ? { ...b, occurrences: null } : b));
}

/** In the order ties are won: unknown first, then the lower count. */
const TIE_ORDER: Bucket[] = ['unknown', '0', '1', '2-3', '4-9', '10+'];
const bucketOf = (n: number | null): Bucket => (n === null ? 'unknown' : n === 0 ? '0' : n === 1 ? '1' : n <= 3 ? '2-3' : n <= 9 ? '4-9' : '10+');

/** `slices` equal parts of the file (one per line when it is shorter), each the bucket most of its lines fall in. */
export function strip(lines: number, list: Band[], slices: number): Bucket[] {
  const n = Math.min(slices, lines);
  const out: Bucket[] = [];
  let b = 0;
  for (let i = 1; i <= n; i += 1) {
    const lo = Math.floor(((i - 1) * lines) / n) + 1;
    const hi = Math.floor((i * lines) / n);
    const counts = new Map<Bucket, number>();
    while (b < list.length && list[b].hi < lo) b += 1;
    for (let j = b; j < list.length && list[j].lo <= hi; j += 1) {
      const bucket = bucketOf(list[j].occurrences);
      counts.set(bucket, (counts.get(bucket) ?? 0) + Math.min(hi, list[j].hi) - Math.max(lo, list[j].lo) + 1);
    }
    out.push(TIE_ORDER.reduce((best, x) => ((counts.get(x) ?? 0) > (counts.get(best) ?? 0) ? x : best)));
  }
  return out;
}

// ---- selection ------------------------------------------------------------------------------------------------------------------------------------

type Ingested = Extract<RunFacts, { state: 'ingested' }>;
/** One included fragment with the grouping keys of the four repeat parts. */
type Fragment = { lo: number; hi: number; agent: string; group: string; run: string; call: string };
/** The reads of one file (a version, or a run-local file whose version is unconfirmed). */
type Reads = { path: string; lines: number; fragments: Fragment[]; calls: Set<string> };

const newReads = (file: FileRow): Reads => ({ path: file.path, lines: file.lines ?? 0, fragments: [], calls: new Set() });
function entry(map: Map<string, Reads>, key: string, file: FileRow): Reads {
  let found = map.get(key);
  if (!found) map.set(key, (found = newReads(file)));
  return found;
}

/**
 * T, U, the lines seen more than once, and the unique lengths per agent (A), per dimension and role (D) and per run (B), in one pass over the fragments
 * in line order: each group only needs to remember how far it is already covered.
 */
function measure(fragments: Fragment[]) {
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

function effort(map: Map<string, Reads>): Effort {
  const out = { files: 0, calls: 0, occurrences: 0, uniqueLines: 0 };
  const calls = new Set<string>();
  const paths = new Set<string>();
  for (const r of map.values()) {
    const m = measure(r.fragments);
    paths.add(r.path);
    for (const c of r.calls) calls.add(c);
    out.occurrences += m.T;
    out.uniqueLines += m.U;
  }
  return { ...out, files: paths.size, calls: calls.size };
}

/** The role, attempt, dimension and shard filters. */
function eligible(a: AgentRow, f: CoverageFilters): boolean {
  if (!inSelection(a, f)) return false;
  if (a.role === 'skeptic') return !!f.verification;
  return a.accepted === true || !!f.attempts;
}

/** The dimension, shard and agent selectors alone: what "all attempts" still respects. An unassigned skeptic belongs to no shard. */
function inSelection(a: AgentRow, f: CoverageFilters): boolean {
  if (f.agent !== undefined) return a.agent_id === f.agent;
  if (f.dim !== undefined && a.dim !== f.dim) return false;
  if (f.shard !== undefined && (a.role === 'skeptic' ? a.k : shardOf(a)) !== f.shard) return false;
  return true;
}

/** The files a run has in scope: the ones the dimension decided on, or everything scoped. */
function scopeOf(rows: EvidenceRows, dim: string | undefined): FileRow[] {
  if (dim === undefined) return rows.files.filter((f) => f.inventory_state === 'scoped');
  const decided = new Set(rows.decisions.filter((d) => d.phase === 'actual' && d.dim === dim).map((d) => d.file_id));
  return rows.files.filter((f) => decided.has(f.file_id));
}

/** Every filter applied before anything is aggregated: the versions in the denominator and the reads of each, with what was set aside and why. */
function select(runs: Ingested[], anchor: Ingested | null, filters: CoverageFilters) {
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
    const events = groupBy(rows.events, (ev) => ev.agent_id);
    for (const agent of rows.agents) {
      if (!eligible(agent, filters)) {
        if (inSelection(agent, filters)) {
          if (agent.role === 'skeptic') left.skeptics += 1;
          else left.retries += 1;
        }
        continue;
      }
      const id = `${e} ${agent.agent_id}`;
      for (const ev of events.get(agent.agent_id) ?? []) {
        if (ev.outcome === 'failed') failedCalls += 1;
        if (ev.outcome === 'unsupported') unsupportedCalls += 1;
      }
      const target = (file: FileRow): Reads => {
        if (!isConfirmed(file)) return entry(uncertain, `${e} ${file.file_id}`, file);
        const key = versionKey(file);
        const inScope = scope.get(key);
        if (inScope) return inScope;
        return entry(anchorMode && anchorPaths.has(file.path) ? older : outside, key, file);
      };
      const spansByFile = new Map<number, SpanRow[]>();
      for (const s of reads.get(agent.agent_id)!.spans) {
        if (s.confidence !== 'observed') {
          if (filters.confidence !== 'both') {
            inferred += 1;
            continue;
          }
        }
        const list = spansByFile.get(s.file_id);
        if (list) list.push(s);
        else spansByFile.set(s.file_id, [s]);
      }
      const touched = new Set(spansByFile.keys());
      // An empty file is touched by the read itself.
      const { empty } = reads.get(agent.agent_id)!;
      for (const fileId of empty.keys()) touched.add(fileId);
      for (const fileId of touched) {
        const file = files.get(fileId)!;
        const into = target(file);
        for (const s of spansByFile.get(fileId) ?? []) {
          const hi = Math.min(s.hi, file.lines ?? s.hi);
          if (s.lo > hi) continue;
          const call = `${id} ${s.tool_id}`;
          into.calls.add(call);
          into.fragments.push({ lo: s.lo, hi, agent: id, group: `${run.runId} ${agent.dim} ${agent.role}`, run: run.runId, call });
        }
        for (const toolId of empty.get(fileId) ?? []) into.calls.add(`${id} ${toolId}`);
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

// ---- summary --------------------------------------------------------------------------------------------------------------------------------------

/** Whether everything the selection should have shown is there: every run, expected shard and selected agent, with a whole trace. */
function isComplete(runs: RunFacts[], filters: CoverageFilters): boolean {
  return runs.every((run) => {
    if (run.state !== 'ingested') return false;
    const rows = run.evidence;
    if (rows.issues.some((i) => i.code === 'dispatch_facts_missing' || i.code === 'plan_missing')) return false;
    const suppressed = suppressedDims(rows);
    const wanted = (dim: string) => filters.dim === undefined || dim === filters.dim;
    if (rows.dimensions.some((d) => d.phase === 'actual' && d.dispatch_state === 'missing' && !suppressed.has(d.dim) && wanted(d.dim))) return false;
    if (selectedShards(rows, filters).some((s) => s.trace !== 'complete')) return false;
    return rows.agents.filter((a) => eligible(a, filters)).every((a) => agentTrace(rows, a) === 'complete');
  });
}

function selectedShards(rows: EvidenceRows, filters: CoverageFilters) {
  const agent = filters.agent === undefined ? null : rows.agents.find((a) => a.agent_id === filters.agent);
  if (filters.agent !== undefined && !agent) return [];
  const dim = agent ? agent.dim : filters.dim;
  const k = agent ? shardOf(agent) : filters.shard;
  return expectedShards(rows).filter((s) => (dim === undefined || s.shard.dim === dim) && (k === undefined || s.shard.k === k));
}

function assignedWithoutRead(runs: Ingested[], filters: CoverageFilters, listed: (path: string, sha: string | null) => boolean) {
  let [count, targets, targetsWithTrace, expected, complete] = [0, 0, 0, 0, 0];
  for (const run of runs) {
    const reads = readsOf(run.evidence);
    for (const s of selectedShards(run.evidence, filters)) {
      const wanted = s.targets.filter((f) => listed(f.path, isConfirmed(f) ? f.byte_sha256 : null));
      expected += 1;
      targets += wanted.length;
      if (s.trace !== 'complete') continue;
      complete += 1;
      targetsWithTrace += wanted.length;
      count += wanted.filter((f) => !s.agents.some((a) => reads.get(a.agent_id)!.files.has(f.file_id))).length;
    }
  }
  return { assignedWithoutRead: { count, targetsWithTrace, targets }, shards: { expected, complete } };
}

function totalsOf(selection: ReturnType<typeof select>, complete: boolean) {
  const sum = { L: 0, U: 0, T: 0, A: 0, D: 0, B: 0, twice: 0, touched: 0 };
  const calls = new Set<string>();
  for (const r of selection.scope.values()) {
    const m = measure(r.fragments);
    sum.L += r.lines;
    for (const key of ['U', 'T', 'A', 'D', 'B', 'twice'] as const) sum[key] += m[key];
    if (r.calls.size > 0) sum.touched += 1;
    for (const c of r.calls) calls.add(c);
  }
  const { L, U, T, A, D, B } = sum;
  return {
    filesInScope: selection.scope.size, filesTouched: sum.touched, lines: L, uniqueLines: U, occurrences: T, repeated: T - U,
    repeats: { withinAgent: T - A, betweenAgents: A - D, acrossDimensions: D - B, acrossRuns: B - U }, linesRepeated: sum.twice,
    coverage: L === 0 ? null : U / L, repeatShare: T === 0 || !complete ? null : (T - U) / T, lowerBound: !complete, calls: calls.size,
    failedCalls: selection.failedCalls, unsupportedCalls: selection.unsupportedCalls, agents: selection.agents, runs: selection.runs,
  } satisfies Omit<Totals, 'assignedWithoutRead' | 'shards'>;
}

const tokensOf = (a: AgentRow) => ({ input: a.input_tokens, cacheRead: a.cache_read, cacheCreation: a.cache_creation, output: a.output_tokens });

/** Each agent's messages counted once, however many calls it made. */
function usageOf(runs: RunFacts[], wanted: (a: AgentRow) => boolean): Usage {
  const out = { input: 0, cacheRead: 0, cacheCreation: 0, output: 0, agents: 0, agentsWithoutUsage: 0, partial: false };
  const seen = new Set<string>();
  for (const run of runs) {
    if (run.state !== 'ingested') {
      out.partial = true;
      continue;
    }
    for (const a of run.evidence.agents) {
      const id = `${run.evidence.run.e} ${a.agent_id}`;
      if (!wanted(a) || seen.has(id)) continue;
      seen.add(id);
      out.agents += 1;
      const tokens = tokensOf(a);
      if (Object.values(tokens).includes(null)) out.agentsWithoutUsage += 1;
      for (const key of ['input', 'cacheRead', 'cacheCreation', 'output'] as const) out[key] += tokens[key] ?? 0;
    }
  }
  out.partial ||= out.agentsWithoutUsage > 0;
  return out;
}

const agentDto = (a: AgentRow): AgentDto => ({
  agentId: a.agent_id, role: a.role, attempt: a.attempt, accepted: a.accepted, status: a.status, sessionId: a.session_id, tokens: tokensOf(a),
});

/** The anchor run's plan per dimension and shard, beside what its eligible agents were observed to read. */
function dimensionRows(run: Ingested, filters: CoverageFilters): DimensionDto[] {
  const rows = run.evidence;
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const reads = readsOf(rows);
  const actual = rows.decisions.filter((d) => d.phase === 'actual');
  const assignments = groupBy(rows.assignments.filter((a) => a.phase === 'actual'), (a) => slot(a.dim, a.k));
  const expected = new Map(expectedShards(rows).map((s) => [slot(s.shard.dim, s.shard.k), s]));
  const included = (s: SpanRow) => (s.confidence === 'observed' || filters.confidence === 'both') && isConfirmed(files.get(s.file_id)!);
  const spansOf = (agents: AgentRow[]) => groupBy(agents.flatMap((a) => reads.get(a.agent_id)!.spans.filter(included)), (s) => s.file_id);
  const unique = (byFile: Map<number, SpanRow[]>, wanted: (fileId: number) => boolean = () => true) =>
    [...byFile].reduce((n, [fileId, spans]) => n + (wanted(fileId) ? lengthOf(merged(spans)) : 0), 0);

  return rows.dimensions
    .filter((d) => d.phase === 'actual' && (filters.dim === undefined || d.dim === filters.dim))
    .map((dimension) => {
      const dim = dimension.dim;
      const decided = actual.filter((d) => d.dim === dim);
      const picked = decided.filter(isPicked);
      const deferred = decided.filter((d) => d.bucket === 'deferred');
      const units = picked.reduce((n, d) => n + (d.budget_units ?? 0), 0);
      // A deferred file has no charge stored; it would cost its lines, capped at one shard (the scheduler's `fileCost`).
      const deferredUnits = deferred.reduce((n, d) => {
        const lines = files.get(d.file_id)!.lines ?? 0;
        return n + Math.min(lines, dimension.target_lines ?? lines);
      }, 0);
      const shards: ShardDto[] = rows.shards
        .filter((s) => s.phase === 'actual' && s.dim === dim && (filters.shard === undefined || s.k === filters.shard))
        .sort((a, b) => a.k - b.k)
        .map((s) => {
          const list = assignments.get(slot(dim, s.k)) ?? [];
          const own = new Set(list.map((a) => a.file_id));
          const attempts = rows.agents.filter((a) => a.dim === dim && (a.role === 'skeptic' ? a.k : shardOf(a)) === s.k);
          const state = expected.get(slot(dim, s.k));
          const agent = state?.agents.find((a) => agentTrace(rows, a) === 'complete') ?? state?.agents[0] ?? null;
          const spans = spansOf(attempts.filter((a) => eligible(a, filters)));
          const all = [...spans.values()];
          return {
            dim, k: s.k, status: s.status ?? null, trace: state?.trace ?? 'missing', assignedFiles: list.length,
            units: decided.filter((d) => own.has(d.file_id)).reduce((n, d) => n + (d.budget_units ?? 0), 0), dispatchBytes: s.dispatch_bytes ?? null,
            uniqueLines: unique(spans, (id) => own.has(id)), repeated: all.reduce((n, x) => n + lengthOf(x) - lengthOf(merged(x)), 0),
            incidentalLines: unique(spans, (id) => !own.has(id)),
            missedTargets: state?.trace === 'complete'
              ? state.targets.filter((f) => !state.agents.some((a) => reads.get(a.agent_id)!.files.has(f.file_id))).length
              : null,
            agent: agent && agentDto(agent), otherAttempts: attempts.filter((a) => a !== agent).map(agentDto),
          };
        });
      const own = new Set(decided.map((d) => d.file_id));
      return {
        dim, mode: dimension.mode ?? null, reason: dimension.reason ?? null, dispatchState: dimension.dispatch_state ?? null,
        censusOnly: dimension.census_only ?? null,
        files: new Set(rows.assignments.filter((a) => a.phase === 'actual' && a.dim === dim).map((a) => a.file_id)).size,
        units, picked: picked.length, deferred: deferred.length, deferredUnits,
        pickedShare: units + deferredUnits === 0 ? null : units / (units + deferredUnits),
        uniqueLines: unique(spansOf(rows.agents.filter((a) => a.dim === dim && eligible(a, filters))), (id) => own.has(id)),
        ledger: {
          creditedFiles: decided.filter((d) => d.expected_disposition === 'read').length,
          ledgerLines: decided.reduce((n, d) => n + (d.ledger_lines ?? 0), 0),
        },
        shards,
      };
    });
}

/** The saved next-run preview in counts; null counts when none was saved, never zeros. */
function previewOf(rows: EvidenceRows): PreviewSummary {
  const next = rows.decisions.filter((d) => d.phase === 'next');
  const shards = rows.shards.filter((s) => s.phase === 'next').length;
  const saved = next.length > 0 && rows.run.preview_status !== 'unavailable';
  const totals = Object.fromEntries(PLAN_BUCKETS.map((b) => [b, next.filter((d) => d.bucket === b).length])) as Record<PlanBucket, number>;
  return {
    status: rows.run.preview_status,
    reasons: rows.issues.filter((i) => i.phase === 'next').map((i) => ({ code: i.code, dim: i.dim })),
    totals: saved ? totals : null, files: saved ? next.filter(isPicked).length : null, shards: saved ? shards : null,
  };
}

/** Whether the version mode lists a file. One with no confirmed version is run-local: not one of the anchor's versions, but not an older one either. */
function listedBy(filters: CoverageFilters, anchor: Ingested | null): (path: string | null, sha: string | null) => boolean {
  if (filters.versions === 'all' || !anchor) return () => true;
  const keys = new Set(anchor.evidence.files.filter(isConfirmed).map(versionKey));
  return (path, sha) => sha === null || keys.has(`${path}\0${sha}`);
}

/** The signals the header filters and the version mode leave; one about a whole run, or not attributable to one shard, stays. */
function displayed(found: Signal[], filters: CoverageFilters, anchor: Ingested | null, listed: ReturnType<typeof listedBy>): Signal[] {
  const agent = filters.agent === undefined ? null : anchor?.evidence.agents.find((a) => a.agent_id === filters.agent);
  const dim = agent ? (agent.dim ?? undefined) : filters.dim;
  const shard = agent ? shardOf(agent) : filters.shard;
  return found.filter((s) => {
    if (dim !== undefined && s.dim !== null && s.dim !== dim) return false;
    if (shard !== undefined && s.shard !== null && s.shard !== shard) return false;
    if (filters.agent !== undefined && s.agentId !== null && s.agentId !== filters.agent) return false;
    return listed(s.path, s.version);
  });
}

export function summarize(facts: SelectedFacts, filters: CoverageFilters): CoverageSummary {
  const runs = distinctRuns(facts.runs);
  const ingested = runs.filter((r): r is Ingested => r.state === 'ingested');
  const last = runs[runs.length - 1];
  const anchor = last?.state === 'ingested' ? last : null;
  const comparable = anchor !== null || (filters.versions === 'all' && ingested.length > 0);
  const complete = isComplete(runs, filters);
  const selection = select(comparable ? ingested : [], anchor, filters);
  const listed = listedBy(filters, anchor);
  const found = displayed(signals(facts), filters, anchor, listed);
  const missing: MissingRun[] = runs.flatMap((r) =>
    r.state === 'ingested' ? [] : [{ runId: r.runId, state: r.state, code: r.state === 'rejected' ? r.code : null }],
  );
  const status: CoverageStatus = anchor ? (complete ? 'ok' : 'partial') : last && last.state !== 'ingested' ? last.state : 'missing';
  const versions = [...selection.versionsOf.values()];

  // A shard with no evidence has a cost nobody can see.
  const usage = (wanted: (a: AgentRow) => boolean): Usage => {
    const known = usageOf(runs, wanted);
    return { ...known, partial: known.partial || !complete };
  };

  return {
    status,
    code: last?.state === 'rejected' ? last.code : null,
    update: anchor?.update ?? null,
    anchorRunId: last?.runId ?? null,
    runs: { included: ingested.map((r) => r.runId), missing },
    comparison: anchor ? 'available' : 'anchor-unavailable',
    versions: {
      listed: selection.scope.size,
      paths: new Set([...selection.scope.values()].map((r) => r.path)).size,
      changedPaths: versions.filter((v) => v.size > 1).length,
      excludedFiles: selection.excluded.size,
    },
    totals: comparable ? { ...totalsOf(selection, complete), ...assignedWithoutRead(ingested, filters, listed) } : null,
    outsideScope: effort(selection.outside),
    otherVersions: effort(selection.older),
    uncertain: effort(selection.uncertain),
    excluded: selection.left,
    usage: usage((a) => eligible(a, filters)),
    allAttemptUsage: usage((a) => inSelection(a, filters)),
    signals: Object.fromEntries(SIGNAL_CODES.map((c) => [c, found.filter((s) => s.code === c).length])) as Record<SignalCode, number>,
    dimensions: anchor ? dimensionRows(anchor, filters) : [],
    parentSession: anchor?.evidence.run.parent_session ?? null,
    loops: facts.loops,
    preview: anchor ? previewOf(anchor.evidence) : null,
    verificationCommand: facts.verificationCommand,
  };
}
