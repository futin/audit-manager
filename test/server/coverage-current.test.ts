import { currentFileDetail, currentFilesPage, summarizeCurrent } from '../../server/src/coverage/current';
import type { EvidenceRows, RunFacts } from '../../server/src/coverage/signals';
import { type CoverageCurrent, CURRENT_SIGNALS, type CurrentDimension, type CurrentFilesQuery } from '../../shared/coverage';
import { pairedRun, readWhole } from '../paired-evidence';

/** The counting of the current coverage: the window's audits added up, over hand-built evidence. */

const DIMS = ['architecture', 'runtime', 'tests', 'docs', 'bugs', 'security'];

/** A file of one audit: its lines, or lines with the digest and whether finalization confirmed it. */
type FileSpec = number | { lines: number; sha?: string; state?: string };
/** `[dim, path, lo, hi]`: one observed call of the dimension's accepted auditor. */
type Read = [string, string, number, number];
type Spec = {
  files: Record<string, FileSpec>;
  /** The files each dimension decided on. */
  dims: Record<string, string[]>;
  reads?: Read[];
  edit?: (rows: EvidenceRows) => void;
};

const fileId = (rows: EvidenceRows, path: string) => rows.files.find((f) => f.path === path)!.file_id;

/** One call by `agent`; ids are unique within the run. */
function call(rows: EvidenceRows, agent: string, path: string, lo: number, hi: number, confidence = 'observed'): void {
  const tool_id = `t${rows.events.length + 1}`;
  const id = fileId(rows, path);
  rows.events.push({ agent_id: agent, tool_id, ordinal: rows.events.length + 1, tool_kind: 'read', outcome: 'ok' });
  rows.event_files.push({ agent_id: agent, tool_id, file_id: id, kind: 'read' });
  rows.spans.push({ agent_id: agent, tool_id, fragment: 1, file_id: id, lo, hi, confidence });
}

const agent = (agent_id: string, dim: string, over: Partial<EvidenceRows['agents'][number]> = {}) => ({
  agent_id, role: 'auditor', dim, k: 1, attempt: 1, accepted: true, status: 'captured', session_id: null, input_tokens: null, cache_read: null,
  cache_creation: null, output_tokens: null, ...over,
});

function audit(n: number, spec: Spec): RunFacts {
  const rows: EvidenceRows = {
    run: { e: `e${n}`, run_id: `r${n}`, commit_sha: `c${n}`, parent_session: null, preview_status: null, ledger_status: null, revision: 1 },
    files: Object.entries(spec.files).map(([path, f], i) => {
      const { lines, sha = `sha-${path}`, state = 'confirmed' } = typeof f === 'number' ? { lines: f } : f;
      return { file_id: i + 1, path, version: null, byte_sha256: sha, lines, inventory_state: 'scoped', version_state: state };
    }),
    dimensions: Object.keys(spec.dims).map((dim) => ({ phase: 'actual', dim, census_only: false })),
    decisions: [], shards: [], assignments: [], agents: [], events: [], event_files: [], spans: [], issues: [],
  };
  for (const [dim, paths] of Object.entries(spec.dims)) {
    rows.shards.push({ phase: 'actual', dim, k: 1 });
    rows.agents.push(agent(`a-${dim}`, dim));
    paths.forEach((path, position) => {
      rows.decisions.push({ phase: 'actual', dim, file_id: fileId(rows, path), bucket: 'unread', budget_units: 1 });
      rows.assignments.push({ phase: 'actual', dim, k: 1, file_id: fileId(rows, path), position });
    });
  }
  for (const [dim, path, lo, hi] of spec.reads ?? []) call(rows, `a-${dim}`, path, lo, hi);
  spec.edit?.(rows);
  return { runId: `r${n}`, state: 'ingested', evidence: rows };
}

/** `runs` oldest first, as the reader hands them over. */
const current = (...runs: RunFacts[]) => summarizeCurrent({ runs, leftOut: 0, dims: DIMS });
const dimOf = (found: CoverageCurrent, dim: string) => found.dimensions.find((d) => d.dim === dim) as CurrentDimension;
const numbers = ({ filesInScope, filesTouched, lines, uniqueLines, runId }: CurrentDimension) => ({ filesInScope, filesTouched, lines, uniqueLines, runId });
const read = (found: CoverageCurrent) => [found.totals!.uniqueLines, found.totals!.lines];
const shaped = (found: CoverageCurrent, dim: string) => [dimOf(found, dim).uniqueLines, dimOf(found, dim).lines];
const missing = (n: number): RunFacts => ({ runId: `r${n}`, state: 'missing' });

