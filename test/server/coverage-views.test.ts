import { fileDetail } from '../../server/src/coverage/file';
import { filesPage, type FilesPageQuery } from '../../server/src/coverage/files';
import { displayed, listedBy, summarize } from '../../server/src/coverage/metrics';
import { nextQuery } from '../../server/src/coverage/filters';
import { signals } from '../../server/src/coverage/signals';
import { type CoverageFilters, SIGNAL_CODES } from '../../shared/coverage';
import { differingFiles, nextPage, planShape } from '../../server/src/coverage/next';
import type { EvidenceRows, SelectedFacts } from '../../server/src/coverage/signals';
import { batch, type Batch, later, previewed } from '../coverage-seed';
import { pairedRun, readWhole } from '../paired-evidence';

/** A batch as the reader hands it over: the same tables, the run row alone. */
const rows = ({ runs, ...tables }: Batch) => ({ run: runs[0], ...tables }) as unknown as EvidenceRows;
const ingested = (runId: string, facts: Batch): SelectedFacts['runs'][number] => ({ runId, state: 'ingested', evidence: rows(facts) });
const facts = (...runs: SelectedFacts['runs']): SelectedFacts => ({ runs, loops: [], verificationCommand: 'verify x' });
const one = (edit: (b: Batch) => void = () => {}) => {
  const b = batch('e1', 'r1');
  edit(b);
  return facts(ingested('r1', b));
};
const page: FilesPageQuery = { offset: 0, limit: 100 };
/** One call per range of `src/a.js`, by the accepted auditor. */
const reads = (b: Batch, ...ranges: [number, number][]) => {
  b.events = ranges.map((_, i) => ({ agent_id: 'agent-1', tool_id: `t${i + 1}`, ordinal: i + 1, tool_kind: 'read', outcome: 'ok' }));
  b.event_files = ranges.map((_, i) => ({ agent_id: 'agent-1', tool_id: `t${i + 1}`, file_id: 1, kind: 'read' }));
  b.spans = ranges.map(([lo, hi], i) => ({ agent_id: 'agent-1', tool_id: `t${i + 1}`, fragment: 1, file_id: 1, lo, hi, confidence: 'observed' }));
};

