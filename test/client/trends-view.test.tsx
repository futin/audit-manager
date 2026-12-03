/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TrendsView } from '../../client/src/views/Trends/TrendsView';
import { BANDS } from '../bands';
import { gradeClass } from '../../client/src/lib/grades';
import type { AgingItem, Meta, RowSummary, TrendColumn, TrendsResponse } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, bands: BANDS };
const TODAY = '2026-11-30';
const ID = 'cad';

function okRow(): RowSummary {
  return {
    id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
    latest: { runId: 'r3', open: { C: 0, I: 0, M: 2 } },
    repoState: null, runCount: 7, mdOnly: 0, unreadable: []
  };
}
const bareRow = (state: 'no-run-record' | 'folder-not-found', extra: Partial<RowSummary> = {}): RowSummary => ({
  id: ID, name: 'guide-manager', path: '/x/gone', scope: '', state, latest: null, repoState: null, runCount: 0, mdOnly: 0, unreadable: [], ...extra
});

function col(runId: string, runDay: string, tier: string, open: { C: number; I: number; M: number }, over: Partial<TrendColumn['grades']> = {}): TrendColumn {
  const grades: TrendColumn['grades'] = {};
  for (const d of DIMS) grades[d] = { grade: 'B', score: null, carried: false };
  Object.assign(grades, over);
  return { runId, runDay, tier, overall: 'B', overallScore: null, regraded: false, added: 0, resolved: 0, grades, open, inputTokens: null };
}
const aging = (id: string, firstSeen: string, over: Partial<AgingItem> = {}): AgingItem => ({
  id, runId: 'r3', severity: 'Minor', dimensions: ['docs'], status: 'still-open', claim: `claim ${id}`, file: 'a.ts', line: 3, firstSeen, ...over
});

function response(over: Partial<TrendsResponse> = {}): TrendsResponse {
  return {
    total: 7, mdOnly: 0, unreadable: 0,
    columns: [
      col('r1', '2026-11-12', 'deep', { C: 1, I: 2, M: 3 }, { db: { grade: null, score: null, carried: false }, tests: { grade: 'C', score: null, carried: true } }),
      col('r2', '2026-11-20', 'quick', { C: 0, I: 1, M: 3 }),
      col('r3', '2026-11-29', 'deep', { C: 0, I: 0, M: 2 })
    ],
    aging: [aging('f1', '2026-11-29'), aging('f2', '2026-11-20')],
    ...over
  };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
/** `runDays` feeds the runs list, whose days are the ones the range picker counts as selectable. */
function mockApi(body: TrendsResponse, runDays: string[] = []) {
  const runs = runDays.map((runDay, i) => ({ runId: `r${i + 1}`, runDay }));
  const fetchMock = jest.fn((url: string) => (url.startsWith(`/api/rows/${ID}/trends?`) ? json(body) : url === `/api/rows/${ID}/runs` ? json(runs) : json({ message: 'nope' }, 404)));
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}
function renderTrends(row: RowSummary, over: { range?: Parameters<typeof TrendsView>[0]['range']; setting?: 'last5' | 'last10' | 'last30d' | 'all' } = {}) {
  return render(<TrendsView rows={[row]} meta={meta} rowId={ID} range={over.range} defaultRange={over.setting ?? 'last10'} today={TODAY} />);
}
const loaded = () => screen.findByRole('region', { name: 'Grades across runs' });
/** The range picker's in-month cell for a November 2026 day, found by its full-date label. */
const novDay = (d: number) => screen.getByRole('button', { name: new RegExp(`\\b${d} November 2026$`) });

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('TrendsView range', () => {
  it('fetches the Board setting range when the route has none', async () => {
    const f = mockApi(response());
    renderTrends(okRow());
    await loaded();
    expect(f.mock.calls.map((c) => c[0])).toContain(`/api/rows/${ID}/trends?last=10`);
    // Once the runs are known the chip shows the range they cover, not the preset's name.
    expect(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' })).toBeInTheDocument();
  });
  it('labels the chip with the preset name until the runs arrive', () => {
    mockApi(response());
    renderTrends(okRow());
    expect(screen.getByRole('button', { name: 'Last 10 runs' })).toBeInTheDocument();
  });
  it('resolves ?range=last30d against today', async () => {
    const f = mockApi(response());
    renderTrends(okRow(), { range: { preset: 'last30d' } });
    await loaded();
    expect(f.mock.calls[0][0]).toContain('from=2026-11-01&to=2026-11-30');
  });
  it('offers exactly the four presets, in order', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    const labels = Array.from(document.querySelectorAll('.dp-presets .dp-opt-label')).map((l) => l.textContent);
    expect(labels).toEqual(['Last 5 runs', 'Last 10 runs', 'Last 30 days', 'All runs']);
  });
  it('rewrites the hash when a preset is picked', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    fireEvent.click(screen.getByText('All runs'));
    expect(window.location.hash).toBe('#/r/cad/trends?range=all');
  });
  it('rewrites the hash with from and to when a custom range is applied', async () => {
    mockApi(response(), ['2026-11-12', '2026-11-20', '2026-11-29']);
    renderTrends(okRow());
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    fireEvent.click(novDay(12));
    fireEvent.click(novDay(20));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(window.location.hash).toBe('#/r/cad/trends?from=2026-11-12&to=2026-11-20');
  });
  it('shows a from/to route range as the selected range', async () => {
    const f = mockApi(response(), ['2026-11-12', '2026-11-20', '2026-11-29']);
    renderTrends(okRow(), { range: { from: '2026-11-12', to: '2026-11-20' } });
    await loaded();
    expect(f.mock.calls[0][0]).toContain('from=2026-11-12&to=2026-11-20');
    fireEvent.click(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    expect(novDay(12)).toHaveAttribute('aria-pressed', 'true');
    expect(novDay(20)).toHaveAttribute('aria-pressed', 'true');
    expect(novDay(19)).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('dialog')).toHaveTextContent('12 Nov – 20 Nov');
  });
});

