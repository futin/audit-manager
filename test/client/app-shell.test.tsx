/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import type { ReleasesResponse } from 'ui-kit';
import { BANDS } from '../bands';
import type { BoardSettings, Meta, RowSummary, RowsResponse, RunDetail, RunView, StateView as StateViewData } from '../../shared/types';
import { SETTINGS_SOURCE_HEADER } from '../../shared/settings';
import { modeOf } from '../../shared/derive';
import { toBox } from '../../shared/run-box';
import { baseRun, measuredRun } from '../fixtures';

const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: ['architecture'], scriptDimensions: ['dependencies'], bands: BANDS };
const settings: BoardSettings = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };

function row(id: string, name: string, c: number, grade = 'B', score: number | null = null): RowSummary {
  return {
    id,
    name,
    path: `/p/${name}`,
    scope: '',
    state: 'ok',
    latest: {
      runId: 'r1',
      open: { C: c, I: 0, M: 0 }
    },
    repoState: { overall: { grade, score, heldBy: null }, dims: {}, lastMeasured: { runDay: '2026-11-29', modeLabel: 'deep · full', dims: null }, prior: null, delta: null },
    runCount: 1,
    mdOnly: 0,
    unreadable: []
  };
}

// `source` is the settings source header: only a settings reply that says `defaults` reads as anything but `database`.
function json(body: unknown, status = 200, source = 'database') {
  const headers = { get: (name: string) => (name === SETTINGS_SOURCE_HEADER ? source : 'application/json') };
  return Promise.resolve({ ok: status < 400, status, headers, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
}

const NO_RELEASES: ReleasesResponse = { current: null, releases: [] };

// `releases` is the `/api/releases` answer: a body, 'reject' for a failed fetch, or `{ status, body }` for a reply with a status of its own.
type ReleasesReply = ReleasesResponse | 'reject' | { status: number; body: unknown };
function mockApi(rows: RowsResponse, m: Meta = meta, releases: ReleasesReply = NO_RELEASES, board: BoardSettings = settings) {
  const fetchMock = jest.fn((url: string) => {
    if (url === '/api/meta') return json(m);
    if (url === '/api/releases') {
      if (releases === 'reject') return Promise.reject(new TypeError('Failed to fetch'));
      return 'status' in releases ? json(releases.body, releases.status) : json(releases);
    }
    if (url === '/api/rows') return json(rows);
    if (url === '/api/settings') return json(board);
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

// The Overview repeats row names in its grid, so rail assertions look inside the nav.
const rail = () => within(screen.getByRole('navigation', { name: 'Main' }));

/** Waits until the `/api/releases` reply has settled: the fetch has answered and every `.then` ui-kit chains behind it has run. */
async function releasesSettled(fetchMock: jest.Mock) {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/releases'));
  const i = fetchMock.mock.calls.findIndex(([url]) => url === '/api/releases');
  await act(async () => {
    await (fetchMock.mock.results[i].value as Promise<unknown>).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('App shell', () => {
  beforeEach(() => {
    window.location.hash = '#/';
    localStorage.clear();
  });
  afterEach(() => cleanup());

  it('lists rows in the rail with a Crit pill and the registry footer', async () => {
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 2), row('b', 'beta', 0, 'A'), row('c', 'gamma', 0, 'C')] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(rail().getByText('beta')).toBeInTheDocument();
    expect(screen.getByText('2 Crit')).toBeInTheDocument();
    expect(screen.queryByText('0 Crit')).not.toBeInTheDocument();
    expect(screen.getByText('registry · 3 repos')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Settings/ })).toBeInTheDocument();
  });

  it('leads the grid row and the rail repo link to the State view at #/r/<row>', async () => {
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(rail().getByText('alpha').closest('a')).toHaveAttribute('href', '#/r/a');
    const grid = within(screen.getByRole('table', { name: 'Current grade per dimension' }));
    expect(grid.getByRole('link', { name: 'alpha' })).toHaveAttribute('href', '#/r/a');
  });

  it('#/r/<row> draws the State view from /api/rows/<row>/state and marks the rail row', async () => {
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => (url === '/api/rows/a/state' ? json({ rowState: 'no-run-record', state: null }) : rest(url)));
    window.location.hash = '#/r/a';
    render(<App />);
    expect(await screen.findByText('registered · no run record — shows here after its next /audit')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'State' })).toHaveClass('on');
    expect(rail().getByText('alpha').closest('a')).toHaveClass('on');
  });

  it("links the State view's breadcrumb Overview to the picked sort", async () => {
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0), row('b', 'beta', 2)] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => (url === '/api/rows/a/state' ? json({ rowState: 'no-run-record', state: null }) : rest(url)));
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    act(() => {
      window.location.hash = '#/r/a';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const crumb = within(await screen.findByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumb.getByRole('link', { name: 'Overview' })).toHaveAttribute('href', '#/?sort=name');
  });

  it('keeps the rail letter-only: a scored row shows its grade, never its score', async () => {
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0, 'C', 65)] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(rail().getByText('C')).toBeInTheDocument();
    expect(rail().queryByText(/65/)).not.toBeInTheDocument();
  });

  it("draws each repo's rail chip from its state's overall, not its newest run's", async () => {
    const r = row('a', 'alpha', 0, 'A', 95);
    r.repoState = { ...r.repoState!, overall: { grade: 'D', score: 52, heldBy: null } };
    mockApi({ registry: { readable: true }, rows: [r] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    const chip = rail().getByText('alpha').closest('a')!.querySelector('.gr');
    expect(chip).toHaveTextContent(/^D$/);
    expect(chip).toHaveClass('gD');
  });

  it('shows the API-down state and Retry reloads', async () => {
    const fetchMock = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    render(<App />);
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
  });

  it('a /api/rows reply cut off after its 200 headers shows the API-down state, and Retry reloads', async () => {
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    const fallback = fetchMock.getMockImplementation()!;
    const cutOff = () => Promise.resolve({ ok: true, status: 200, headers: { get: (name: string) => (name === SETTINGS_SOURCE_HEADER ? 'database' : 'application/json') }, json: () => Promise.reject(new Error('reset')), text: () => Promise.reject(new Error('reset')) });
    fetchMock.mockImplementation((url: string) => (url === '/api/rows' ? cutOff() : fallback(url)));
    render(<App />);
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
    fetchMock.mockImplementation(fallback);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
  });

  it("shows the API's own error, not the API-down state, when a read answers a JSON 500", async () => {
    const fetchMock = mockApi({ registry: { readable: true }, rows: [] });
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => (url === '/api/meta' ? json({ message: 'Meta exploded.' }, 500) : fallback(url)));
    render(<App />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveClass('api-error');
    expect(alert).toHaveTextContent('Meta exploded.');
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
  });

  it("Retry after API-down shows the API's own error once it answers one, and a further Retry draws the board", async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    render(<App />);
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => (url === '/api/rows' ? json({ message: 'Rows exploded.' }, 500) : fallback(url)));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Rows exploded.')).toBeInTheDocument();
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
    fetchMock.mockImplementation(fallback);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a banner for an unreadable registry', async () => {
    mockApi({ registry: { readable: false, cause: 'invalid JSON' }, rows: [] });
    render(<App />);
    expect(await screen.findByText('registry.json could not be read — invalid JSON')).toBeInTheDocument();
  });

  it('shows the banner with "unknown cause" when the registry is unreadable and names no cause', async () => {
    mockApi({ registry: { readable: false }, rows: [] });
    render(<App />);
    expect(await screen.findByText('registry.json could not be read — unknown cause')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveClass('banner');
  });

  it('with no rows the rail has Overview and Settings only', async () => {
    mockApi({ registry: { readable: true }, rows: [] }, { ...meta, registryCount: 0 });
    render(<App />);
    await waitFor(() => expect(screen.getByText('registry · 0 repos')).toBeInTheDocument());
    const links = screen.getAllByRole('link').map((a) => a.textContent);
    expect(links).toHaveLength(2);
    expect(links[0]).toMatch(/Overview/);
    expect(links[1]).toMatch(/Settings/);
  });

  it('says the registry is not readable when there is no repo count, never an empty one', async () => {
    mockApi({ registry: { readable: false, cause: 'invalid JSON' }, rows: [] }, { ...meta, registryCount: null });
    render(<App />);
    expect(await screen.findByText('registry · not readable')).toBeInTheDocument();
    expect(screen.queryByText(/registry ·.*repos/)).not.toBeInTheDocument();
  });

  it('uses the saved board settings, not the fallbacks: Overview sort, stale days and the Trends range', async () => {
    // Every value differs from App's fallback (worst, 14, last5), so a dropped `board.settings?.…` turns this red. The firm-read
    // percentage has its own test below.
    const saved: BoardSettings = { staleDays: 30, firmReadPct: 70, overviewSort: 'name', trendsRange: 'all' };
    const d = new Date();
    d.setDate(d.getDate() - 20);
    const twentyDaysAgo = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const at = (r: RowSummary): RowSummary => ({
      ...r,
      repoState: { ...r.repoState!, dims: { architecture: { status: 'measured', grade: 'B', score: 80, runDay: twentyDaysAgo, depth: 'audit', changedSince: 0 } } }
    });
    const fetchMock = mockApi({ registry: { readable: true }, rows: [at(row('b', 'beta', 0, 'F', 20)), at(row('a', 'alpha', 0, 'A', 93))] }, meta, NO_RELEASES, saved);
    render(<App />);
    expect(await screen.findByText('measured over 30 days ago · 0 repos')).toBeInTheDocument();
    // Sorted by name: alpha before beta, though beta is the worst.
    expect(rail().getAllByRole('link').map((l) => l.textContent).filter((t) => /alpha|beta/.test(t ?? ''))).toEqual([expect.stringContaining('alpha'), expect.stringContaining('beta')]);
    expect(screen.getByRole('button', { name: 'Name' })).toHaveAttribute('aria-pressed', 'true');
    // A dimension measured 20 days ago is stale at 14 days, not at 30.
    expect(within(screen.getByRole('row', { name: /alpha/ })).queryByText(/stale/)).not.toBeInTheDocument();
    window.location.hash = '#/r/a/trends';
    await waitFor(() => expect(fetchMock.mock.calls.map((c) => c[0])).toContain('/api/rows/a/trends?last=all'));
  });

  it('hands the saved firm-read percentage, not the fallback, to the State view and to the Run view', async () => {
    const run = measuredRun('r1', { architecture: 80 });
    run.dimensions.architecture = { ...run.dimensions.architecture, buckets: { inScope: 100, readShare: 0.5 } as never };
    run.overall = { grade: 'B', bump: false, score: 80 };
    const detail: RunDetail = { run, runDay: '2026-11-29', file: '2026-11-29-audit.json', prior: null, open: { C: 0, I: 0, M: 0 }, mode: modeOf(run, ['architecture']), regraded: null, hasReport: true, stateAfter: null, inCoverage: true };
    const state: StateViewData['state'] = {
      overall: { grade: 'B', score: 80, heldBy: null, mean: 80 },
      basis: { size: 1, first: '2026-11-29', last: '2026-11-29' },
      newest: { runDay: '2026-11-29', modeLabel: 'deep · full', dims: null },
      open: { C: 0, I: 0, M: 0 },
      dims: {},
      measurements: [],
      plans: { tests: true, docs: true }
    };
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] }, meta, NO_RELEASES, { ...settings, firmReadPct: 70 });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/rows/a/state') return json({ rowState: 'ok', state });
      if (url === '/api/rows/a/runs/r1') return json(detail);
      if (url === '/api/rows/a/runs') return json([]);
      return rest(url);
    });
    window.location.hash = '#/r/a';
    render(<App />);
    expect(await screen.findByText('files read · tick: score firm at 70%')).toBeInTheDocument();
    act(() => {
      window.location.hash = '#/r/a/run/r1';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const summary = within(await screen.findByRole('region', { name: 'Run summary' }));
    expect(summary.getByText('overall · this run', { selector: '.st > span' }).closest('.st')).toHaveAccessibleDescription(/Provisional: architecture is under 70% read\.$/);
  });

  it('applies the stored display settings to the root element', async () => {
    localStorage.setItem('audit-manager.settings', JSON.stringify({ theme: 'graphite', density: 'compact', fontScale: 110, contentWidth: 'full' }));
    mockApi({ registry: { readable: true }, rows: [] });
    render(<App />);
    await screen.findByText('registry · 3 repos');
    const root = document.documentElement;
    expect(root.dataset.theme).toBe('graphite');
    expect(root.dataset.density).toBe('compact');
    expect(root.dataset.width).toBe('full');
    expect(root.style.getPropertyValue('--font-scale')).toBe('1.1');
    localStorage.clear();
  });
});

