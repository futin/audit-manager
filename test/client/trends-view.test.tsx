/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { SEGMENTS } from '../../client/src/views/Trends/OpenBars';
import { TrendsView } from '../../client/src/views/Trends/TrendsView';
import { BANDS } from '../bands';
import { bandLegend, gradeClass } from '../../client/src/lib/grades';
import type { AgingItem, Meta, RowSummary, TrendColumn, TrendsResponse } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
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
  return { runId, runDay, tier, overall: 'B', overallScore: null, regraded: false, added: 0, resolved: 0, addedParts: null, grades, open, inputTokens: null, imported: false };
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
    agingAsOf: null,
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
const loaded = () => screen.findByRole('region', { name: 'Dimensions across runs' });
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
  it('opens the picker at once on a far-future route range, with Apply disabled', async () => {
    mockApi(response(), ['2026-11-12', '2026-11-20', '2026-11-29']);
    renderTrends(okRow(), { range: { from: '2027-01-01', to: '9999-12-31' } });
    await loaded();
    const chip = screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' });
    // Timed here: Jest cannot interrupt a synchronous loop, so a frozen open would otherwise still pass.
    const t0 = performance.now();
    fireEvent.click(chip);
    const ms = performance.now() - t0;
    expect(screen.getByRole('heading', { name: 'January 2027' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(ms).toBeLessThan(1000);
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

describe('TrendsView bars', () => {
  it('a carried null grade is a dash, not an empty chip', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 0, I: 0, M: 0 }, { db: { grade: null, score: null, carried: true } })] }));
    renderTrends(okRow());
    const table = await loaded();
    showScores();
    const tile = runCells(rowOf(table, 'db'))[0].querySelector('.tr-hc');
    expect(tile).toHaveTextContent(/^–$/);
    expect(tile).toHaveClass('kept');
  });
  it('draws with one column', async () => {
    mockApi(response({ columns: [col('r1', '2026-11-29', 'deep', { C: 0, I: 1, M: 1 })] }));
    renderTrends(okRow());
    const table = await loaded();
    showScores();
    for (const name of ['overall', ...DIMS]) expect(runCells(rowOf(table, name))).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'Open findings per run' }).querySelectorAll('[data-total]')).toHaveLength(1);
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
    expect(screen.queryByRole('region', { name: 'Dimensions across runs' })).not.toBeInTheDocument();
  });
  it('says No such repo. for a row id the board does not list', () => {
    const f = mockApi(response());
    render(<TrendsView rows={[okRow()]} meta={meta} rowId="gone" defaultRange="last10" today={TODAY} />);
    expect(screen.getByText('No such repo.')).toBeInTheDocument();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('TrendsView range picker before the runs are known', () => {
  const pickRange = (chip: HTMLElement) => {
    fireEvent.click(chip);
    fireEvent.click(novDay(12));
    fireEvent.click(novDay(20));
  };
  it('a range can be applied while the runs load', () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => new Promise(() => {}));
    renderTrends(okRow());
    pickRange(screen.getByRole('button', { name: 'Last 10 runs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(window.location.hash).toBe('#/r/cad/trends?from=2026-11-12&to=2026-11-20');
  });
  it('a range can be applied after a failed load', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => json({ message: 'Trends exploded.' }, 500));
    renderTrends(okRow());
    await screen.findByRole('button', { name: 'Retry' });
    pickRange(screen.getByRole('button', { name: 'Last 10 runs' }));
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();
  });
  it('a range cannot be applied once the runs are known to be none', async () => {
    mockApi(response());
    renderTrends(okRow());
    await loaded();
    pickRange(screen.getByRole('button', { name: '12 Nov – 29 Nov · 3 runs' }));
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });
});

describe('TrendsView load failures', () => {
  it("shows the server's message when the trends read answers 400", async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
      url.startsWith(`/api/rows/${ID}/trends?`) ? json({ message: 'Bad range.' }, 400) : json([])
    );
    renderTrends(okRow());
    expect(await screen.findByRole('alert')).toHaveTextContent('Bad range.');
    // Another range is the way out.
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Last 10 runs/ })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Dimensions across runs' })).not.toBeInTheDocument();
  });
  it('says the API is not reachable when the fetch rejects', async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    renderTrends(okRow());
    expect(await screen.findByRole('alert')).toHaveTextContent('The board API is not reachable.');
  });
  it('Retry draws the page after a failed load', async () => {
    const f = mockApi(response());
    const answers = f.getMockImplementation()!;
    f.mockImplementation((url: string) => (url.startsWith(`/api/rows/${ID}/trends?`) ? json({ message: 'Trends exploded.' }, 500) : answers(url)));
    renderTrends(okRow());
    expect(await screen.findByRole('alert')).toHaveTextContent('Trends exploded.');
    f.mockImplementation(answers);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await loaded()).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('TrendsView while the run records cannot be read', () => {
  it('keeps the loaded table, with the error and a Retry that clears it, and never says there are no runs', async () => {
    const f = mockApi(response());
    const answers = f.getMockImplementation()!;
    const view = (runCount: number) => <TrendsView rows={[{ ...okRow(), runCount }]} meta={meta} rowId={ID} defaultRange="last10" today={TODAY} />;
    const { rerender } = render(view(7));
    await loaded();
    f.mockImplementation(() => json({ message: "This repo's run records could not be read (audits/: could not read the folder — EMFILE).", code: 'records-unreadable' }, 500));
    rerender(view(8));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('could not read the folder — EMFILE');
    expect(screen.getByRole('region', { name: 'Dimensions across runs' })).toBeInTheDocument();
    expect(screen.queryByText('No runs in this range.')).not.toBeInTheDocument();
    f.mockImplementation(answers);
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByRole('region', { name: 'Dimensions across runs' })).toBeInTheDocument();
  });
});