describe('TrendsView subtitle', () => {
  it('reports shown, markdown-only and unreadable', async () => {
    mockApi(response({ mdOnly: 2, unreadable: 1 }));
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText("3 of 7 run records shown · 2 older audits are markdown-only and can't be charted · 1 unreadable")).toBeInTheDocument();
  });
  it('drops the clauses at zero', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText('3 of 7 run records shown')).toBeInTheDocument();
  });
});

describe('TrendsView matrix', () => {
  it('draws oldest-left columns, overall then the dimensions, carried outlined and null as a dash', async () => {
    mockApi(response());
    renderTrends(okRow());
    const matrix = within(await loaded());
    const heads = matrix.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(['Dimension', '12 Nov · deep', '20 Nov · quick', '29 Nov · deep']);
    const labels = matrix.getAllByRole('rowheader').map((h) => h.textContent);
    expect(labels).toEqual(['overall', ...DIMS]);
    const carried = matrix.getByTitle('carried from an earlier run');
    expect(carried).toHaveClass('carried');
    expect(carried).toHaveTextContent('C');
    const dbRow = matrix.getByRole('rowheader', { name: 'db' }).closest('[role="row"]') as HTMLElement;
    expect(within(dbRow).getAllByRole('cell')[0]).toHaveTextContent('–');
  });
});

const SUB =
  'health score 0–100 · A 90+ · B 75+ · C 60+ · D 45+ · E 30+ · F below 30 · outlined = not measured by that run, the state kept its last score · overall = the state\'s overall after that run';