// The rail's version chip and ui-kit's What's new drawer (docs/workflows/ci.md). The chip's accessible name is ui-kit's
// `What's new — <label>`, plus `, new release` while the unseen dot shows.
describe('version chip and What is new drawer', () => {
  const KEY = 'am.releases.lastSeen';
  const ROWS: RowsResponse = { registry: { readable: true }, rows: [row('a', 'alpha', 0)] };
  const rel = (version: string, title: string) => ({ version, date: '2026-11-30T04:17:00Z', title, type: 'feat' as const, breaking: false, notes: '' });
  const at = (version: string, ahead: number, newest = version): ReleasesResponse => ({
    current: { version, ahead },
    releases: [rel(newest, 'feat(board): version chip'), ...(newest === version ? [] : [rel(version, 'feat: older')])]
  });
  const chip = (name: string | RegExp) => screen.findByRole('button', { name });
  const statusDot = () => document.querySelector('.rail-foot .dot');

  beforeEach(() => {
    window.location.hash = '#/';
    localStorage.clear();
  });
  afterEach(() => cleanup());

  it('no release yet: no version chip, registry line and status dot unchanged', async () => {
    const fetchMock = mockApi(ROWS);
    render(<App />);
    expect(await screen.findByText('registry · 3 repos')).toBeInTheDocument();
    await releasesSettled(fetchMock);
    expect(statusDot()).not.toBeNull();
    expect(screen.queryByRole('button', { name: /^What's new/ })).not.toBeInTheDocument();
  });

  it('releases read fails: no chip, shell still renders', async () => {
    const fetchMock = mockApi(ROWS, meta, 'reject');
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    await releasesSettled(fetchMock);
    expect(screen.getByText('registry · 3 repos')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^What's new/ })).not.toBeInTheDocument();
  });

  // The 500 carries a body with `current`, so a client that ignored the status would draw a chip; the 200 twin proves that body does draw one.
  it('releases read answers 500: no chip, even with a releases-shaped body', async () => {
    const fetchMock = mockApi(ROWS, meta, { status: 500, body: at('0.2.0', 0) });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    await releasesSettled(fetchMock);
    expect(screen.queryByRole('button', { name: /^What's new/ })).not.toBeInTheDocument();
  });

  it('the same releases body with status 200 shows the chip', async () => {
    const fetchMock = mockApi(ROWS, meta, { status: 200, body: at('0.2.0', 0) });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    await releasesSettled(fetchMock);
    expect(screen.getByRole('button', { name: "What's new — v0.2.0" })).toBeInTheDocument();
  });

  it('chip shows the tag version with commits ahead', async () => {
    mockApi(ROWS, meta, at('0.2.0', 3));
    render(<App />);
    expect(await chip("What's new — v0.2.0+3")).toBeInTheDocument();
  });

  it('chip on the tag shows no +N', async () => {
    mockApi(ROWS, meta, at('0.2.0', 0));
    render(<App />);
    expect(await chip("What's new — v0.2.0")).toBeInTheDocument();
  });

  it('label comes from current, the dot from the newest release', async () => {
    localStorage.setItem(KEY, '0.2.0');
    mockApi(ROWS, meta, at('0.2.0', 0, '0.3.0'));
    render(<App />);
    expect(await chip("What's new — v0.2.0, new release")).toBeInTheDocument();
  });

  it('first visit seeds last-seen and shows no dot', async () => {
    mockApi(ROWS, meta, at('0.2.0', 0));
    render(<App />);
    expect(await chip("What's new — v0.2.0")).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem(KEY)).toBe('0.2.0'));
  });

  it('a release newer than last-seen shows the dot', async () => {
    localStorage.setItem(KEY, '0.1.0');
    mockApi(ROWS, meta, at('0.2.0', 0));
    render(<App />);
    expect(await chip("What's new — v0.2.0, new release")).toBeInTheDocument();
  });

  it('clicking the chip opens the What is new drawer with the release', async () => {
    mockApi(ROWS, meta, at('0.2.0', 0));
    render(<App />);
    fireEvent.click(await chip("What's new — v0.2.0"));
    const drawer = await screen.findByRole('dialog', { name: "What's new" });
    expect(within(drawer).getByText('version chip')).toBeInTheDocument();
  });

  it('Escape closes the drawer and focus returns to the chip', async () => {
    mockApi(ROWS, meta, at('0.2.0', 0));
    render(<App />);
    const button = await chip("What's new — v0.2.0");
    button.focus();
    fireEvent.click(button);
    await screen.findByRole('dialog', { name: "What's new" });
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: "What's new" })).not.toBeInTheDocument());
    expect(button).toHaveFocus();
  });
});

describe('App shell row refresh', () => {
  beforeEach(() => {
    window.location.hash = '#/';
    localStorage.clear();
  });
  afterEach(() => cleanup());

  /** `answers` is consumed one per `/api/rows` call (the last one repeats); a `Promise` answer resolves when the test says so. */
  function mockRows(answers: (RowsResponse | Promise<RowsResponse>)[]) {
    let n = 0;
    const fetchMock = jest.fn((url: string) => {
      if (url === '/api/meta') return json(meta);
      if (url === '/api/releases') return json(NO_RELEASES);
      if (url === '/api/settings') return json(settings);
      if (url === '/api/rows') {
        const a = answers[Math.min(n++, answers.length - 1)];
        return Promise.resolve(a).then((body) => json(body));
      }
      return json({ message: 'nope' }, 404);
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    return fetchMock;
  }
  const list = (...rows: RowSummary[]): RowsResponse => ({ registry: { readable: true }, rows });
  // jsdom fires `hashchange` as a task: let the one `beforeEach`'s hash write may have queued fire before the shell is listening, so it is not a refresh.
  const hashSettled = () => new Promise((r) => setTimeout(r, 0));
  const setVisibility = (state: DocumentVisibilityState) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });

  it('refetches the rows when the tab becomes visible again, and nothing when it is hidden', async () => {
    const fetchMock = mockRows([list(row('a', 'alpha', 0)), list(row('a', 'alpha', 0), row('b', 'beta', 0))]);
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(rail().queryByText('beta')).not.toBeInTheDocument();
    const asked = fetchMock.mock.calls.length;
    setVisibility('hidden');
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(fetchMock.mock.calls.slice(asked)).toEqual([]);
    expect(rail().queryByText('beta')).not.toBeInTheDocument();
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await rail().findByText('beta')).toBeInTheDocument();
  });

  it('refetches the rows when the reader goes to another page', async () => {
    mockRows([list(row('a', 'alpha', 0)), list(row('a', 'alpha', 0), row('b', 'beta', 0))]);
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    window.location.hash = '#/settings';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(await rail().findByText('beta')).toBeInTheDocument();
  });

  const V1 = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:405';
  const V2 = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:406';
  const fileHash = (v: string, line: number) => `#/r/a/coverage/file?v=${encodeURIComponent(v)}&line=${line}`;
  /** Opens the shell at `from`, goes to `to`, and answers how many `/api/rows` requests the move cost. `written` is what the page puts in the address before. */
  async function refreshesOf(from: string, to: string, written?: string) {
    window.location.hash = from;
    await hashSettled();
    const fetchMock = mockRows([list(row('a', 'alpha', 0), row('b', 'beta', 0))]);
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    const rowsGets = () => fetchMock.mock.calls.filter(([url]) => url === '/api/rows').length;
    expect(rowsGets()).toBe(1);
    if (written) window.history.replaceState(null, '', written);
    await act(async () => {
      window.location.hash = to;
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(window.location.hash).toBe(to);
    return rowsGets() - 1;
  }

  it.each([
    ['the line of a file', fileHash(V1, 1), fileHash(V1, 2)],
    ['the line of a file under Reads', '#/r/a/run/r1/reads/file?line=1', '#/r/a/run/r1/reads/file?line=2'],
    ['the search on Coverage', '#/r/a/coverage', '#/r/a/coverage?q=server'],
    ['the range on Trends', '#/r/a/trends', '#/r/a/trends?range=all']
  ])('a hash change that moves only %s refetches no rows', async (_what, from, to) => {
    expect(await refreshesOf(from, to)).toBe(0);
  });

  it.each([
    ['view', '#/r/a/coverage', '#/r/a/trends'],
    ['row', '#/r/a/trends', '#/r/b/trends'],
    ['run', '#/r/a/run/r1', '#/r/a/run/r2'],
    ['file version', fileHash(V1, 1), fileHash(V2, 1)]
  ])('a hash change to another %s refetches the rows once', async (_what, from, to) => {
    expect(await refreshesOf(from, to)).toBe(1);
  });

  it('going back to the address of the newest run refetches the rows once, after the Run page wrote a run into it', async () => {
    // The Run page names its run in the address when a finding is opened, with no `hashchange`.
    expect(await refreshesOf('#/r/a/run', '#/r/a/run', '#/r/a/run/r1/f/F-1')).toBe(1);
  });

  it('loads the board settings on a refresh when the first load failed, not only on Retry', async () => {
    const fetchMock = mockRows([list(row('a', 'alpha', 0))]);
    const fallback = fetchMock.getMockImplementation()!;
    let settingsCalls = 0;
    // The first settings read finds the API down; every later one answers.
    fetchMock.mockImplementation((url: string) => (url === '/api/settings' && settingsCalls++ === 0 ? Promise.reject(new TypeError('Failed to fetch')) : fallback(url)));
    await hashSettled();
    render(<App />);
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    window.location.hash = '#/settings';
    const board = within(await screen.findByRole('region', { name: 'Board' }));
    await waitFor(() => expect(board.getByLabelText(/stale/i)).toHaveValue(String(settings.staleDays)));
    expect(board.queryByText('Loading…')).not.toBeInTheDocument();
  });

  it('once the settings have loaded, a refresh reads the rows only', async () => {
    const fetchMock = mockRows([list(row('a', 'alpha', 0)), list(row('a', 'alpha', 0), row('b', 'beta', 0))]);
    await hashSettled();
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await rail().findByText('beta')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/settings')).toHaveLength(1);
  });

  it('asks for the settings again while they are the defaults, and stops once they come from the database', async () => {
    const fetchMock = mockRows([list(row('a', 'alpha', 0))]);
    const fallback = fetchMock.getMockImplementation()!;
    let settingsGets = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url !== '/api/settings') return fallback(url);
      return settingsGets++ === 0 ? json(settings, 200, 'defaults') : json({ ...settings, staleDays: 60 }, 200, 'database');
    });
    window.location.hash = '#/settings';
    await hashSettled();
    render(<App />);
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    expect(select).toHaveValue('14');
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(select).toHaveValue('60'));
    const rowsGets = () => fetchMock.mock.calls.filter(([url]) => url === '/api/rows').length;
    const before = rowsGets();
    await act(async () => {
      fireEvent(document, new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(rowsGets()).toBe(before + 1);
    expect(settingsGets).toBe(2);
  });

  it('a slow answer resolving after a newer one never overwrites it', async () => {
    let releaseSlow!: (r: RowsResponse) => void;
    const slow = new Promise<RowsResponse>((resolve) => (releaseSlow = resolve));
    mockRows([list(row('a', 'alpha', 0)), slow, list(row('c', 'gamma', 0))]);
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    fireEvent(document, new Event('visibilitychange'));
    expect(await rail().findByText('gamma')).toBeInTheDocument();
    // Inside act, so a stale write would actually flush before the assertion reads the rail.
    await act(async () => {
      releaseSlow(list(row('s', 'stale', 0)));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(rail().queryByText('stale')).not.toBeInTheDocument();
    expect(rail().getByText('gamma')).toBeInTheDocument();
  });

  // Reaches the ticket guard after the awaits, not the abort: the first refresh's meta and rows both answered before the second started (so aborting it
  // changes nothing), and only its settings read, which takes no signal, is still pending when the newer refresh lands.
  it('a refresh whose settings read lands after a newer refresh finished never overwrites it (the ticket guard, not the abort)', async () => {
    let releaseSettings!: () => void;
    const held = new Promise<void>((resolve) => (releaseSettings = resolve));
    const fetchMock = mockRows([list(row('a', 'alpha', 0)), list(row('c', 'gamma', 0))]);
    const fallback = fetchMock.getMockImplementation()!;
    let settingsCalls = 0;
    fetchMock.mockImplementation((url: string) => (url === '/api/settings' && settingsCalls++ === 0 ? held.then(() => json(settings)) : fallback(url)));
    render(<App />);
    // The first refresh has read its rows (alpha) and waits on the settings.
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/rows')).toHaveLength(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // The settings are still missing, so this refresh asks for them too; it answers at once with gamma.
    setVisibility('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(await rail().findByText('gamma')).toBeInTheDocument();
    await act(async () => {
      releaseSettings();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(rail().queryByText('alpha')).not.toBeInTheDocument();
    expect(rail().getByText('gamma')).toBeInTheDocument();
  });
});

describe('App shell with a registry that could not be read', () => {
  const CAUSE = 'EMFILE: too many open files';
  const BANNER = `registry.json could not be read — ${CAUSE}`;
  const NO_REPO = 'No such repo.';
  const failed: RowsResponse = { registry: { readable: false, cause: CAUSE }, rows: [] };
  const list = (...rows: RowSummary[]): RowsResponse => ({ registry: { readable: true }, rows });
  /** A repo without runs: its State page is one line, which only the page itself draws. */
  const bare = (name: string): RowSummary => ({ ...row('a', name, 0), state: 'no-run-record', latest: null, repoState: null, runCount: 0 });
  const PAGE = 'registered · no run record — shows here after its next /audit';

  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  /** Opens the shell at `hash`; each `/api/rows` read takes the next answer. The count is null for an unreadable one, as the server gives it. */
  async function open(hash: string, answers: RowsResponse[]) {
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0));
    const readable = () => answers[0].registry.readable;
    const fetchMock = mockApi(answers[0]);
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/meta') return json({ ...meta, registryCount: readable() ? 1 : null });
      if (url === '/api/rows') return json(answers.length > 1 ? answers.shift() : answers[0]);
      if (url === '/api/rows/a/state') return json({ rowState: 'no-run-record', state: null });
      return rest(url);
    });
    render(<App />);
  }
  /** The reader leaves the tab and comes back to it. */
  async function comeBack() {
    const set = (state: DocumentVisibilityState) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    await act(async () => {
      set('hidden');
      fireEvent(document, new Event('visibilitychange'));
      set('visible');
      fireEvent(document, new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  it('keeps the open State page and the rail when a refresh cannot read it, and names the cause', async () => {
    await open('#/r/a', [list(bare('alpha')), failed]);
    const page = await screen.findByText(PAGE);
    await comeBack();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    // The same element: the page was kept, not drawn anew.
    expect(screen.getByText(PAGE)).toBe(page);
    expect(rail().getByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('registry · not readable')).toBeInTheDocument();
    expect(screen.queryByText(NO_REPO)).not.toBeInTheDocument();
  });

  it('keeps them through a second failed refresh too', async () => {
    await open('#/r/a', [list(bare('alpha')), failed, failed]);
    await screen.findByText(PAGE);
    await comeBack();
    await comeBack();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.getByText(PAGE)).toBeInTheDocument();
  });

  it('draws the new rows, without the banner, once it can be read again', async () => {
    await open('#/r/a', [list(bare('alpha')), failed, list(bare('renamed'))]);
    await screen.findByText(PAGE);
    await comeBack();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.getByText(PAGE)).toBeInTheDocument();
    await comeBack();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(rail().getByText('renamed')).toBeInTheDocument();
    expect(rail().queryByText('alpha')).not.toBeInTheDocument();
    expect(screen.getByText(PAGE)).toBeInTheDocument();
  });

  it('says "No such repo." once it can be read again and the repo is no longer in it', async () => {
    await open('#/r/a', [list(bare('alpha')), failed, list({ ...bare('beta'), id: 'b' })]);
    await screen.findByText(PAGE);
    await comeBack();
    expect(screen.getByText(PAGE)).toBeInTheDocument();
    await comeBack();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
    expect(screen.getByText(NO_REPO)).toBeInTheDocument();
  });

  it.each([
    ['State', '#/r/a'],
    ['Trends', '#/r/a/trends'],
    ['Run', '#/r/a/run/r1'],
    ['Coverage', '#/r/a/coverage'],
    ['Reads', '#/r/a/run/r1/reads']
  ])('a first load that cannot read it shows only the banner on the %s page', async (_page, hash) => {
    await open(hash, [failed]);
    const banner = await screen.findByText(BANNER);
    expect(screen.queryByText(NO_REPO)).not.toBeInTheDocument();
    expect(document.querySelector('.main .wrap')!.children).toHaveLength(1);
    expect(document.querySelector('.main .wrap')).toContainElement(banner);
  });

  it('shows only the banner for a repo the kept rows do not have: it may have been registered since', async () => {
    await open('#/r/new', [list(bare('alpha')), failed]);
    expect(await screen.findByText(NO_REPO)).toBeInTheDocument();
    await comeBack();
    expect(screen.getByText(BANNER)).toBeInTheDocument();
    expect(screen.queryByText(NO_REPO)).not.toBeInTheDocument();
  });
});

describe('App shell scroll position', () => {
  const V1 = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:405';
  const V2 = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:406';
  const fileHash = (v: string, line: number) => `#/r/a/coverage/file?v=${encodeURIComponent(v)}&line=${line}`;
  const well = () => document.querySelector<HTMLElement>('.main')!;
  const page = document.documentElement;
  /** Where the two scrollers stand: the well beside the rail, the document on a phone. jsdom lays nothing out, so a position stays until it is written. */
  const position = () => [well().scrollTop, page.scrollTop];
  const scrollBoth = (to: number) => {
    well().scrollTop = to;
    page.scrollTop = to;
  };
  const settled = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  /** Follows an address as a link does: the browser's own `hashchange`, which names the address left. */
  const go = async (hash: string) => {
    window.location.hash = hash;
    await settled();
    expect(window.location.hash).toBe(hash);
  };
  /** The shell at `hash`, both scrollers at 300. */
  const openScrolled = async (hash: string) => {
    window.location.hash = hash;
    // jsdom fires `hashchange` as a task: let this write's own fire before the shell is listening.
    await new Promise((r) => setTimeout(r, 0));
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0), row('b', 'beta', 0)] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    scrollBoth(300);
  };

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    page.scrollTop = 0;
  });

  it.each([
    ['view', '#/r/a', '#/r/a/trends'],
    ['view outside a repo', '#/r/a/run/r1', '#/settings'],
    ['repo', '#/r/a/trends', '#/r/b/trends'],
    ['run', '#/r/a/run/r1', '#/r/a/run/r2'],
    ['file version', fileHash(V1, 1), fileHash(V2, 1)]
  ])('another %s opens at the top', async (_what, from, to) => {
    await openScrolled(from);
    await go(to);
    expect(position()).toEqual([0, 0]);
  });

  it.each([
    ['the line of a file', fileHash(V1, 1), fileHash(V1, 2)],
    ['the search on Coverage', '#/r/a/coverage', '#/r/a/coverage?q=server'],
    ['the filter on Reads', '#/r/a/run/r1/reads', '#/r/a/run/r1/reads?dim=bugs'],
    ['the range on Trends', '#/r/a/trends', '#/r/a/trends?range=all'],
    ['the sort on the Overview', '#/', '#/?sort=name']
  ])('%s leaves the page where it is', async (_what, from, to) => {
    await openScrolled(from);
    await go(to);
    expect(position()).toEqual([300, 300]);
  });

  it('Back to another page opens it at the top', async () => {
    await openScrolled('#/r/a');
    await go('#/r/a/trends');
    scrollBoth(200);
    window.history.back();
    await settled();
    expect(window.location.hash).toBe('#/r/a');
    expect(position()).toEqual([0, 0]);
  });

  it('a run the Run page wrote into its own address is no move: neither the next refresh nor the next filter goes to the top', async () => {
    await openScrolled('#/r/a/run');
    window.history.replaceState(null, '', '#/r/a/run/r1?dim=docs');
    fireEvent(document, new Event('visibilitychange'));
    await settled();
    expect(position()).toEqual([300, 300]);
    await go('#/r/a/run/r1?dim=bugs');
    expect(position()).toEqual([300, 300]);
    // The Run tab names no run, so it asks for the page afresh.
    await go('#/r/a/run');
    expect(position()).toEqual([0, 0]);
  });
});

