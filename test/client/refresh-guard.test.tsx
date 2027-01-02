/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import ts from 'typescript';
import { App } from '../../client/src/App';
import { runSetOf } from '../../client/src/hooks/useRowLoad';
import type { CoverageCurrent, CoverageFile, CoverageFiles, CoverageNext, CoverageSummary } from '../../shared/coverage';
import { modeOf } from '../../shared/derive';
import { DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import type { Meta, RowSummary, Run, RunListItem, StateView, TrendsResponse } from '../../shared/types';
import { BANDS } from '../bands';
import { baseRun } from '../fixtures';
import { frameRuns, inCoverage, loadFrame } from './fixtures/coverage-frames';

// A page is as fresh as its loaders. Both shared ones ask again when the tab comes back, whatever they hold, and every use of them is listed here with a page
// that changes behind the reader's back: a loader that learns to skip the re-ask, or a new use nobody has listed, fails.

const SRC = join(__dirname, '../../client/src');
const ID = 'cad';
const RUN = '20261217T133200-6fbdf34';
const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const ROW = `/api/rows/${ID}`;
const CURRENT = `${ROW}/coverage/current`;
const READS = `${ROW}/coverage/${RUN}`;
const V = encodeURIComponent('7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:1');

const meta: Meta = { projectsRoot: '/p', registryCount: 1, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
// The same on every read: a changed newest run or run count is what would make the pages ask again by themselves.
const row: RowSummary = {
  id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
  latest: { runId: RUN, open: { C: 0, I: 0, M: 0 } }, repoState: null, runCount: 12, mdOnly: 0, unreadable: []
};
const runs = frameRuns(loadFrame('reads-complete')).map((r) => ({
  runId: r.runId, runDay: r.day, tier: r.tier, imported: r.imported, overall: { grade: 'B', score: 80, heldBy: null, regraded: null },
  open: { C: 0, I: 0, M: 0 }, measured: { dims: [], all: true }, inCoverage: inCoverage(r)
}) as unknown as RunListItem).reverse();

const run: Run = { ...baseRun(), runId: RUN, evidenceId: '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44' };
const detail = (over: Partial<Run> = {}) => {
  const record = { ...run, ...over };
  return { run: record, runDay: '2026-12-17', file: 'a.json', prior: null, open: { C: 0, I: 0, M: 0 }, mode: modeOf(record, DIMS), regraded: null, hasReport: true, stateAfter: null, inCoverage: true };
};
const state = (plans: { tests: boolean; docs: boolean }): StateView => ({
  rowState: 'ok',
  state: {
    overall: { grade: null, score: null, heldBy: null, mean: null }, basis: { size: 1, first: '2026-12-17', last: '2026-12-17' },
    newest: { runDay: '2026-12-17', modeLabel: 'deep · full', dims: null }, open: { C: 0, I: 0, M: 0 },
    dims: Object.fromEntries(DIMS.map((d) => [d, null])), measurements: [], plans
  }
});
const trends = (claim: string): TrendsResponse => ({
  total: 1, mdOnly: 0, unreadable: 0,
  columns: [{
    runId: RUN, runDay: '2026-12-17', tier: 'deep', overall: 'B', overallScore: null, regraded: false, added: 0, resolved: 0, addedParts: null,
    grades: Object.fromEntries(DIMS.map((d) => [d, { grade: 'B', score: null, carried: false }])), open: { C: 0, I: 0, M: 1 }, inputTokens: null, imported: false
  }],
  aging: [{ id: 'f1', runId: RUN, severity: 'Minor', dimensions: ['docs'], status: 'still-open', claim, file: 'a.ts', line: 3, firstSeen: '2026-12-17' }],
  agingAsOf: null
});
const registry = (name: string) => ({
  readable: true,
  entries: [{ id: name, name, scope: '', path: `/p/${name}`, registeredAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', folder: { state: 'found' } }]
});

const now = loadFrame('coverage-now').responses as { current: CoverageCurrent; files: CoverageFiles[] };
const reads = loadFrame('reads-complete').responses as { summary: CoverageSummary; files: CoverageFiles[] };
const file = loadFrame('file-read').responses.file as CoverageFile;
const selected = loadFrame('file-selection').responses.file as CoverageFile;
const next = loadFrame('next-available').responses.next as CoverageNext;
const code = (text: string) => ({ text });
const waitingCode = { ...loadFrame('file-not-mounted').responses.source, state: 'pending' };

/** What every page is served, by path; a file's selection has an entry of its own. */
const SERVED: Record<string, unknown> = {
  '/api/meta': meta,
  '/api/releases': { current: null, releases: [] },
  '/api/rows': { registry: { readable: true }, rows: [row] },
  '/api/settings': DEFAULT_BOARD_SETTINGS,
  '/api/registry': registry('ixray'),
  [`${ROW}/state`]: state({ tests: false, docs: true }),
  [`${ROW}/trends`]: trends('The old claim.'),
  [`${ROW}/runs`]: runs,
  [`${ROW}/runs/${RUN}`]: detail(),
  [CURRENT]: now.current,
  [`${CURRENT}/files`]: now.files[0],
  [`${CURRENT}/file`]: file,
  [`${CURRENT}/file selected`]: selected,
  [`${CURRENT}/file/source`]: code('const answer = 41;\n'),
  [READS]: reads.summary,
  [`${READS} scoped`]: reads.summary,
  [`${READS}/files`]: reads.files[0],
  [`${READS}/next`]: next
};
const keyOf = (url: string) => {
  const [path, query = ''] = url.split('?');
  const asked = new URLSearchParams(query);
  if (path.endsWith('/file') && asked.has('lo')) return `${path} selected`;
  return path === READS && asked.has('dim') ? `${path} scoped` : path;
};

function serve(first: Record<string, unknown>) {
  let served = { ...SERVED, ...first };
  (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => {
    const body = served[keyOf(url)] ?? null;
    const plain = body !== null && typeof body === 'object' && Object.keys(body).join() === 'text';
    const text = plain ? (body as { text: string }).text : JSON.stringify(body ?? { message: 'nope' });
    return Promise.resolve({ ok: body !== null, status: body === null ? 404 : 200, headers: { get: () => (plain ? 'text/plain' : 'application/json') }, text: () => Promise.resolve(text) });
  });
  return (change: Record<string, unknown>) => (served = { ...served, ...change });
}

/** The list with its first file under another name. */
const renamed = (list: CoverageFiles, path: string): CoverageFiles => ({ ...list, items: [{ ...list.items[0], path }, ...list.items.slice(1)] });

/** The run's summary with its docs dimension under another name. */
const withDimension = (dim: string): CoverageSummary => ({ ...reads.summary, dimensions: reads.summary.dimensions.map((d) => (d.dim === 'docs' ? { ...d, dim } : d)) });

type Loader = 'useRowLoad' | 'useCoverage';
type Case = {
  /** What is loaded, as the case is named. */
  what: string;
  loader: Loader;
  /** The file under `client/src` that calls it. */
  file: string;
  hash: string;
  /** Served from the start in place of `SERVED`'s. */
  first?: Record<string, unknown>;
  /** The one answer that changes while the tab is away. */
  change: Record<string, unknown>;
  /** What the page says before it and after it. */
  before: string;
  after: string;
};

const CASES: Case[] = [
  {
    what: 'State', loader: 'useRowLoad', file: 'views/State/StateView.tsx', hash: `#/r/${ID}`,
    change: { [`${ROW}/state`]: state({ tests: true, docs: false }) }, before: 'no tests-sync plan', after: 'no docs-sync plan'
  },
  {
    what: 'the registered repos', loader: 'useRowLoad', file: 'views/Settings/ReposPane.tsx', hash: '#/settings',
    change: { '/api/registry': registry('brick') }, before: '/p/ixray', after: '/p/brick'
  },
  {
    what: 'Trends', loader: 'useRowLoad', file: 'views/Trends/TrendsView.tsx', hash: `#/r/${ID}/trends`,
    change: { [`${ROW}/trends`]: trends('The new claim.') }, before: 'The old claim.', after: 'The new claim.'
  },
  {
    what: 'a run', loader: 'useRowLoad', file: 'views/Run/RunView.tsx', hash: `#/r/${ID}/run/${RUN}`,
    first: { [`${ROW}/runs/${RUN}`]: detail({ findings: [{ ...run.findings[0], claim: 'The old finding.' }] }) },
    change: { [`${ROW}/runs/${RUN}`]: detail({ findings: [{ ...run.findings[0], claim: 'The new finding.' }] }) }, before: 'The old finding.', after: 'The new finding.'
  },
  {
    what: 'the reads tile of a run', loader: 'useCoverage', file: 'views/Run/RunTiles.tsx', hash: `#/r/${ID}/run/${RUN}`,
    change: { [READS]: { ...reads.summary, totals: { ...reads.summary.totals, coverage: 0.7 } } }, before: '61% of lines', after: '70% of lines'
  },
  {
    what: 'the audits behind Coverage', loader: 'useRowLoad', file: 'views/Coverage/CoverageView.tsx', hash: `#/r/${ID}/coverage`,
    change: { [`${ROW}/runs`]: runs.map((r) => ({ ...r, inCoverage: false })) }, before: '51,900 of 62,480 lines', after: 'No deep audits yet'
  },
  {
    what: 'Coverage’s summary', loader: 'useCoverage', file: 'views/Coverage/CoverageView.tsx', hash: `#/r/${ID}/coverage`,
    change: { [CURRENT]: { ...now.current, totals: { ...now.current.totals, uniqueLines: 51_999 } } }, before: '51,900 of 62,480 lines', after: '51,999 of 62,480 lines'
  },
  {
    what: 'Coverage’s files', loader: 'useCoverage', file: 'views/Coverage/CoverageView.tsx', hash: `#/r/${ID}/coverage`,
    change: { [`${CURRENT}/files`]: renamed(now.files[0], 'src/new-file.ts') }, before: now.files[0].items[0].path, after: 'src/new-file.ts'
  },
  {
    what: 'a file’s counts', loader: 'useCoverage', file: 'views/Coverage/LineExplorer.tsx', hash: `#/r/${ID}/coverage/file?v=${V}`,
    first: { [`${CURRENT}/file`]: { ...file, lines: 200, bands: [{ ...file.bands[0], lo: 1, hi: 200, occurrences: 3 }] } },
    change: { [`${CURRENT}/file`]: { ...file, lines: 200, bands: [{ ...file.bands[0], lo: 1, hi: 200, occurrences: 7 }] } }, before: '3×const answer', after: '7×const answer'
  },
  {
    what: 'the reads of the selected lines', loader: 'useCoverage', file: 'views/Coverage/Events.tsx', hash: `#/r/${ID}/coverage/file?v=${V}&lo=2679&hi=2688`,
    first: { [`${CURRENT}/file selected`]: { ...selected, events: { ...selected.events, items: [{ ...selected.events.items[0], lo: 2680, hi: 2683 }] } } },
    change: { [`${CURRENT}/file selected`]: { ...selected, events: { ...selected.events, items: [{ ...selected.events.items[0], lo: 2680, hi: 2687 }] } } },
    before: '2,680–2,683', after: '2,680–2,687'
  },
  {
    what: 'a version’s code that was not there yet', loader: 'useRowLoad', file: 'views/Coverage/useSource.ts', hash: `#/r/${ID}/coverage/file?v=${V}`,
    first: { [`${CURRENT}/file/source`]: waitingCode },
    change: { [`${CURRENT}/file/source`]: code('const answer = 42;\n') }, before: 'so its code is not shown yet', after: 'const answer = 42;'
  },
  {
    what: 'the plan of the next audit', loader: 'useCoverage', file: 'views/Coverage/NextPlan.tsx', hash: `#/r/${ID}/run/${RUN}/reads/next`,
    change: { [`${READS}/next`]: { ...next, charge: 7_999 } }, before: '7,420 units', after: '7,999 units'
  },
  {
    what: 'the audit behind Reads', loader: 'useRowLoad', file: 'views/Coverage/ReadsView.tsx', hash: `#/r/${ID}/run/${RUN}/reads`,
    first: { [`${ROW}/runs/${RUN}`]: detail({ commit: 'aaaaaaa0123' }) },
    change: { [`${ROW}/runs/${RUN}`]: detail({ commit: 'bbbbbbb0123' }) }, before: 'aaaaaaa', after: 'bbbbbbb'
  },
  {
    what: 'Reads’ summary', loader: 'useCoverage', file: 'views/Coverage/ReadsView.tsx', hash: `#/r/${ID}/run/${RUN}/reads`,
    change: { [READS]: { ...reads.summary, totals: { ...reads.summary.totals, uniqueLines: 38_999 } } }, before: '38,150', after: '38,999'
  },
  {
    what: 'the unfiltered summary behind a picked dimension', loader: 'useCoverage', file: 'views/Coverage/ReadsView.tsx', hash: `#/r/${ID}/run/${RUN}/reads?dim=bugs`,
    first: { [READS]: withDimension('old-prose') },
    change: { [READS]: withDimension('new-prose') }, before: 'old-prose', after: 'new-prose'
  },
  {
    what: 'Reads’ files', loader: 'useCoverage', file: 'views/Coverage/ReadsView.tsx', hash: `#/r/${ID}/run/${RUN}/reads`,
    change: { [`${READS}/files`]: renamed(reads.files[0], 'src/new-file.ts') }, before: reads.files[0].items[0].path, after: 'src/new-file.ts'
  }
];

const page = () => document.querySelector('main')!.textContent!.replace(/\s+/g, ' ');

/** How often each shared loader is called in a file; its own declaration and its import are no calls. */
function callsIn(name: string, text: string): Record<Loader, number> {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const calls = { useRowLoad: 0, useCoverage: 0 };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(calls, node.expression.text)) calls[node.expression.text as Loader]++;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

describe('every loader’s new answer is drawn when the tab comes back', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    window.location.hash = '';
  });

  it.each(CASES)('$what', async ({ hash, first = {}, change, before, after }) => {
    const answer = serve(first);
    window.location.hash = hash;
    render(<App />);
    await waitFor(() => expect(page()).toContain(before));
    expect(page()).not.toContain(after);
    answer(change);
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(page()).toContain(after));
  });
});