describe('files', () => {
  it('lists each version with its strip and its counts, ties by path', () => {
    const list = filesPage(one(), {}, page);
    expect(list).toMatchObject({ status: 'ok', sort: 'repeats', total: 2, offset: 0, limit: 100 });
    expect(list.items[0]).toMatchObject({
      fileKey: 'e1:1', path: 'src/a.js', version: '1'.repeat(64), versionTag: null, lines: 10, evidence: 'complete', strip: Array(10).fill('1'),
      uniqueLines: 10, coverage: 1, calls: 1, repeated: 0, runs: 1, plan: [{ dim: 'bugs', shard: 1, bucket: 'unread', reason: null }], next: [],
    });
    expect(list.items[1]).toMatchObject({ path: 'src/b.js', strip: Array(20).fill('0'), uniqueLines: 0, coverage: 0, calls: 0, runs: 0 });
  });

  it('sorts by repeats first, lowest coverage first, and by path', () => {
    const f = one((b) => reads(b, [1, 10], [1, 5]));
    const paths = (sort: FilesPageQuery['sort']) => filesPage(f, {}, { ...page, sort }).items.map((i) => i.path);
    expect(filesPage(f, {}, page).items[0]).toMatchObject({ path: 'src/a.js', repeated: 5, calls: 2, strip: [...Array(5).fill('2-3'), ...Array(5).fill('1')] });
    expect(paths('coverage')).toEqual(['src/b.js', 'src/a.js']);
    expect(paths('lines')).toEqual(['src/b.js', 'src/a.js']);
    expect(paths('calls')).toEqual(['src/a.js', 'src/b.js']);
    expect(paths('path')).toEqual(['src/a.js', 'src/b.js']);
  });

  it('gives a reassigned file the cause and charge of the signal its reason comes from', () => {
    const f = one((b) => {
      b.dimensions.push({ phase: 'actual', dim: 'security', mode: 'full' });
      Object.assign(b.decisions[0], { initial_reason: 'rubric_or_tier', cause: 'rubric', budget_units: 300, prior_kind: 'read', prior_version: 'v1' });
      b.decisions.push({
        phase: 'actual', dim: 'security', file_id: 1, bucket: 'sample', initial_reason: 'sample', cause: null, budget_units: 40, prior_kind: 'read',
        prior_version: 'v1',
      });
    });
    const again = (filters: CoverageFilters) => filesPage(f, filters, { ...page, signal: 'reassigned_unchanged' }).items;
    expect(again({})).toMatchObject([{ path: 'src/a.js', signalReason: 'rubric_or_tier', signalCause: 'rubric', signalUnits: 300 }]);
    expect(again({ dim: 'security' })).toMatchObject([{ signalReason: 'sample', signalCause: null, signalUnits: 40 }]);
    // Only this signal has a cause and a charge to give.
    for (const other of [filesPage(f, {}, page), filesPage(f, {}, { ...page, signal: 'assigned_no_read' })]) {
      expect(other.items.length).toBeGreaterThan(0);
      for (const item of other.items) expect(Object.keys(item).filter((k) => k === 'signalCause' || k === 'signalUnits')).toEqual([]);
    }
  });

  it('pages, matches q as literal text and filters by a signal, naming its reason', () => {
    const f = one();
    expect(filesPage(f, {}, { offset: 1, limit: 1 })).toMatchObject({ total: 2, items: [{ path: 'src/b.js' }] });
    expect(filesPage(f, {}, { offset: 2, limit: 1 })).toMatchObject({ total: 2, items: [] });
    expect(filesPage(f, {}, { ...page, q: 'A.JS' }).items.map((i) => i.path)).toEqual(['src/a.js']);
    expect(filesPage(f, {}, { ...page, q: '.*' }).total).toBe(0);
    expect(filesPage(f, {}, { ...page, signal: 'assigned_no_read' }).items).toMatchObject([{ path: 'src/b.js', signalReason: 'no_observed_read' }]);
    expect(filesPage(f, {}, { ...page, signal: 'stuck' }).total).toBe(0);
  });

  it('draws unread lines as unknown where an assigned shard has no trace, never as never-read', () => {
    const list = filesPage(one((b) => (b.agents[0].status = 'missing')), {}, page);
    expect(list.status).toBe('partial');
    expect(list.items.map((i) => [i.path, i.evidence, i.strip[0]])).toEqual([['src/a.js', 'partial', '1'], ['src/b.js', 'partial', 'unknown']]);
  });

  it('tags two versions of one path, keys each by the newest run that lists it, and adds repeats across runs', () => {
    const changed = batch('e2', 'r2');
    changed.files[0].byte_sha256 = '9'.repeat(64);
    const f = facts(ingested('r1', batch('e1', 'r1')), ingested('r2', changed));
    expect(filesPage(f, { versions: 'all' }, { ...page, sort: 'path' }).items.map((i) => [i.fileKey, i.versionTag, i.runs, i.repeated])).toEqual([
      ['e1:1', '1111111', 1, 0], ['e2:1', '9999999', 1, 0], ['e2:2', null, 0, 0],
    ]);
    // The older version has no plan in this run.
    expect(filesPage(f, { versions: 'all' }, { ...page, q: 'a.js' }).items.map((i) => i.plan.length)).toEqual([0, 1]);
  });

  it('lists nothing when the anchor comparison is unavailable', () => {
    const f = facts(ingested('r1', batch('e1', 'r1')), { runId: 'r2', state: 'missing' });
    expect(filesPage(f, {}, page)).toMatchObject({ status: 'missing', total: 0, items: [] });
    expect(filesPage(f, { versions: 'all' }, page).total).toBe(2);
  });
});

