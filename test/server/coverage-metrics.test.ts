import { bands, readerLabel, strip, summarize, unknownBands, type Span } from '../../server/src/coverage/metrics';
import { type AgentRow, type DecisionRow, type EvidenceRows, type FileRow, type SelectedFacts, signals } from '../../server/src/coverage/signals';
import { type Band, bucketOf, type CoverageFilters, type Signal, type SignalCode } from '../../shared/coverage';
import { pairedRun, readWhole } from '../paired-evidence';

// ---- fixtures -------------------------------------------------------------------------------------------------------------------------------------

type FileSpec = { path: string; lines: number; sha?: string; state?: string; inventory?: string };
type AgentSpec = {
  id: string; dim?: string | null; k?: number | null; role?: string; attempt?: number; accepted?: boolean; status?: string; tokens?: number | null;
  /** One entry per tool call: [path, lo, hi, confidence?] fragments, or an outcome with the file it names. */
  calls?: ([string, number, number, string?][] | { outcome: string; path?: string; kind?: string })[];
};
type DecisionSpec = Partial<DecisionRow> & { path: string; dim: string };
type RunSpec = {
  id: string;
  files: FileSpec[];
  agents?: AgentSpec[];
  /** `dim:k` → assigned paths. */
  shards?: Record<string, string[]>;
  decisions?: DecisionSpec[];
  dims?: { dim: string; phase?: string; census_only?: boolean; dispatch_state?: string }[];
  issues?: { code: string; dim?: string; k?: number; path?: string; agent?: string }[];
};

const sha = (c: string) => c.repeat(64).slice(0, 64);

/** A run's rows; `decisions` default to one picked decision per assigned file, charged its line count. */
function run(spec: RunSpec): SelectedFacts['runs'][number] {
  const e = `ev-${spec.id}`;
  // A file outside the scope is never measured (plan-facts.mjs `capturePlan`): no version, hash or line count.
  const files: FileRow[] = spec.files.map((f, i) => {
    const at = { file_id: i + 1, path: f.path, inventory_state: f.inventory ?? 'scoped' };
    if (f.inventory === 'outside') return { ...at, version: null, byte_sha256: null, lines: null, version_state: 'unmeasured' };
    return { ...at, version: `v-${f.sha ?? 'a'}`, byte_sha256: sha(f.sha ?? 'a'), lines: f.lines, version_state: f.state ?? 'confirmed' };
  });
  const idOf = new Map(files.map((f) => [f.path, f.file_id]));
  const shardEntries = Object.entries(spec.shards ?? {}).map(([key, paths]) => ({ dim: key.split(':')[0], k: Number(key.split(':')[1]), paths }));
  const dimNames = [...new Set([...shardEntries.map((s) => s.dim), ...(spec.decisions ?? []).map((d) => d.dim), ...(spec.dims ?? []).map((d) => d.dim)])];
  const rows: EvidenceRows = {
    run: { e, run_id: spec.id, parent_session: `parent-${spec.id}`, commit_sha: 'abc123', preview_status: null, ledger_status: 'written', revision: 1 },
    files,
    dimensions: dimNames.map((dim) => ({
      phase: 'actual', dim, mode: 'delta', reason: null, dispatch_state: null, target_lines: 4000, census_only: false, ...spec.dims?.find((d) => d.dim === dim),
    })),
    decisions: [],
    shards: shardEntries.map((s) => ({ phase: 'actual', dim: s.dim, k: s.k, dispatch_bytes: 100 * s.k, status: 'reported' })),
    assignments: shardEntries.flatMap((s) => s.paths.map((p, i) => ({ phase: 'actual', dim: s.dim, k: s.k, file_id: idOf.get(p)!, position: i + 1 }))),
    agents: [],
    events: [],
    event_files: [],
    spans: [],
    issues: (spec.issues ?? []).map((x, i) => ({
      ordinal: i + 1, code: x.code, phase: x.dim ? 'actual' : null, dim: x.dim ?? null, k: x.k ?? null, file_id: x.path ? idOf.get(x.path)! : null,
      agent_id: x.agent ?? null,
    })),
  };
  const decisions = spec.decisions ?? shardEntries.flatMap((s) => s.paths.map((path) => ({ path, dim: s.dim })));
  rows.decisions = decisions.map(({ path, ...d }) => ({
    phase: 'actual', file_id: idOf.get(path)!, initial_reason: 'first_review', bucket: 'unread', cause: 'no_entry',
    budget_units: files[idOf.get(path)! - 1].lines,
    ...d,
  }));
  for (const a of spec.agents ?? []) {
    const tokens = a.tokens === undefined ? 10 : a.tokens;
    const agent: AgentRow = {
      agent_id: a.id, role: a.role ?? 'auditor', dim: a.dim === undefined ? 'security' : a.dim, k: a.k === undefined ? 1 : a.k, attempt: a.attempt ?? 1,
      accepted: a.accepted ?? true, status: a.status ?? 'captured', session_id: `s-${a.id}`, input_tokens: tokens, cache_read: tokens, cache_creation: tokens,
      output_tokens: tokens,
    };
    rows.agents.push(agent);
    (a.calls ?? []).forEach((call, i) => {
      const tool_id = `${a.id}-t${i + 1}`;
      const fragments = Array.isArray(call) ? call : [];
      const outcome = Array.isArray(call) ? 'ok' : call.outcome;
      rows.events.push({ agent_id: a.id, tool_id, ordinal: i + 1, tool_kind: 'read', outcome });
      const named = new Set(fragments.map((f) => f[0]));
      if (!Array.isArray(call) && call.path) named.add(call.path);
      for (const p of named) rows.event_files.push({ agent_id: a.id, tool_id, file_id: idOf.get(p)!, kind: (!Array.isArray(call) && call.kind) || 'read' });
      fragments.forEach(([p, lo, hi, confidence], j) =>
        rows.spans.push({ agent_id: a.id, tool_id, fragment: j + 1, file_id: idOf.get(p)!, lo, hi, confidence: confidence ?? 'observed' }));
    });
  }
  return { runId: spec.id, state: 'ingested', evidence: rows };
}

const facts = (...runs: SelectedFacts['runs']): SelectedFacts => ({ runs, loops: [], verificationCommand: 'verify x' });
const read = (path: string, ...ranges: [number, number][]) => ranges.map(([lo, hi]) => [[path, lo, hi]] as [string, number, number][]);
const totalsOf = (f: SelectedFacts, filters: CoverageFilters = {}) => summarize(f, filters).totals!;
const of = (f: SelectedFacts, code: SignalCode): Signal[] => signals(f).filter((s) => s.code === code);
const brief = (b: Band) => [b.lo, b.hi, b.occurrences, b.runs, b.readers.map((r) => `${r.reader} x${r.occurrences}`).join(', ')];
const span = (reader: string, lo: number, hi: number, runId = 'r1', confidence: Span['confidence'] = 'observed'): Span => ({
  lo, hi, reader, run: runId, confidence,
});