describe('counting', () => {
  const first = () =>
    audit(1, {
      files: { 'a.ts': 100, 'b.ts': 50 },
      dims: { bugs: ['a.ts', 'b.ts'], security: ['a.ts', 'b.ts'] },
      reads: [['bugs', 'a.ts', 1, 60], ['security', 'a.ts', 61, 80]],
    });
  const second = (a: FileSpec) => audit(2, { files: { 'a.ts': a, 'b.ts': 50 }, dims: { security: ['a.ts', 'b.ts'] }, reads: [['security', 'a.ts', 1, 10]] });

  it('adds one audit up, per dimension and for the repo', () => {
    const found = current(first());
    expect(read(found)).toEqual([80, 150]);
    expect(shaped(found, 'bugs')).toEqual([60, 150]);
    expect(shaped(found, 'security')).toEqual([20, 150]);
    expect(found.totals).toEqual({ filesInScope: 2, filesTouched: 1, lines: 150, uniqueLines: 80, coverage: 80 / 150, lowerBound: false });
    expect(found).toMatchObject({ status: 'ok', code: null, newestRunId: 'r1', runs: { included: ['r1'], missing: [] }, leftOut: 0 });
  });

  it('counts a changed file at its new version for every dimension', () => {
    const found = current(first(), second({ lines: 110, sha: 'changed' }));
    expect(found.totals).toMatchObject({ uniqueLines: 10, lines: 160, filesTouched: 1, filesInScope: 2 });
    expect(numbers(dimOf(found, 'security'))).toEqual({ filesInScope: 2, filesTouched: 1, lines: 160, uniqueLines: 10, runId: 'r2' });
    expect(numbers(dimOf(found, 'bugs'))).toEqual({ filesInScope: 2, filesTouched: 0, lines: 160, uniqueLines: 0, runId: 'r1' });
    expect(found.newestRunId).toBe('r2');
    expect(found.runs.included).toEqual(['r2', 'r1']);
  });

  it('adds the reads of both audits of an unchanged file', () => {
    const found = current(first(), second(100));
    expect(found.totals).toMatchObject({ uniqueLines: 80, lines: 150, filesTouched: 1, filesInScope: 2 });
    expect(numbers(dimOf(found, 'security'))).toEqual({ filesInScope: 2, filesTouched: 1, lines: 150, uniqueLines: 30, runId: 'r2' });
    // The newest audit did not cover bugs, which keeps what the older one read.
    expect(numbers(dimOf(found, 'bugs'))).toEqual({ filesInScope: 2, filesTouched: 1, lines: 150, uniqueLines: 60, runId: 'r1' });
  });

  it('drops a file the newest audit of the dimension no longer lists, though an older one read it', () => {
    const newer = audit(2, { files: { 'b.ts': 50 }, dims: { bugs: ['b.ts'] } });
    const older = audit(1, { files: { 'a.ts': 100, 'b.ts': 50 }, dims: { bugs: ['a.ts', 'b.ts'] }, reads: [['bugs', 'a.ts', 1, 60]] });
    const found = current(older, newer);
    expect(found.totals).toMatchObject({ filesInScope: 1, lines: 50, uniqueLines: 0 });
    expect(numbers(dimOf(found, 'bugs'))).toMatchObject({ filesInScope: 1, lines: 50 });
  });

  it('counts a line read in two audits once', () => {
    const one = (n: number, lo: number, hi: number) => audit(n, { files: { 'a.ts': 100 }, dims: { bugs: ['a.ts'] }, reads: [['bugs', 'a.ts', lo, hi]] });
    const found = current(one(1, 1, 30), one(2, 21, 40));
    expect(read(found)).toEqual([40, 100]);
    expect(shaped(found, 'bugs')).toEqual([40, 100]);
  });

  it('counts an empty file that was read as opened', () => {
    const found = current(audit(1, {
      files: { 'empty.ts': 0 }, dims: { bugs: ['empty.ts'] },
      edit: (rows) => {
        rows.events.push({ agent_id: 'a-bugs', tool_id: 't1', ordinal: 1, tool_kind: 'read', outcome: 'ok' });
        rows.event_files.push({ agent_id: 'a-bugs', tool_id: 't1', file_id: 1, kind: 'read' });
      },
    }));
    expect(found.totals).toMatchObject({ filesInScope: 1, filesTouched: 1, lines: 0, coverage: null });
  });

  it('counts nothing a retry, a skeptic or an inferred range returned', () => {
    const found = current(audit(1, {
      files: { 'a.ts': 100 }, dims: { bugs: ['a.ts'] }, reads: [['bugs', 'a.ts', 1, 5]],
      edit: (rows) => {
        rows.agents.push(agent('retry', 'bugs', { accepted: false, attempt: 2 }), agent('skeptic', 'bugs', { role: 'skeptic' }));
        call(rows, 'retry', 'a.ts', 11, 20);
        call(rows, 'skeptic', 'a.ts', 31, 50);
        call(rows, 'a-bugs', 'a.ts', 61, 90, 'inferred');
      },
    }));
    expect(read(found)).toEqual([5, 100]);
    expect(shaped(found, 'bugs')).toEqual([5, 100]);
  });

  it('keeps a file with an unconfirmed version out of every total, whatever an older audit read', () => {
    const older = audit(1, { files: { 'a.ts': 100, 'b.ts': 50 }, dims: { bugs: ['a.ts', 'b.ts'] }, reads: [['bugs', 'a.ts', 1, 60]] });
    const newer = audit(2, { files: { 'a.ts': { lines: 100, state: 'uncertain' }, 'b.ts': 50 }, dims: { security: ['b.ts'] } });
    const found = current(older, newer);
    expect(found.totals).toMatchObject({ filesInScope: 1, lines: 50, uniqueLines: 0 });
    expect(shaped(found, 'bugs')).toEqual([0, 50]);
  });

  it('takes no version from an audit that lists a file without measuring it, and drops one a later audit found gone', () => {
    const older = audit(1, { files: { 'a.ts': 100, 'b.ts': 50 }, dims: { bugs: ['a.ts', 'b.ts'] }, reads: [['bugs', 'a.ts', 1, 60]] });
    const unmeasured = audit(2, {
      files: { 'a.ts': { lines: 100, state: 'unmeasured' }, 'b.ts': { lines: 50, state: 'missing' } }, dims: {},
      edit: (rows) => rows.files.forEach((f) => (f.inventory_state = 'outside')),
    });
    expect(current(older, unmeasured).totals).toMatchObject({ filesInScope: 1, lines: 100, uniqueLines: 60 });
  });

  it('gives a dimension outside the window no run and zeros', () => {
    expect(dimOf(current(first()), 'docs')).toEqual({
      dim: 'docs', censusOnly: false, runId: null, filesInScope: 0, filesTouched: 0, lines: 0, uniqueLines: 0, coverage: null, lowerBound: false,
      signals: { missing_evidence: 0, stuck: 0, reassigned_unchanged: 0 },
    });
  });

  it('marks tests census-only, with zeros, and keeps its files in the repo', () => {
    const found = current(audit(1, {
      files: { 'a.ts': 100, 'a.test.ts': 7 }, dims: { bugs: ['a.ts'], tests: ['a.test.ts'] },
      edit: (rows) => {
        rows.dimensions.find((d) => d.dim === 'tests')!.census_only = true;
        call(rows, 'a-tests', 'a.test.ts', 1, 7);
      },
    }));
    expect(dimOf(found, 'tests')).toMatchObject({ censusOnly: true, runId: 'r1', filesInScope: 0, lines: 0, uniqueLines: 0, lowerBound: false });
    expect(found.totals).toMatchObject({ filesInScope: 2, lines: 107 });
  });

  it('orders dimensions least read first, equal shares by name, then the uncovered ones, then tests', () => {
    const found = current(audit(1, {
      files: { 'a.ts': 100, 'b.ts': 100, 'c.ts': 100 },
      dims: { tests: ['c.ts'], security: ['a.ts'], runtime: ['b.ts'], bugs: ['c.ts'] },
      reads: [['security', 'a.ts', 1, 40], ['runtime', 'b.ts', 1, 70], ['bugs', 'c.ts', 1, 40]],
      edit: (rows) => (rows.dimensions.find((d) => d.dim === 'tests')!.census_only = true),
    }));
    expect(found.dimensions.map((d) => d.dim)).toEqual(['bugs', 'security', 'runtime', 'architecture', 'docs', 'tests']);
  });

  it('makes the numbers lower bounds when an audit or a shard has no evidence, only where it can matter', () => {
    const lost = audit(1, {
      files: { 'a.ts': 100 }, dims: { bugs: ['a.ts'], security: ['a.ts'] },
      edit: (rows) => (rows.agents.find((a) => a.dim === 'security')!.status = 'missing'),
    });
    const found = current(lost);
    expect(found).toMatchObject({ status: 'partial', totals: { lowerBound: true }, runs: { missing: [] } });
    expect([dimOf(found, 'bugs').lowerBound, dimOf(found, 'security').lowerBound]).toEqual([false, true]);

    const gap = current(first(), missing(2));
    expect(gap).toMatchObject({
      status: 'partial', totals: { lowerBound: true, lines: 150 }, runs: { included: ['r1'], missing: [{ runId: 'r2', state: 'missing' }] },
      newestRunId: 'r1',
    });
    expect(dimOf(gap, 'bugs').lowerBound).toBe(true);
  });

  const removed = (n: number, removedAt: string): RunFacts => ({ runId: `r${n}`, state: 'removed', removedAt });

  it('is removed, since the newest removal, when every audit of the window lost its evidence', () => {
    const found = current(removed(1, '2026-12-01T00:00:00.000Z'), removed(2, '2026-12-20T00:00:00.000Z'));
    expect(found).toMatchObject({ status: 'removed', code: null, removedAt: '2026-12-20T00:00:00.000Z', totals: null, dimensions: [], newestRunId: null });
    expect(found.runs.missing.map((r) => [r.runId, r.state, r.removedAt])).toEqual([
      ['r2', 'removed', '2026-12-20T00:00:00.000Z'], ['r1', 'removed', '2026-12-01T00:00:00.000Z']
    ]);
  });

  it('is partial with one audit of three removed, and says removed before missing but after waiting and rejected', () => {
    const at = '2026-12-01T00:00:00.000Z';
    const some = current(removed(1, at), first(), first());
    expect(some).toMatchObject({ status: 'partial', totals: { lowerBound: true }, runs: { missing: [{ runId: 'r1', state: 'removed', code: null, removedAt: at }] } });
    expect(some.removedAt).toBeUndefined();
    expect(current(removed(1, at), missing(2)).status).toBe('removed');
    const rejected = current(removed(1, at), { runId: 'r2', state: 'rejected', code: 'conflict' });
    expect([rejected.status, rejected.removedAt]).toEqual(['rejected', undefined]);
    const pending = current(removed(1, at), { runId: 'r2', state: 'pending' });
    expect([pending.status, pending.removedAt]).toEqual(['pending', undefined]);
  });
});