describe('TrendsView scores and run flow', () => {
  const flowCols = (regraded: number) =>
    [16, 2, 3, 4, 3].map((a, i) => ({
      ...col(`r${i}`, `2026-11-${10 + i}`, 'deep', { C: 0, I: 1, M: i === 4 ? 9 : i + 1 }),
      added: a,
      resolved: [0, 4, 4, 4, 6][i],
      regraded: i < regraded
    }));
  it('shows the score beside the chip, muted when carried, nothing for no grade', async () => {
    mockApi(
      response({
        columns: [
          col('r1', '2026-11-29', 'deep', { C: 0, I: 0, M: 0 }, {
            'fe-be': { grade: 'C', score: 65, carried: false },
            tests: { grade: 'C', score: 68, carried: true },
            db: { grade: null, score: null, carried: false }
          })
        ]
      })
    );
    renderTrends(okRow());
    const m = within(await loaded());
    const fe = m.getByText('65');
    expect(fe.previousElementSibling).toHaveTextContent('C');
    expect(fe).not.toHaveClass('carried');
    expect(m.getByText('68')).toHaveClass('carried');
    const dbRow = m.getByRole('rowheader', { name: 'db' }).closest('[role="row"]') as HTMLElement;
    expect(within(dbRow).getAllByRole('cell')[0]).toHaveTextContent(/^–$/);
  });
  it('a not-applicable dimension is an empty cell with the reason as its title', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 0, I: 0, M: 0 }, { db: { grade: null, score: null, carried: false, notApplicable: { reason: 'no database' } } })] }));
    renderTrends(okRow());
    const m = within(await loaded());
    const dbRow = m.getByRole('rowheader', { name: 'db' }).closest('[role="row"]') as HTMLElement;
    const c = within(dbRow).getAllByRole('cell')[0];
    expect(c).toHaveAttribute('title', 'no database');
    expect(c).toBeEmptyDOMElement();
  });
  it("shows a column's overall score in the overall row", async () => {
    mockApi(response({ columns: [{ ...col('r1', '2026-11-29', 'deep', { C: 0, I: 0, M: 0 }), overallScore: 77 }] }));
    renderTrends(okRow());
    const m = within(await loaded());
    const overall = m.getByRole('rowheader', { name: 'overall' }).closest('[role="row"]') as HTMLElement;
    expect(within(overall).getAllByRole('cell')[0]).toHaveTextContent(/^B77$/);
  });
  it('draws the subtitle text', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText(SUB)).toBeInTheDocument();
  });
  it.each([
    ['A', 85, 'health score 0–100 · A 85+ · B 75+ · C 60+'],
    ['E', 25, 'E 25+ · F below 25 · outlined']
  ])('draws the scale from meta.bands (%s at %d)', async (letter, min, text) => {
    mockApi(response());
    const bands = BANDS.map((b) => (b.letter === letter ? { ...b, min } : b));
    render(<TrendsView rows={[okRow()]} meta={{ ...meta, bands }} rowId={ID} defaultRange="last10" today={TODAY} />);
    await loaded();
    expect(screen.getByText(new RegExp(text.replace(/[+]/g, '\\+')))).toBeInTheDocument();
  });
  it.each([
    [3, '3 of 5 runs regraded with the current rule · their markdown reports still print the older letter'],
    [1, '1 of 5 runs regraded with the current rule · its markdown report still prints the older letter']
  ])('says how many runs are regraded (%i)', async (n, text) => {
    mockApi(response({ columns: flowCols(n) }));
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText(text)).toBeInTheDocument();
  });
  it('draws no regraded line at 0', async () => {
    mockApi(response({ columns: flowCols(0) }));
    renderTrends(okRow());
    await loaded();
    expect(screen.queryByText(/regraded with the current rule/)).not.toBeInTheDocument();
  });
  it('draws +N and −N under each bar, red and green', async () => {
    mockApi(response({ columns: flowCols(0) }));
    renderTrends(okRow());
    await loaded();
    const bars = screen.getByRole('region', { name: 'Open findings per run' });
    const flow = [...bars.querySelectorAll('[data-flow]')];
    expect(flow.map((f) => f.textContent)).toEqual(['+16 −0', '+2 −4', '+3 −4', '+4 −4', '+3 −6']);
    expect(flow[0].querySelector('.tr-new')).toHaveTextContent('+16');
    expect(flow[0].querySelector('.tr-res')).toHaveTextContent('−0');
  });
  it('shows the range totals as computed from the columns', async () => {
    mockApi(response({ columns: flowCols(0) }));
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText(/in range:/)).toHaveTextContent('in range: +28 found · −18 resolved · 10 open now');
  });
  it('shows non-reconciling totals as computed', async () => {
    mockApi(response({ columns: [{ ...col('a', '2026-11-10', 'deep', { C: 0, I: 0, M: 1 }), added: 2, resolved: 9 }] }));
    renderTrends(okRow());
    await loaded();
    expect(screen.getByText(/in range:/)).toHaveTextContent('in range: +2 found · −9 resolved · 1 open now');
  });
  it('ends the legend with the pair explanation', async () => {
    mockApi(response({ columns: flowCols(0) }));
    renderTrends(okRow());
    await loaded();
    const legend = screen.getByRole('region', { name: 'Open findings per run' }).querySelector('.tr-legend')!;
    expect(legend.lastElementChild).toHaveTextContent('under each bar: +new −resolved in that run');
    expect(legend.textContent).not.toMatch(/refuted/);
  });
  it('puts new and resolved counts in the chart summary', async () => {
    mockApi(response({ columns: flowCols(0) }));
    renderTrends(okRow());
    await loaded();
    const label = screen.getByRole('img').getAttribute('aria-label')!;
    expect(label).toContain('16 new, 0 resolved');
    expect(label).toContain('3 new, 6 resolved');
  });
});