const A = 'a.ts';
const golden = (extra: RunSpec[] = []) => {
  const first: RunSpec = {
    id: 'r1', files: [{ path: A, lines: 200 }], shards: { 'security:1': [A] }, agents: [{ id: 'g', calls: read(A, [1, 100], [50, 150], [1, 100]) }],
  };
  return facts(...[first, ...extra].map(run));
};
const second = (s = 'a'): RunSpec => ({
  id: 'r2', files: [{ path: A, lines: 200, sha: s }], shards: { 'security:1': [A] }, agents: [{ id: 'h', calls: read(A, [1, 10]) }],
});

// ---- golden example -------------------------------------------------------------------------------------------------------------------------------

describe('the golden example', () => {
  it('has exact inclusive bands and totals', () => {
    const spans = [span('security · 1', 1, 100), span('security · 1', 50, 150), span('security · 1', 1, 100)];
    expect(bands(200, spans).map(brief)).toEqual([
      [1, 49, 2, 1, 'security · 1 x2'], [50, 100, 3, 1, 'security · 1 x3'], [101, 150, 1, 1, 'security · 1 x1'], [151, 200, 0, 0, ''],
    ]);
    expect(totalsOf(golden())).toMatchObject({ occurrences: 301, uniqueLines: 150, repeated: 151, lines: 200, coverage: 0.75, linesRepeated: 100, calls: 3 });
  });

  it('adds a second run of the same version', () => {
    expect(totalsOf(golden([second()]))).toMatchObject({ occurrences: 311, uniqueLines: 150, repeated: 161, runs: 2, lines: 200, filesInScope: 1 });
    const spans = [span('x', 1, 100), span('x', 1, 10, 'r2')];
    expect(bands(100, spans).map((b) => [b.lo, b.hi, b.runs])).toEqual([[1, 10, 2], [11, 100, 1]]);
  });

  it('keeps a changed digest as a second version', () => {
    const f = golden([second('b')]);
    expect(summarize(f, { versions: 'all' }).versions).toMatchObject({ listed: 2, paths: 1, changedPaths: 1 });
    expect(totalsOf(f, { versions: 'all' })).toMatchObject({ lines: 400, uniqueLines: 160, occurrences: 311, runs: 2 });
    // The anchor is the newest run: only its version counts, the older one is set aside.
    expect(totalsOf(f)).toMatchObject({ lines: 200, uniqueLines: 10, occurrences: 10 });
    expect(summarize(f, {}).otherVersions).toEqual({ files: 1, calls: 3, occurrences: 301, uniqueLines: 150 });
  });
});

// ---- repeats --------------------------------------------------------------------------------------------------------------------------------------

describe('the four repeat parts', () => {
  const f = facts(
    run({
      id: 'r1', files: [{ path: A, lines: 20 }],
      agents: [
        { id: 'one', calls: read(A, [1, 10], [1, 10]) }, { id: 'peer', calls: read(A, [6, 15]) }, { id: 'other', dim: 'bugs', calls: read(A, [13, 20]) },
      ],
    }),
    run({ id: 'r2', files: [{ path: A, lines: 20 }], agents: [{ id: 'later', calls: read(A, [1, 2]) }] }),
  );

  it('splits R by name without inferring order', () => {
    expect(totalsOf(f)).toMatchObject({
      occurrences: 40, uniqueLines: 20, repeated: 20, repeatShare: 0.5, agents: 4,
      repeats: { withinAgent: 10, betweenAgents: 5, acrossDimensions: 3, acrossRuns: 2 },
    });
  });

  it('treats verification as a separate role group', () => {
    const v = facts(run({
      id: 'r1', files: [{ path: A, lines: 20 }],
      agents: [{ id: 'one', calls: read(A, [1, 10]) }, { id: 'sk', role: 'skeptic', accepted: false, calls: read(A, [1, 10]) }],
    }));
    expect(totalsOf(v).occurrences).toBe(10);
    expect(totalsOf(v, { verification: true }).repeats).toEqual({ withinAgent: 0, betweenAgents: 0, acrossDimensions: 10, acrossRuns: 0 });
    expect(summarize(v, {}).excluded.skepticAgents).toBe(1);
  });

  it('matches a naive per-line oracle over seeded intervals', () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 40; round += 1) {
      const lines = 1 + rand(60);
      const seen: { lo: number; hi: number; agent: string; dim: string; run: string }[] = [];
      const runs = ['r1', 'r2', 'r3'].map((id) => {
        const agents = ['security', 'security', 'bugs'].map((dim, n) => {
          const ranges = Array.from({ length: rand(4) }, () => {
            const lo = 1 + rand(lines);
            return [lo, lo + rand(lines - lo + 1)] as [number, number];
          });
          for (const [lo, hi] of ranges) seen.push({ lo, hi, agent: `${id}-${n}`, dim, run: id });
          return { id: `${id}-${n}`, dim, calls: read(A, ...ranges) };
        });
        return run({ id, files: [{ path: A, lines }], agents });
      });
      let [T, A_, D, B, U, twice] = [0, 0, 0, 0, 0, 0];
      for (let line = 1; line <= lines; line += 1) {
        const hit = seen.filter((s) => s.lo <= line && line <= s.hi);
        T += hit.length;
        A_ += new Set(hit.map((s) => s.agent)).size;
        D += new Set(hit.map((s) => `${s.run} ${s.dim}`)).size;
        B += new Set(hit.map((s) => s.run)).size;
        U += hit.length > 0 ? 1 : 0;
        twice += hit.length > 1 ? 1 : 0;
      }
      expect(totalsOf(facts(...runs))).toMatchObject({
        occurrences: T, uniqueLines: U, linesRepeated: twice,
        repeats: { withinAgent: T - A_, betweenAgents: A_ - D, acrossDimensions: D - B, acrossRuns: B - U },
      });
    }
  });
});

// ---- selection ------------------------------------------------------------------------------------------------------------------------------------