describe('signals', () => {
  const signals = (found: CoverageCurrent, code: 'missing_evidence' | 'stuck' | 'reassigned_unchanged', ...dims: string[]) =>
    [found.signals[code], ...dims.map((dim) => dimOf(found, dim).signals[code])];
  /** A pick again of `path`, having read the version its audit lists. */
  const again = (rows: EvidenceRows, dim: string, path: string) => {
    const d = rows.decisions.find((x) => x.dim === dim && x.file_id === fileId(rows, path))!;
    Object.assign(d, { bucket: 'sample', prior_kind: 'read', prior_version: 'v' });
    rows.files.find((f) => f.path === path)!.version = 'v';
  };

  it('counts a file picked again at the version it had read, unless its bytes changed since', () => {
    const picked = audit(1, {
      files: { 'x.ts': 10, 'y.ts': 20 }, dims: { bugs: ['x.ts', 'y.ts'] },
      edit: (rows) => {
        again(rows, 'bugs', 'x.ts');
        again(rows, 'bugs', 'y.ts');
      },
    });
    const newer = audit(2, { files: { 'x.ts': 10, 'y.ts': { lines: 20, sha: 'changed' } }, dims: { bugs: ['x.ts', 'y.ts'] } });
    expect(signals(current(picked, newer), 'reassigned_unchanged', 'bugs', 'security')).toEqual([1, 1, 0]);
  });

  it('lists a file reassigned in two dimensions with one decision’s reason, cause and charge', () => {
    const picked = audit(1, {
      files: { 'x.ts': 10 }, dims: { bugs: ['x.ts'], security: ['x.ts'] },
      edit: (rows) => {
        again(rows, 'bugs', 'x.ts');
        again(rows, 'security', 'x.ts');
        const set = (dim: string, over: object) => Object.assign(rows.decisions.find((d) => d.dim === dim)!, over);
        set('bugs', { initial_reason: 'rubric_or_tier', cause: 'tier', budget_units: 300 });
        set('security', { initial_reason: 'changed_dependency', cause: 'edge_into_change', budget_units: 40 });
      },
    });
    const listed = (query: CurrentFilesQuery) =>
      files({ ...query, signal: 'reassigned_unchanged' }, picked).items.map((i) => [i.signalReason, i.signalCause, i.signalUnits]);
    const bugs = ['rubric_or_tier', 'tier', 300];
    const security = ['changed_dependency', 'edge_into_change', 40];
    expect(listed({ dim: 'bugs' })).toEqual([bugs]);
    expect(listed({ dim: 'security' })).toEqual([security]);
    expect([[bugs], [security]]).toContainEqual(listed({}));
    for (const item of files({}, picked).items) expect(item).not.toHaveProperty('signalCause');
  });

  const deferred = (n: number, over: Partial<Spec> = {}, bucket = 'deferred') =>
    audit(n, {
      files: { 'x.ts': 10 }, dims: { bugs: ['x.ts'] }, ...over,
      edit: (rows) => (rows.decisions.find((d) => d.dim === 'bugs')!.bucket = bucket),
    });
  const elsewhere = (n: number) => audit(n, { files: { 'x.ts': 10 }, dims: { security: ['x.ts'] } });
  const stuck = (...runs: RunFacts[]) => signals(current(...runs), 'stuck', 'bugs');

  it('counts a file the last two audits of its dimension deferred, passing over an audit of others', () => {
    expect(stuck(deferred(1), elsewhere(2), deferred(3))).toEqual([1, 1]);
  });

  it('does not count a streak that ended, holds a missing audit, or was about other bytes', () => {
    expect(stuck(deferred(1), deferred(2), deferred(3, {}, 'sample'))).toEqual([0, 0]);
    expect(stuck(deferred(1), missing(2), deferred(3))).toEqual([0, 0]);
    expect(stuck(deferred(1), deferred(2), audit(3, { files: { 'x.ts': { lines: 10, sha: 'changed' } }, dims: { security: ['x.ts'] } }))).toEqual([0, 0]);
    expect(stuck(deferred(1), deferred(2))).toEqual([1, 1]);
  });

  it('keeps a streak that only a newer audit without evidence follows', () => {
    expect(stuck(deferred(1), deferred(2), missing(3))).toEqual([1, 1]);
  });

  it('counts a lost shard only when its audit held the file at the version it counts at', () => {
    const lost = audit(1, { files: { 'x.ts': 100 }, dims: { bugs: ['x.ts'] }, edit: (rows) => (rows.agents[0].status = 'missing') });
    const whole = (sha: string) =>
      audit(2, { files: { 'x.ts': { lines: 110, sha } }, dims: { bugs: ['x.ts'] }, reads: [['bugs', 'x.ts', 1, 110]] });
    expect(signals(current(lost, whole('changed')), 'missing_evidence', 'bugs')).toEqual([0, 0]);
    expect(signals(current(lost, whole('sha-x.ts')), 'missing_evidence', 'bugs')).toEqual([1, 1]);
  });

  it('counts the files of a lost shard, not their neighbours in another', () => {
    const lost = audit(1, {
      files: { 'x.ts': 10, 'y.ts': 20 }, dims: { bugs: ['x.ts', 'y.ts'] },
      edit: (rows) => {
        rows.shards.push({ phase: 'actual', dim: 'bugs', k: 2 });
        rows.assignments.find((a) => a.file_id === 2)!.k = 2;
        rows.agents.push(agent('a-bugs-2', 'bugs', { k: 2, status: 'missing' }));
      },
    });
    expect(signals(current(lost), 'missing_evidence', 'bugs', 'security')).toEqual([1, 1, 0]);
  });

  it('counts a lost shard of a dimension that no longer lists the file for the repo alone, while another lists it', () => {
    const lost = audit(1, {
      files: { 'x.ts': 10, 'y.ts': 20 }, dims: { bugs: ['x.ts'], security: ['x.ts'] },
      edit: (rows) => (rows.agents.find((a) => a.dim === 'bugs')!.status = 'missing'),
    });
    const newer = audit(2, { files: { 'x.ts': 10, 'y.ts': 20 }, dims: { bugs: ['y.ts'] } });
    const facts = { runs: [lost, newer], leftOut: 0, dims: DIMS };
    expect(signals(summarizeCurrent(facts), 'missing_evidence', 'bugs', 'security')).toEqual([1, 0, 0]);
    expect(currentFilesPage(facts, { signal: 'missing_evidence' }).items.map((i) => [i.path, i.signalReason])).toEqual([['x.ts', 'transcript_missing']]);
    expect(currentFilesPage(facts, { signal: 'missing_evidence', dim: 'bugs' }).total).toBe(0);
  });

  it('counts a file with one signal in two dimensions once for the repo and once in each', () => {
    const lost = audit(1, {
      files: { 'x.ts': 10 }, dims: { bugs: ['x.ts'], security: ['x.ts'] },
      edit: (rows) => rows.agents.forEach((a) => (a.status = 'missing')),
    });
    expect(signals(current(lost), 'missing_evidence', 'bugs', 'security')).toEqual([1, 1, 1]);
  });
});