describe('TrendsView bars', () => {
  it('a carried null grade is a dash, not an empty chip', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 0, I: 0, M: 0 }, { db: { grade: null, score: null, carried: true } })] }));
    renderTrends(okRow());
    expect(within(await loaded()).getByTitle('carried from an earlier run')).toHaveTextContent('–');
  });
  it('shows each run total', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    const bars = screen.getByRole('region', { name: 'Open findings per run' });
    expect([...bars.querySelectorAll('[data-total]')].map((e) => e.textContent)).toEqual(['6', '4', '2']);
  });
  it('stacks Critical and Important at the base and Minor on top', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    const bars = screen.getByRole('region', { name: 'Open findings per run' });
    // The stack is column-reverse, so the first segment in the DOM is the bottom one.
    const segments = [...bars.querySelector('.tr-stack')!.querySelectorAll('i')].map((i) => i.getAttribute('data-seg'));
    expect(segments).toEqual(['C', 'I', 'M']);
    expect([...bars.querySelectorAll('.tr-key')].map((k) => k.textContent)).toEqual(['Critical', 'Important', 'Minor']);
  });
  it('floors a non-zero segment at 2 px', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 1, I: 0, M: 1000 })] }));
    renderTrends(okRow());
    await loaded();
    const stack = screen.getByRole('region', { name: 'Open findings per run' }).querySelector('.tr-stack')!;
    expect((stack.querySelector('[data-seg="C"]') as HTMLElement).style.height).toBe('2px');
    expect((stack.querySelector('[data-seg="I"]') as HTMLElement).style.height).toBe('0px');
  });
  it('draws with one column', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 0, I: 1, M: 1 })] }));
    renderTrends(okRow());
    const matrix = await loaded();
    expect(within(matrix).getAllByRole('columnheader')).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'Open findings per run' }).querySelectorAll('[data-total]')).toHaveLength(1);
  });
});