describe('files under a signal filter', () => {
  /** The distinct files the displayed signals of one code name; an unconfirmed version is its run's alone, so its key tells it apart. */
  const named = (f: SelectedFacts, filters: CoverageFilters, code: string) => {
    const ran = f.runs.filter((r) => r.state === 'ingested');
    const last = f.runs[f.runs.length - 1];
    const anchor = last.state === 'ingested' ? (ran[ran.length - 1] as Parameters<typeof listedBy>[1]) : null;
    const found = displayed(signals(f), filters, anchor, listedBy(filters, anchor)).filter((s) => s.code === code && s.path !== null);
    return new Set(found.map((s) => (s.version === null ? s.fileKey : `${s.path}\0${s.version}`)));
  };

  /**
   * Two runs that together raise every signal naming a file: `a` is read twice and by both shards, `b` is assigned and never read, `c` is charged again
   * unchanged, `drift` changed while the run was on it, `vendor` is read outside the scope, and the `security` auditor left no trace of `a`.
   */
  const everything = (e: string, runId: string) => {
    const b = batch(e, runId);
    b.files.push(
      { file_id: 3, path: 'src/c.js', lines: 5, version: 'v3', byte_sha256: '3'.repeat(64), inventory_state: 'scoped', version_state: 'confirmed' },
      { file_id: 4, path: 'src/drift.js', lines: 8, version: 'v4', byte_sha256: '4'.repeat(64), inventory_state: 'scoped', version_state: 'uncertain' },
      { file_id: 5, path: 'vendor/x.js', lines: null, version: null, byte_sha256: null, inventory_state: 'outside', version_state: 'unmeasured' },
    );
    b.decisions.push(
      { phase: 'actual', dim: 'bugs', file_id: 3, bucket: 'sample', budget_units: 5, prior_kind: 'read', prior_version: 'v3', initial_reason: 'sample' },
      { phase: 'actual', dim: 'bugs', file_id: 4, bucket: 'unread', budget_units: 8, expected_disposition: 'read', resulting_kind: 'listed' },
      { phase: 'actual', dim: 'security', file_id: 1, bucket: 'unread', budget_units: 10 },
    );
    b.dimensions.push({ phase: 'actual', dim: 'security', mode: 'full' });
    b.shards.push({ phase: 'actual', dim: 'bugs', k: 2 }, { phase: 'actual', dim: 'security', k: 1 });
    b.assignments.push(
      { phase: 'actual', dim: 'bugs', k: 1, file_id: 3, position: 3 },
      { phase: 'actual', dim: 'bugs', k: 1, file_id: 4, position: 4 },
      { phase: 'actual', dim: 'bugs', k: 2, file_id: 1, position: 1 },
      { phase: 'actual', dim: 'security', k: 1, file_id: 1, position: 1 },
    );
    b.agents.push(
      { agent_id: 'agent-2', role: 'auditor', dim: 'bugs', k: 2, attempt: 1, accepted: true, status: 'captured' },
      { agent_id: 'agent-3', role: 'auditor', dim: 'security', k: 1, attempt: 1, accepted: true, status: 'missing' },
    );
    for (const [agent_id, tool_id, file_id, lo, hi] of [['agent-1', 't2', 1, 1, 4], ['agent-1', 't3', 5, 1, 2], ['agent-2', 't4', 1, 1, 10]] as const) {
      b.events.push({ agent_id, tool_id, ordinal: Number(tool_id.slice(1)), tool_kind: 'read', outcome: 'ok' });
      b.event_files.push({ agent_id, tool_id, file_id, kind: 'read' });
      b.spans.push({ agent_id, tool_id, fragment: 1, file_id, lo, hi, confidence: 'observed' });
    }
    return b;
  };
  const two = () => facts(ingested('r1', everything('e1', 'r1')), ingested('r2', everything('e2', 'r2')));
  const gone = () => facts(ingested('r1', everything('e1', 'r1')), { runId: 'r2', state: 'missing' });

  it('lists exactly the files each signal names, whatever the filters, and every row opens', () => {
    const cases: [SelectedFacts, CoverageFilters][] = [
      [two(), {}], [two(), { dim: 'bugs' }], [two(), { dim: 'bugs', shard: 2 }], [two(), { versions: 'all' }], [gone(), {}],
    ];
    expect(SIGNAL_CODES.filter((code) => named(two(), {}, code).size === 0)).toEqual([]);
    for (const [f, filters] of cases) {
      for (const signal of SIGNAL_CODES) {
        const list = filesPage(f, filters, { ...page, signal });
        expect([filters, signal, list.total]).toEqual([filters, signal, named(f, filters, signal).size]);
        for (const row of list.items) {
          const [e, id] = row.fileKey.split(':');
          expect(fileDetail(f, filters, { e, fileId: Number(id), offset: 0, limit: 1 })?.path).toBe(row.path);
          expect(row.signalReason).toEqual(expect.any(String));
        }
      }
    }
  });

  it('lists an assigned, unread file whose version is uncertain, which the unfiltered list leaves out', () => {
    const f = one((b) => (b.files[1].version_state = 'uncertain'));
    expect(summarize(f, {})).toMatchObject({ status: 'ok', totals: { assignedWithoutRead: { count: 1 } }, signals: { assigned_no_read: 1 } });
    expect(filesPage(f, {}, { ...page, signal: 'assigned_no_read' })).toMatchObject({
      total: 1, items: [{ fileKey: 'e1:2', path: 'src/b.js', version: null, evidence: 'uncertain', lines: 20, uniqueLines: 0, plan: [] }],
    });
    expect(filesPage(f, {}, page).items.map((i) => i.path)).toEqual(['src/a.js']);
  });

  it('lists a read of an unmeasured file outside the scope', () => {
    const f = one((b) => {
      b.files.push({ file_id: 3, path: 'vendor/x.js', lines: null, byte_sha256: null, inventory_state: 'outside', version_state: 'unmeasured' });
      b.events.push({ agent_id: 'agent-1', tool_id: 't2', ordinal: 2, tool_kind: 'read', outcome: 'ok' });
      b.event_files.push({ agent_id: 'agent-1', tool_id: 't2', file_id: 3, kind: 'read' });
      b.spans.push({ agent_id: 'agent-1', tool_id: 't2', fragment: 1, file_id: 3, lo: 1, hi: 4, confidence: 'observed' });
    });
    expect(summarize(f, {})).toMatchObject({ signals: { outside_assignment: 1 } });
    expect(filesPage(f, {}, { ...page, signal: 'outside_assignment' })).toMatchObject({
      total: 1, items: [{ fileKey: 'e1:3', path: 'vendor/x.js', version: null, lines: null, evidence: 'uncertain', strip: [], coverage: null, calls: 1 }],
    });
    expect(filesPage(f, {}, page).total).toBe(2);
  });

  it('lists no file for a signal about a whole run or a missing run', () => {
    const whole = one((b) => b.issues.push({ ordinal: 1, code: 'plan_missing', phase: null, dim: null }));
    for (const f of [whole, facts({ runId: 'r1', state: 'missing' })]) {
      expect(summarize(f, {}).signals.missing_evidence).toBe(1);
      expect(filesPage(f, {}, { ...page, signal: 'missing_evidence' })).toMatchObject({ total: 0, items: [] });
    }
  });
});