/** Three files of 100, 50 and 10 lines: bugs read 1-60 of `a.ts` and all of `c.ts`, security 61-80 of `a.ts`; `b.ts` has no read. */
const listed = () =>
  audit(1, {
    files: { 'a.ts': 100, 'b.ts': 50, 'c.ts': 10 },
    dims: { bugs: ['a.ts', 'b.ts', 'c.ts'], security: ['a.ts'] },
    reads: [['bugs', 'a.ts', 1, 60], ['security', 'a.ts', 61, 80], ['bugs', 'c.ts', 1, 10]],
  });
const facts = (...runs: RunFacts[]) => ({ runs, leftOut: 0, dims: DIMS });
const files = (query: Partial<CurrentFilesQuery>, ...runs: RunFacts[]) => currentFilesPage(facts(...runs), query);
const rowsOf = (query: Partial<CurrentFilesQuery>, ...runs: RunFacts[]) =>
  files(query, ...runs).items.map((i) => [i.path, i.lines, i.uniqueLines, i.calls, i.runs]);

describe('the files list', () => {
  it('lists the repo files least read first, with the plan of the newest audit', () => {
    const planned = audit(1, {
      files: { 'a.ts': 100, 'b.ts': 50 }, dims: { bugs: ['a.ts', 'b.ts'] }, reads: [['bugs', 'a.ts', 1, 60]],
      edit: (rows) => {
        rows.dimensions.push({ phase: 'next', dim: 'bugs', census_only: false });
        rows.decisions.push({ phase: 'next', dim: 'bugs', file_id: 2, bucket: 'changed', initial_reason: 'edited' });
        rows.assignments.push({ phase: 'next', dim: 'bugs', k: 3, file_id: 2, position: 1 });
      },
    });
    const found = files({}, planned);
    expect(found).toMatchObject({ status: 'ok', code: null, sort: 'coverage', total: 2, offset: 0, limit: 100 });
    expect(found.items.map((i) => [i.path, i.fileKey, i.coverage, i.evidence, i.versionTag])).toEqual([
      ['b.ts', 'e1:2', 0, 'complete', null], ['a.ts', 'e1:1', 0.6, 'complete', null],
    ]);
    expect(found.items[0]).toMatchObject({
      version: 'sha-b.ts', next: [{ dim: 'bugs', bucket: 'changed', reason: 'edited', shard: 3 }], plan: [{ dim: 'bugs', shard: 1, bucket: 'unread' }],
    });
    expect(found.items[1].strip.filter((b) => b === '1')).toHaveLength(24);
  });

  it('gives a dimension its own files with its own auditors reads', () => {
    expect(rowsOf({}, listed())).toEqual([['b.ts', 50, 0, 0, 0], ['a.ts', 100, 80, 2, 1], ['c.ts', 10, 10, 1, 1]]);
    expect(rowsOf({ dim: 'security' }, listed())).toEqual([['a.ts', 100, 20, 1, 1]]);
    expect(rowsOf({ dim: 'docs' }, listed())).toEqual([]);
  });

  it('counts in runs the audits that read the file', () => {
    const again = audit(2, { files: { 'a.ts': 100 }, dims: { bugs: ['a.ts'] }, reads: [['bugs', 'a.ts', 1, 60]] });
    expect(rowsOf({ q: 'a.ts' }, listed(), again)).toEqual([['a.ts', 100, 80, 3, 2]]);
  });

  it('holds behind each signal the files its summary counts, for the repo and each dimension', () => {
    const deferredAll = (n: number, edit: (rows: EvidenceRows) => void = () => {}) =>
      audit(n, {
        files: { 'lost.ts': 10, 'stuck.ts': 20, 'again.ts': 30, 'both.ts': 40 },
        dims: { bugs: ['lost.ts', 'stuck.ts', 'again.ts', 'both.ts'], security: ['lost.ts', 'both.ts'] },
        edit: (rows) => {
          rows.decisions.forEach((d) => (d.bucket = d.file_id === 2 ? 'deferred' : 'changed'));
          rows.files[2].version = 'v';
          edit(rows);
        },
      });
    const window = facts(
      deferredAll(1),
      deferredAll(2, (rows) => {
        Object.assign(rows.decisions.find((d) => d.dim === 'bugs' && d.file_id === 3)!, { prior_kind: 'read', prior_version: 'v' });
        rows.agents.find((a) => a.dim === 'security')!.status = 'missing';
      }),
    );
    const summary = summarizeCurrent(window);
    expect(summary.signals).toEqual({ missing_evidence: 2, stuck: 1, reassigned_unchanged: 1 });
    for (const code of CURRENT_SIGNALS) {
      expect([code, currentFilesPage(window, { signal: code }).total]).toEqual([code, summary.signals[code]]);
      for (const d of summary.dimensions) {
        expect([code, d.dim, currentFilesPage(window, { signal: code, dim: d.dim }).total]).toEqual([code, d.dim, d.signals[code]]);
      }
    }
    expect(currentFilesPage(window, { signal: 'stuck' }).items.map((i) => [i.path, i.signalReason])).toEqual([['stuck.ts', 'deferred_twice']]);
  });

  it('gives a file stuck in two dimensions the reason of the newer audit', () => {
    const picked = (n: number, dim: 'bugs' | 'security', bucket: string) =>
      audit(n, {
        files: { 'x.ts': 10 }, dims: { [dim]: ['x.ts'] },
        edit: (rows) => rows.decisions.forEach((d) => (d.bucket = bucket)),
      });
    const found = files({ signal: 'stuck' }, picked(1, 'security', 'deferred'), picked(2, 'security', 'deferred'), picked(3, 'bugs', 'unread'),
      picked(4, 'bugs', 'unread'));
    expect(found.items.map((i) => i.signalReason)).toEqual(['unread_twice']);
  });

  it('searches, pages and breaks ties by path', () => {
    const many = audit(1, { files: { 'src/b.ts': 5, 'src/a.ts': 5, 'lib/c.ts': 5 }, dims: { bugs: ['src/b.ts', 'src/a.ts', 'lib/c.ts'] } });
    expect(files({}, many).items.map((i) => i.path)).toEqual(['lib/c.ts', 'src/a.ts', 'src/b.ts']);
    expect(files({ q: 'SRC/', offset: 1, limit: 1 }, many)).toMatchObject({ total: 2, offset: 1, limit: 1, items: [{ path: 'src/b.ts' }] });
    expect(files({ sort: 'path' }, many).sort).toBe('path');
  });

  it('calls a file partial, with unknown lines, when an audit of the window has no evidence', () => {
    const found = files({ q: 'b.ts' }, listed(), missing(2));
    expect(found).toMatchObject({ status: 'partial', items: [{ evidence: 'partial' }] });
    expect(new Set(found.items[0].strip)).toEqual(new Set(['unknown']));
  });

  it('answers an empty page with the summary status when no audit has evidence', () => {
    expect(files({}, missing(1))).toMatchObject({ status: 'missing', code: null, items: [], total: 0 });
  });
});