describe('selection', () => {
  it('counts overlapping fragments of one call and concurrent agents, and keeps calls apart from fragments', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 30 }],
      agents: [{ id: 'one', calls: [[[A, 1, 10], [A, 5, 15]]] }, { id: 'two', k: 2, calls: read(A, [1, 10]) }],
    }));
    expect(totalsOf(f)).toMatchObject({ occurrences: 31, uniqueLines: 15, calls: 2, agents: 2 });
  });

  it('keeps in the denominator a file a dimension decided on without picking it: skipped or deferred', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 30 }, { path: 'skip.ts', lines: 20 }, { path: 'defer.ts', lines: 50 }, { path: 'package.json', lines: 5 }],
      decisions: [
        { path: A, dim: 'security' }, { path: 'skip.ts', dim: 'security', bucket: 'skipped' }, { path: 'defer.ts', dim: 'security', bucket: 'deferred' },
      ],
      dims: [{ dim: 'dependencies' }],
    }));
    expect(totalsOf(f)).toMatchObject({ filesInScope: 3, lines: 100 });
  });

  it('keeps every scoped file of a run that has no plan, so no dimension or decision rows', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 30 }, { path: 'b.ts', lines: 50 }, { path: 'out.ts', lines: 10, inventory: 'outside' }],
      issues: [{ code: 'plan_missing' }],
    }));
    expect(totalsOf(f)).toMatchObject({ filesInScope: 2, lines: 80 });
  });

  it('filters dimension, shard, agent, confidence and attempts before aggregating', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 100 }, { path: 'b.ts', lines: 50 }], shards: { 'security:1': [A], 'security:2': [A], 'bugs:1': ['b.ts'] },
      agents: [
        { id: 'one', calls: [[[A, 1, 10]], [[A, 11, 20, 'inferred']]] }, { id: 'retry', attempt: 2, accepted: false, calls: read(A, [21, 30]) },
        { id: 'two', k: 2, calls: read(A, [31, 40]) }, { id: 'bug', dim: 'bugs', calls: read('b.ts', [1, 5]) },
      ],
    }));
    expect(totalsOf(f)).toMatchObject({ uniqueLines: 25, lines: 150 });
    expect(totalsOf(f, { confidence: 'both' }).uniqueLines).toBe(35);
    expect(totalsOf(f, { attempts: true }).uniqueLines).toBe(35);
    expect(summarize(f, {}).excluded).toEqual({ retryAgents: 1, skepticAgents: 0, inferredFragments: 1 });
    expect(totalsOf(f, { dim: 'bugs' })).toMatchObject({ uniqueLines: 5, lines: 50, filesInScope: 1 });
    expect(totalsOf(f, { dim: 'security', shard: 2 })).toMatchObject({ uniqueLines: 10, lines: 100 });
    expect(totalsOf(f, { agent: 'two' }).uniqueLines).toBe(10);
  });

  it('keeps uncertain, older and outside-scope reads as separate effort, with no rename inference', () => {
    const f = facts(
      run({
        id: 'r1', files: [{ path: A, lines: 100 }, { path: 'old.ts', lines: 40 }, { path: 'out.ts', lines: 10, inventory: 'outside' }],
        agents: [{ id: 'one', calls: read(A, [1, 10]).concat(read('old.ts', [1, 40]), read('out.ts', [1, 10])) }],
      }),
      run({
        id: 'r2', files: [{ path: A, lines: 100, state: 'uncertain' }, { path: 'new.ts', lines: 40 }],
        agents: [{ id: 'two', calls: read(A, [1, 50], [1, 50]).concat(read('new.ts', [1, 4])) }],
      }),
    );
    const anchor = summarize(f, {});
    expect(anchor.totals).toMatchObject({ lines: 40, uniqueLines: 4, occurrences: 4, filesInScope: 1 });
    expect(anchor.uncertain).toEqual({ files: 1, calls: 2, occurrences: 100, uniqueLines: 50 });
    expect(anchor.versions.excludedFiles).toBe(1);
    expect(anchor.outsideScope).toMatchObject({ files: 3, occurrences: 60 });
    const all = summarize(f, { versions: 'all' });
    expect(all.totals).toMatchObject({ lines: 180, uniqueLines: 54, occurrences: 54, filesInScope: 3 });
    expect(all.uncertain.occurrences).toBe(100);
    expect(all.outsideScope).toEqual({ files: 1, calls: 1, occurrences: 10, uniqueLines: 10 });
  });

  it('shows an out-of-scope read as outside effort, never as an uncertain version', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 10 }, { path: 'out.ts', lines: 40, inventory: 'outside' }], shards: { 'security:1': [A] },
      agents: [{ id: 'one', calls: read(A, [1, 10]).concat(read('out.ts', [1, 7])) }],
    }));
    for (const filters of [{}, { dim: 'security' }, { versions: 'all' as const }]) {
      const s = summarize(f, filters);
      expect(s.outsideScope).toEqual({ files: 1, calls: 1, occurrences: 7, uniqueLines: 7 });
      expect(s.uncertain).toEqual({ files: 0, calls: 0, occurrences: 0, uniqueLines: 0 });
      expect(s.versions.excludedFiles).toBe(0);
    }
    expect(summarize(f, {}).dimensions[0].shards[0].incidentalLines).toBe(7);
  });

  it('does not count an uncertain run of a confirmed version as a run of it', () => {
    const at = (id: string, state: string) => run({ id, files: [{ path: A, lines: 10, state }], agents: [{ id, calls: read(A, [1, 10]) }] });
    expect(totalsOf(facts(at('r1', 'uncertain'), at('r2', 'confirmed')))).toMatchObject({ runs: 1, agents: 1, occurrences: 10 });
  });

  it('keeps the assigned-without-read denominators to the listed versions', () => {
    const at = (id: string, s: string) => run({ id, files: [{ path: A, lines: 10, sha: s }], shards: { 'security:1': [A] }, agents: [{ id }] });
    const f = facts(at('r1', 'a'), at('r2', 'b'));
    expect(totalsOf(f).assignedWithoutRead).toEqual({ count: 1, targetsWithTrace: 1, targets: 1 });
    expect(totalsOf(f, { versions: 'all' }).assignedWithoutRead).toEqual({ count: 2, targetsWithTrace: 2, targets: 2 });
  });

  it('does not touch an empty file by a failed read', () => {
    const f = facts(run({ id: 'r1', files: [{ path: 'e.ts', lines: 0 }], agents: [{ id: 'one', calls: [{ outcome: 'failed', path: 'e.ts' }] }] }));
    expect(totalsOf(f)).toMatchObject({ filesTouched: 0, calls: 0 });
  });

  it('touches an empty file and renders zero denominators as null', () => {
    const f = facts(run({ id: 'r1', files: [{ path: 'e.ts', lines: 0 }], agents: [{ id: 'one', calls: [{ outcome: 'empty', path: 'e.ts' }] }] }));
    expect(totalsOf(f)).toMatchObject({ filesInScope: 1, filesTouched: 1, lines: 0, coverage: null, repeatShare: null, calls: 1 });
  });

  it('counts a failed or unsupported call as an attempt only', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 10 }], agents: [{ id: 'one', calls: [{ outcome: 'failed', path: A }, { outcome: 'unsupported' }] }],
    }));
    expect(totalsOf(f)).toMatchObject({ calls: 0, filesTouched: 0, failedCalls: 1, unsupportedCalls: 1 });
  });

  it('includes usage once per agent and says when it is partial', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 10 }],
      agents: [{ id: 'one', calls: read(A, [1, 2], [3, 4]) }, { id: 'none', k: 2, tokens: null }, { id: 'retry', attempt: 2, accepted: false, tokens: 5 }],
    }));
    const s = summarize(f, {});
    expect(s.usage).toEqual({ input: 10, cacheRead: 10, cacheCreation: 10, output: 10, agents: 2, agentsWithoutUsage: 1, partial: true });
    expect(s.allAttemptUsage).toMatchObject({ input: 15, agents: 3 });
  });

  it('marks every numerator a lower bound and returns no repeat share under partial evidence', () => {
    const f = facts(run({
      id: 'r1', files: [{ path: A, lines: 10 }, { path: 'b.ts', lines: 10 }], shards: { 'security:1': [A], 'security:2': ['b.ts'] },
      agents: [{ id: 'one', calls: read(A, [1, 5], [1, 5]) }],
    }));
    const s = summarize(f, {});
    expect(s.status).toBe('partial');
    expect(s.totals).toMatchObject({ lowerBound: true, repeatShare: null, repeated: 5, shards: { expected: 2, complete: 1 } });
    expect(s.totals!.assignedWithoutRead).toEqual({ count: 0, targetsWithTrace: 1, targets: 2 });
  });

  it('keeps missing runs beside the totals, and gives no anchor comparison when the anchor has none', () => {
    const f = facts(run(second()), { runId: 'r3', state: 'rejected', code: 'digest-mismatch' });
    const s = summarize(f, {});
    expect(s).toMatchObject({ status: 'rejected', code: 'digest-mismatch', comparison: 'anchor-unavailable', totals: null, preview: null, dimensions: [] });
    expect(s.runs).toEqual({ included: ['r2'], missing: [{ runId: 'r3', round: null, file: null, state: 'rejected', code: 'digest-mismatch' }] });
    expect(totalsOf(f, { versions: 'all' })).toMatchObject({ uniqueLines: 10, lowerBound: true });
    expect(summarize(facts({ runId: 'r3', state: 'pending' }), { versions: 'all' })).toMatchObject({ status: 'pending', totals: null });
  });

  it('counts a reused round once', () => {
    const f = golden([second()]);
    f.runs.push(f.runs[1]);
    expect(summarize(f, {}).runs.included).toEqual(['r1', 'r2']);
    expect(totalsOf(f).occurrences).toBe(311);
  });

  it('returns plain data', () => {
    const s = summarize(golden(), {});
    expect(structuredClone(s)).toEqual(s);
    expect(s).toMatchObject({ status: 'ok', anchorRunId: 'r1', parentSession: 'parent-r1', verificationCommand: 'verify x' });
  });
});

