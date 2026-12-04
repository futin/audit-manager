/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StateView } from '../../client/src/views/State/StateView';
import { BANDS } from '../bands';
import type { Measurement, Meta, RowSummary, StateCard, StateView as StateViewData } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, bands: BANDS };
const TODAY = '2026-12-03';
const ID = 'cad';
type Data = NonNullable<StateViewData['state']>;
type Dims = Data['dims'];

function okRow(name = 'claude-agents-dashboard', scope = ''): RowSummary {
  return { id: ID, name, path: `/p/${name}`, scope, state: 'ok', latest: null, repoState: null, runCount: 4, mdOnly: 0, unreadable: [] };
}
const bareRow = (state: 'no-run-record' | 'folder-not-found'): RowSummary => ({
  id: ID, name: 'guide-manager', path: '/x/gone', scope: '', state, latest: null, repoState: null, runCount: 0, mdOnly: 0, unreadable: []
});

const card = (grade: string, score: number, runDay: string, over: Partial<StateCard> = {}): StateCard => ({
  status: 'measured', grade, score, runDay, depth: 'audit', changedSince: 2, runId: `${runDay.replace(/-/g, '')}T100000Z`, tier: 'deep', inScope: 64,
  readShare: 1, open: { C: 0, I: 0, M: 1 }, buckets: null, ...over
});
const na = (reason: string) => ({ status: 'not-applicable' as const, reason });

const measurement = (runDay: string, over: Partial<Measurement> = {}): Measurement => ({
  runDay, runId: `${runDay.replace(/-/g, '')}T100000Z`, modeLabel: 'deep · incremental', dims: ['fe-be'], dimCount: 1, inputTokens: 4_100_000,
  overall: { grade: 'B', score: 86 }, delta: 0, ...over
});

/** The spec's worked example: fe-be caps the overall at 71 + 15, architecture is 21 days old, db does not apply. */
function workedExample(): Data {
  return {
    overall: { grade: 'B', score: 86, heldBy: 'fe-be', mean: 87 },
    basis: { size: 4, first: '2026-11-12', last: '2026-12-03' },
    newest: { runDay: '2026-12-03', modeLabel: 'deep · incremental', dims: ['docs'] },
    open: { C: 0, I: 1, M: 10 },
    dims: {
      architecture: card('B', 80, '2026-11-12', { changedSince: 34, inScope: 212, readShare: 0.88, open: { C: 0, I: 0, M: 3 } }),
      'fe-be': card('C', 71, '2026-12-01', { open: { C: 0, I: 1, M: 1 } }),
      db: na('no datastore in scope'),
      runtime: card('A', 97, '2026-11-29'),
      tests: card('B', 84, '2026-11-29'),
      docs: card('A', 92, '2026-12-03'),
      bugs: card('B', 83, '2026-11-29'),
      security: card('A', 100, '2026-12-01')
    },
    measurements: [
      measurement('2026-12-03', { dims: ['docs'], overall: { grade: 'B', score: 86 }, delta: 0 }),
      measurement('2026-12-01', { dims: ['fe-be', 'security'], dimCount: 2, overall: { grade: 'B', score: 86 }, delta: 8 }),
      measurement('2026-11-29', { inputTokens: 17_300_000, dims: ['fe-be', 'tests', 'docs', 'bugs', 'runtime', 'security'], dimCount: 6, overall: { grade: 'B', score: 78 }, delta: 0 }),
      measurement('2026-11-12', { inputTokens: null, modeLabel: 'deep · full', dims: null, dimCount: 7, overall: { grade: 'B', score: 78 }, delta: null })
    ]
  };
}

/** Seven fresh measured dimensions and nothing capping the overall. */
function uncapped(): Data {
  const dims: Dims = Object.fromEntries(DIMS.map((d) => [d, card('B', 84, '2026-12-01')]));
  dims.db = na('no datastore in scope');
  return { ...workedExample(), overall: { grade: 'B', score: 84, heldBy: null, mean: 84 }, dims };
}