describe('one file', () => {
  const detail = (e: string, fileId: number, ...runs: RunFacts[]) => currentFileDetail(facts(...runs), { e, fileId, offset: 0, limit: 100 });
  const older = () => audit(1, { files: { 'a.ts': 100 }, dims: { bugs: ['a.ts'] }, reads: [['bugs', 'a.ts', 1, 60]] });
  const newer = () => audit(2, { files: { 'a.ts': 100 }, dims: { security: ['a.ts'] }, reads: [['security', 'a.ts', 41, 80]] });

  it('adds every auditor of every audit holding the version', () => {
    const found = detail('e2', 1, older(), newer())!;
    expect(found).toMatchObject({ status: 'ok', path: 'a.ts', fileKey: 'e2:1', evidence: { state: 'complete', missingRuns: [] } });
    expect(found.bands.map((b) => [b.lo, b.hi, b.occurrences, b.runs])).toEqual([[1, 40, 1, 1], [41, 60, 2, 2], [61, 80, 1, 1], [81, 100, 0, 0]]);
    expect(found.events.items.map((ev) => [ev.runId, ev.reader])).toEqual([['r1', 'bugs · 1'], ['r2', 'security · 1']]);
    expect([found.commit, detail('e1', 1, older(), newer())!.commit]).toEqual(['c2', 'c1']);
  });

  it('is partial, and says which audit, when the newest has no evidence', () => {
    const found = detail('e1', 1, older(), missing(2))!;
    expect(found).toMatchObject({ status: 'partial', code: null, evidence: { state: 'partial', missingRuns: [{ runId: 'r2', state: 'missing' }] } });
    expect(found.bands.map((b) => b.occurrences)).toEqual([1, null]);
  });

  it('resolves no key outside the audits it was handed', () => {
    expect(detail('e3', 1, older(), newer())).toBeNull();
    expect(detail('e1', 9, older(), newer())).toBeNull();
  });
});