// ---- the anchor's plan ----------------------------------------------------------------------------------------------------------------------------

describe('dimension and shard rows', () => {
  const f = facts(run({
    id: 'r1', files: [{ path: A, lines: 100 }, { path: 'b.ts', lines: 50 }, { path: 'c.ts', lines: 9000 }], shards: { 'security:1': [A, 'b.ts'] },
    decisions: [
      { path: A, dim: 'security', expected_disposition: 'read', ledger_lines: 80 }, { path: 'b.ts', dim: 'security' },
      { path: 'c.ts', dim: 'security', bucket: 'deferred', budget_units: 0 },
    ],
    agents: [{ id: 'one', calls: read(A, [1, 10], [1, 10]).concat(read('c.ts', [1, 7])) }, { id: 'retry', attempt: 2, accepted: false }],
  }));

  it('shows the plan against what was observed', () => {
    const [dim] = summarize(f, {}).dimensions;
    expect(dim).toMatchObject({
      dim: 'security', files: 2, units: 150, picked: 2, deferred: 1, deferredUnits: 4000, pickedShare: 150 / 4150, uniqueLines: 17,
      ledger: { creditedFiles: 1, ledgerLines: 80 },
    });
    expect(dim.shards).toEqual([expect.objectContaining({
      k: 1, trace: 'complete', assignedFiles: 2, units: 150, dispatchBytes: 100, uniqueLines: 10, repeated: 10, incidentalLines: 7, missedTargets: 1,
      agent: expect.objectContaining({ agentId: 'one', sessionId: 's-one', tokens: { input: 10, cacheRead: 10, cacheCreation: 10, output: 10 } }),
      otherAttempts: [expect.objectContaining({ agentId: 'retry' })],
    })]);
  });

  it('lists every verification agent of the run beside the plan, in no shard and whatever the filters', () => {
    const v = facts(run({
      id: 'r1', files: [{ path: A, lines: 20 }], shards: { 'security:1': [A], 'bugs:1': [A] },
      agents: [
        { id: 'one', calls: read(A, [1, 10]) }, { id: 'retry', attempt: 2, accepted: false },
        // The shape the skill writes: a verification agent belongs to no dimension and no shard.
        { id: 'sk-2', role: 'skeptic', dim: null, k: null, accepted: false, calls: read(A, [1, 10]) },
        { id: 'sk-1', role: 'skeptic', dim: 'security', k: 1, accepted: false },
      ],
    }));
    const every: CoverageFilters[] = [{}, { dim: 'bugs' }, { dim: 'security', shard: 1 }, { agent: 'one' }, { verification: true, attempts: true }];
    for (const filters of every) expect(summarize(v, filters).verificationAgents.map((a) => a.agentId)).toEqual(['sk-2', 'sk-1']);
    expect(summarize(v, {}).verificationAgents[0]).toEqual({
      agentId: 'sk-2', role: 'skeptic', attempt: 1, accepted: false, status: 'captured', sessionId: 's-sk-2', pairedWith: null,
      tokens: { input: 10, cacheRead: 10, cacheCreation: 10, output: 10 },
    });
    const [shard] = summarize(v, { verification: true }).dimensions.find((d) => d.dim === 'security')!.shards;
    expect(shard.otherAttempts.map((a) => a.agentId)).toEqual(['retry']);
  });

  it('lists no verification agent when the anchor has no evidence', () => {
    const older = run({ id: 'r1', files: [{ path: A, lines: 20 }], agents: [{ id: 'sk', role: 'skeptic', dim: null, k: null }] });
    const missing: SelectedFacts['runs'][number] = { runId: 'r2', state: 'missing' };
    expect(summarize(facts(older, missing), {}).verificationAgents).toEqual([]);
  });

  it('summarizes the preview, with no zeros when there is none', () => {
    expect(summarize(f, {}).preview).toMatchObject({ totals: null, files: null, shards: null });
    const g = structuredClone(f);
    const rows = (g.runs[0] as { evidence: EvidenceRows }).evidence;
    rows.run.preview_status = 'available';
    rows.decisions.push({ phase: 'next', dim: 'security', file_id: 1, bucket: 'sample' }, { phase: 'next', dim: 'security', file_id: 3, bucket: 'unread' });
    rows.shards.push({ phase: 'next', dim: 'security', k: 1 });
    expect(summarize(g, {}).preview).toMatchObject({ status: 'available', files: 2, shards: 1, totals: { sample: 1, unread: 1, deferred: 0 } });
    // A second dimension picks a file the first one picked: three picks, still two files.
    rows.decisions.push({ phase: 'next', dim: 'bugs', file_id: 1, bucket: 'changed' });
    expect(summarize(g, {}).preview).toMatchObject({ files: 2, totals: { changed: 1, sample: 1, unread: 1 } });
  });
});

// ---- paired auditors ------------------------------------------------------------------------------------------------------------------------------