describe('TrendsView aging', () => {
  it('writes ages with the singular and opens the finding on the Run view', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    const list = screen.getByRole('region', { name: 'Open the longest' });
    const days = [...list.querySelectorAll('.tr-days')].map((d) => d.textContent);
    expect(days).toEqual(['1day', '10days']);
    expect(within(list).getByText(/since 20 Nov/)).toBeInTheDocument();
    fireEvent.click(within(list).getByText('claim f2'));
    expect(window.location.hash).toBe('#/r/cad/run/r3/f/f2');
  });
  it.each([
    ['metaKey', { metaKey: true }],
    ['ctrlKey', { ctrlKey: true }],
    ['middle button', { button: 1 }]
  ])('leaves the hash alone on a %s click, so the browser can open a new tab', async (_name, init) => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    const list = screen.getByRole('region', { name: 'Open the longest' });
    // Runs after React's root listener, so it sees the component's own decision; then it cancels the click so jsdom's deferred link navigation
    // (setTimeout in _followAHyperlink) never fires and leaks a hash into the next case.
    const prevented: boolean[] = [];
    const record = (e: MouseEvent) => {
      prevented.push(e.defaultPrevented);
      e.preventDefault();
    };
    document.addEventListener('click', record);
    try {
      expect(window.location.hash).toBe('');
      fireEvent.click(within(list).getByText('claim f2'), init);
      expect(prevented).toEqual([false]);
      expect(window.location.hash).toBe('');
      fireEvent.click(within(list).getByText('claim f2'));
      expect(prevented).toEqual([false, true]);
      expect(window.location.hash).toBe('#/r/cad/run/r3/f/f2');
    } finally {
      document.removeEventListener('click', record);
    }
  });
  it('clamps the age of a future-dated finding at 0 days', async () => {
    mockApi(response({ aging: [aging('f9', '2026-12-05')] }));
    renderTrends(okRow());
    await loaded();
    const list = screen.getByRole('region', { name: 'Open the longest' });
    expect([...list.querySelectorAll('.tr-days')].map((d) => d.textContent)).toEqual(['0days']);
  });
  it('reads None. with no open finding', async () => {
    mockApi(response({ aging: [] }));
    renderTrends(okRow());
    await loaded();
    expect(within(screen.getByRole('region', { name: 'Open the longest' })).getByText('None.')).toBeInTheDocument();
  });
});

