/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import { OverviewView } from '../../client/src/views/Overview/OverviewView';
import { BANDS } from '../bands';
import type { BoardSettings, Meta, RowSummary, RowsResponse } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 4, dimensions: DIMS, bands: BANDS };
const settings: BoardSettings = { staleDays: 14, overviewSort: 'worst', trendsRange: 'last5' };
const TODAY = '2026-11-30';

function ok(id: string, name: string, o: { grade?: string; open?: [number, number, number]; runDay?: string; runId?: string; tier?: string; label?: 'incremental' | 'full' | null; grades?: Record<string, string | null>; scope?: string; unreadable?: RowSummary['unreadable']; prior?: { grade: string | null; score: number | null } | null; score?: number | null } = {}): RowSummary {
  const [C, I, M] = o.open ?? [0, 0, 0];
  return {
    id,
    name,
    path: `/p/${name}`,
    scope: o.scope ?? '',
    state: 'ok',
    latest: {
      runId: o.runId ?? '20261129T100000Z',
      runDay: o.runDay ?? '2026-11-29',
      mode: { tier: o.tier ?? 'deep', label: o.label === undefined ? 'incremental' : o.label, fullDims: [] },
      overall: { grade: o.grade ?? 'B', score: o.score ?? null, heldBy: null, regraded: null },
      grades: o.grades ?? Object.fromEntries(DIMS.map((d) => [d, 'B'])),
      open: { C, I, M }
    },
    hasPrior: o.prior !== null,
    repoState: {
      overall: { grade: o.grade ?? 'B', score: o.score ?? null, heldBy: null },
      dims: {},
      lastMeasured: { runDay: o.runDay ?? '2026-11-29', modeLabel: 'deep · incremental', dims: null },
      prior: o.prior === undefined ? { grade: 'C', score: null } : o.prior,
      delta: null
    },
    runCount: 2,
    mdOnly: 0,
    unreadable: o.unreadable ?? []
  };
}
function bare(id: string, name: string, state: 'no-run-record' | 'folder-not-found', extra: Partial<RowSummary> = {}): RowSummary {
  return { id, name, path: `/x/${name === 'gone' ? 'gone' : name}`, scope: '', state, latest: null, hasPrior: false, repoState: null, runCount: 0, mdOnly: 0, unreadable: [], ...extra };
}

const fixture: RowSummary[] = [
  ok('a', 'alpha', { grade: 'C', score: 62, prior: { grade: 'C', score: 62 }, open: [1, 2, 3], tier: 'deep', label: 'incremental', grades: { ...Object.fromEntries(DIMS.map((d) => [d, 'C'])), docs: null } }),
  ok('b', 'beta', { grade: 'A', open: [0, 0, 1], prior: { grade: 'A', score: null } }),
  ok('c', 'brick › apps/web', { grade: 'D', open: [1, 1, 0], runDay: '2026-11-10', tier: 'quick', label: null, scope: 'apps/web', prior: null }),
  bare('d', 'noted', 'no-run-record', { mdOnly: 2 })
];

function renderView(rows: RowSummary[], opts: { sort?: 'worst' | 'newest' | 'name'; onSort?: jest.Mock; staleDays?: number } = {}) {
  return render(<OverviewView rows={rows} meta={meta} staleDays={opts.staleDays ?? 14} sort={opts.sort ?? 'worst'} onSort={opts.onSort ?? jest.fn()} today={TODAY} />);
}
const kpi = (label: string) => screen.getByText(label).closest('.kpi') as HTMLElement;

afterEach(() => cleanup());