describe('a paired auditor', () => {
  const both = facts(pairedRun());
  const half = facts(pairedRun((rows) => (rows.agents[0].pair_accepted = false)));
  /** The shard cards, as `dim k`. */
  const cards = (f: SelectedFacts, filters: CoverageFilters = {}) =>
    new Map(summarize(f, filters).dimensions.flatMap((d) => d.shards).map((s) => [`${s.dim} ${s.k}`, s]));
  const at = (s: Signal) => [s.path, s.dim, s.shard];
  /** The unique lines, which tell the files apart by their lengths: a 100, b 100, c 70, d 50, e 30. */
  const lines = (f: SelectedFacts, filters: CoverageFilters) => totalsOf(f, filters).uniqueLines + summarize(f, filters).outsideScope.uniqueLines;

  it('fills both of its shards', () => {
    const summary = summarize(both, {});
    expect(summary.status).toBe('ok');
    expect(of(both, 'missing_evidence')).toEqual([]);
    expect([...cards(both)].map(([key, s]) => [key, s.trace, s.uniqueLines, s.incidentalLines, s.repeated, s.missedTargets])).toEqual([
      ['architecture 1', 'complete', 200, 50, 0, 0], ['bugs 1', 'complete', 30, 0, 0, 0], ['bugs 2', 'complete', 170, 50, 0, 0],
    ]);
    expect(summary.dimensions.map((d) => [d.dim, d.uniqueLines])).toEqual([['architecture', 200], ['bugs', 200]]);
  });

  it('names the other shard on each card', () => {
    const found = cards(both);
    expect(found.get('architecture 1')!.agent).toMatchObject({ agentId: 'pair', accepted: true, pairedWith: { dim: 'bugs', k: 2 } });
    expect(found.get('bugs 2')!.agent).toMatchObject({ agentId: 'pair', accepted: true, pairedWith: { dim: 'architecture', k: 1 } });
    expect(found.get('bugs 1')!.agent).toMatchObject({ agentId: 'bugs-1', pairedWith: null });
  });

  it('counts its lines and its tokens once in the run', () => {
    const { totals, outsideScope, usage } = summarize(both, {});
    expect(totals).toMatchObject({
      uniqueLines: 300, occurrences: 300, repeated: 0, agents: 2, repeats: { withinAgent: 0, betweenAgents: 0, acrossDimensions: 0, acrossRuns: 0 },
    });
    expect(outsideScope).toMatchObject({ files: 1, uniqueLines: 50, occurrences: 50 });
    expect(usage).toMatchObject({ input: 20, cacheRead: 40, cacheCreation: 60, output: 80, agents: 2 });
  });

  it('is outside its assignment only for a file on neither list', () => {
    expect(of(both, 'outside_assignment').map(at)).toEqual([['d.ts', 'architecture', 1], ['d.ts', 'bugs', 2]]);
  });

  it('leaves the files only its other dimension lists out of a filtered count', () => {
    expect(lines(both, { dim: 'bugs' })).toBe(100 + 70 + 50 + 30);
    expect(lines(both, { dim: 'bugs', shard: 2 })).toBe(100 + 70 + 50);
    expect(lines(both, { dim: 'bugs', shard: 1 })).toBe(30);
    expect(lines(both, { dim: 'architecture' })).toBe(100 + 100 + 50);
    expect(lines(both, { agent: 'pair' })).toBe(100 + 100 + 70 + 50);
    expect([...cards(both, { agent: 'pair' })].map(([key, s]) => [key, s.uniqueLines])).toEqual([['architecture 1', 200], ['bugs 1', 0], ['bugs 2', 170]]);
  });

  it('shows the signals of both shards under its agent filter', () => {
    const f = facts(pairedRun((rows) => (rows.agents[0].status = 'missing')));
    expect(summarize(f, { agent: 'pair' })).toMatchObject({ status: 'partial', signals: { missing_evidence: 4 } });
    expect(totalsOf(f, { agent: 'pair' }).shards).toEqual({ expected: 2, complete: 0 });
    expect(summarize(f, { agent: 'bugs-1' })).toMatchObject({ status: 'ok', signals: { missing_evidence: 0 } });
  });

  it('is another attempt of the shard whose half was not accepted', () => {
    expect(of(half, 'missing_evidence').map(at)).toEqual([['a.ts', 'bugs', 2], ['c.ts', 'bugs', 2]]);
    const found = cards(half);
    expect(found.get('architecture 1')).toEqual(cards(both).get('architecture 1'));
    expect(found.get('bugs 2')).toMatchObject({ trace: 'missing', agent: null, uniqueLines: 0, incidentalLines: 0 });
    expect(found.get('bugs 2')!.otherAttempts).toMatchObject([{ agentId: 'pair', accepted: false, pairedWith: { dim: 'architecture', k: 1 } }]);
    expect(lines(half, { dim: 'bugs' })).toBe(30);
    expect(lines(half, { dim: 'bugs', attempts: true })).toBe(100 + 70 + 50 + 30);
    expect(summarize(half, { dim: 'bugs' }).excluded.retryAgents).toBe(1);
    // Without a dimension its other half still counts, so the agent is both read from and named as a retry left out.
    expect(summarize(half, {}).excluded.retryAgents).toBe(1);
    expect(summarize(half, { agent: 'pair' }).excluded.retryAgents).toBe(1);
    expect(summarize(half, { dim: 'architecture' }).excluded.retryAgents).toBe(0);
    expect(summarize(half, { attempts: true }).excluded.retryAgents).toBe(0);
    expect(summarize(both, {}).excluded.retryAgents).toBe(0);
    // c is only on the list of the half that was not accepted, so no accepted read of it exists.
    expect([lines(half, {}), lines(half, { attempts: true })]).toEqual([100 + 100 + 50 + 30, 350]);
    expect(of(half, 'outside_assignment').map(at)).toEqual([['d.ts', 'architecture', 1]]);
  });

  it.each(['architecture', 'bugs'])('is a reader group of its own beside an ordinary auditor of %s', (dim) => {
    const f = facts(pairedRun((rows) => {
      Object.assign(rows.agents[1], { dim, k: dim === 'bugs' ? 1 : 2 });
      readWhole(rows, 'bugs-1', 'a.ts');
    }));
    expect(totalsOf(f)).toMatchObject({ repeated: 100, repeats: { withinAgent: 0, betweenAgents: 0, acrossDimensions: 100, acrossRuns: 0 } });
    expect(of(f, 'overlap').map((s) => [s.path, s.dim, s.reason, s.count])).toEqual([['a.ts', dim, 'read', 100]]);
  });

  it('is in one reader group with another pair of its dimensions, whichever half of that one was accepted', () => {
    const second = { role: 'auditor', attempt: 1, accepted: true, status: 'captured', input_tokens: 1, cache_read: 1, cache_creation: 1, output_tokens: 1 };
    const halves = [{ dim: 'architecture', k: 2, pair_dim: 'bugs', pair_k: 1 }, { dim: 'bugs', k: 1, pair_dim: 'architecture', pair_k: 2 }];
    for (const [i, half] of halves.entries()) {
      const f = facts(pairedRun((rows) => {
        rows.agents.push({ ...second, ...half, agent_id: 'pair-2', session_id: 's-pair-2', pair_accepted: i === 0 });
        readWhole(rows, 'pair-2', 'a.ts');
      }));
      expect(totalsOf(f)).toMatchObject({ repeated: 100, repeats: { withinAgent: 0, betweenAgents: 100, acrossDimensions: 0, acrossRuns: 0 } });
    }
  });

  it('raises a file it read twice once, under its first shard the file counts for', () => {
    const twice = (path: string) => of(facts(pairedRun((rows) => readWhole(rows, 'pair', path))), 'repeated_within_agent').map((s) => [...at(s), s.count]);
    expect(twice('a.ts')).toEqual([['a.ts', 'architecture', 1, 100]]);
    expect(twice('c.ts')).toEqual([['c.ts', 'bugs', 2, 70]]);
  });

  it('has one label, naming both shards', () => {
    const pair = { role: 'auditor', dim: 'architecture', k: 1, pair_dim: 'bugs', pair_k: 2 };
    expect(readerLabel({ ...pair, attempt: 1 })).toBe('architecture · 1 + bugs · 2');
    // Stored the other way round when only the bugs half was accepted; still the same reader.
    expect(readerLabel({ role: 'auditor', dim: 'bugs', k: 2, pair_dim: 'architecture', pair_k: 1, attempt: 1 })).toBe('architecture · 1 + bugs · 2');
    expect(readerLabel({ ...pair, attempt: 2 })).toBe('architecture · 1 + bugs · 2 · retry 2');
  });
});

