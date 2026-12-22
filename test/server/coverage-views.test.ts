import { fileDetail } from '../../server/src/coverage/file';
import { filesPage, type FilesPageQuery } from '../../server/src/coverage/files';
import { differingFiles, nextPage, planShape } from '../../server/src/coverage/next';
import type { EvidenceRows, SelectedFacts } from '../../server/src/coverage/signals';
import { batch, type Batch, later, previewed } from '../coverage-seed';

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

describe('file', () => {
  const query = { e: 'e1', fileId: 1, offset: 0, limit: 100 };

  it('returns every band, also more than a page, while events page', () => {
    const f = one((b) => reads(b, [1, 1], [3, 3], [5, 5], [7, 7], [9, 9]));
    const detail = fileDetail(f, {}, { ...query, offset: 2, limit: 2 })!;
    expect(detail.bands.map((b) => [b.lo, b.hi, b.occurrences])).toEqual(Array.from({ length: 10 }, (_, i) => [i + 1, i + 1, i % 2 ? 0 : 1]));
    expect(detail.bands[0].readers).toEqual([{ reader: 'bugs · 1', occurrences: 1 }]);
    expect(detail.events).toMatchObject({ total: 5, offset: 2, limit: 2 });
    expect(detail.events.items.map((e) => [e.toolId, e.lo, e.hi])).toEqual([['t3', 5, 5], ['t4', 7, 7]]);
    expect(detail.history).toMatchObject({ total: 1, items: [] });
    expect(detail).toMatchObject({ path: 'src/a.js', lines: 10, evidence: { state: 'complete', missingShards: [], missingRuns: [] } });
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

  it('keeps the assumptions and no zeros for an unavailable preview', () => {
    const b = batch('e1', 'r1', { preview_status: 'unavailable' });
    b.issues.push({ ordinal: 1, code: 'head_moved', phase: 'next', dim: null });
    expect(nextPage(facts(ingested('r1', b)), null, query)).toMatchObject({
      assumptions: { previewStatus: 'unavailable', reasons: [{ code: 'head_moved', dim: null }] },
      totals: null, charge: null, overlap: null, newFiles: null, transitions: { total: 0, items: [] },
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