describe('no loader is left out of the cases above', () => {
  it('finds each call in a planted view', () => {
    const planted = `
      import { useRowLoad } from '../../hooks/useRowLoad';
      export function Planted() {
        const a = useRowLoad<string>('k', true, '', load);
        const b = useCoverage('file', 'r', null, {}, { enabled: useCoverage('summary', 'r', null).data !== null });
        return <p>{a}{b.data}</p>;
      }
      export function useCoverage() {}`;
    expect(callsIn('views/Planted.tsx', planted)).toEqual({ useRowLoad: 1, useCoverage: 2 });
  });

  it('has as many cases per file as the file has calls', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => f.split(sep).join('/')).sort();
    expect(files.length).toBeGreaterThan(50);
    const called = files.map((f) => ({ file: f, ...callsIn(f, readFileSync(join(SRC, f), 'utf8')) })).filter((f) => f.useRowLoad + f.useCoverage > 0);
    const count = (f: string, loader: Loader) => CASES.filter((c) => c.file === f && c.loader === loader).length;
    const listed = [...new Set(CASES.map((c) => c.file))].sort().map((f) => ({ file: f, useRowLoad: count(f, 'useRowLoad'), useCoverage: count(f, 'useCoverage') }));
    expect(listed).toEqual(called);
  });
});

describe('runSetOf', () => {
  it('gives a string for no row and for a row without a latest run', () => {
    expect(typeof runSetOf(undefined)).toBe('string');
    expect(typeof runSetOf({ ...row, latest: null })).toBe('string');
  });

  it('changes with the newest run, and with the run count alone', () => {
    const before = runSetOf(row);
    expect(runSetOf({ ...row })).toBe(before);
    expect(runSetOf({ ...row, latest: { ...row.latest!, runId: '20261218T090000-aaaaaaa' } })).not.toBe(before);
    expect(runSetOf({ ...row, runCount: row.runCount - 1 })).not.toBe(before);
  });

  it('is the only place that puts the string together', () => {
    const copy = /\.latest\?\.runId\}\|\$\{/;
    const holders = (readdirSync(SRC, { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && copy.test(readFileSync(join(SRC, f), 'utf8')))
      .map((f) => f.split(sep).join('/'));
    expect(holders).toEqual(['hooks/useRowLoad.ts']);
  });
});