// ---- readers and strip ----------------------------------------------------------------------------------------------------------------------------

describe('bands and readers', () => {
  it('puts a count in the bucket the strip, the rail and the legend share', () => {
    expect([null, 0, 1, 2, 3, 4, 9, 10].map(bucketOf)).toEqual(['unknown', '0', '1', '2-3', '2-3', '4-9', '4-9', '10+']);
  });

  it('splits adjacent ranges of two readers, not of one', () => {
    expect(bands(100, [span('security · 1', 1, 50), span('fe-be · 1', 51, 100)]).map(brief)).toEqual([
      [1, 50, 1, 1, 'security · 1 x1'], [51, 100, 1, 1, 'fe-be · 1 x1'],
    ]);
    expect(bands(20, [span('x', 1, 10), span('x', 11, 20)]).map(brief)).toEqual([[1, 20, 1, 1, 'x x1']]);
  });

  it('orders readers by occurrences then label', () => {
    const spans = [span('security · 1', 1, 10), span('security · 1', 1, 10), span('fe-be · 1', 5, 15)];
    expect(bands(15, spans).map(brief)).toEqual([
      [1, 4, 2, 1, 'security · 1 x2'], [5, 10, 3, 1, 'security · 1 x2, fe-be · 1 x1'], [11, 15, 1, 1, 'fe-be · 1 x1'],
    ]);
    expect(bands(5, [span('b', 1, 5), span('a', 1, 5)])[0].readers.map((r) => r.reader)).toEqual(['a', 'b']);
  });

  it('sums one reader across runs', () => {
    expect(bands(10, [span('x', 1, 10, 'r1'), span('x', 1, 10, 'r2')]).map(brief)).toEqual([[1, 10, 2, 2, 'x x2']]);
  });

  it('marks a band whose reads are all inferred, and ends a band where that changes', () => {
    const adjacent = bands(30, [span('x', 1, 10), span('x', 11, 20, 'r1', 'inferred')]);
    expect(adjacent.map((b) => [b.lo, b.hi, b.occurrences, b.inferred])).toEqual([[1, 10, 1, false], [11, 20, 1, true], [21, 30, 0, false]]);
    const both = bands(10, [span('x', 1, 10, 'r1', 'inferred'), span('y', 6, 10)]);
    expect(both.map((b) => [b.lo, b.hi, b.inferred])).toEqual([[1, 5, true], [6, 10, false]]);
  });

  it('labels a retry and a skeptic as separate readers', () => {
    expect(readerLabel({ role: 'auditor', dim: 'security', k: 1, attempt: 1 })).toBe('security · 1');
    expect(readerLabel({ role: 'auditor', dim: 'security', k: null, attempt: 2 })).toBe('security · 1 · retry 2');
    expect(readerLabel({ role: 'skeptic', dim: 'security', k: null, attempt: 1 })).toBe('security · skeptic');
  });

  it('handles empty and very long files without an array per line', () => {
    expect(bands(0, [])).toEqual([]);
    expect(bands(100_000, [span('x', 99_999, 200_000)]).map((b) => [b.lo, b.hi, b.occurrences])).toEqual([[1, 99_998, 0], [99_999, 100_000, 1]]);
  });
});

describe('strip', () => {
  const spans = [span('security · 1', 1, 100), span('security · 1', 50, 150), span('security · 1', 1, 100)];

  it('draws the golden file in 40 slices', () => {
    expect(strip(200, bands(200, spans), 40)).toEqual([...Array(20).fill('2-3'), ...Array(10).fill('1'), ...Array(10).fill('0')]);
  });

  it('has one slice per line under the slice count, and none for an empty file', () => {
    expect(strip(10, bands(10, []), 40)).toEqual(Array(10).fill('0'));
    expect(strip(0, [], 40)).toEqual([]);
  });

  it('breaks ties to the lower count', () => {
    expect(strip(4, bands(4, [span('x', 3, 4)]), 1)).toEqual(['0']);
    expect(strip(4, bands(4, Array.from({ length: 4 }, () => span('x', 1, 4)).concat(Array.from({ length: 6 }, () => span('x', 3, 4)))), 1)).toEqual(['4-9']);
  });

  it('draws unread lines of a file with missing evidence as unknown, which wins a tie', () => {
    const b = unknownBands(bands(4, [span('x', 3, 4)]));
    expect(b.map((x) => x.occurrences)).toEqual([null, 1]);
    expect(strip(4, b, 1)).toEqual(['unknown']);
    expect(strip(4, b, 40)).toEqual(['unknown', 'unknown', '1', '1']);
  });
});

// ---- signals --------------------------------------------------------------------------------------------------------------------------------------

const one = (over: Partial<RunSpec> = {}): RunSpec => ({
  id: 'r1', files: [{ path: A, lines: 10 }, { path: 'b.ts', lines: 10 }], shards: { 'security:1': [A] }, ...over,
});