describe('App shell Settings Remove', () => {
  afterEach(() => cleanup());

  it('refreshes the rows only, so a Settings save still in flight is never overwritten by a settings read', async () => {
    window.location.hash = '#/settings';
    localStorage.clear();
    await new Promise((r) => setTimeout(r, 0));
    let releasePut: (v: unknown) => void = () => undefined;
    const heldPut = new Promise((r) => (releasePut = r));
    let settingsGets = 0;
    const fetchMock = jest.fn((url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/meta') return json(meta);
      if (url === '/api/releases') return json(NO_RELEASES);
      if (url === '/api/rows') return json({ registry: { readable: true }, rows: [row('a1', 'ixray', 0)] });
      if (url === '/api/settings' && method === 'PUT') return heldPut.then(() => json({ ...settings, staleDays: 30 }));
      // A settings read after the first answers the pre-save value, and only once the PUT has answered: the order that loses the save.
      if (url === '/api/settings') return settingsGets++ === 0 ? json(settings) : heldPut.then(() => new Promise((r) => setTimeout(r, 5))).then(() => json(settings));
      if (url === '/api/registry') return json({ readable: true, entries: [{ id: 'a1', name: 'ixray', scope: '', path: '/p/ixray', registeredAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', folder: { state: 'found' } }] });
      if (url === '/api/registry/a1' && method === 'DELETE') return Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, json: () => Promise.reject(new Error('empty')), text: () => Promise.resolve('') });
      return json({ message: 'nope' }, 404);
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    render(<App />);
    const select = await screen.findByRole('combobox', { name: 'Stale after' });
    await waitFor(() => expect(select).toHaveValue('14'));
    fireEvent.change(select, { target: { value: '30' } });
    const tableRow = (await screen.findByText('/p/ixray')).closest('tr') as HTMLElement;
    fireEvent.click(within(tableRow).getByRole('button', { name: 'Remove' }));
    await act(async () => {
      fireEvent.click(within(tableRow).getByRole('button', { name: 'Remove' }));
    });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u, init]) => u === '/api/registry/a1' && init?.method === 'DELETE')).toHaveLength(1));
    await act(async () => {
      releasePut(undefined);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getByRole('combobox', { name: 'Stale after' })).toHaveValue('30');
    expect(fetchMock.mock.calls.filter(([u, init]) => u === '/api/settings' && (init?.method ?? 'GET') === 'GET')).toHaveLength(1);
  });
});

