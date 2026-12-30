import {
  type AgentRow as AgentDto, type Band, type Bucket, bucketOf, type CoverageFilters, type CoverageStatus, type CoverageSummary,
  type DimensionRow as DimensionDto, type Effort, type MissingRun, PLAN_BUCKETS, type PlanBucket, type PreviewSummary, type ShardRow as ShardDto,
  type Signal, SIGNAL_CODES, type SignalCode, type Totals, type Usage,
} from '../../../shared/coverage';
import { eligible, eligibleSlots, type Ingested, inSelection, measure, type Reads, select } from './selection';
import {
  type AgentRow, type AgentSlot, agentTrace, distinctRuns, type EvidenceRows, expectedEvidence, expectedShards, groupBy, isConfirmed, isPicked,
  lengthOf, merged, namedSlots, readCounts, readsOf, type RunFacts, type SelectedFacts, signals, slot, slotIn, slotsOf, type SpanRow, suppressedDims,
  versionKey,
} from './signals';
import { snapshotOf } from './snapshot';

/**
 * The coverage counting rules of audit-observability spec §5 and the summary of §6. Pure and interval-based: no array grows with a file's length, and
 * numerators and denominators are summed over file versions, never percentages averaged.
 */

/** One included fragment of one call, on one file version. */
export type Span = { lo: number; hi: number; reader: string; run: string; confidence: 'observed' | 'inferred' };

/** `security · 1`, `architecture · 1 + bugs · 2`, `security · 1 · retry 2`, `security · skeptic`: one reader across the runs of a range. */
export function readerLabel(a: Pick<AgentRow, 'role' | 'dim' | 'k' | 'attempt' | 'pair_dim' | 'pair_k'>): string {
  const shards = namedSlots(a).map((s) => `${s.dim} · ${s.k}`).join(' + ');
  const parts = a.role === 'skeptic' ? [a.dim, 'skeptic'] : a.dim === null ? [a.role ?? 'auditor'] : [shards];
  if ((a.attempt ?? 1) > 1) parts.push(`retry ${a.attempt}`);
  return parts.filter((p) => p !== null).join(' · ');
}

const bump = (counts: Map<string, number>, key: string, by: number) => {
  const n = (counts.get(key) ?? 0) + by;
  if (n === 0) counts.delete(key);
  else counts.set(key, n);
};

