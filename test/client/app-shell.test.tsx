/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import type { BoardSettings, Meta, RowSummary, RowsResponse } from '../../shared/types';

const meta: Meta = { version: '0.1.0', projectsRoot: '/p', registryCount: 3, dimensions: ['architecture'] };
const settings: BoardSettings = { staleDays: 14, overviewSort: 'worst', trendsRange: 'last5' };

function row(id: string, name: string, c: number, grade = 'B', score: number | null = null): RowSummary {
  return {
    id,
    name,
    path: `/p/${name}`,
    scope: '',
    state: 'ok',
    latest: {
      runId: 'r1',
      runDay: '2026-11-29',
      mode: { tier: 'deep', label: 'full', fullDims: [] },
      overall: { grade, score, heldBy: null, regraded: null },
      grades: {},
      open: { C: c, I: 0, M: 0 }
    },
    hasPrior: false,
    priorGrade: null,
    priorScore: null,
    runCount: 1,
    mdOnly: 0,
    unreadable: []
  };
}

function json(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
}

function mockApi(rows: RowsResponse, m: Meta = meta) {
  const fetchMock = jest.fn((url: string) => {
    if (url === '/api/meta') return json(m);
    if (url === '/api/rows') return json(rows);
    if (url === '/api/settings') return json(settings);
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

// The Overview repeats row names in its grid, so rail assertions look inside the nav.
const rail = () => within(screen.getByRole('navigation', { name: 'Main' }));

describe('App shell', () => {
  beforeEach(() => {
    window.location.hash = '#/';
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
    expect(screen.getByText('v0.1.0')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Settings/ })).toBeInTheDocument();
  });

  it('keeps the rail letter-only: a scored row shows its grade, never its score', async () => {
    mockApi({ registry: { readable: true }, rows: [row('a', 'alpha', 0, 'C', 65)] });
    render(<App />);
    expect(await rail().findByText('alpha')).toBeInTheDocument();
    expect(rail().getByText('C')).toBeInTheDocument();
    expect(rail().queryByText(/65/)).not.toBeInTheDocument();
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

  it('shows a banner for an unreadable registry', async () => {
    mockApi({ registry: { readable: false, cause: 'invalid JSON' }, rows: [] });
    render(<App />);
    expect(await screen.findByText('registry.json could not be read — invalid JSON')).toBeInTheDocument();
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