describe('App shell request cancellation and timeout', () => {
  beforeEach(() => {
    window.location.hash = '#/';
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });
  const list = (...rows: RowSummary[]): RowsResponse => ({ registry: { readable: true }, rows });
  /** A promise that never settles, and rejects with an AbortError once `signal` aborts — what the browser's fetch does. */
  const stalled = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

  it('a second page change aborts the first refresh request', async () => {
    let n = 0;
    const fetchMock = jest.fn((url: string, init?: { signal?: AbortSignal }) => {
      if (url === '/api/meta') return json(meta);
      if (url === '/api/releases') return json(NO_RELEASES);
      if (url === '/api/settings') return json(settings);
      if (url === '/api/rows') return n++ === 1 ? stalled(init!.signal!) : json(list(row('a', 'alpha', 0)));
      return json({ message: 'nope' }, 404);
    });
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    await new Promise((r) => setTimeout(r, 0));
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    // `replaceState` fires no event of its own, so each page change is exactly the one dispatched here.
    for (const hash of ['#/settings', '#/']) {
      window.history.replaceState(null, '', hash);
      fireEvent(window, new HashChangeEvent('hashchange'));
    }
    const rowsCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/rows');
    await waitFor(() => expect(rowsCalls()).toHaveLength(3));
    expect(rowsCalls()[1][1]!.signal!.aborted).toBe(true);
    expect(rowsCalls()[2][1]!.signal!.aborted).toBe(false);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
    expect(rail().getByText('alpha')).toBeInTheDocument();
  });

  it('a /api/rows request that stalls past 15 s shows the API-down state', async () => {
    jest.useFakeTimers();
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: { signal?: AbortSignal }) => {
      if (url === '/api/meta') return json(meta);
      if (url === '/api/releases') return json(NO_RELEASES);
      if (url === '/api/settings') return json(settings);
      if (url === '/api/rows') return stalled(init!.signal!);
      return json({ message: 'nope' }, 404);
    });
    render(<App />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(14_999);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByText('The board API did not answer in 15 s.')).toBeInTheDocument();
  });
});