/**
 * The whole file as inclusive bands, zero-frequency gaps included; a band ends where the count, the set of readers or `inferred` (no observed read
 * covers these lines) changes.
 */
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
  let observed = 0;
  const out: Band[] = [];
  let last = '';
  at.forEach((lo, i) => {
    for (const { span, by } of edges.get(lo)!) {
      bump(readers, span.reader, by);
      bump(runs, span.run, by);
      if (span.confidence === 'observed') observed += by;
    }
    const hi = (at[i + 1] ?? lines + 1) - 1;
    const list = [...readers]
      .map(([reader, occurrences]) => ({ reader, occurrences }))
      .sort((a, b) => b.occurrences - a.occurrences || (a.reader < b.reader ? -1 : a.reader > b.reader ? 1 : 0));
    const inferred = list.length > 0 && observed === 0;
    const signature = JSON.stringify([runs.size, list, inferred]);
    if (signature === last) out[out.length - 1].hi = hi;
    else out.push({ lo, hi, occurrences: list.reduce((n, r) => n + r.occurrences, 0), runs: runs.size, readers: list, inferred });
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

// ---- summary --------------------------------------------------------------------------------------------------------------------------------------

/** Whether everything the selection should have shown is there: every run, expected shard and selected agent, with a whole trace. */
export function isComplete(runs: RunFacts[], filters: CoverageFilters): boolean {
  return runs.every((run) => {
    if (run.state !== 'ingested') return false;
    const rows = run.evidence;
    const wanted = (dim: string | null) => dim === null || filters.dim === undefined || dim === filters.dim;
    if (expectedEvidence(rows).gaps.some((g) => wanted(g.dim))) return false;
    if (selectedShards(rows, filters).some((s) => s.trace !== 'complete')) return false;
    return rows.agents.filter((a) => eligible(a, filters)).every((a) => agentTrace(rows, a) === 'complete');
  });
}

export function selectedShards(rows: EvidenceRows, filters: CoverageFilters) {
  const agent = filters.agent === undefined ? null : rows.agents.find((a) => a.agent_id === filters.agent);
  if (filters.agent !== undefined && !agent) return [];
  const { dim, shard: k } = filters;
  return expectedEvidence(rows).units.filter((u) =>
    agent ? slotsOf(agent).some((s) => s.dim === u.dim && s.k === u.k) : (dim === undefined || u.dim === dim) && (k === undefined || u.k === k),
  );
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

/** An agent as the card of one of its shards shows it: that shard's own flag, and the other shard of a pair. */
function agentDto(a: AgentRow, on: AgentSlot | undefined = undefined): AgentDto {
  const other = on && slotsOf(a).find((s) => s.dim !== on.dim);
  return {
    agentId: a.agent_id, role: a.role, attempt: a.attempt, accepted: on ? on.accepted : a.accepted, status: a.status, sessionId: a.session_id,
    tokens: tokensOf(a), pairedWith: other ? { dim: other.dim!, k: other.k } : null,
  };
}

/** The anchor run's plan per dimension and shard, beside what its eligible agents were observed to read. */
function dimensionRows(run: Ingested, filters: CoverageFilters): DimensionDto[] {
  const rows = run.evidence;
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const reads = readsOf(rows);
  const actual = rows.decisions.filter((d) => d.phase === 'actual');
  const assignments = groupBy(rows.assignments.filter((a) => a.phase === 'actual'), (a) => slot(a.dim, a.k));
  const expected = new Map(expectedShards(rows).map((s) => [slot(s.shard.dim, s.shard.k), s]));
  const suppressed = suppressedDims(rows);
  const { units: awaited, gaps } = expectedEvidence(rows);
  const traceMissing = (dim: string) =>
    !suppressed.has(dim) && (awaited.some((u) => u.dim === dim && u.trace !== 'complete') || gaps.some((g) => g.dim === null || g.dim === dim));
  // An out-of-scope file is never measured; its reads are still the shard's incidental ones.
  const included = (s: SpanRow) => {
    const file = files.get(s.file_id)!;
    return (s.confidence === 'observed' || filters.confidence === 'both') && (isConfirmed(file) || file.inventory_state === 'outside');
  };
  const counts = readCounts(rows);
  /** What the eligible agents of a dimension, or of one shard of it, read for it. */
  const spansOf = (dim: string, k?: number) =>
    groupBy(
      rows.agents.flatMap((a) => {
        const own = slotIn(a, dim, k);
        // An agent filter keeps every shard of its agent, any other filter the ones it matches.
        if (!own || !eligibleSlots(a, filters).some((s) => s.dim === dim)) return [];
        return reads.get(a.agent_id)!.spans.filter((s) => included(s) && counts(a, own, s.file_id));
      }),
      (s) => s.file_id,
    );
  const unique = (byFile: Map<number, SpanRow[]>, wanted: (fileId: number) => boolean = () => true) =>
    [...byFile].reduce((n, [fileId, spans]) => n + (wanted(fileId) ? lengthOf(merged(spans)) : 0), 0);

  return rows.dimensions
    .filter((d) => d.phase === 'actual' && (filters.dim === undefined || d.dim === filters.dim))
    .map((dimension) => {
      const dim = dimension.dim;
      const censusFiled = suppressed.has(dim);
      const decided = censusFiled ? [] : actual.filter((d) => d.dim === dim);
      const picked = decided.filter(isPicked);
      const deferred = decided.filter((d) => d.bucket === 'deferred');
      const units = picked.reduce((n, d) => n + (d.budget_units ?? 0), 0);
      // A deferred file has no charge stored; it would cost its lines, capped at one shard (the scheduler's `fileCost`).
      // Low for docs, which the scheduler charges by size (`docsLines`): the evidence holds no byte count, and docs defer only past about 1.9 MB.
      const deferredUnits = deferred.reduce((n, d) => {
        const lines = files.get(d.file_id)!.lines ?? 0;
        return n + Math.min(lines, dimension.target_lines ?? lines);
      }, 0);
      const shards: ShardDto[] = rows.shards
        .filter((s) => s.phase === 'actual' && s.dim === dim && (filters.shard === undefined || s.k === filters.shard))
        .sort((a, b) => a.k - b.k)
        .map((s) => {
          const list = censusFiled ? [] : (assignments.get(slot(dim, s.k)) ?? []);
          const own = new Set(list.map((a) => a.file_id));
          const attempts = rows.agents.filter((a) => slotIn(a, dim, s.k) !== undefined);
          const state = expected.get(slot(dim, s.k));
          const agent = state?.agents.find((a) => agentTrace(rows, a) === 'complete') ?? state?.agents[0] ?? null;
          const spans = spansOf(dim, s.k);
          const all = [...spans.values()];
          return {
            dim, k: s.k, status: s.status ?? null, trace: censusFiled ? 'not_dispatched' : (state?.trace ?? 'missing'), assignedFiles: list.length,
            units: decided.filter((d) => own.has(d.file_id)).reduce((n, d) => n + (d.budget_units ?? 0), 0), dispatchBytes: s.dispatch_bytes ?? null,
            uniqueLines: unique(spans, (id) => own.has(id)), repeated: all.reduce((n, x) => n + lengthOf(x) - lengthOf(merged(x)), 0),
            incidentalLines: unique(spans, (id) => !own.has(id)),
            missedTargets: state?.trace === 'complete'
              ? state.targets.filter((f) => !state.agents.some((a) => reads.get(a.agent_id)!.files.has(f.file_id))).length
              : null,
            agent: agent && agentDto(agent, slotIn(agent, dim, s.k)),
            otherAttempts: attempts.filter((a) => a !== agent && a.role !== 'skeptic').map((a) => agentDto(a, slotIn(a, dim, s.k))),
          };
        });
      const own = new Set(decided.map((d) => d.file_id));
      return {
        dim, mode: dimension.mode ?? null, reason: dimension.reason ?? null, dispatchState: dimension.dispatch_state ?? null,
        censusOnly: dimension.census_only ?? null,
        files: new Set(rows.assignments.filter((a) => a.phase === 'actual' && a.dim === dim && !censusFiled).map((a) => a.file_id)).size,
        units, picked: picked.length, deferred: deferred.length, deferredUnits,
        pickedShare: units + deferredUnits === 0 ? null : units / (units + deferredUnits),
        uniqueLines: unique(spansOf(dim), (id) => own.has(id)),
        ledger: {
          // Ledger credit is not an auditor charge: a census-only dimension keeps what its ledger says.
          creditedFiles: actual.filter((d) => d.dim === dim && d.expected_disposition === 'read').length,
          ledgerLines: actual.filter((d) => d.dim === dim).reduce((n, d) => n + (d.ledger_lines ?? 0), 0),
        },
        shards,
        ...(shards.length === 0 && filters.shard === undefined && traceMissing(dim) && { traceMissing: true as const }),
      };
    });
}

/** The dimensions of the next plan that have a forecast: a census-only one dispatches nobody, and nobody knows whether one of unknown status does. */
export function forecastDims(rows: EvidenceRows) {
  const suppressed = suppressedDims(rows, 'next');
  const unknown = new Set(rows.dimensions.filter((d) => d.phase === 'next' && d.census_only === null).map((d) => d.dim));
  return { unknown, kept: (dim: string) => !suppressed.has(dim) && !unknown.has(dim) };
}

/** The saved next-run preview in counts; null counts when none was saved, never zeros. */
export function previewOf(rows: EvidenceRows): PreviewSummary {
  const { unknown, kept } = forecastDims(rows);
  const saved = rows.decisions.filter((d) => d.phase === 'next');
  const next = saved.filter((d) => kept(d.dim));
  const shards = rows.shards.filter((s) => s.phase === 'next' && kept(s.dim)).length;
  const available = saved.length > 0 && rows.run.preview_status !== 'unavailable' && (unknown.size === 0 || saved.some((d) => kept(d.dim)));
  const reasons = rows.issues.filter((i) => i.phase === 'next').map((i) => ({ code: i.code, dim: i.dim }));
  for (const dim of unknown) if (!reasons.some((r) => r.dim === dim)) reasons.push({ code: 'tests_override_unknown', dim });
  const totals = Object.fromEntries(PLAN_BUCKETS.map((b) => [b, next.filter((d) => d.bucket === b).length])) as Record<PlanBucket, number>;
  return {
    status: rows.run.preview_status,
    reasons,
    totals: available ? totals : null, files: available ? new Set(next.filter(isPicked).map((d) => d.file_id)).size : null,
    shards: available ? shards : null,
  };
}

/** Whether the version mode lists a file. One with no confirmed version is run-local: not one of the anchor's versions, but not an older one either. */
export function listedBy(filters: CoverageFilters, anchor: Ingested | null): (path: string | null, sha: string | null) => boolean {
  if (filters.versions === 'all' || !anchor) return () => true;
  const keys = new Set(anchor.evidence.files.filter(isConfirmed).map(versionKey));
  return (path, sha) => sha === null || keys.has(`${path}\0${sha}`);
}

/**
 * The signals the header filters and the version mode leave; one about a whole run, or not attributable to one shard, stays. While the anchor has no
 * evidence, a signal naming a file is earlier history, which only every-version mode shows.
 */
export function displayed(found: Signal[], filters: CoverageFilters, anchor: Ingested | null, listed: ReturnType<typeof listedBy>): Signal[] {
  const agent = filters.agent === undefined ? null : anchor?.evidence.agents.find((a) => a.agent_id === filters.agent);
  const wanted = agent ? slotsOf(agent).map((s) => ({ dim: s.dim ?? undefined, shard: s.k as number | undefined })) : [filters];
  const history = anchor !== null || filters.versions === 'all';
  return found.filter((s) => {
    if (!history && s.path !== null) return false;
    const on = wanted.some(
      ({ dim, shard }) => (dim === undefined || s.dim === null || s.dim === dim) && (shard === undefined || s.shard === null || s.shard === shard),
    );
    if (!on) return false;
    if (filters.agent !== undefined && s.agentId !== null && s.agentId !== filters.agent) return false;
    return listed(s.path, s.version);
  });
}

/** What every response says about its selection: which runs have evidence, whether the anchor can be compared, and the status they add up to. */
export function frame(facts: SelectedFacts, filters: CoverageFilters) {
  const runs = distinctRuns(facts.runs);
  const ingested = runs.filter((r): r is Ingested => r.state === 'ingested');
  const last = runs[runs.length - 1];
  const anchor = last?.state === 'ingested' ? last : null;
  const comparable = anchor !== null || (filters.versions === 'all' && ingested.length > 0);
  const complete = isComplete(runs, filters);
  const missing: MissingRun[] = runs.flatMap((r) =>
    r.state === 'ingested'
      ? []
      : [{ runId: r.runId, round: r.round ?? null, file: r.file ?? null, state: r.state, code: r.state === 'rejected' ? r.code : null }],
  );
  const status: CoverageStatus = anchor ? (complete ? 'ok' : 'partial') : last && last.state !== 'ingested' ? last.state : 'missing';
  const code = last?.state === 'rejected' ? last.code : null;
  return { runs, ingested, anchor, comparable, complete, missing, status, code };
}

export function summarize(facts: SelectedFacts, filters: CoverageFilters): CoverageSummary {
  const { runs, ingested, anchor, comparable, complete, missing, status, code } = frame(facts, filters);
  const last = runs[runs.length - 1];
  const selection = select(comparable ? ingested : [], anchor, filters);
  const listed = listedBy(filters, anchor);
  const found = displayed(signals(facts), filters, anchor, listed);
  const versions = [...selection.versionsOf.values()];

  // A shard with no evidence has a cost nobody can see.
  const usage = (wanted: (a: AgentRow) => boolean): Usage => {
    const known = usageOf(runs, wanted);
    return { ...known, partial: known.partial || !complete };
  };

  return {
    status,
    code,
    snapshot: snapshotOf(facts.runs),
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
    verificationAgents: (anchor?.evidence.agents ?? []).filter((a) => a.role === 'skeptic').map((a) => agentDto(a)),
    parentSession: anchor?.evidence.run.parent_session ?? null,
    loops: facts.loops,
    preview: anchor ? previewOf(anchor.evidence) : null,
    verificationCommand: facts.verificationCommand,
  };
}
