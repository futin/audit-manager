/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import { OverviewView } from '../../client/src/views/Overview/OverviewView';
import { BANDS } from '../bands';
import type { BoardSettings, DimCell, Meta, RowSummary, RowsResponse } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 4, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
const settings: BoardSettings = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };
const TODAY = '2026-11-30';

const SCORE: Record<string, number> = { A: 95, B: 80, C: 66, D: 50, E: 35, F: 20 };
/** A measured cell: `grade` with its sample score, measured on `runDay` (default the row's newest day), 0 files changed since. */
const cell = (grade: string, runDay: string, over: Partial<{ score: number; changedSince: number | null }> = {}): DimCell => ({
  status: 'measured', grade, score: over.score ?? SCORE[grade], runDay, depth: 'audit', changedSince: over.changedSince === undefined ? 0 : over.changedSince
});

type OkOpts = {
  grade?: string; open?: [number, number, number]; runDay?: string; runId?: string; tier?: string; label?: 'incremental' | 'full' | null;
  grades?: Record<string, string | null>; cells?: Record<string, DimCell | null>; lastDims?: string[] | null; modeLabel?: string; scope?: string;
  unreadable?: RowSummary['unreadable']; prior?: { grade: string | null; score: number | null } | null; score?: number | null;
  /** The newest run's own overall, when it should differ from the state's. */
};
function ok(id: string, name: string, o: OkOpts = {}): RowSummary {
  const [C, I, M] = o.open ?? [0, 0, 0];
  const runDay = o.runDay ?? '2026-11-29';
  const tier = o.tier ?? 'deep';
  const label = o.label === undefined ? 'incremental' : o.label;
  const grades = o.grades ?? Object.fromEntries(DIMS.map((d) => [d, 'B']));
  const cells = o.cells ?? Object.fromEntries(DIMS.map((d) => [d, grades[d] ? cell(grades[d]!, runDay) : null]));
  const score = o.score ?? null;
  const prior = o.prior === undefined ? { grade: 'C', score: null } : o.prior;
  return {
    id,
    name,
    path: `/p/${name}`,
    scope: o.scope ?? '',
    state: 'ok',
    latest: {
      runId: o.runId ?? '20261129T100000Z',
      open: { C, I, M }
    },
    repoState: {
      overall: { grade: o.grade ?? 'B', score, heldBy: null },
      dims: cells,
      lastMeasured: { runDay, modeLabel: o.modeLabel ?? (tier === 'quick' ? 'quick' : `${tier} · ${label}`), dims: o.lastDims ?? null },
      prior,
      delta: prior && prior.score !== null && score !== null ? score - prior.score : null
    },
    runCount: 2,
    mdOnly: 0,
    unreadable: o.unreadable ?? []
  };
}
function bare(id: string, name: string, state: Exclude<RowSummary['state'], 'ok'>, extra: Partial<RowSummary> = {}): RowSummary {
  return { id, name, path: `/x/${name === 'gone' ? 'gone' : name}`, scope: '', state, latest: null, repoState: null, runCount: 0, mdOnly: 0, unreadable: [], ...extra };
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
    expect(screen.getByText('4 repos registered · 3 with a state · newest measurement 29 Nov')).toBeInTheDocument();
  });

  it('shows the four KPIs', () => {
    renderView(fixture);
    expect(kpi('Repos audited')).toHaveTextContent('3 / 4');
    expect(kpi('Repos audited')).toHaveTextContent('noted has no run record yet');
    expect(kpi('Open Critical')).toHaveTextContent('2');
    expect(kpi('Open Critical')).toHaveTextContent('alpha · brick');
    expect(kpi('Open Important')).toHaveTextContent('3');
    expect(kpi('Open Important')).toHaveTextContent('across 2 repos');
    // brick's eight dimensions were measured 20 days ago; alpha's and beta's yesterday.
    expect(kpi('Stale dimensions').querySelector('.kpi-v')).toHaveTextContent(/^8$/);
    expect(kpi('Stale dimensions')).toHaveTextContent('measured over 14 days ago · 1 repo');
  });

  it('counts stale dimensions across every repo, against the Stale after setting', () => {
    const rows = [
      ok('x', 'xray', { cells: { ...Object.fromEntries(DIMS.map((d) => [d, cell('B', '2026-11-28')])), architecture: cell('C', '2026-11-09') } }),
      ok('y', 'yak', { runDay: '2026-10-28' }),
      ok('z', 'zed')
    ];
    renderView(rows);
    expect(kpi('Stale dimensions').querySelector('.kpi-v')).toHaveTextContent(/^9$/);
    expect(kpi('Stale dimensions')).toHaveTextContent('measured over 14 days ago · 2 repos');
    cleanup();
    renderView(rows, { staleDays: 30 });
    expect(kpi('Stale dimensions').querySelector('.kpi-v')).toHaveTextContent(/^8$/);
    expect(kpi('Stale dimensions')).toHaveTextContent('measured over 30 days ago · 1 repo');
  });

  it('says all audited when every row has a run record', () => {
    renderView([fixture[0], fixture[1]]);
    expect(kpi('Repos audited')).toHaveTextContent('2 / 2');
    expect(kpi('Repos audited')).toHaveTextContent('all audited');
  });

  it('the audited card names the repos with no run record together, and the ones whose folder is gone', () => {
    renderView([...fixture, bare('e', 'empty', 'no-run-record'), bare('f', 'gone', 'folder-not-found')]);
    expect(kpi('Repos audited').querySelector('.kpi-v')).toHaveTextContent(/^3 \/ 6$/);
    expect(kpi('Repos audited').querySelector('.kpi-s')).toHaveTextContent(/^noted · empty have no run record yet · gone folder not found$/);
  });

  it('a deleted folder alone keeps the audited card from saying all audited', () => {
    renderView([fixture[0], bare('f', 'gone', 'folder-not-found')]);
    expect(kpi('Repos audited').querySelector('.kpi-s')).toHaveTextContent(/^gone folder not found$/);
  });

  it('the Critical card says none open when no repo has one', () => {
    renderView([fixture[1]]);
    expect(kpi('Open Critical').querySelector('.kpi-v')).toHaveTextContent(/^0$/);
    expect(kpi('Open Critical').querySelector('.kpi-s')).toHaveTextContent(/^none open$/);
  });

  it('draws one column per dimension in meta order, with a dash for a dimension never measured', () => {
    renderView(fixture);
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers.slice(2, 10)).toEqual(['arch', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security']);
    expect(headers.slice(10)).toEqual(['Open C · I · M', 'Last measured', 'vs prior state']);
    const alpha = screen.getByRole('row', { name: /alpha/ });
    const cells = within(alpha).getAllByRole('cell');
    expect(cells[2 + 5].textContent).toBe('–'); // docs
    expect(cells[2 + 5].querySelector('.gr')).toHaveAttribute('title', 'docs · never measured');
    expect(cells[2 + 4].textContent).toBe('C'); // tests
  });

  it('heads the dependencies column deps, and its cell title keeps the full name', () => {
    const dimensions = [...DIMS, 'dependencies'];
    const cells = Object.fromEntries(dimensions.map((d) => [d, cell('B', TODAY)]));
    render(<OverviewView rows={[ok('a', 'alpha', { cells })]} meta={{ ...meta, dimensions }} staleDays={14} sort="worst" onSort={jest.fn()} today={TODAY} />);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent).slice(9, 11)).toEqual(['security', 'deps']);
    const grade = within(screen.getByRole('row', { name: /alpha/ })).getAllByRole('cell')[2 + 8].querySelector('.gr');
    expect(grade!.getAttribute('title')).toMatch(/^dependencies · B 80 · /);
  });

  it("draws the state's overall and cells, not the newest run's", () => {
    renderView([ok('s', 'stated', { grade: 'C', score: 64, prior: null, grades: Object.fromEntries(DIMS.map((d) => [d, 'C'])) })]);
    const cells = within(screen.getByRole('row', { name: 'stated' })).getAllByRole('cell');
    expect(cells[1]).toHaveTextContent(/^C64$/);
    expect(cells.slice(2, 10).map((c) => c.textContent)).toEqual(Array(8).fill('C'));
  });

  it('a not-applicable dimension is a dash naming the reason', () => {
    const cells = { ...Object.fromEntries(DIMS.map((d) => [d, cell('B', '2026-11-29')])), db: { status: 'not-applicable', reason: 'no database' } as DimCell };
    renderView([ok('n', 'nodb', { cells })]);
    const db = within(screen.getByRole('row', { name: 'nodb' })).getAllByRole('cell')[2 + 2];
    expect(db).toHaveTextContent(/^–$/);
    expect(db.querySelector('.gr')).toHaveAttribute('title', 'db · not measured — no database');
  });

  it('rings a dimension older than Stale after and names its date, depth and files changed since', () => {
    const cells = {
      ...Object.fromEntries(DIMS.map((d) => [d, cell('B', '2026-11-26')])),
      architecture: cell('C', '2026-11-09', { changedSince: 34 }),
      tests: cell('B', '2026-11-29', { changedSince: 1 }),
      docs: cell('A', '2026-11-30', { changedSince: null })
    };
    renderView([ok('r', 'ringed', { cells })]);
    const row = within(screen.getByRole('row', { name: /ringed/ })).getAllByRole('cell');
    const chip = (i: number) => row[2 + i].querySelector('.gr') as HTMLElement;
    expect(chip(0)).toHaveClass('g-stale');
    expect(chip(0)).toHaveAttribute('title', 'architecture · C 66 · audit · measured 9 Nov, 21 days ago · 34 files changed since · stale');
    expect(chip(1)).not.toHaveClass('g-stale');
    expect(chip(1)).toHaveAttribute('title', 'fe-be · B 80 · audit · measured 26 Nov, 4 days ago · 0 files changed since');
    expect(chip(4)).toHaveAttribute('title', 'tests · B 80 · audit · measured 29 Nov, 1 day ago · 1 file changed since');
    expect(chip(5)).toHaveAttribute('title', 'docs · A 95 · audit · measured 30 Nov, today · – files changed since');
  });

  it('is not stale at the threshold', () => {
    renderView([ok('t', 'edge', { runDay: '2026-11-16' })]);
    const row = screen.getByRole('row', { name: /edge/ });
    expect(row.querySelector('.g-stale')).toBeNull();
    expect(within(row).queryByText(/stale/)).not.toBeInTheDocument();
  });

  it('tags a row with how many measured dimensions are stale', () => {
    const one = { ...Object.fromEntries(DIMS.map((d) => [d, cell('B', '2026-11-29')])), architecture: cell('C', '2026-11-09') };
    const sevenOld = { ...Object.fromEntries(DIMS.map((d) => [d, cell('B', '2026-11-01')])), runtime: null };
    renderView([ok('1', 'one', { cells: one }), ok('8', 'eight', { runDay: '2026-11-01' }), ok('7', 'seven', { cells: sevenOld }), ok('0', 'fresh')]);
    expect(within(screen.getByRole('row', { name: /^one/ })).getByText('1 stale')).toHaveClass('pill', 'a');
    expect(within(screen.getByRole('row', { name: /^eight/ })).getByText('all stale')).toHaveClass('pill', 'a');
    // Every measured dimension is stale; the never-requested one does not count.
    expect(within(screen.getByRole('row', { name: /^seven/ })).getByText('all stale')).toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: /^fresh/ })).queryByText(/stale/)).not.toBeInTheDocument();
  });

  it('names a scoped row as the registry gives it', () => {
    renderView(fixture);
    // The registry already names a scoped entry `brick › apps/web`; the row shows that name once, never `… › apps/web › apps/web`.
    const scoped = screen.getByRole('row', { name: /^brick › apps\/web$/ });
    expect(within(scoped).getByText('brick › apps/web')).toBeInTheDocument();
    expect(within(scoped).getByText('all stale')).toBeInTheDocument();
  });

  it("shows Last measured as the newest record's day and mode label, with its dimensions only when it did not measure them all", () => {
    renderView([...fixture, ok('p', 'partial', { lastDims: ['docs'] }), ok('q', 'pair', { lastDims: ['tests', 'docs'] })]);
    const last = (name: RegExp) => within(screen.getByRole('row', { name })).getAllByRole('cell')[11];
    expect(last(/alpha/)).toHaveTextContent(/^29 Novdeep · incremental$/);
    expect(last(/brick/)).toHaveTextContent(/^10 Novquick$/);
    expect(last(/partial/)).toHaveTextContent(/^29 Novdeep · incremental · docs$/);
    expect(last(/pair/)).toHaveTextContent(/^29 Novdeep · incremental · tests, docs$/);
  });

  it('drops the dash mode label of an imported newest record, leaving only what it measured', () => {
    renderView([ok('i', 'imported', { modeLabel: '–', lastDims: ['architecture'] })]);
    expect(within(screen.getByRole('row', { name: /imported/ })).getAllByRole('cell')[11]).toHaveTextContent(/^29 Novarchitecture$/);
  });

  it('shows open counts and vs prior state, and nothing on a repo with one record', () => {
    renderView(fixture);
    const alpha = screen.getByRole('row', { name: /alpha/ });
    expect(alpha).toHaveTextContent('1 · 2 · 3');
    expect(alpha).toHaveTextContent('= C 62');
    const brick = within(screen.getByRole('row', { name: /brick/ })).getAllByRole('cell');
    expect(brick[12].textContent).toBe('');
    expect(screen.queryByText('first record')).not.toBeInTheDocument();
  });

  it('draws the score beside the big chip, dimension chips letter only, and the change from the prior state', () => {
    renderView([ok('s', 'scored', { grade: 'C', score: 65, prior: { grade: 'D', score: 52 } })]);
    const row = screen.getByRole('row', { name: /scored/ });
    const cells = within(row).getAllByRole('cell');
    expect(cells[1]).toHaveTextContent('C65');
    expect(cells[2]).toHaveTextContent(/^B$/);
    expect(within(row).getByText('↑ D 52 → C 65')).toHaveClass('up');
  });

  it('names the pane and its subtitle from the state', () => {
    renderView(fixture);
    expect(screen.getByRole('heading', { name: 'Current state by repo' })).toBeInTheDocument();
    expect(screen.getByText("each dimension's latest measurement, whichever run made it · overall over every measured dimension · open C · I · M")).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Current grade per dimension' })).toBeInTheDocument();
  });

  it('mixes scored and unscored rows: worst first puts the unscored last and shows no change for it', () => {
    renderView([
      ok('1', 'unscored', { grade: 'B', score: null, prior: { grade: null, score: null } }),
      ok('2', 'high', { grade: 'A', score: 93, prior: { grade: 'A', score: 93 } }),
      ok('3', 'low', { grade: 'E', score: 44, prior: { grade: 'D', score: 52 } })
    ]);
    const order = screen.getAllByRole('row').map((r) => r.getAttribute('aria-label')).filter((n) => ['unscored', 'high', 'low'].includes(n ?? ''));
    expect(order).toEqual(['low', 'high', 'unscored']);
    expect(within(screen.getByRole('row', { name: 'unscored' })).getAllByRole('cell')[12].textContent).toBe('');
    expect(screen.getByRole('row', { name: 'low' })).toHaveTextContent('↓ D 52 → E 44');
  });

  it('draws the legend with five band chips from the shared class map, the stale ring and never measured', () => {
    const { container } = renderView(fixture);
    const legend = container.querySelector('.legend') as HTMLElement;
    const chips = Array.from(legend.querySelectorAll('.gr')).map((c) => [c.textContent, c.className.replace('gr sm ', '')]);
    expect(chips).toEqual([['B', 'gG'], ['C', 'gC'], ['D', 'gD'], ['E', 'gE'], ['F', 'gF'], ['B', 'gG g-stale'], ['–', 'gN']]);
    for (const t of ['A 90+ · B 75+', '60+', '45+', '30+', 'below 30']) expect(within(legend).getByText(t)).toBeInTheDocument();
    expect(within(legend).getByText('measured over 14 days ago (hover: date, depth, files changed since)')).toBeInTheDocument();
    expect(within(legend).getByText('never measured')).toBeInTheDocument();
    expect(within(legend).getByText("Row opens the repo's state")).toBeInTheDocument();
  });

  it('the legend follows the Stale after setting', () => {
    const { container } = renderView(fixture, { staleDays: 30 });
    expect(within(container.querySelector('.legend') as HTMLElement).getByText('measured over 30 days ago (hover: date, depth, files changed since)')).toBeInTheDocument();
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
    expect(within(seg).getAllByRole('button').map((b) => b.textContent)).toEqual(['Worst first', 'Newest measurement', 'Name']);
  });

  it('reads the no-run-record and folder-not-found rows', () => {
    renderView([...fixture, bare('e', 'empty', 'no-run-record'), bare('f', 'gone', 'folder-not-found')]);
    expect(screen.getByText('registered · 2 markdown-only reports, no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.getByText('registered · no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.getByText('folder not found — /x/gone')).toBeInTheDocument();
  });

  it('an unreadable row says which file could not be read and why, and the audited card names the repo', () => {
    renderView([...fixture, bare('e', 'locked', 'unreadable', { mdOnly: 1, unreadable: [{ file: 'audits/', cause: 'could not read the folder — EACCES' }] })]);
    expect(screen.getByText('registered · audits/: could not read the folder — EACCES')).toBeInTheDocument();
    expect(kpi('Repos audited')).toHaveTextContent('noted has no run record yet · locked could not be read');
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

  describe('a row leaves its link’s own click and key to the link', () => {
    const CTRL = ['Ctrl', { ctrlKey: true }] as const;
    const CMD = ['Cmd', { metaKey: true }] as const;
    const SHIFT = ['Shift', { shiftKey: true }] as const;
    const ALT = ['Alt', { altKey: true }] as const;
    const NOTHING = ['nothing', {}] as const;
    const beta = () => screen.getByRole('row', { name: /beta/ });
    const link = () => within(beta()).getByRole('link', { name: 'beta' });
    // jsdom follows a clicked link one task later whatever keys are held, so the address is read directly after the event and that task is called off.
    const stay = (e: Event) => e.preventDefault();
    beforeEach(() => {
      window.location.hash = '#/';
      document.addEventListener('click', stay);
      renderView(fixture);
    });
    afterEach(() => document.removeEventListener('click', stay));

    it.each([CTRL, CMD, SHIFT, NOTHING])('leaves a click on the repo name to the link, with %s held', (_, held) => {
      fireEvent.click(link(), held);
      expect(window.location.hash).toBe('#/');
    });

    it.each([CTRL, CMD, NOTHING])('leaves Enter on the repo name to the link, with %s held', (_, held) => {
      fireEvent.keyDown(link(), { key: 'Enter', ...held });
      expect(window.location.hash).toBe('#/');
    });

    it.each([CTRL, CMD, SHIFT, ALT])('does nothing on a click or Enter with %s held beside the repo name', (_, held) => {
      fireEvent.click(within(beta()).getAllByRole('cell')[1], held);
      fireEvent.keyDown(beta(), { key: 'Enter', ...held });
      expect(window.location.hash).toBe('#/');
    });

    it('does nothing on another key, or on a click already answered', () => {
      fireEvent.keyDown(beta(), { key: ' ' });
      expect(window.location.hash).toBe('#/');
      document.addEventListener('click', stay, { capture: true, once: true });
      fireEvent.click(beta());
      expect(window.location.hash).toBe('#/');
    });

    it('opens the row on a plain Enter', () => {
      fireEvent.keyDown(beta(), { key: 'Enter' });
      expect(window.location.hash).toBe('#/r/b');
    });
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
  const overviewLink = () => screen.getAllByRole('link').find((l) => l.classList.contains('rail-link') && l.textContent?.includes('Overview'))!;

  it("links the rail's Overview to the picked sort once the reader leaves the Overview, and to the bare #/ before any pick", async () => {
    window.location.hash = '#/';
    const rows: RowsResponse = { registry: { readable: true }, rows: [ok('a', 'alpha', { grade: 'A', score: 93 }), ok('b', 'beta', { grade: 'F', score: 20 })] };
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => json(url === '/api/meta' ? meta : url === '/api/rows' ? rows : { ...settings, overviewSort: 'worst' }));
    render(<App />);
    await screen.findAllByText('beta');
    expect(overviewLink()).toHaveAttribute('href', '#/');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    act(() => {
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(window.location.hash).toBe('#/settings'));
    expect(overviewLink()).toHaveAttribute('href', '#/?sort=name');
  });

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

  it('keeps the picked sort in the hash, so a reload or a copied URL opens on it', async () => {
    window.location.hash = '#/';
    const rows: RowsResponse = { registry: { readable: true }, rows: [ok('a', 'alpha', { grade: 'A', score: 93 }), ok('b', 'beta', { grade: 'F', score: 20 })] };
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => json(url === '/api/meta' ? meta : url === '/api/rows' ? rows : settings));
    render(<App />);
    await screen.findAllByText('beta');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(window.location.hash).toBe('#/?sort=name');
  });

  it('opens at #/?sort=name sorted by name, whatever the saved Overview sort', async () => {
    window.location.hash = '#/?sort=name';
    await new Promise((r) => setTimeout(r, 0));
    const rows: RowsResponse = { registry: { readable: true }, rows: [ok('a', 'alpha', { grade: 'A', score: 93 }), ok('b', 'beta', { grade: 'F', score: 20 })] };
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) => json(url === '/api/meta' ? meta : url === '/api/rows' ? rows : { ...settings, overviewSort: 'worst' }));
    render(<App />);
    await screen.findAllByText('beta');
    const gridNames = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent);
    await waitFor(() => expect(gridNames()[0]).toContain('alpha'));
    expect(screen.getByRole('button', { name: 'Name' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps a sort restored from the hash after leaving the Overview: the rail and the rail\'s Overview link stay on it', async () => {
    window.location.hash = '#/?sort=name';
    await new Promise((r) => setTimeout(r, 0));
    const rows: RowsResponse = { registry: { readable: true }, rows: [ok('a', 'alpha', { grade: 'A', score: 93 }), ok('b', 'beta', { grade: 'F', score: 20 })] };
    const notFound = Promise.resolve({ ok: false, status: 404, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ message: 'nope' }), text: () => Promise.resolve('{"message":"nope"}') });
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
      url === '/api/meta' ? json(meta) : url === '/api/rows' ? json(rows) : url === '/api/settings' ? json({ ...settings, overviewSort: 'worst' }) : notFound
    );
    render(<App />);
    const railOrder = () => screen.getAllByRole('link').filter((l) => l.classList.contains('rail-sublink')).map((l) => l.textContent);
    await screen.findAllByText('beta');
    await waitFor(() => expect(railOrder()[0]).toContain('alpha'));
    act(() => {
      window.location.hash = '#/settings';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(window.location.hash).toBe('#/settings'));
    expect(railOrder()[0]).toContain('alpha');
    const back = overviewLink().getAttribute('href')!;
    expect(back).toBe('#/?sort=name');
    act(() => {
      window.location.hash = back;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Name' })).toHaveAttribute('aria-pressed', 'true'));
    const gridNames = () => screen.getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(gridNames()[0]).toContain('alpha');
  });
});