/** A state whose one dimension, architecture, is measured at `score` and makes the overall. */
const stateOf = (score: number): StateViewData['state'] => ({
  overall: { grade: 'B', score, heldBy: null, mean: score },
  basis: { size: 1, first: '2026-12-01', last: '2026-12-01' },
  newest: { runDay: '2026-12-01', modeLabel: 'deep · incremental', dims: null },
  open: { C: 0, I: 0, M: 0 },
  dims: {
    architecture: {
      status: 'measured', grade: 'B', score, runDay: '2026-12-01', depth: 'audit', changedSince: 2, runId: 'r1', tier: 'deep', inScope: 64, readShare: 1,
      open: { C: 0, I: 0, M: 0 }, buckets: { dependents: 1, sample: 2, backfill: 0 }
    }
  },
  measurements: [],
  plans: { tests: true, docs: true }
});

describe('App shell Run dialog', () => {
  afterEach(() => {
    cleanup();
    window.location.hash = '';
  });

  it('the Run dialog of one repo is gone on another repo, and stays gone on the way back', async () => {
    const state = stateOf(80);
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0), row('b', 'beta', 0)] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => (/^\/api\/rows\/[ab]\/state$/.test(url) ? json({ rowState: 'ok', state }) : rest(url)));
    window.location.hash = '#/r/a';
    await new Promise((r) => setTimeout(r, 0));
    render(<App />);
    const go = (hash: string) =>
      act(async () => {
        window.location.hash = hash;
        await new Promise((r) => setTimeout(r, 20));
      });
    const summary = () => screen.findByRole('region', { name: 'State summary' });
    fireEvent.click(within(await summary()).getByRole('button', { name: 'Run' }));
    expect(screen.getByRole('dialog', { name: 'Run' })).toBeInTheDocument();
    await go('#/r/b');
    expect(await summary()).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    await go('#/r/a');
    expect(await summary()).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  /** Tells the shell the tab is visible again, which refetches the rows. */
  const showTab = () =>
    act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      fireEvent(document, new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 20));
    });

  /** The State page of `a` with the Run dialog open and one pick changed in it; `next` answers every later `/api/rows`. */
  async function dialogOpen() {
    const answers = { next: null as (() => Promise<unknown>) | null };
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0)] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/rows/a/state') return json({ rowState: 'ok', state: stateOf(80) });
      if (url === '/api/rows' && answers.next) return answers.next() as ReturnType<typeof json>;
      return rest(url);
    });
    window.location.hash = '#/r/a';
    await new Promise((r) => setTimeout(r, 0));
    render(<App />);
    fireEvent.click(within(await screen.findByRole('region', { name: 'State summary' })).getByRole('button', { name: 'Run' }));
    fireEvent.click(pick());
    expect(pick()).toHaveAttribute('aria-pressed', 'true');
    return answers;
  }
  const pick = () => within(screen.getByRole('dialog', { name: 'Run' })).getByRole('button', { name: /^architecture/ });

  it.each([
    ['is rejected', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers a JSON 500', () => json({ message: 'The rows could not be listed.' }, 500)]
  ])('a rows refresh that %s leaves the open dialog and its pick alone, and the next good one draws the new rows', async (_name, fail) => {
    const answers = await dialogOpen();
    answers.next = fail;
    await showTab();
    expect(pick()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('The board API is not reachable.')).not.toBeInTheDocument();
    expect(screen.queryByText('The rows could not be listed.')).not.toBeInTheDocument();
    answers.next = () => json({ registry: { readable: true }, rows: [row('a', 'alpha', 0), row('b', 'beta', 0)] });
    await showTab();
    expect(rail().getByText('beta')).toBeInTheDocument();
    expect(pick()).toHaveAttribute('aria-pressed', 'true');
  });

  it("a rows refresh the API refuses takes the page's place", async () => {
    const answers = await dialogOpen();
    answers.next = () => json({ message: 'This host may not read the board.' }, 403);
    await showTab();
    expect(screen.getByRole('alert')).toHaveTextContent('This host may not read the board.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('region', { name: 'State summary' })).toBeNull();
  });
});