describe('shard shown and missing evidence', () => {
  /** `src/a.js` in shards 1 and 2, the rows of shard 2 first. */
  const twice = () => {
    const b = previewed('e1', 'r1');
    for (const phase of ['actual', 'next']) {
      b.shards.push({ phase, dim: 'bugs', k: 2 });
      b.assignments.unshift({ phase, dim: 'bugs', k: 2, file_id: 1, position: 1 });
    }
    b.agents.push({ agent_id: 'agent-2', role: 'auditor', dim: 'bugs', k: 2, attempt: 1, accepted: true, status: 'captured' });
    return facts(ingested('r1', b));
  };

  it('shows the filtered shard, else the lowest, in the files list and the next run alike', () => {
    const inFiles = (filters: CoverageFilters) => {
      const [a] = filesPage(twice(), filters, { ...page, sort: 'path' }).items;
      return [a.plan[0].shard, a.next[0].shard];
    };
    const inNext = (shard?: number) => nextPage(twice(), null, { offset: 0, limit: 100, dim: 'bugs', shard }).transitions.items[0].shard;
    expect([inFiles({}), inFiles({ dim: 'bugs', shard: 2 })]).toEqual([[1, 1], [2, 2]]);
    expect([inNext(), inNext(2), inNext(1)]).toEqual([1, 2, 1]);
  });

  it('marks every file of a run partial when a dispatched dimension with no shard and no decision left no evidence', () => {
    const f = one((b) => {
      b.dimensions.push({ phase: 'actual', dim: 'security', mode: 'full', dispatch_state: 'missing' });
    });
    expect(summarize(f, {}).status).toBe('partial');
    expect(filesPage(f, {}, page).items.map((i) => i.evidence)).toEqual(['partial', 'partial']);
    expect(filesPage(f, { dim: 'bugs' }, page).items.map((i) => i.evidence)).toEqual(['complete', 'complete']);
    expect(fileDetail(f, {}, { e: 'e1', fileId: 2, offset: 0, limit: 10 })).toMatchObject({ evidence: { state: 'partial' }, bands: [{ occurrences: null }] });
  });
});