function only(dims: Partial<Dims>, overall: Data['overall']): Data {
  const all: Dims = Object.fromEntries(DIMS.map((d) => [d, null]));
  return { ...workedExample(), basis: { size: 1, first: '2026-12-03', last: '2026-12-03' }, overall, dims: { ...all, ...dims } as Dims, measurements: [measurement('2026-12-03', { delta: null })] };
}

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

function mockApi(view: StateViewData) {
  const fetchMock = jest.fn((url: string) => (url === `/api/rows/${ID}/state` ? json(view) : json({ message: 'nope' }, 404)));
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

async function renderState(state: Data | null, o: { row?: RowSummary; staleDays?: number } = {}) {
  const row = o.row ?? okRow();
  const fetchMock = mockApi({ rowState: row.state, state });
  render(<StateView rows={[row]} meta={meta} rowId={ID} staleDays={o.staleDays ?? 14} today={TODAY} />);
  if (row.state === 'ok' && state) await screen.findByRole('region', { name: 'State summary' });
  return fetchMock;
}
const dimCard = (dim: string) => screen.getByRole('heading', { name: dim, level: 3 }).closest('.sv-card') as HTMLElement;
const summary = () => within(screen.getByRole('region', { name: 'State summary' }));
/** A summary or card tile: the value text over its label. */
const tile = (scope: HTMLElement, label: string) => within(scope).getByText(label, { selector: 'span' }).parentElement as HTMLElement;

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('StateView summary', () => {
  it('reads the worked example: cap, basis, oldest measurement, open total', async () => {
    const fetchMock = await renderState(workedExample());
    expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/state`, expect.anything());
    expect(summary().getByText('Overall B 86')).toBeInTheDocument();
    expect(summary().getByText('capped by fe-be (71 + 15) · average 87')).toBeInTheDocument();
    expect(tile(screen.getByRole('region', { name: 'State summary' }), 'state as of · deep · incremental · docs')).toHaveTextContent('3 Dec');
    expect(summary().getByText('4 runs')).toBeInTheDocument();
    expect(summary().getByText('built from · 12 Nov → 3 Dec')).toBeInTheDocument();
    const oldest = summary().getByText('architecture · 21 days');
    expect(oldest).toHaveClass('warn');
    expect(summary().getByText('0 · 1 · 10')).toBeInTheDocument();
    expect(summary().getByText('open C · I · M')).toBeInTheDocument();
  });

  it('reads "average of 7 dimensions" when nothing caps the overall', async () => {
    await renderState(uncapped());
    expect(summary().getByText('average of 7 dimensions')).toBeInTheDocument();
    expect(screen.queryByText(/caps overall/)).not.toBeInTheDocument();
  });

  it('reads "average of 1 dimension" with one scored dimension', async () => {
    await renderState(only({ tests: card('B', 84, '2026-12-03') }, { grade: 'B', score: 84, heldBy: null, mean: 84 }));
    expect(summary().getByText('average of 1 dimension')).toBeInTheDocument();
    expect(summary().getByText('1 run')).toBeInTheDocument();
    expect(summary().getByText('built from · 3 Dec')).toBeInTheDocument();
    expect(summary().getByText('tests · today')).toBeInTheDocument();
  });

  it('with no dimension scored reads "–" for the overall and the oldest measurement', async () => {
    await renderState(only({ db: na('no datastore in scope') }, { grade: null, score: null, heldBy: null, mean: null }));
    expect(summary().getByText('no dimension scored yet')).toBeInTheDocument();
    expect(summary().getByText('Overall –')).toBeInTheDocument();
    const oldest = tile(screen.getByRole('region', { name: 'State summary' }), 'oldest measurement');
    expect(oldest.querySelector('b')).toHaveTextContent(/^–$/);
    expect(oldest.querySelector('b')).not.toHaveClass('warn');
    expect(screen.getByText('no datastore in scope')).toBeInTheDocument();
  });

  it('leaves the dimension list off the newest-record tile when it measured every applicable dimension', async () => {
    await renderState({ ...uncapped(), newest: { runDay: '2026-12-03', modeLabel: 'deep · full', dims: null } });
    expect(summary().getByText('state as of · deep · full')).toBeInTheDocument();
  });

  it('leaves the bare-dash mode label of an imported record off the newest-record tile', async () => {
    await renderState({ ...uncapped(), newest: { runDay: '2026-12-03', modeLabel: '–', dims: null } });
    expect(summary().getByText('state as of')).toBeInTheDocument();
  });
});

describe('StateView dimension cards', () => {
  it('draws one card per dimension in skill order', async () => {
    await renderState(workedExample());
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(DIMS);
  });

  it('draws a measured card: score, depth pill, day, age, files, ledger and open chips to the newest run', async () => {
    await renderState(workedExample());
    const c = dimCard('architecture');
    expect(within(c).getByText('80')).toBeInTheDocument();
    expect(within(c).getByText('audit')).toBeInTheDocument();
    expect(within(c).getByText('12 Nov')).toBeInTheDocument();
    expect(tile(c, 'since measured')).toHaveTextContent('21 days');
    expect(tile(c, 'files changed')).toHaveTextContent('34 of 212');
    expect(within(c).getByText('88% read')).toBeInTheDocument();
    const open = within(c).getByRole('link', { name: /0 C/ });
    expect(open).toHaveAttribute('href', `#/r/${ID}/run/20261203T100000Z`);
    expect(within(open).getByText('0 C')).toBeInTheDocument();
    expect(within(open).getByText('0 I')).toBeInTheDocument();
    expect(within(open).getByText('3 M')).toBeInTheDocument();
    expect(tile(dimCard('docs'), 'since measured')).toHaveTextContent(/^today/);
  });

  it('flags the capping dimension with "caps overall at N"', async () => {
    await renderState(workedExample());
    expect(within(dimCard('fe-be')).getByText('caps overall at 86')).toBeInTheDocument();
    expect(within(dimCard('architecture')).getByText('stale · 21 d')).toBeInTheDocument();
  });

  it('a stale capping dimension shows only the stale flag, with the amber ring and amber age tile', async () => {
    const data = workedExample();
    data.overall.heldBy = 'architecture';
    await renderState(data, { staleDays: 14 });
    const c = dimCard('architecture');
    expect(within(c).getByText('stale · 21 d')).toBeInTheDocument();
    expect(within(c).queryByText(/caps overall/)).not.toBeInTheDocument();
    expect(c.querySelector('.gr')).toHaveClass('sv-stale');
    expect(tile(c, 'since measured')).toHaveClass('warn');
    expect(screen.queryByText(/caps overall/)).not.toBeInTheDocument();
  });

  it('is not stale at the threshold', async () => {
    await renderState(workedExample(), { staleDays: 21 });
    expect(screen.queryByText(/^stale/)).not.toBeInTheDocument();
    expect(summary().getByText('architecture · 21 days')).not.toHaveClass('warn');
  });

  it('reads "–" for a null changedSince, drops "of N" for a null inScope and says "no coverage ledger" for a null readShare', async () => {
    const data = workedExample();
    data.dims.runtime = card('A', 97, '2026-11-29', { changedSince: null });
    data.dims.tests = card('B', 84, '2026-11-29', { changedSince: 9, inScope: null, readShare: null });
    await renderState(data);
    expect(tile(dimCard('runtime'), 'files changed').querySelector('b')).toHaveTextContent(/^–$/);
    expect(tile(dimCard('tests'), 'files changed').querySelector('b')).toHaveTextContent(/^9$/);
    expect(within(dimCard('tests')).getByText('no coverage ledger')).toBeInTheDocument();
  });

  it('draws a not-applicable dimension crossed out with its reason and no command', async () => {
    await renderState(workedExample());
    const c = dimCard('db');
    expect(c).toHaveClass('off');
    expect(within(c).getByText('not measured')).toBeInTheDocument();
    expect(within(c).getByText('no datastore in scope')).toBeInTheDocument();
    expect(within(c).queryByRole('button')).not.toBeInTheDocument();
  });

  it('draws a never-requested dimension as a dashed slot without the cross, "not measured yet" and its command', async () => {
    const data = workedExample();
    data.dims.tests = null;
    await renderState(data);
    const c = dimCard('tests');
    expect(c).toHaveClass('unreq');
    expect(c).not.toHaveClass('off');
    expect(within(c).getByText('not measured yet')).toBeInTheDocument();
    expect(within(c).getByRole('button', { name: /\/audit tests/ })).toBeInTheDocument();
  });

  it.each([
    ['an unscoped row', 'claude-agents-dashboard', ''],
    ['a scoped row', 'brick › apps/web', 'apps/web']
  ])('the command chip copies /audit <dim> on %s', async (_label, name, scope) => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    await renderState(workedExample(), { row: okRow(name, scope) });
    fireEvent.click(within(dimCard('tests')).getByRole('button', { name: /\/audit tests/ }));
    expect(writeText).toHaveBeenCalledWith('/audit tests');
  });

  it('the command chip selects its text and says so when the clipboard is unavailable (a non-secure origin)', async () => {
    Object.assign(navigator, { clipboard: undefined });
    await renderState(workedExample());
    const chip = within(dimCard('tests')).getByRole('button', { name: /\/audit tests/ });
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('title', expect.stringContaining('Copy failed'));
    expect(window.getSelection()?.toString()).toContain('/audit tests');
  });
});