describe('TrendsView row refresh', () => {
  const urls = (f: jest.Mock) => f.mock.calls.map((c) => c[0] as string);
  const trendsCalls = (f: jest.Mock) => urls(f).filter((u) => u.startsWith(`/api/rows/${ID}/trends?`)).length;
  const runsCalls = (f: jest.Mock) => urls(f).filter((u) => u === `/api/rows/${ID}/runs`).length;
  const view = (row: RowSummary) => <TrendsView rows={[row]} meta={meta} rowId={ID} defaultRange="last10" today={TODAY} />;

  it('refetches trends and runs when a re-audit adds a run, keeping the old table until the answer arrives', async () => {
    const f = mockApi(response());
    const { rerender } = render(view(okRow()));
    const table = await loaded();
    showScores();
    expect(runCells(rowOf(table, 'overall'))).toHaveLength(3);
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
    expect(runCells(rowOf(screen.getByRole('region', { name: 'Dimensions across runs' }), 'overall'))).toHaveLength(3);
    await act(async () => release());
    // The view does not remount on a refetch, so Scores stays pressed.
    await waitFor(() => expect(runCells(rowOf(screen.getByRole('region', { name: 'Dimensions across runs' }), 'overall'))).toHaveLength(4));
    expect(screen.getByRole('button', { name: 'Scores' })).toHaveAttribute('aria-pressed', 'true');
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
  return { runId, runDay, tier: 'deep', overall: 'B', overallScore: 80, regraded: false, added: 0, resolved: 0, addedParts: null, grades, open: { C: 0, I: 0, M: 0 }, inputTokens: null, imported: false, ...over };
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
      // The number big, the unit in StatTile's muted suffix (the mock's `8<i> runs</i>`).
      expect(t.querySelector('b')?.firstChild?.textContent).toBe('3');
      expect(t.querySelector('b > i')).toHaveTextContent(/^runs$/);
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
      expect(t.querySelector('b')).toHaveTextContent(/^1 run$/);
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
      expect(t.querySelector('b')?.firstChild?.textContent).toBe('10');
      expect(t.querySelector('b > i')).toHaveTextContent(/^days$/);
      expect(tipOf(t)).toBe('docs · a.ts:3 · first seen 20 Nov');
    });
    it('no aging: a dash, no Tip', async () => {
      const t = tileOf(await tiles(threeCols(), []), 'oldest open');
      expect(t).toHaveTextContent('–');
      expect(tipOf(t)).toBeNull();
    });
    it('one day and zero days', async () => {
      expect(tileOf(await tiles(threeCols(), [agingOldest('2026-11-29')]), 'oldest open').querySelector('b')).toHaveTextContent(/^1 day$/);
      cleanup();
      expect(tileOf(await tiles(threeCols(), [agingOldest('2026-11-30')]), 'oldest open').querySelector('b')).toHaveTextContent(/^0 days$/);
    });
    it('in a past range: counts to the last run in it, and the Tip says so', async () => {
      mockApi(response({ columns: threeCols(), aging: [agingOldest('2026-11-01')], agingAsOf: '2026-11-10' }));
      renderTrends(okRow());
      await loaded();
      const t = tileOf(within(screen.getByRole('region', { name: 'Trends summary' })), 'oldest open');
      expect(t.querySelector('b')).toHaveTextContent(/^9 days$/);
      expect(tipOf(t)).toBe('docs · a.ts:3 · first seen 1 Nov · counted to 10 Nov');
    });
    it('no location: the Tip leaves it out', async () => {
      const t = tileOf(await tiles(threeCols(), [agingOldest('2026-11-20', { file: undefined, line: undefined })]), 'oldest open');
      expect(tipOf(t)).toBe('docs · first seen 20 Nov');
    });
    it('a null line, which a record may hold: the Tip names the file alone', async () => {
      const t = tileOf(await tiles(threeCols(), [agingOldest('2026-11-20', { line: null as never })]), 'oldest open');
      expect(tipOf(t)).toBe('docs · a.ts · first seen 20 Nov');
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

// The dimensions table's cells as the plan fixes them, on Task 9's three columns: architecture measured, kept, measured; runtime kept in every column (a
// score from before the range); db never scored, then not applicable; security never requested; the other four measured B/80 throughout.
const NONE = { grade: null, score: null, carried: false };
const KEPT_RUNTIME = cell({ score: 75, carried: true });
function dimCols(over: [Partial<TrendColumn>, Partial<TrendColumn>, Partial<TrendColumn>] = [{}, {}, {}]): TrendColumn[] {
  return [
    colR1(over[0], { architecture: cell({ grade: 'C', score: 70 }), runtime: KEPT_RUNTIME, db: NONE, security: NONE }),
    colR2(over[1], { architecture: cell({ grade: 'C', score: 70, carried: true }), runtime: KEPT_RUNTIME, db: NONE, security: NONE }),
    colR3(over[2], { architecture: cell({ score: 85 }), runtime: KEPT_RUNTIME, db: { ...NONE, notApplicable: { reason: 'no datastore' } }, security: NONE })
  ];
}
async function dimsTable(columns: TrendColumn[] = dimCols()) {
  mockApi(response({ columns }));
  renderTrends(okRow());
  return loaded();
}
/** The table row named `name` (the bold text of its row header). */
function rowOf(table: HTMLElement, name: string): HTMLElement {
  const row = [...table.querySelectorAll('[role="row"]')].find((r) => r.querySelector('[role="rowheader"] b')?.textContent === name);
  if (!row) throw new Error(`no row ${name}`);
  return row as HTMLElement;
}
const subOf = (row: HTMLElement) => row.querySelector('[role="rowheader"] .xs')?.textContent;
/** Lines mode: Now, Change, the sparkline, Low – high, Last measured; Scores mode: Now, Change, then one cell per column. */
const cellsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('[role="cell"]')];
const runCells = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('.tr-run')];
const pointsOf = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>('.tr-p')];
const dotOf = (p: HTMLElement) => p.querySelector('i') as HTMLElement;
const changeOf = (row: HTMLElement) => {
  const c = cellsOf(row)[1];
  return [c.querySelector('b')?.textContent, c.querySelector('span')?.textContent ?? null];
};
const showScores = () => fireEvent.click(screen.getByRole('button', { name: 'Scores' }));
const legendOf = (table: HTMLElement) => table.querySelector('.tr-dleg') as HTMLElement;

describe('TrendsView dimensions table, Lines', () => {
  it('draws Lines by default with the run count and the hover hint', async () => {
    const t = await dimsTable();
    expect(within(t).getByRole('button', { name: 'Lines' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(t).getByRole('button', { name: 'Scores' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(t).getByText('3 runs in range · oldest left · hover a point or a tile for its run')).toBeInTheDocument();
  });
  it('lists overall first, then the dimensions in skill order', async () => {
    const t = await dimsTable();
    const names = [...t.querySelectorAll('[role="rowheader"] b')].map((b) => b.textContent);
    expect(names).toEqual(['overall', ...DIMS]);
    expect(subOf(rowOf(t, 'overall'))).toBe('the state after each run');
  });
  it('the overall row: Now, Change, Low – high and every run', async () => {
    const row = rowOf(await dimsTable(), 'overall');
    const [now, , , range, last] = cellsOf(row);
    expect(now).toHaveTextContent(/^A82$/);
    expect(changeOf(row)).toEqual(['▲ 12', 'from 70']);
    expect(range).toHaveTextContent(/^70–82$/);
    expect(last).toHaveTextContent(/^every run$/);
  });
  it('a dimension measured by some runs', async () => {
    const row = rowOf(await dimsTable(), 'architecture');
    const [now, , , range, last] = cellsOf(row);
    expect(now).toHaveTextContent(/^B85$/);
    expect(now.querySelector('.gr')).toHaveClass(gradeClass('B'));
    expect(changeOf(row)).toEqual(['▲ 15', 'from 70']);
    expect(subOf(row)).toBe('measured by 2 of 3 runs');
    expect(range).toHaveTextContent(/^70–85$/);
    expect(last).toHaveTextContent(/^29 Nov 18:19$/);
    const points = pointsOf(row);
    expect(points.map((p) => dotOf(p).classList.contains('kept'))).toEqual([false, true, false]);
    expect(dotOf(points[0])).toHaveClass(gradeClass('C'));
    expect(points.map((p) => tipOf(dotOf(p)))).toEqual([
      '12 Nov 10:00 · C 70',
      '29 Nov 09:19 · C 70 · not measured by this run, score kept',
      '29 Nov 18:19 · B 85'
    ]);
    expect(row.querySelector('polyline')).not.toBeNull();
  });
  it('a dimension the newest run holds not applicable: the reason, dashes and no points', async () => {
    const row = rowOf(await dimsTable(), 'db');
    expect(subOf(row)).toBe('no datastore');
    expect(cellsOf(row)[0]).toHaveTextContent(/^–$/);
    expect(changeOf(row)).toEqual(['–', null]);
    expect(pointsOf(row)).toHaveLength(0);
  });
  it('a dimension no run scored: never measured', async () => {
    const row = rowOf(await dimsTable(), 'security');
    expect(subOf(row)).toBe('never measured');
    expect(cellsOf(row)[4]).toHaveTextContent(/^never measured$/);
    expect(changeOf(row)).toEqual(['–', null]);
    expect(pointsOf(row)).toHaveLength(0);
  });
  it('a dimension scored only by carried cells: before this range', async () => {
    const row = rowOf(await dimsTable(), 'runtime');
    const [now, , , range, last] = cellsOf(row);
    expect(subOf(row)).toBe('measured by 0 of 3 runs');
    expect(now).toHaveTextContent(/^B75$/);
    expect(range).toHaveTextContent(/^–$/);
    expect(last).toHaveTextContent(/^before this range$/);
    expect(changeOf(row)).toEqual(['= 0', 'from 75']);
    expect(pointsOf(row).map((p) => dotOf(p).classList.contains('kept'))).toEqual([true, true, true]);
  });
  it('one column: a single point per scored row, no line, Change –', async () => {
    const t = await dimsTable([dimCols()[2]]);
    for (const name of ['overall', 'architecture', 'fe-be', 'runtime', 'tests', 'docs', 'bugs']) {
      const row = rowOf(t, name);
      expect(pointsOf(row)).toHaveLength(1);
      expect(row.querySelector('polyline')).toBeNull();
      expect(changeOf(row)).toEqual(['–', null]);
    }
    expect(within(t).getByText('1 run in range · oldest left · hover a point or a tile for its run')).toBeInTheDocument();
  });
  it('draws a score below 40 at the 40 line', async () => {
    const t = await dimsTable([
      colR1({}, { architecture: cell({ grade: 'E', score: 30 }) }),
      colR2({}, { architecture: cell({ grade: 'E', score: 40 }) }),
      colR3({}, { architecture: cell({ grade: 'A', score: 100 }) })
    ]);
    const [low, forty, top] = pointsOf(rowOf(t, 'architecture'));
    expect(low.style.bottom).toBe(forty.style.bottom);
    expect(top.style.bottom).not.toBe(forty.style.bottom);
  });
  it('ticks one day per distinct day, at its first column', async () => {
    const t = await dimsTable();
    expect([...t.querySelectorAll('.tr-axis > span')].map((s) => s.textContent)).toEqual(['12 Nov', '29 Nov']);
  });
  it('hides a tick that would touch the one before it, so a narrow column thins its days', async () => {
    // A 60 px axis and 36 px labels: each tick's box is its left % of 60 px, ±18.
    const rect = (x: number, w: number) => ({ x, y: 0, left: x, top: 0, width: w, height: w ? 14 : 0, right: x + w, bottom: w ? 14 : 0, toJSON: () => ({}) });
    const spy = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.parentElement?.classList.contains('tr-axis') ? rect((parseFloat(this.style.left) / 100) * 60 - 18, 36) : rect(0, 0);
    });
    try {
      const t = await dimsTable([
        column('20261112T100000-1111111', '2026-11-12'),
        column('20261113T100000-2222222', '2026-11-13'),
        column('20261114T100000-3333333', '2026-11-14'),
        column('20261129T100000-4444444', '2026-11-29')
      ]);
      const ticks = [...t.querySelectorAll('.tr-axis > span')] as HTMLElement[];
      expect(ticks.map((s) => s.textContent)).toEqual(['12 Nov', '13 Nov', '14 Nov', '29 Nov']);
      expect(ticks.map((s) => s.style.visibility)).toEqual(['', 'hidden', 'hidden', '']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('TrendsView dimensions table, Scores', () => {
  it('one cell per column per row, headers grouped by day with the time on a busy day', async () => {
    const t = await dimsTable();
    showScores();
    expect(within(t).getByRole('button', { name: 'Scores' })).toHaveAttribute('aria-pressed', 'true');
    for (const name of ['overall', ...DIMS]) expect(runCells(rowOf(t, name))).toHaveLength(3);
    const heads = [...t.querySelectorAll('.tr-runh')].map((h) => [h.querySelector('span')?.textContent, h.querySelector('i')?.textContent]);
    expect(heads).toEqual([
      ['12 Nov', ''],
      ['29 Nov', '09:19'],
      ['', '18:19']
    ]);
    expect(t.querySelector('polyline')).toBeNull();
  });
  it('a carried cell is outlined, with the kept tail on its Tip', async () => {
    const t = await dimsTable();
    showScores();
    const [r1, r2, r3] = runCells(rowOf(t, 'architecture')).map((c) => c.querySelector('.tr-hc') as HTMLElement);
    expect(r1).toHaveTextContent('70');
    expect(r1).toHaveClass(gradeClass('C'));
    expect(r1).not.toHaveClass('kept');
    expect(r2).toHaveClass('kept');
    expect(tipOf(r2)).toBe('29 Nov 09:19 · C 70 · not measured by this run, score kept');
    expect(tipOf(r3)).toBe('29 Nov 18:19 · B 85');
  });
  it('a not-applicable cell is empty with the reason as its Tip; a null score reads –', async () => {
    const t = await dimsTable();
    showScores();
    const db = runCells(rowOf(t, 'db')).map((c) => c.querySelector('.tr-hc') as HTMLElement);
    expect(db[2]).toBeEmptyDOMElement();
    expect(tipOf(db[2])).toBe('no datastore');
    expect(db[0]).toHaveTextContent(/^–$/);
    expect(runCells(rowOf(t, 'security'))[1].querySelector('.tr-hc')).toHaveTextContent(/^–$/);
  });
  it('switching back to Lines restores the sparkline; a new view starts in Lines', async () => {
    let t = await dimsTable();
    showScores();
    fireEvent.click(screen.getByRole('button', { name: 'Lines' }));
    expect(pointsOf(rowOf(t, 'architecture'))).toHaveLength(3);
    showScores();
    cleanup();
    t = await dimsTable();
    expect(within(t).getByRole('button', { name: 'Lines' })).toHaveAttribute('aria-pressed', 'true');
    expect(runCells(rowOf(t, 'overall'))).toHaveLength(0);
  });
});

describe('TrendsView dimensions legend', () => {
  it('Lines: the point key and the scale, no band chips', async () => {
    const leg = legendOf(await dimsTable());
    expect(leg).toHaveTextContent('measured by that run, coloured by grade');
    expect(leg).toHaveTextContent('not measured, the state kept its score');
    expect(leg).toHaveTextContent('scale 40–100');
    expect(leg.querySelector('.gr')).toBeNull();
  });
  it('Scores: the band chips and the kept tile, no scale', async () => {
    const t = await dimsTable();
    showScores();
    const leg = legendOf(t);
    const chips = [...leg.querySelectorAll('.gr')].map((g) => ({ letter: g.textContent, label: g.parentElement!.textContent!.slice(g.textContent!.length) }));
    expect(chips).toEqual(bandLegend(BANDS));
    expect(leg).toHaveTextContent('not measured, score kept');
    expect(leg).not.toHaveTextContent('scale 40–100');
  });
  it('draws no regraded line when no column is regraded', async () => {
    const t = await dimsTable();
    expect(within(t).queryByText(/regraded with the current rule/)).toBeNull();
  });
  it.each([
    ['one', dimCols([{}, { regraded: true }, {}]), '1 of 3 runs regraded with the current rule · its markdown report still prints the older letter'],
    [
      'two',
      dimCols([{ regraded: true }, { regraded: true }, {}]),
      '2 of 3 runs regraded with the current rule · their markdown reports still print the older letter'
    ]
  ])('says how many runs are regraded (%s), in both modes', async (_n, columns, text) => {
    const t = await dimsTable(columns);
    expect(legendOf(t)).toHaveTextContent(text);
    showScores();
    expect(legendOf(t)).toHaveTextContent(text);
  });
});

describe('TrendsView open bars', () => {
  const barsOf = async (columns: TrendColumn[] = threeCols()) => {
    mockApi(response({ columns, aging: [] }));
    renderTrends(okRow());
    await loaded();
    return screen.getByRole('region', { name: 'Open findings per run' });
  };
  it('heads the region and notes the pair under each bar', async () => {
    const bars = await barsOf();
    expect(within(bars).getByRole('heading', { name: 'Open findings after each run' })).toBeInTheDocument();
    expect(bars).toHaveTextContent('under each bar: +new −resolved in that run');
    expect([...bars.querySelectorAll('.tr-key')].map((k) => k.textContent)).toEqual(['Critical', 'Important', 'Minor']);
  });
  it('draws the totals above the bars', async () => {
    const bars = await barsOf();
    expect([...bars.querySelectorAll('[data-total]')].map((e) => e.textContent)).toEqual(['6', '4', '5']);
  });
  it('labels each bar with its day, and the time only on a day with several runs', async () => {
    const bars = await barsOf();
    const labels = [...bars.querySelectorAll('[data-day]')];
    expect(labels.map((l) => l.querySelector('b')?.textContent)).toEqual(['12 Nov', '29 Nov', '29 Nov']);
    expect(labels.map((l) => l.textContent)).toEqual(['12 Nov', '29 Nov09:19', '29 Nov18:19']);
  });
  it('draws +new and −resolved under each bar', async () => {
    const bars = await barsOf();
    const flow = [...bars.querySelectorAll('[data-flow]')];
    expect(flow.map((f) => f.textContent)).toEqual(['+4 −0', '+3 −1', '+0 −3']);
    expect(flow[0].querySelector('.tr-new')).toHaveTextContent('+4');
    expect(flow[0].querySelector('.tr-res')).toHaveTextContent('−0');
  });
  it('gives each bar a Tip with the run, its split and its flow', async () => {
    const bars = await barsOf();
    const tips = [...bars.querySelectorAll('[data-bar]')].map((b) => tipOf(b as HTMLElement));
    expect(tips).toEqual([
      '12 Nov 10:00 · 6 open: 1 Critical, 2 Important, 3 Minor · +4 new, −0 resolved',
      '29 Nov 09:19 · 4 open: 0 Critical, 1 Important, 3 Minor · +3 new, −1 resolved',
      '29 Nov 18:19 · 5 open: 0 Critical, 1 Important, 4 Minor · +0 new, −3 resolved'
    ]);
  });
  it('scales every bar to the range maximum: the tallest fills the chart, a smaller one is a share of it', async () => {
    const bars = await barsOf();
    const height = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-seg]')].reduce((h, i) => h + parseInt(i.style.height, 10), 0);
    const stacks = [...bars.querySelectorAll('.tr-stack')];
    expect(stacks.map(height)).toEqual([180, 120, 150]);
  });
  it('stacks Critical and Important at the base and Minor on top', async () => {
    const bars = await barsOf();
    expect([...bars.querySelector('.tr-stack')!.querySelectorAll('i')].map((i) => i.getAttribute('data-seg'))).toEqual(['C', 'I', 'M']);
  });
  it('floors a non-zero segment at 2 px', async () => {
    const bars = await barsOf([col('r1', '2026-11-29', 'deep', { C: 1, I: 0, M: 1000 })]);
    const stack = bars.querySelector('.tr-stack')!;
    expect((stack.querySelector('[data-seg="C"]') as HTMLElement).style.height).toBe('2px');
    expect((stack.querySelector('[data-seg="I"]') as HTMLElement).style.height).toBe('0px');
  });
  // jsdom drops a `var()` background from an inline style, so the colours are pinned on the table the bars and the legend dots both draw from.
  it('colours the segments with defined tokens, Minor as --hairline2', () => {
    expect(SEGMENTS.map((s) => [s.key, s.color])).toEqual([['C', 'var(--red)'], ['I', 'var(--amber)'], ['M', 'var(--hairline2)']]);
    // Every token used must be declared in the theme or the client CSS (the mock-only --minor once was not).
    const css = ['shared/theme.css', 'client/src/styles.css', 'client/src/components/components.css'].map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const { color } of SEGMENTS) expect(css).toMatch(new RegExp(`${/--[\w-]+/.exec(color)![0]}\\s*:`));
  });
  it('keeps the role="img" summary, with each run new and resolved', async () => {
    const bars = await barsOf();
    const label = within(bars).getByRole('img').getAttribute('aria-label')!;
    expect(label).toContain('12 Nov 1 Critical 2 Important 3 Minor, 4 new, 0 resolved');
    expect(label).toContain('29 Nov 1 Important 4 Minor, 0 new, 3 resolved');
  });
  it('an imported record shows the day alone, with no dangling separator', async () => {
    const imported = column('20261129T000001-nogit', '2026-11-29', { open: { C: 0, I: 0, M: 2 }, added: 1, resolved: 0, imported: true });
    const bars = await barsOf([imported, colR3()]);
    const tips = [...bars.querySelectorAll('[data-bar]')].map((b) => tipOf(b as HTMLElement));
    expect(tips[0]).toBe('29 Nov · 2 open: 0 Critical, 0 Important, 2 Minor · +1 new, −0 resolved');
    expect([...bars.querySelectorAll('[data-day]')].map((l) => l.textContent)).toEqual(['29 Nov', '29 Nov18:19']);
  });
  describe('with the new findings split into parts', () => {
    const parts = (introduced: number, older: number, script: number, undated: number) => ({ introduced, older, script, undated });
    const at = (day: string, over: Partial<TrendColumn>) => column(`${day.replaceAll('-', '')}T100000-abc`, day, { resolved: 5, ...over });
    const four = () => at('2026-11-12', { added: 35, addedParts: parts(2, 26, 3, 4) });
    const three = () => at('2026-11-20', { added: 28, addedParts: parts(1, 26, 1, 0) });
    const none = () => at('2026-11-29', { added: 28 });
    const flowsOf = (bars: HTMLElement) => [...bars.querySelectorAll('[data-flow]')].map((f) => f.textContent);
    const tipsOf = (bars: HTMLElement) => [...bars.querySelectorAll('[data-bar]')].map((b) => tipOf(b as HTMLElement)?.replace(/^.*Minor · /, ''));
    const gridOf = (bars: HTMLElement) => bars.querySelector<HTMLElement>('.tr-bgrid')!;

    it('draws introduced, other new (muted) and resolved; a column without parts keeps the pair', async () => {
      const bars = await barsOf([four(), three(), none()]);
      expect(flowsOf(bars)).toEqual(['+2 +33 −5', '+1 +27 −5', '+28 −5']);
      const first = bars.querySelector('[data-flow]')!;
      expect(first.querySelector('.tr-new')).toHaveTextContent('+2');
      expect(first.querySelector('.tr-oth')).toHaveTextContent('+33');
      expect(first.querySelector('.tr-res')).toHaveTextContent('−5');
    });
    it('draws +0 other when every new finding was introduced', async () => {
      const bars = await barsOf([at('2026-11-29', { added: 1, addedParts: parts(1, 0, 0, 0) })]);
      expect(flowsOf(bars)).toEqual(['+1 +0 −5']);
    });
    it('names the parts in each tooltip, leaving out the zero ones', async () => {
      const bars = await barsOf([four(), three(), none()]);
      expect(tipsOf(bars)).toEqual([
        '+35 new (2 introduced, 26 in older code, 3 filed by a script, 4 not dated), −5 resolved',
        '+28 new (1 introduced, 26 in older code, 1 filed by a script), −5 resolved',
        '+28 new, −5 resolved'
      ]);
    });
    it('says the same words in the chart label', async () => {
      const bars = await barsOf([three(), none()]);
      const label = within(bars).getByRole('img').getAttribute('aria-label')!;
      expect(label).toContain('20 Nov none open, 28 new (1 introduced, 26 in older code, 1 filed by a script), 5 resolved');
      expect(label).toContain('29 Nov none open, 28 new, 5 resolved');
    });
    it('captions the three numbers when any shown column has parts', async () => {
      const bars = await barsOf([none(), three()]);
      expect(bars).toHaveTextContent('under each bar: +introduced +other new −resolved in that run');
      expect(bars.querySelector('.tr-title .tr-oth')).toHaveTextContent('+other new');
    });
    it('keeps the total in the found tile', async () => {
      await barsOf([four(), three()]);
      const tiles = within(screen.getByRole('region', { name: 'Trends summary' }));
      expect(tileOf(tiles, 'found')).toHaveTextContent('+63');
    });
    it('widens every column to 84 px once any shown column has parts', async () => {
      const bars = await barsOf([none(), three(), four()]);
      expect(gridOf(bars).style.minWidth).toBe('268px');
      expect(gridOf(bars)).toHaveClass('split');
      // jsdom does no layout, so the column minimum the class selects is pinned on the stylesheet.
      const css = readFileSync('client/src/views/Trends/Trends.css', 'utf8');
      expect(css).toMatch(/\.tr-bgrid\.split \.tr-col, \.tr-bgrid\.split \.tr-lbl > div, \.tr-bgrid\.split \.tr-flow > div \{ min-width: 84px \}/);
    });
    it('keeps the 52 px columns when no shown column has parts', async () => {
      const bars = await barsOf([none(), at('2026-11-30', { added: 0 })]);
      expect(gridOf(bars).style.minWidth).toBe('120px');
      expect(gridOf(bars)).not.toHaveClass('split');
      expect(bars).toHaveTextContent('under each bar: +new −resolved in that run');
    });
  });
  it('emits no duplicate-key warning', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await barsOf();
      expect(spy.mock.calls.filter((c) => String(c[0]).includes('same key'))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
  // React logs a missing key once per component for as long as its module lives, so the renders above would use the warning up: this one gets a React of
  // its own, and only the bars are drawn with it.
  it('emits no missing-key warning', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      jest.isolateModules(() => {
        const { act: freshAct, createElement } = require('react') as typeof import('react');
        const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');
        const { OpenBars } = require('../../client/src/views/Trends/OpenBars') as typeof import('../../client/src/views/Trends/OpenBars');
        const host = document.createElement('div');
        const root = createRoot(host);
        freshAct(() => root.render(createElement(OpenBars, { columns: threeCols(), today: TODAY })));
        expect(host.querySelectorAll('[data-bar]')).toHaveLength(3);
        freshAct(() => root.unmount());
      });
      expect(spy.mock.calls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('TrendsView longest open', () => {
  const items = () => [
    aging('f1', '2026-11-20', { claim: 'first `claim`', evidence: 'the evidence of f1', fix: 'the fix of f1', verification: 'the skeptic upheld it', severity: 'Important' }),
    aging('f2', '2026-11-29', { claim: 'second claim', verification: 'census-verified' })
  ];
  const listOf = async (ag: AgingItem[] = items(), columns: TrendColumn[] = threeCols()) => {
    mockApi(response({ columns, aging: ag }));
    renderTrends(okRow());
    await loaded();
    return screen.getByRole('region', { name: 'Open the longest' });
  };
  const rowsOf = (list: HTMLElement) => [...list.querySelectorAll('.frow')] as HTMLElement[];
  it('heads the section and links to the newest run, no finding', async () => {
    const list = await listOf();
    expect(within(list).getByRole('heading', { name: 'Open the longest' })).toBeInTheDocument();
    expect(list).toHaveTextContent('by first seen · a row opens the finding');
    expect(within(list).getByRole('link', { name: 'All 5 open ›' })).toHaveAttribute('href', `#/r/cad/run/${R3}`);
  });
  it('lists the rows in API order with the age chip as the lead', async () => {
    const list = await listOf();
    const rows = rowsOf(list);
    expect(rows.map((r) => r.querySelector('.tr-agec')?.textContent)).toEqual(['10 days open', '1 day open']);
    expect(rows[0]).toHaveTextContent('first claim');
    expect(rows[1]).toHaveTextContent('second claim');
  });
  it('clamps the age of a future-dated finding at 0 days', async () => {
    const list = await listOf([aging('f9', '2026-12-05')]);
    expect(rowsOf(list)[0].querySelector('.tr-agec')).toHaveTextContent('0 days open');
  });
  it('in a past range: counts the days to the last run in it, not to today', async () => {
    mockApi(response({ columns: threeCols(), aging: [aging('f1', '2026-11-01')], agingAsOf: '2026-11-10' }));
    renderTrends(okRow());
    await loaded();
    expect(rowsOf(screen.getByRole('region', { name: 'Open the longest' }))[0].querySelector('.tr-agec')).toHaveTextContent(/^9 days open$/);
  });
  it('a row says that a new finding is in older code, as on Run', async () => {
    const rows = rowsOf(await listOf([aging('f1', '2026-11-20', { status: 'new', origin: 'older' })]));
    expect(rows[0]).toHaveTextContent('new · older code');
  });
  it('a row shows its verdict chip as on Run', async () => {
    const rows = rowsOf(await listOf());
    expect(rows[0].querySelector('.vf')).toHaveTextContent('✓ upheld');
    expect(rows[1].querySelector('.vf')).toHaveTextContent('census-verified');
  });
  it('a row opens the dialog over the list; the arrow steps, Escape closes, and the hash never changes', async () => {
    const list = await listOf();
    expect(window.location.hash).toBe('');
    fireEvent.click(rowsOf(list)[0]);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('1 of 2');
    expect(window.location.hash).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next finding' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('2 of 2');
    expect(screen.getByRole('dialog')).toHaveTextContent('second claim');
    expect(window.location.hash).toBe('');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
  });
  it('the dialog shows the finding evidence and fix', async () => {
    const list = await listOf();
    fireEvent.click(rowsOf(list)[0]);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('the evidence of f1')).toBeInTheDocument();
    expect(dialog.getByText('the fix of f1')).toBeInTheDocument();
    expect(dialog.getByText('the skeptic upheld it')).toBeInTheDocument();
  });
  describe('when the list is refetched under an open dialog', () => {
    const four = () => ['f1', 'f2', 'f3', 'f4'].map((id) => aging(id, '2026-11-20'));
    const dialog = () => screen.queryByRole('dialog');
    /** Opens `f3`, then answers later requests with `next()`; the returned function is the rows refresh that says a newer run landed. */
    async function openThird() {
      let ag = four();
      (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
        url.startsWith(`/api/rows/${ID}/trends?`) ? json(response({ columns: threeCols(), aging: ag })) : json([])
      );
      let runCount = 7;
      const view = () => <TrendsView rows={[{ ...okRow(), runCount }]} meta={meta} rowId={ID} defaultRange="last10" today={TODAY} />;
      const { rerender } = render(view());
      await loaded();
      fireEvent.click(rowsOf(screen.getByRole('region', { name: 'Open the longest' }))[2]);
      expect(dialog()).toHaveTextContent('claim f3');
      expect(dialog()).toHaveTextContent('3 of 4');
      return async (keep: (id: string) => boolean) => {
        // A newer run read them, so every item carries its run id.
        ag = four().filter((a) => keep(a.id)).map((a) => ({ ...a, runId: `r${++runCount}` }));
        rerender(view());
        await act(() => new Promise<void>((r) => setTimeout(r, 0)));
      };
    }
    it('stays on its finding when an earlier one left the list', async () => {
      const refetch = await openThird();
      await refetch((id) => id !== 'f1');
      expect(dialog()).toHaveTextContent('claim f3');
      expect(dialog()).toHaveTextContent('2 of 3');
    });
    it('closes when its finding left the list, and stays closed when that finding returns', async () => {
      const refetch = await openThird();
      await refetch((id) => id !== 'f3');
      expect(dialog()).toBeNull();
      await refetch(() => true);
      expect(rowsOf(screen.getByRole('region', { name: 'Open the longest' }))).toHaveLength(4);
      expect(dialog()).toBeNull();
    });
  });
  it('reads None. with no open finding, and no rows', async () => {
    const list = await listOf([]);
    expect(within(list).getByText('None.')).toBeInTheDocument();
    expect(rowsOf(list)).toHaveLength(0);
  });
});