describe('file', () => {
  const query = { e: 'e1', fileId: 1, offset: 0, limit: 100 };

  it('returns every band, also more than a page, while events page', () => {
    const f = one((b) => reads(b, [1, 1], [3, 3], [5, 5], [7, 7], [9, 9]));
    const detail = fileDetail(f, {}, { ...query, offset: 2, limit: 2 })!;
    expect(detail.bands.map((b) => [b.lo, b.hi, b.occurrences])).toEqual(Array.from({ length: 10 }, (_, i) => [i + 1, i + 1, i % 2 ? 0 : 1]));
    expect(detail.bands[0].readers).toEqual([{ reader: 'bugs · 1', occurrences: 1 }]);
    expect(detail.events).toMatchObject({ total: 5, offset: 2, limit: 2 });
    expect(detail.events.items.map((e) => [e.toolId, e.lo, e.hi])).toEqual([['t3', 5, 5], ['t4', 7, 7]]);
    expect(detail).toMatchObject({ path: 'src/a.js', commit: 'abc123', lines: 10, evidence: { state: 'complete', missingShards: [], missingRuns: [] } });
  });

  it('keeps the events whose range intersects lo and hi', () => {
    const f = one((b) => reads(b, [1, 3], [5, 6], [9, 10]));
    const between = (lo?: number, hi?: number) => fileDetail(f, {}, { ...query, lo, hi })!.events.items.map((e) => e.toolId);
    expect(between(3, 5)).toEqual(['t1', 't2']);
    expect(between(7, 8)).toEqual([]);
    expect(between(10)).toEqual(['t3']);
    expect(between(undefined, 1)).toEqual(['t1']);
  });

  it('gives each event its reader and why the file was assigned, and lists a failed call with no lines', () => {
    const f = one((b) => {
      b.decisions[0].initial_reason = 'first_review';
      b.events.push({ agent_id: 'agent-1', tool_id: 't2', ordinal: 2, tool_kind: 'read', outcome: 'failed' });
      b.event_files.push({ agent_id: 'agent-1', tool_id: 't2', file_id: 1, kind: 'read' });
    });
    expect(fileDetail(f, {}, query)!.events.items).toMatchObject([
      { runId: 'r1', agentId: 'agent-1', toolId: 't1', reader: 'bugs · 1', role: 'auditor', shard: 1, lo: 1, hi: 10, reason: 'first_review' },
      { toolId: 't2', outcome: 'failed', lo: null, hi: null, confidence: null },
    ]);
  });

  it('gives a skeptic no assignment reason', () => {
    const f = one((b) => {
      b.decisions[0].initial_reason = 'first_review';
      b.agents.push({ agent_id: 'sk', role: 'skeptic', dim: 'bugs', k: null, attempt: 1, status: 'captured' });
      b.events.push({ agent_id: 'sk', tool_id: 's1', ordinal: 1, tool_kind: 'read', outcome: 'ok' });
      b.event_files.push({ agent_id: 'sk', tool_id: 's1', file_id: 1, kind: 'read' });
      b.spans.push({ agent_id: 'sk', tool_id: 's1', fragment: 1, file_id: 1, lo: 1, hi: 2, confidence: 'observed' });
    });
    expect(fileDetail(f, { verification: true }, query)!.events.items.map((e) => [e.role, e.reason])).toEqual([
      ['auditor', 'first_review'], ['skeptic', null],
    ]);
  });

  it('keeps a call wholly beyond the end of the file, with no lines', () => {
    const f = one((b) => reads(b, [50, 60], [8, 60]));
    expect(fileDetail(f, {}, query)!.events.items.map((e) => [e.toolId, e.lo, e.hi])).toEqual([['t1', null, null], ['t2', 8, 10]]);
  });

  it('names the shard with no trace, and draws its unread lines unknown', () => {
    const f = one((b) => (b.agents[0].status = 'missing'));
    expect(fileDetail(f, {}, { ...query, fileId: 2 })).toMatchObject({
      status: 'partial', evidence: { state: 'partial', missingShards: [{ runId: 'r1', dim: 'bugs', shard: 1 }] },
      bands: [{ lo: 1, hi: 20, occurrences: null }],
    });
  });

  it('keeps an unconfirmed version to its own run', () => {
    const b = batch('e1', 'r1');
    b.files[0].version_state = 'drifted';
    const f = facts(ingested('r0', batch('e0', 'r0')), ingested('r1', b));
    const detail = fileDetail(f, {}, query)!;
    expect(detail).toMatchObject({ version: null, evidence: { state: 'uncertain' }, bands: [{ lo: 1, hi: 10, occurrences: 1, runs: 1 }] });
    expect(detail.events.items.map((e) => e.runId)).toEqual(['r1']);
  });

  it('is null for a run or a file the selection does not hold', () => {
    expect(fileDetail(one(), {}, { ...query, e: 'e9' })).toBeNull();
    expect(fileDetail(one(), {}, { ...query, fileId: 9 })).toBeNull();
  });
});