describe('App shell live run', () => {
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
    window.location.hash = '';
  });

  it("the end of a run brings the card's new score, without navigation or a return to the tab", async () => {
    const at = '2026-12-04T09:00:00.000Z';
    const launch = { launchId: 'L1', kind: 'improve' as const, surface: 'dashboard' as const, status: 'started' as const, depth: 'quick' as const, startedAt: at, updatedAt: at, dims: ['architecture'] };
    const loop = { loopId: 'P1', kind: 'improve' as const, dimension: 'architecture', maxRounds: 5, startedAt: at };
    const liveView = (over: boolean): RunView => ({
      live: !over,
      repo: null,
      dims: {
        architecture: over
          ? toBox({ launch, loop: { ...loop, outcome: 'reached', endedAt: at, rounds: [{ n: 1, score: 80 }, { n: 2, score: 95 }] }, liveness: { state: 'ended' }, agentsPublicUrl: 'http://localhost:4173' })
          : toBox({ launch, loop: { ...loop, rounds: [{ n: 1, score: 80 }] }, liveness: { state: 'live', noWord: false }, agentsPublicUrl: 'http://localhost:4173' })
      },
      allowAutoMerge: null,
      busy: { repo: null, dims: {}, several: null }
    });
    let over = false;
    const fetchMock = mockApi({ registry: { readable: true }, rows: [] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/rows') return json({ registry: { readable: true }, rows: [{ ...row('a', 'alpha', 0), runCount: over ? 2 : 1 }] });
      if (url === '/api/rows/a/state') return json({ rowState: 'ok', state: stateOf(over ? 95 : 80) });
      if (url === '/api/rows/a/live') return json(liveView(over));
      return rest(url);
    });
    window.location.hash = '#/r/a';
    await new Promise((r) => setTimeout(r, 0));
    jest.useFakeTimers();
    render(<App />);
    const tick = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
    await tick(50);
    const card = () => screen.getByRole('heading', { name: 'architecture', level: 3 }).closest('.sv-card') as HTMLElement;
    const score = () => card().querySelector('.sv-score')?.textContent;
    expect(within(card()).getByRole('group', { name: /^Improving/ })).toBeInTheDocument();
    expect(score()).toBe('80');
    over = true;
    await tick(5000);
    await tick(50);
    expect(within(card()).getByRole('group', { name: /^Reached 95/ })).toBeInTheDocument();
    expect(score()).toBe('95');
  });
});