describe('the snapshot', () => {
  const one = (n: number, revision = 1) =>
    audit(n, {
      files: { 'a.ts': 100, 'b.ts': 50 }, dims: { bugs: ['a.ts', 'b.ts'] }, reads: [['bugs', 'a.ts', 1, 60]], edit: (rows) => (rows.run.revision = revision),
    });
  const window = (...runs: RunFacts[]) => ({ runs, leftOut: 0, dims: DIMS });
  const at = { offset: 0, limit: 1 };
  const answers = (...runs: RunFacts[]) => ({
    files: [{}, { offset: 1 }, { sort: 'path' as const }, { dim: 'bugs' }, { q: 'a.ts' }].map((over) => currentFilesPage(window(...runs), { ...at, ...over })),
    file: [{}, { offset: 1 }, { limit: 5 }, { lo: 2, hi: 3 }].map((over) => currentFileDetail(window(...runs), { e: 'e1', fileId: 1, ...at, ...over })!),
  });

  it.each(['files', 'file'] as const)('of /%s is the same for every page, sort and filter, and another one once the window’s evidence is', (route) => {
    const same = answers(one(1))[route].map((a) => a.snapshot);
    expect(same[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set(same).size).toBe(1);
    const pending: RunFacts = { runId: 'r2', state: 'pending' };
    const others = [answers(one(1), pending), answers(one(1), one(2)), answers(one(1), one(2, 2))].map((a) => a[route][0].snapshot);
    expect(new Set([same[0], ...others]).size).toBe(4);
  });

  it('of the summary is the files list’s over the same window, whatever dimension the list is on', () => {
    const windows: RunFacts[][] = [[one(1)], [one(1), { runId: 'r2', state: 'pending' }], [one(1), one(2)], [one(1), one(2, 2)], [{ runId: 'r2', state: 'pending' }]];
    const summaries = windows.map((runs) => summarizeCurrent(window(...runs)).snapshot);
    for (const found of summaries) expect(found).toMatch(/^[0-9a-f]{16}$/);
    for (const dim of [undefined, 'bugs']) expect(summaries).toEqual(windows.map((runs) => currentFilesPage(window(...runs), { ...at, dim }).snapshot));
    expect(new Set(summaries).size).toBe(windows.length);
  });
});

describe('a paired auditor', () => {
  const touched = (run: RunFacts) => {
    const found = current(run);
    return { repo: read(found), architecture: shaped(found, 'architecture'), bugs: shaped(found, 'bugs') };
  };

  it('counts a read in each dimension that lists the file, and once for the repo', () => {
    // d is on nobody's list, so it is not one of the repo's files to read.
    expect(touched(pairedRun())).toEqual({ repo: [300, 300], architecture: [200, 200], bugs: [200, 200] });
    const page = currentFilesPage({ runs: [pairedRun()], leftOut: 0, dims: DIMS }, { offset: 0, limit: 10, sort: 'path' });
    expect(page.items.map((i) => [i.path, i.calls, i.repeated])).toEqual([['a.ts', 1, 0], ['b.ts', 1, 0], ['c.ts', 1, 0], ['e.ts', 1, 0]]);
  });

  it('never credits a dimension with a file only its other shard was given', () => {
    // b becomes a file bugs decided on but did not hand out: the pair read it for architecture alone.
    const run = pairedRun((rows) => rows.decisions.push({ phase: 'actual', dim: 'bugs', file_id: 2, bucket: 'deferred', budget_units: 0 }));
    expect(touched(run)).toEqual({ repo: [300, 300], architecture: [200, 200], bugs: [200, 300] });
  });

  it('counts nothing for the half that was not accepted', () => {
    const run = pairedRun((rows) => (rows.agents[0].pair_accepted = false));
    expect(touched(run)).toEqual({ repo: [230, 300], architecture: [200, 200], bugs: [30, 200] });
    expect(dimOf(current(run), 'bugs').signals.missing_evidence).toBe(2);
  });

  it('repeats a file that an ordinary auditor of one of its dimensions read too, once', () => {
    const run = pairedRun((rows) => readWhole(rows, 'bugs-1', 'a.ts'));
    expect(touched(run).repo).toEqual([300, 300]);
    const page = currentFilesPage({ runs: [run], leftOut: 0, dims: DIMS }, { offset: 0, limit: 10, sort: 'path' });
    expect(page.items[0]).toMatchObject({ path: 'a.ts', calls: 2, repeated: 100 });
  });
});