describe('next', () => {
  const query = { offset: 0, limit: 100 };
  const anchor = () => facts(ingested('r1', previewed('e1', 'r1')));

  it('counts the saved plan', () => {
    expect(nextPage(anchor(), null, query)).toMatchObject({
      status: 'ok', assumptions: { previewStatus: 'available', reasons: [], dimensions: [{ dim: 'bugs', mode: 'full', censusOnly: false }] },
      totals: { changed: 0, dependents: 0, unread: 1, stale: 0, sample: 1, deferred: 0, skipped: 0 },
      // 10 units each; a.js was read whole (10 lines), b.js never; only b.js has no earlier ledger entry.
      charge: 20, overlap: { seenLines: 10, multiShardFiles: 0 }, newFiles: 1, comparison: null, verificationCommand: 'verify x',
      transitions: {
        total: 2,
        items: [
          { fileKey: 'e1:1', path: 'src/a.js', dim: 'bugs', current: 'unread', next: 'sample', ledgerLines: 10, lines: 10, disposition: 'read', shard: 1 },
          { path: 'src/b.js', next: 'unread', ledgerLines: 0, lines: 20, disposition: null, reason: 'unread' },
        ],
      },
    });
  });

  it('filters the transitions alone, and pages them', () => {
    const paths = (over: object) => nextPage(anchor(), null, { ...query, ...over }).transitions.items.map((t) => t.path);
    expect(paths({ bucket: 'sample' })).toEqual(['src/a.js']);
    expect(paths({ dim: 'bugs', shard: 2 })).toEqual([]);
    expect(paths({ dim: 'security' })).toEqual([]);
    expect(paths({ offset: 1, limit: 1 })).toEqual(['src/b.js']);
    expect(nextPage(anchor(), null, { ...query, bucket: 'sample' }).charge).toBe(20);
  });

  it('lists under `picked` every file the next audit would read, whatever its bucket, before paging', () => {
    const facts = anchor();
    const rows = (facts.runs[0] as { evidence: EvidenceRows }).evidence;
    const [a, b] = rows.decisions.filter((d) => d.phase === 'next');
    rows.decisions.push({ ...a, file_id: 3, bucket: 'deferred' }, { ...b, file_id: 4, bucket: 'skipped' });
    rows.files.push({ ...rows.files[0], file_id: 3, path: 'src/c.js' }, { ...rows.files[0], file_id: 4, path: 'src/d.js' });
    const listed = (over: object) => nextPage(facts, null, { ...query, ...over }).transitions;
    expect(listed({}).total).toBe(4);
    expect(listed({ bucket: 'picked' }).items.map((t) => t.path)).toEqual(['src/a.js', 'src/b.js']);
    expect(listed({ bucket: 'picked', limit: 1 }).total).toBe(2);
    expect(nextQuery({ bucket: 'picked' }, ['bugs']).bucket).toBe('picked');
  });

  it('counts a file two dimensions pick once, whatever the list is filtered to', () => {
    const facts = anchor();
    const rows = (facts.runs[0] as { evidence: EvidenceRows }).evidence;
    rows.dimensions.push({ phase: 'next', dim: 'security', mode: 'full', census_only: false });
    // Both files again, neither with an earlier entry there, and `a.js` picked by both dimensions.
    rows.decisions.push(
      { phase: 'next', dim: 'security', file_id: 1, bucket: 'changed', budget_units: 4 },
      { phase: 'next', dim: 'security', file_id: 2, bucket: 'stale', budget_units: 5 },
    );
    for (const query_ of [query, { ...query, dim: 'security' }, { ...query, bucket: 'sample' as const }]) {
      expect(nextPage(facts, null, query_)).toMatchObject({
        totals: { changed: 1, unread: 1, stale: 1, sample: 1 }, charge: 29, files: 2, newFiles: 2,
      });
    }
    expect(nextPage(facts, null, query).transitions.total).toBe(4);
  });

  it('keeps the assumptions and no zeros for an unavailable preview', () => {
    const b = batch('e1', 'r1', { preview_status: 'unavailable' });
    b.issues.push({ ordinal: 1, code: 'head_moved', phase: 'next', dim: null });
    expect(nextPage(facts(ingested('r1', b)), null, query)).toMatchObject({
      assumptions: { previewStatus: 'unavailable', reasons: [{ code: 'head_moved', dim: null }] },
      totals: null, charge: null, overlap: null, files: null, newFiles: null, transitions: { total: 0, items: [] },
    });
  });

  it('matches an identical later plan, and counts the files of a differing one once each', () => {
    const run = (edit?: Parameters<typeof later>[3]) => ({ runId: 'r2', evidence: rows(later('e2', 'r2', undefined, edit)) });
    expect(nextPage(anchor(), run(), query).comparison).toEqual({ runId: 'r2', result: 'match', differingFiles: 0 });
    const changed = run((plan) => {
      Object.assign(plan.decisions[0], { bucket: 'stale', budget_units: 4 });
      plan.assignments[1].position = 3;
    });
    expect(nextPage(anchor(), changed, query).comparison).toEqual({ runId: 'r2', result: 'differ', differingFiles: 2 });
    const mode = run((plan) => (plan.dimensions[0].mode = 'delta'));
    expect(nextPage(anchor(), mode, query).comparison).toEqual({ runId: 'r2', result: 'differ', differingFiles: 0 });
  });

  it('compares by path, not by file id', () => {
    const a = previewed('e1', 'r1');
    const b = later('e2', 'r2');
    for (const table of ['files', 'decisions', 'assignments']) for (const row of b[table]) row.file_id = (row.file_id as number) + 7;
    const dims = new Set(['bugs']);
    expect(differingFiles(planShape(rows(a), 'next', dims), planShape(rows(b), 'actual', dims))).toEqual({ differs: false, files: 0 });
  });
});