describe('signals', () => {
  it('missing evidence: an unreported shard, an unavailable or unparsed transcript and a missing run', () => {
    const shape = (spec: Partial<RunSpec>) => of(facts(run(one(spec))), 'missing_evidence').map((s) => [s.reason, s.dim, s.shard, s.path]);
    expect(shape({})).toEqual([['no_accepted_attempt', 'security', 1, A]]);
    expect(shape({ agents: [{ id: 'g', status: 'unavailable' }] })).toEqual([['transcript_missing', 'security', 1, A]]);
    expect(shape({ agents: [{ id: 'g' }], issues: [{ code: 'record_malformed', agent: 'g' }] })).toEqual([['parse_failed', 'security', 1, A]]);
    expect(shape({ agents: [{ id: 'g' }] })).toEqual([]);
    expect(of(facts({ runId: 'gone', state: 'missing' }, run(one({ agents: [{ id: 'g' }] }))), 'missing_evidence')).toEqual([
      expect.objectContaining({ reason: 'run_missing', runId: 'gone', path: null }),
    ]);
  });

  describe('evidence gaps with no shard row to carry them', () => {
    /** A complete security shard beside whatever `over` adds: a dimension dispatched as one file with no shard row, or a run-level gap. */
    const beside = (over: Partial<RunSpec>) => facts(run(one({ agents: [{ id: 'g', calls: read(A, [1, 10]) }], ...over })));
    const unsharded = (agent: Partial<AgentSpec> | null, code: string | null) =>
      beside({
        dims: [{ dim: 'db', dispatch_state: 'created' }], issues: code ? [{ code, dim: 'db' }] : [],
        agents: [{ id: 'g', calls: read(A, [1, 10]) }, ...(agent ? [{ id: 'd', dim: 'db', k: null, ...agent }] : [])],
      });
    const expectGap = (f: SelectedFacts, gap: [string, string | null, number | null], shards: { expected: number; complete: number }) => {
      const s = summarize(f, {});
      expect(s.status).toBe('partial');
      expect(s.totals).toMatchObject({ lowerBound: true, repeatShare: null, shards });
      expect(of(f, 'missing_evidence').map((x) => [x.reason, x.dim, x.shard])).toEqual([gap]);
      expect(s.signals.missing_evidence).toBe(1);
    };

    it('sees an unsharded dispatch with evidence_missing', () => {
      expectGap(unsharded(null, 'evidence_missing'), ['no_accepted_attempt', 'db', 1], { expected: 2, complete: 1 });
    });

    it('sees an unsharded dispatch with evidence_unavailable or an unparsed transcript', () => {
      expectGap(unsharded({ status: 'unavailable' }, 'evidence_unavailable'), ['transcript_missing', 'db', 1], { expected: 2, complete: 1 });
      const bad = unsharded({}, null);
      (bad.runs[0] as { evidence: EvidenceRows }).evidence.issues.push({
        ordinal: 1, code: 'record_malformed', phase: 'actual', dim: 'db', k: null, file_id: null, agent_id: 'd',
      });
      expectGap(bad, ['parse_failed', 'db', 1], { expected: 2, complete: 1 });
    });

    it('marks the dimension whose transcript is missing, though it assigned no file, and no other', () => {
      const marked = (f: SelectedFacts, filters: CoverageFilters = {}) =>
        summarize(f, filters).dimensions.filter((d) => d.traceMissing).map((d) => d.dim);
      expect(marked(unsharded(null, 'evidence_missing'))).toEqual(['db']);
      expect(marked(unsharded({ status: 'unavailable' }, 'evidence_unavailable'))).toEqual(['db']);
      expect(marked(unsharded({}, null))).toEqual([]);
    });

    it('lists a run with no dispatch facts or no plan', () => {
      for (const code of ['dispatch_facts_missing', 'plan_missing']) {
        expectGap(beside({ issues: [{ code }] }), [code, null, null], { expected: 1, complete: 1 });
      }
    });

    it('counts a single unnumbered shard once', () => {
      expect(of(facts(run(one({ issues: [{ code: 'evidence_missing', dim: 'security' }] }))), 'missing_evidence')).toHaveLength(1);
    });
  });

  describe('a census-only dimension', () => {
    // The scheduler keeps its raw shards, picks and charges, and dispatches nobody.
    const censusRun = (id: string): RunSpec => ({
      id, files: [{ path: A, lines: 10 }], shards: { 'tests:1': [A], 'tests:2': [A] }, dims: [{ dim: 'tests', census_only: true }],
      decisions: [{ path: A, dim: 'tests', prior_kind: 'read', prior_version: 'v-a' }],
    });

    it('raises no anomaly and charges nobody', () => {
      const f = facts(run(censusRun('r1')), run(censusRun('r2')));
      expect(signals(f)).toEqual([]);
      const s = summarize(f, {});
      expect(s.status).toBe('ok');
      expect(s.totals).toMatchObject({ shards: { expected: 0, complete: 0 }, assignedWithoutRead: { count: 0, targetsWithTrace: 0, targets: 0 } });
      const [dim] = s.dimensions;
      expect(dim).toMatchObject({ censusOnly: true, files: 0, units: 0, picked: 0, deferred: 0, deferredUnits: 0, pickedShare: null });
      expect(dim.shards.map((x) => [x.k, x.trace, x.assignedFiles, x.units, x.missedTargets])).toEqual([
        [1, 'not_dispatched', 0, 0, null], [2, 'not_dispatched', 0, 0, null],
      ]);
    });

    const preview = (censusOnly: boolean | null, alsoSecurity: boolean) => {
      const f = facts(run(censusRun('r1')));
      const rows = (f.runs[0] as { evidence: EvidenceRows }).evidence;
      rows.run.preview_status = censusOnly === null ? 'partial' : 'available';
      for (const dim of alsoSecurity ? ['tests', 'security'] : ['tests']) {
        rows.dimensions.push({ phase: 'next', dim, census_only: dim === 'tests' ? censusOnly : false });
        rows.decisions.push({ phase: 'next', dim, file_id: 1, bucket: 'unread', budget_units: 10 });
        rows.shards.push({ phase: 'next', dim, k: 1 });
      }
      return summarize(f, {}).preview!;
    };

    it('is left out of the preview', () => {
      expect(preview(true, true)).toMatchObject({ files: 1, shards: 1, totals: { unread: 1 } });
    });

    it('has no forecast in the preview when nobody knows whether it dispatches', () => {
      expect(preview(null, true)).toMatchObject({ files: 1, shards: 1, totals: { unread: 1 }, reasons: [{ code: 'tests_override_unknown', dim: 'tests' }] });
      expect(preview(null, false)).toMatchObject({ files: null, shards: null, totals: null });
    });
  });

  it('assigned with no observed read: only a charged nonempty target with a complete trace', () => {
    const spec = (over: Partial<RunSpec>) => of(facts(run(one({ agents: [{ id: 'g' }], ...over }))), 'assigned_no_read').map((s) => s.path);
    expect(spec({})).toEqual([A]);
    expect(spec({ agents: [{ id: 'g', calls: [[[A, 1, 1, 'inferred']]] }] })).toEqual([]);
    expect(spec({ decisions: [{ path: A, dim: 'security', grep_hit: false, budget_units: 0 }] })).toEqual([]);
    expect(spec({ agents: [] })).toEqual([]);
    expect(spec({ dims: [{ dim: 'security', census_only: true }] })).toEqual([]);
    expect(spec({ files: [{ path: A, lines: 0 }], shards: { 'security:1': [A] } })).toEqual([]);
  });

  it('a file assigned twice but read once is one overlap by assignment, and no read miss for its reader', () => {
    const f = facts(run(one({ shards: { 'security:1': [A], 'security:2': [A] }, agents: [{ id: 'g', calls: read(A, [1, 10]) }, { id: 'h', k: 2 }] })));
    expect(of(f, 'overlap').map((s) => [s.reason, s.path, s.count])).toEqual([['assigned', A, 2]]);
    expect(of(f, 'assigned_no_read').map((s) => [s.shard, s.agentId])).toEqual([[2, 'h']]);
  });

  it('overlap by reading: two shards of a dimension on the same lines, not two dimensions', () => {
    const f = facts(run(one({
      agents: [{ id: 'g', calls: read(A, [1, 6]) }, { id: 'h', k: 2, calls: read(A, [4, 10]) }, { id: 'b', dim: 'bugs', calls: read(A, [1, 10]) }],
    })));
    expect(of(f, 'overlap').map((s) => [s.reason, s.dim, s.count])).toEqual([['read', 'security', 3]]);
  });

  it('repeated within an agent: most repeats first, then path', () => {
    const f = facts(run(one({ agents: [{ id: 'g', calls: read(A, [1, 2], [1, 2]).concat(read('b.ts', [1, 5], [1, 5])) }] })));
    expect(of(f, 'repeated_within_agent').map((s) => [s.path, s.count])).toEqual([['b.ts', 5], [A, 2]]);
    expect(of(facts(run(one({ agents: [{ id: 'g', calls: read(A, [1, 2], [3, 4]) }] }))), 'repeated_within_agent')).toEqual([]);
  });

  it('outside assignment: skipped, deferred, other shard and outside scope, a deferred path read incidentally', () => {
    const files = [A, 'skip.ts', 'defer.ts', 'other.ts', 'out.ts'].map((path) => ({ path, lines: 10 }));
    const f = facts(run({
      id: 'r1', files, shards: { 'security:1': [A], 'security:2': ['other.ts'] },
      decisions: [
        { path: A, dim: 'security' }, { path: 'other.ts', dim: 'security' }, { path: 'skip.ts', dim: 'security', bucket: 'skipped' },
        { path: 'defer.ts', dim: 'security', bucket: 'deferred' },
      ],
      agents: [{ id: 'g', calls: files.map((x) => [[x.path, 1, 2] as [string, number, number]]) }, { id: 'h', k: 2, calls: read('other.ts', [1, 10]) }],
    }));
    expect(of(f, 'outside_assignment').map((s) => [s.path, s.reason])).toEqual([
      ['defer.ts', 'deferred'], ['other.ts', 'other_shard'], ['out.ts', 'outside_scope'], ['skip.ts', 'skipped'],
    ]);
  });

  it('ledger discrepancy: an entry that differs from the expected disposition, or changed dry-run statistics', () => {
    const spec = (decision: Partial<DecisionRow>, issues: RunSpec['issues'] = []) =>
      of(facts(run(one({ decisions: [{ path: A, dim: 'security', ...decision }], issues }))), 'ledger_discrepancy').map((s) => [s.reason, s.path]);
    expect(spec({ expected_disposition: 'read', resulting_kind: 'listed' })).toEqual([['outcome_mismatch', A]]);
    expect(spec({ expected_disposition: 'retained', resulting_kind: null })).toEqual([['outcome_mismatch', A]]);
    expect(spec({ expected_disposition: 'read', resulting_kind: 'read' })).toEqual([]);
    expect(spec({ expected_disposition: 'absent', resulting_kind: null })).toEqual([]);
    expect(spec({ expected_disposition: 'read', resulting_kind: 'listed' }, [{ code: 'ledger_outcome_mismatch', dim: 'security', path: A }])).toHaveLength(1);
    expect(spec({}, [{ code: 'dry_run_stats_changed', dim: 'security' }])).toEqual([['dry_run_stats_changed', null]]);
  });

  it('reassigned unchanged: a previously read version picked again, with the cause and charge', () => {
    const spec = (over: Partial<DecisionRow>) => of(facts(run(one({
      decisions: [{ path: A, dim: 'security', initial_reason: 'sample', cause: null, bucket: 'sample', prior_kind: 'read', prior_version: 'v-a', ...over }],
    }))), 'reassigned_unchanged');
    expect(spec({})).toEqual([expect.objectContaining({ path: A, reason: 'sample', cause: null, units: 10, shard: 1 })]);
    expect(spec({ prior_version: 'v-older' })).toEqual([]);
    expect(spec({ prior_kind: 'listed' })).toEqual([]);
    expect(spec({ bucket: 'skipped' })).toEqual([]);
  });

  describe('stuck', () => {
    const at = (id: string, bucket: string, over: Partial<FileSpec> = {}): RunSpec => ({
      id, files: [{ path: A, lines: 10, ...over }], decisions: [{ path: A, dim: 'security', bucket }],
    });
    const stuck = (...runs: (RunSpec | SelectedFacts['runs'][number])[]) =>
      of(facts(...runs.map((r) => ('state' in r ? r : run(r)))), 'stuck').map((s) => [s.reason, s.count, s.runIds!.join(' ')]);

    it('needs two runs in succession with the same outcome and bytes', () => {
      expect(stuck(at('r1', 'deferred'), at('r2', 'deferred'), at('r3', 'deferred'))).toEqual([['deferred_twice', 3, 'r1 r2 r3']]);
      expect(stuck(at('r1', 'unread'), at('r2', 'unread'))).toEqual([['unread_twice', 2, 'r1 r2']]);
      expect(stuck(at('r1', 'deferred'), at('r2', 'unread'))).toEqual([]);
    });

    it('breaks on a gap: missing evidence, unmeasured dimension, absent file, uncertain or changed-then-reverted bytes', () => {
      const ends = (middle: RunSpec | SelectedFacts['runs'][number]) => stuck(at('r1', 'deferred'), middle, at('r3', 'deferred'));
      expect(ends({ runId: 'r2', state: 'missing' })).toEqual([]);
      expect(ends({ id: 'r2', files: [{ path: A, lines: 10 }] })).toEqual([]);
      expect(ends({ id: 'r2', files: [], dims: [{ dim: 'security' }] })).toEqual([]);
      expect(ends(at('r2', 'deferred', { state: 'uncertain' }))).toEqual([]);
      expect(ends(at('r2', 'deferred', { sha: 'b' }))).toEqual([]);
    });

    it('counts reused evidence once, and is judged before the version filter', () => {
      const first = run(at('r1', 'deferred'));
      expect(stuck(first, first)).toEqual([]);
      const f = facts(run(at('r1', 'deferred')), run(at('r2', 'deferred')), run(at('r3', 'sample', { sha: 'b' })));
      expect(of(f, 'stuck')).toHaveLength(1);
      expect(summarize(f, {}).signals.stuck).toBe(0);
      expect(summarize(f, { versions: 'all' }).signals.stuck).toBe(1);
    });
  });

  it('counts signals under the dimension filter', () => {
    const f = facts(run(one({ shards: { 'security:1': [A], 'bugs:1': ['b.ts'] } })));
    expect(summarize(f, {}).signals.missing_evidence).toBe(2);
    expect(summarize(f, { dim: 'bugs' }).signals.missing_evidence).toBe(1);
  });
});