describe('StateView measurements', () => {
  it('lists the records newest first with cost, overall after and links', async () => {
    await renderState(workedExample());
    const table = within(screen.getByRole('table', { name: 'Runs that built the state' }));
    expect(table.getByRole('link', { name: '3 Dec' })).toHaveAttribute('href', `#/r/${ID}/run/20261203T100000Z`);
    expect(table.getByRole('link', { name: '12 Nov' })).toHaveAttribute('href', `#/r/${ID}/run/20261112T100000Z`);
    expect(table.getByText('17.3M input')).toBeInTheDocument();
    expect(table.getAllByText('4.1M input')).toHaveLength(2);
    expect(table.getByText('–')).toBeInTheDocument();
    expect(table.getByText('↑ 78 → 86')).toBeInTheDocument();
    expect(table.getByText('first state')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All runs ›' })).toHaveAttribute('href', `#/r/${ID}/trends`);
  });

  it('draws one "every dimension" chip for a record that measured every applicable dimension, and names the dimensions otherwise', async () => {
    await renderState(workedExample());
    const table = within(screen.getByRole('table', { name: 'Runs that built the state' }));
    expect(table.getAllByText('every dimension')).toHaveLength(1);
    expect(table.getByText('7 dimensions')).toBeInTheDocument();
    expect(table.getByText('2 dimensions')).toBeInTheDocument();
    expect(table.queryByText('architecture')).toBeNull();
    expect(table.getAllByText('security').length).toBeGreaterThan(0);
  });
});

describe('StateView states', () => {
  it('shows the State tab on and links Run to the newest run', async () => {
    await renderState(workedExample());
    expect(screen.getByRole('link', { name: 'State' })).toHaveClass('on');
    expect(screen.getByRole('link', { name: 'Run' })).toHaveAttribute('href', `#/r/${ID}/run`);
    expect(screen.getByRole('link', { name: 'Trends' })).toHaveAttribute('href', `#/r/${ID}/trends`);
  });

  it.each([
    ['no-run-record', 'registered · no run record — shows here after its next /audit'],
    ['folder-not-found', 'folder not found — /x/gone']
  ] as const)('a %s row shows the Run view empty state', async (state, text) => {
    await renderState(null, { row: bareRow(state) });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'State summary' })).not.toBeInTheDocument();
  });

  it('an answer with no state shows the empty state for the row state it names', async () => {
    mockApi({ rowState: 'no-run-record', state: null });
    render(<StateView rows={[okRow()]} meta={meta} rowId={ID} staleDays={14} today={TODAY} />);
    expect(await screen.findByText('registered · no run record — shows here after its next /audit')).toBeInTheDocument();
  });

  it('says No such repo. for an unknown row', () => {
    mockApi({ rowState: 'ok', state: null });
    render(<StateView rows={[]} meta={meta} rowId={ID} staleDays={14} today={TODAY} />);
    expect(screen.getByText('No such repo.')).toBeInTheDocument();
  });
});