describe('the snapshot', () => {
  const HEX = /^[0-9a-f]{16}$/;
  const at = { offset: 0, limit: 1 };
  /** Every page of one selection: two pages, two sorts and two filters of each route. */
  const answers = (f: SelectedFacts) => ({
    files: [filesPage(f, {}, at), filesPage(f, {}, { ...at, offset: 1 }), filesPage(f, {}, { ...at, sort: 'path' }), filesPage(f, { dim: 'bugs' }, at),
      filesPage(f, {}, { ...at, q: 'a.js' })],
    file: [{}, { offset: 1 }, { limit: 5 }, { lo: 2, hi: 3 }].map((over) => fileDetail(f, {}, { e: 'e1', fileId: 1, ...at, ...over })!)
      .concat(fileDetail(f, { confidence: 'both' }, { e: 'e1', fileId: 1, ...at })!),
    next: [{}, { offset: 1 }, { bucket: 'sample' as const }, { dim: 'security' }].map((over) => nextPage(f, null, { ...at, ...over })),
  });
  const first = () => ingested('r1', previewed('e1', 'r1', { revision: 1 }));
  const second = (revision = 1) => ingested('r2', previewed('e2', 'r2', { revision }));
  const waiting = { runId: 'r2', state: 'pending' as const };

  it.each(['files', 'file', 'next'] as const)('of /%s is the same for every page, sort and filter of the same evidence', (route) => {
    const found = answers(facts(first(), second()))[route].map((a) => a.snapshot);
    expect(found[0]).toMatch(HEX);
    expect(new Set(found).size).toBe(1);
    // Facts read again are other objects.
    expect(answers(facts(first(), second()))[route][0].snapshot).toBe(found[0]);
  });

  it.each(['files', 'file', 'next'] as const)('of /%s is another one when a run is added, is ingested or is upgraded', (route) => {
    const of = (...runs: SelectedFacts['runs']) => answers(facts(...runs))[route][0].snapshot;
    const found = [of(first()), of(waiting, first()), of(second(), first()), of(second(2), first())];
    for (const one of found) expect(one).toMatch(HEX);
    expect(new Set(found).size).toBe(4);
  });

  it.each<[string, CoverageFilters]>([['no filter', {}], ['a dimension', { dim: 'bugs' }]])('of the summary is the files list’s over the same evidence, under %s', (_, filters) => {
    const selections = [[first()], [waiting, first()], [second(), first()], [second(2), first()], [waiting]];
    const summaries = selections.map((runs) => summarize(facts(...runs), filters).snapshot);
    for (const one of summaries) expect(one).toMatch(HEX);
    expect(summaries).toEqual(selections.map((runs) => filesPage(facts(...runs), {}, at).snapshot));
    expect(new Set(summaries).size).toBe(selections.length);
  });

  it('tells rounds of a loop without evidence apart by round and file', () => {
    const of = (round: number, file: string) => filesPage(facts({ runId: null, round, file, state: 'missing' }, first()), {}, at).snapshot;
    expect(new Set([of(1, 'a.md'), of(2, 'a.md'), of(1, 'b.md')]).size).toBe(3);
  });
});