describe('App shell error boundary', () => {
  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
    window.location.hash = '';
  });

  it('a Run page that throws while drawing shows an alert beside a live rail, and navigating away clears it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = baseRun();
    run.runId = 'r1';
    run.census = { ...run.census!, loc: { source: 1 } as never };
    const detail: RunDetail = { run, runDay: '2026-11-29', file: '2026-11-29-audit.json', prior: null, open: { C: 0, I: 0, M: 0 }, mode: modeOf(run, ['architecture']), regraded: null, hasReport: true, stateAfter: null, inCoverage: true };
    const fetchMock = mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0), row('b', 'beta', 0)] });
    const rest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/api/rows/a/runs/r1') return json(detail);
      if (url === '/api/rows/a/runs') return json([]);
      return rest(url);
    });
    window.location.hash = '#/r/a/run/r1';
    render(<App />);
    expect(await screen.findByText(/^This page could not be drawn: /)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('This page could not be drawn:');
    expect(rail().getByText('alpha')).toBeInTheDocument();
    expect(rail().getByText('beta')).toBeInTheDocument();
    window.location.hash = '#/';
    fireEvent(window, new HashChangeEvent('hashchange'));
    await waitFor(() => expect(screen.queryByText(/This page could not be drawn/)).not.toBeInTheDocument());
    expect(screen.getAllByText('beta').length).toBeGreaterThan(1);
  });
});