describe('OverviewView', () => {
  it('writes the subtitle', () => {
    renderView(fixture);
    expect(screen.getByText('4 repos registered · 3 with a run record · newest audit 29 Nov')).toBeInTheDocument();
  });

  it('shows the four KPIs', () => {
    renderView(fixture);
    expect(kpi('Repos audited')).toHaveTextContent('3 / 4');
    expect(kpi('Repos audited')).toHaveTextContent('noted has no run record yet');
    expect(kpi('Open Critical')).toHaveTextContent('2');
    expect(kpi('Open Critical')).toHaveTextContent('alpha · brick');
    expect(kpi('Open Important')).toHaveTextContent('3');
    expect(kpi('Open Important')).toHaveTextContent('across 2 repos');
    expect(kpi('Stale audits')).toHaveTextContent('1');
    expect(kpi('Stale audits')).toHaveTextContent('last run over 14 days ago');
  });

  it('says all audited when every row has a run record', () => {
    renderView([fixture[0], fixture[1]]);
    expect(kpi('Repos audited')).toHaveTextContent('2 / 2');
    expect(kpi('Repos audited')).toHaveTextContent('all audited');
  });

  it('draws one column per dimension in meta order, with a dash for a dimension not run', () => {
    renderView(fixture);
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers.slice(2, 10)).toEqual(['arch', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security']);
    const alpha = screen.getByRole('row', { name: /alpha/ });
    const cells = within(alpha).getAllByRole('cell');
    expect(cells[2 + 5].textContent).toBe('–'); // docs
    expect(cells[2 + 4].textContent).toBe('C'); // tests
  });

  it('names a scoped row, tags stale runs, and shows tier · mode', () => {
    renderView(fixture);
    // The registry already names a scoped entry `brick › apps/web`; the row shows that name once, never `… › apps/web › apps/web`.
    const scoped = screen.getByRole('row', { name: /^brick › apps\/web$/ });
    expect(within(scoped).getByText('stale')).toBeInTheDocument();
    expect(within(scoped).getByText('quick')).toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: /alpha/ })).queryByText('stale')).not.toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: /alpha/ })).getByText('deep · incremental')).toBeInTheDocument();
  });

  it('shows open counts, last run and vs prior', () => {
    renderView(fixture);
    const alpha = screen.getByRole('row', { name: /alpha/ });
    expect(alpha).toHaveTextContent('1 · 2 · 3');
    expect(alpha).toHaveTextContent('29 Nov');
    expect(alpha).toHaveTextContent('= C 62');
    expect(screen.getByRole('row', { name: /brick/ })).toHaveTextContent('first record');
  });

  it('draws the score beside the big chip, dimension chips letter only, and names the score in the pane subtitle', () => {
    renderView([ok('s', 'scored', { grade: 'C', score: 65, prior: { grade: 'D', score: 52 } })]);
    const row = screen.getByRole('row', { name: /scored/ });
    const cells = within(row).getAllByRole('cell');
    expect(cells[1]).toHaveTextContent('C65');
    expect(cells[2]).toHaveTextContent(/^B$/);
    expect(row).toHaveTextContent('↑ D 52 → C 65');
    expect(within(row).getByText('↑ D 52 → C 65')).toHaveClass('up');
    expect(screen.getByText(/overall health score 0–100/)).toBeInTheDocument();
  });

  it('mixes scored and unscored rows: worst first puts the unscored last and shows a dash for the change', () => {
    renderView([
      ok('1', 'unscored', { grade: 'B', score: null, prior: { grade: null, score: null } }),
      ok('2', 'high', { grade: 'A', score: 93, prior: { grade: 'A', score: 93 } }),
      ok('3', 'low', { grade: 'E', score: 44, prior: { grade: 'D', score: 52 } })
    ]);
    const order = screen.getAllByRole('row').map((r) => r.getAttribute('aria-label')).filter((n) => ['unscored', 'high', 'low'].includes(n ?? ''));
    expect(order).toEqual(['low', 'high', 'unscored']);
    expect(screen.getByRole('row', { name: 'unscored' })).toHaveTextContent('= –');
    expect(screen.getByRole('row', { name: 'low' })).toHaveTextContent('↓ D 52 → E 44');
  });

  it('draws the legend with five band chips from the shared class map', () => {
    const { container } = renderView(fixture);
    const legend = container.querySelector('.legend') as HTMLElement;
    const chips = Array.from(legend.querySelectorAll('.gr')).map((c) => [c.textContent, c.className.replace('gr sm ', '')]);
    expect(chips).toEqual([['B', 'gG'], ['C', 'gC'], ['D', 'gD'], ['E', 'gE'], ['F', 'gF'], ['–', 'gN']]);
    for (const t of ['A 90+ · B 75+', '60+', '45+', '30+', 'below 30']) expect(within(legend).getByText(t)).toBeInTheDocument();
  });

  it.each([
    ['A', 85, 'A 85+ · B 75+'],
    ['E', 25, 'below 25']
  ])('draws the legend from meta.bands (%s at %d)', (letter, min, text) => {
    const bands = BANDS.map((b) => (b.letter === letter ? { ...b, min } : b));
    const { container } = render(<OverviewView rows={fixture} meta={{ ...meta, bands }} staleDays={14} sort="worst" onSort={jest.fn()} today={TODAY} />);
    expect(within(container.querySelector('.legend') as HTMLElement).getByText(text)).toBeInTheDocument();
  });

  it('offers the sorts in order', () => {
    renderView(fixture);
    const seg = screen.getByRole('group', { name: 'Sort' });
    expect(within(seg).getAllByRole('button').map((b) => b.textContent)).toEqual(['Worst first', 'Newest run', 'Name']);
  });

  it('reads the no-run-record and folder-not-found rows', () => {
    renderView([...fixture, bare('e', 'empty', 'no-run-record'), bare('f', 'gone', 'folder-not-found')]);
    expect(screen.getByText('registered · 2 markdown-only reports, no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.getByText('registered · no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.getByText('folder not found — /x/gone')).toBeInTheDocument();
  });

  it('shows an unreadable pill with the cause in its title', () => {
    renderView([ok('u', 'ugly', { unreadable: [{ file: '2026-11-01-audit.json', cause: 'bad json' }] })]);
    const pill = screen.getByText('1 unreadable');
    expect(pill.getAttribute('title')).toContain('bad json');
  });

  it('calls onSort from the segment', () => {
    const onSort = jest.fn();
    renderView(fixture, { onSort });
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(onSort).toHaveBeenCalledWith('name');
    expect(screen.getByRole('button', { name: 'Worst first' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens a row on click', () => {
    window.location.hash = '#/';
    renderView(fixture);
    fireEvent.click(screen.getByRole('row', { name: /beta/ }));
    expect(window.location.hash).toBe('#/r/b');
  });

  it('shows the empty state', () => {
    renderView([]);
    expect(screen.getByText('No repos yet. A repo appears here after its first /audit.')).toBeInTheDocument();
  });
});

describe('Overview in the app', () => {
  function json(body: unknown) {
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
  }
  it('re-sorts the page and the rail without saving the setting', async () => {
    window.location.hash = '#/';
    const rows: RowsResponse = { registry: { readable: true }, rows: [ok('a', 'alpha', { grade: 'A', score: 93 }), ok('b', 'beta', { grade: 'F', score: 20 })] };
    const fetchMock = jest.fn((url: string) => json(url === '/api/meta' ? meta : url === '/api/rows' ? rows : settings));
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    render(<App />);
    const order = () => screen.getAllByRole('link').filter((l) => l.classList.contains('rail-sublink')).map((l) => l.textContent);
    await screen.findAllByText('beta');
    await waitFor(() => expect(order()[0]).toContain('beta'));
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    await waitFor(() => expect(order()[0]).toContain('alpha'));
    const gridNames = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(gridNames()[0]).toContain('alpha');
    expect(fetchMock.mock.calls.some((c) => (c as unknown[])[1] && ((c as unknown[])[1] as { method?: string }).method === 'PUT')).toBe(false);
  });
});