describe('a paired auditor', () => {
  const f = facts(pairedRun());
  const events = (fileId: number, filters: CoverageFilters = {}) => fileDetail(f, filters, { e: 'e1', fileId, offset: 0, limit: 10 })!.events.items;

  it('gives one event per call, on the shard the file was assigned to', () => {
    expect([1, 2, 3, 4].map((id) => events(id).map((ev) => [ev.dim, ev.shard, ev.reason]))).toEqual([
      [['architecture', 1, 'architecture_reason']], [['architecture', 1, 'architecture_reason']], [['bugs', 2, 'bugs_reason']], [['architecture', 1, null]],
    ]);
    expect(events(1)[0]).toMatchObject({ agentId: 'pair', reader: 'architecture · 1 + bugs · 2', lo: 1, hi: 100 });
  });

  it('puts the event on the filtered dimension, and leaves out a file only the other one lists', () => {
    expect(events(1, { dim: 'bugs' }).map((ev) => [ev.dim, ev.shard, ev.reason])).toEqual([['bugs', 2, 'bugs_reason']]);
    expect(events(4, { dim: 'bugs' }).map((ev) => [ev.dim, ev.shard, ev.reason])).toEqual([['bugs', 2, null]]);
    expect(events(2, { dim: 'bugs' })).toEqual([]);
    expect(events(1, { dim: 'bugs', shard: 1 })).toEqual([]);
  });

  it('draws one reader over the lines it read', () => {
    const twice = facts(pairedRun((rows) => readWhole(rows, 'bugs-1', 'a.ts')));
    expect(fileDetail(twice, {}, { e: 'e1', fileId: 1, offset: 0, limit: 10 })!.bands).toMatchObject([
      { lo: 1, hi: 100, occurrences: 2, readers: [{ reader: 'architecture · 1 + bugs · 2', occurrences: 1 }, { reader: 'bugs · 1', occurrences: 1 }] },
    ]);
  });

  it('counts the lines the next plan picks again once per file', () => {
    const planned = (edit: (rows: EvidenceRows) => void = () => {}) =>
      facts(pairedRun((rows) => {
        rows.run.preview_status = 'available';
        for (const dim of ['architecture', 'bugs']) rows.dimensions.push({ phase: 'next', dim, census_only: false });
        for (const [dim, file_id] of [['architecture', 1], ['bugs', 1], ['bugs', 3]] as const) {
          rows.decisions.push({ phase: 'next', dim, file_id, bucket: 'sample', budget_units: 1 });
        }
        edit(rows);
      }));
    const seen = (over: SelectedFacts) => nextPage(over, null, { offset: 0, limit: 10 }).overlap!.seenLines;
    expect(seen(planned())).toBe(100 + 70);
    expect(seen(planned((rows) => (rows.agents[0].pair_accepted = false)))).toBe(100);
  });
});