describe('TrendsView states', () => {
  it('shows the Overview text for a no-run-record row, not the empty-range text', async () => {
    const f = mockApi(response());
    renderTrends(bareRow('no-run-record', { mdOnly: 2 }));
    expect(screen.getByText('registered · 2 markdown-only reports, no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.queryByText('No runs in this range.')).not.toBeInTheDocument();
    expect(f).not.toHaveBeenCalled();
  });
  it('shows folder not found', () => {
    mockApi(response());
    renderTrends(bareRow('folder-not-found'));
    expect(screen.getByText('folder not found — /x/gone')).toBeInTheDocument();
  });
  it('says No runs in this range. and keeps the picker', async () => {
    mockApi(response({ columns: [], aging: [] }));
    renderTrends(okRow());
    expect(await screen.findByText('No runs in this range.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Last 10 runs/ })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Grades across runs' })).not.toBeInTheDocument();
  });
  it('says No such repo. for a row id the board does not list', () => {
    const f = mockApi(response());
    render(<TrendsView rows={[okRow()]} meta={meta} rowId="gone" defaultRange="last10" today={TODAY} />);
    expect(screen.getByText('No such repo.')).toBeInTheDocument();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('TrendsView load failures', () => {
  it("shows the server's message when the trends read answers 400", async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
      url.startsWith(`/api/rows/${ID}/trends?`) ? json({ message: 'Bad range.' }, 400) : json([])
    );
    renderTrends(okRow());
    expect(await screen.findByRole('alert')).toHaveTextContent('Bad range.');
    expect(screen.queryByRole('region', { name: 'Grades across runs' })).not.toBeInTheDocument();
  });
  it('says the API is not reachable when the fetch rejects', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    renderTrends(okRow());
    expect(await screen.findByRole('alert')).toHaveTextContent('The board API is not reachable.');
  });
});

describe('TrendsView row refresh', () => {
  const urls = (f: jest.Mock) => f.mock.calls.map((c) => c[0] as string);
  const trendsCalls = (f: jest.Mock) => urls(f).filter((u) => u.startsWith(`/api/rows/${ID}/trends?`)).length;
  const runsCalls = (f: jest.Mock) => urls(f).filter((u) => u === `/api/rows/${ID}/runs`).length;
  const view = (row: RowSummary) => <TrendsView rows={[row]} meta={meta} rowId={ID} defaultRange="last10" today={TODAY} />;

  it('refetches trends and runs when a re-audit adds a run, keeping the old matrix until the answer arrives', async () => {
    const f = mockApi(response());
    const { rerender } = render(view(okRow()));
    await loaded();
    expect([trendsCalls(f), runsCalls(f)]).toEqual([1, 1]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const newer = response({ total: 8, columns: [...response().columns, col('r4', '2026-11-30', 'deep', { C: 0, I: 0, M: 1 })] });
    f.mockImplementation((url: string) =>
      url.startsWith(`/api/rows/${ID}/trends?`) ? gate.then(() => json(newer)) : url === `/api/rows/${ID}/runs` ? json([]) : json({ message: 'nope' }, 404)
    );
    const reaudited = okRow();
    reaudited.latest = { ...reaudited.latest!, runId: 'r4' };
    reaudited.runCount = 8;
    rerender(view(reaudited));
    await waitFor(() => expect([trendsCalls(f), runsCalls(f)]).toEqual([2, 2]));
    // Still the first answer on screen while the second is pending: no blank flash.
    expect(within(screen.getByRole('region', { name: 'Grades across runs' })).getAllByRole('columnheader')).toHaveLength(4);
    await act(async () => release());
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Grades across runs' })).getAllByRole('columnheader')).toHaveLength(5));
  });

  it('refetches nothing when the rows list refreshes with the same run set', async () => {
    const f = mockApi(response());
    const { rerender } = render(view(okRow()));
    await loaded();
    rerender(view({ ...okRow(), name: 'renamed' }));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect([trendsCalls(f), runsCalls(f)]).toEqual([1, 1]);
  });
});

// Columns shared with the dimensions table and the bars tests: r1 and r2 and r3 as the plan fixes them, every grade cell measured B/80 unless overridden.
const R1 = '20261112T090000-1111111';
const R2 = '20261129T081900-2222222';
const R3 = '20261129T171900-3333333';
const cell = (over: Partial<TrendColumn['grades'][string]> = {}): TrendColumn['grades'][string] => ({ grade: 'B', score: 80, carried: false, ...over });
function column(runId: string, runDay: string, over: Partial<TrendColumn> = {}, cells: Partial<TrendColumn['grades']> = {}): TrendColumn {
  const grades: TrendColumn['grades'] = {};
  for (const d of DIMS) grades[d] = cell();
  Object.assign(grades, cells);
  return { runId, runDay, tier: 'deep', overall: 'B', overallScore: 80, regraded: false, added: 0, resolved: 0, grades, open: { C: 0, I: 0, M: 0 }, inputTokens: null, ...over };
}
const colR1 = (over: Partial<TrendColumn> = {}, cells: Partial<TrendColumn['grades']> = {}) =>
  column(R1, '2026-11-12', { overallScore: 70, added: 4, resolved: 0, inputTokens: 1000, open: { C: 1, I: 2, M: 3 }, ...over }, cells);
const colR2 = (over: Partial<TrendColumn> = {}, cells: Partial<TrendColumn['grades']> = {}) =>
  column(R2, '2026-11-29', { overallScore: 74, added: 3, resolved: 1, inputTokens: null, open: { C: 0, I: 1, M: 3 }, ...over }, cells);
const colR3 = (over: Partial<TrendColumn> = {}, cells: Partial<TrendColumn['grades']> = {}) =>
  column(R3, '2026-11-29', { overall: 'A', overallScore: 82, added: 0, resolved: 3, inputTokens: 2500, open: { C: 0, I: 1, M: 4 }, ...over }, cells);
const threeCols = () => [colR1(), colR2(), colR3()];
const agingOldest = (firstSeen = '2026-11-20', over: Partial<AgingItem> = {}) => aging('f1', firstSeen, over);

async function tiles(columns: TrendColumn[], ag: AgingItem[] = [agingOldest()], runDays: string[] = []) {
  mockApi(response({ columns, aging: ag }), runDays);
  renderTrends(okRow());
  return within(await screen.findByRole('region', { name: 'Trends summary' }));
}
const tileOf = (s: ReturnType<typeof within>, label: string | RegExp) => {
  const el = s.getByText(label).closest('.st') as HTMLElement;
  expect(el).not.toBeNull();
  return el;
};
const tipOf = (el: HTMLElement) => el.closest(".tip")?.querySelector('[role="tooltip"]')?.textContent ?? null;

describe('TrendsView tiles', () => {
  it('draws the big chip of the last overall, then the tiles in order', async () => {
    const s = await tiles(threeCols());
    const chip = document.querySelector('.tr-sum > .gr.big') as HTMLElement;
    expect(chip).toHaveTextContent('A');
    expect(chip.className).toContain(gradeClass('A'));
    const labels = Array.from(document.querySelectorAll('.tr-tiles .st > span')).map((l) => l.textContent);
    expect(labels).toEqual(['state now ›', 'since 12 Nov', 'over 2 days', 'found', 'resolved', 'open now', 'oldest open', 'input tokens']);
  });
  it('State now: the last score, linked to State, with the newest run in the Tip', async () => {
    const s = await tiles(threeCols());
    const t = tileOf(s, 'state now ›');
    expect(t).toHaveTextContent('82');
    expect(t).toHaveAttribute('href', '#/r/cad');
    expect(tipOf(t)).toBe("The repo's state after the newest run in range, 29 Nov 18:19.");
  });
  describe('Change', () => {
    it('a rise', async () => {
      const t = tileOf(await tiles(threeCols()), 'since 12 Nov');
      expect(t).toHaveTextContent('▲ 12');
      expect(tipOf(t)).toBe('70 after the first scored run in range (12 Nov) → 82 now.');
    });
    it('a fall', async () => {
      const t = tileOf(await tiles([colR1({ overallScore: 90 }), colR3({ overallScore: 82 })]), 'since 12 Nov');
      expect(t).toHaveTextContent('▼ 8');
    });
    it('equal', async () => {
      const t = tileOf(await tiles([colR1({ overallScore: 82 }), colR3()]), 'since 12 Nov');
      expect(t).toHaveTextContent('= 0');
    });
    it('last column unscored: a dash, since the first day, no Tip', async () => {
      const t = tileOf(await tiles([colR1(), colR2(), colR3({ overallScore: null })]), 'since 12 Nov');
      expect(t).toHaveTextContent('–');
      expect(tipOf(t)).toBeNull();
    });
    it('one column: a dash', async () => {
      const t = tileOf(await tiles([colR3()]), 'since 29 Nov');
      expect(t).toHaveTextContent('–');
      expect(tipOf(t)).toBeNull();
    });
    it('starts at the first column with a score', async () => {
      const t = tileOf(await tiles([colR1({ overallScore: null }), colR2(), colR3()]), 'since 29 Nov');
      expect(t).toHaveTextContent('▲ 8');
      expect(tipOf(t)).toBe('74 after the first scored run in range (29 Nov) → 82 now.');
    });
  });
  describe('Runs', () => {
    it('counts runs and days, and says how many measured every dimension', async () => {
      const t = tileOf(await tiles([colR1(), colR2({}, { docs: cell({ carried: true }) }), colR3()]), 'over 2 days');
      expect(t).toHaveTextContent('3 runs');
      expect(tipOf(t)).toBe('2 runs on 29 Nov. 2 measured every dimension, 1 only some.');
    });
    it('a never-requested dimension counts as not measured', async () => {
      const t = tileOf(
        await tiles([colR1(), colR2({}, { docs: cell({ carried: true }) }), colR3({}, { security: { grade: null, score: null, carried: false } })]),
        'over 2 days'
      );
      expect(tipOf(t)).toBe('2 runs on 29 Nov. 1 measured every dimension, 2 only some.');
    });
    it('a not-applicable dimension does not count against a column', async () => {
      const t = tileOf(await tiles([colR3({}, { db: { grade: null, score: null, carried: false, notApplicable: { reason: 'no database' } } })]), 'over 1 day');
      expect(tipOf(t)).toBe('1 measured every dimension, 0 only some.');
    });
    it('several busy days: most runs first, then newest', async () => {
      const t = tileOf(
        await tiles([colR1(), colR1(), colR2(), colR2(), colR2(), column('20261127T100000-4444444', '2026-11-27'), column('20261127T110000-5555555', '2026-11-27')]),
        'over 3 days'
      );
      expect(tipOf(t)).toMatch(/^3 runs on 29 Nov, 2 on 27 Nov, 2 on 12 Nov\. /);
    });
    it('one column: singular, no "runs on" clause', async () => {
      const t = tileOf(await tiles([colR3()]), 'over 1 day');
      expect(t).toHaveTextContent('1 run');
      expect(tipOf(t)).toBe('1 measured every dimension, 0 only some.');
    });
  });
  it('No columns: the empty line and no summary region', async () => {
    mockApi(response({ columns: [], aging: [] }));
    renderTrends(okRow());
    expect(await screen.findByText('No runs in this range.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Trends summary' })).toBeNull();
  });
  it('Found, Resolved and Open now', async () => {
    const s = await tiles(threeCols());
    expect(tileOf(s, 'found')).toHaveTextContent('+7');
    expect(tileOf(s, 'resolved')).toHaveTextContent('−4');
    const open = tileOf(s, 'open now');
    expect(open).toHaveTextContent('5');
    expect(tipOf(open)).toBe('0 Critical · 1 Important · 4 Minor');
  });
  describe('Oldest open', () => {
    it('age in days with the location and first-seen day in the Tip', async () => {
      const t = tileOf(await tiles(threeCols()), 'oldest open');
      expect(t).toHaveTextContent('10 days');
      expect(tipOf(t)).toBe('docs · a.ts:3 · first seen 20 Nov');
    });
    it('no aging: a dash, no Tip', async () => {
      const t = tileOf(await tiles(threeCols(), []), 'oldest open');
      expect(t).toHaveTextContent('–');
      expect(tipOf(t)).toBeNull();
    });
    it('one day and zero days', async () => {
      expect(tileOf(await tiles(threeCols(), [agingOldest('2026-11-29')]), 'oldest open')).toHaveTextContent('1 day');
      cleanup();
      expect(tileOf(await tiles(threeCols(), [agingOldest('2026-11-30')]), 'oldest open')).toHaveTextContent('0 days');
    });
    it('no location: the Tip leaves it out', async () => {
      const t = tileOf(await tiles(threeCols(), [agingOldest('2026-11-20', { file: undefined, line: undefined })]), 'oldest open');
      expect(tipOf(t)).toBe('docs · first seen 20 Nov');
    });
  });
  describe('Input tokens', () => {
    it('sums the costed runs and says how many carry none', async () => {
      const t = tileOf(await tiles(threeCols()), 'input tokens');
      expect(t).toHaveTextContent('3.5K');
      expect(tipOf(t)).toBe('Auditors + skeptics, 2 of 3 runs in range; 1 carry no cost.');
    });
    it('all costed', async () => {
      const t = tileOf(await tiles([colR1(), colR2({ inputTokens: 10 }), colR3()]), 'input tokens');
      expect(tipOf(t)).toBe('Auditors + skeptics, all 3 runs in range.');
    });
    it('imported record: all null reads a dash, never NaN', async () => {
      const t = tileOf(await tiles([colR1({ inputTokens: null }), colR2(), colR3({ inputTokens: null })]), 'input tokens');
      expect(t).toHaveTextContent('–');
      expect(t.textContent).not.toMatch(/NaN|null/);
      expect(tipOf(t)).toBeNull();
    });
  });
  it('the range picker draws two dots on a day with two runs', async () => {
    await tiles(threeCols(), [agingOldest()], ['2026-11-12', '2026-11-29', '2026-11-29']);
    fireEvent.click(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    expect(novDay(29).querySelectorAll('.dp-dots > *')).toHaveLength(2);
    expect(novDay(12).querySelectorAll('.dp-dots > *')).toHaveLength(1);
  });
});
