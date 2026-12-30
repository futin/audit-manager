/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StateView } from '../../client/src/views/State/StateView';
import { BANDS } from '../bands';
import { toBox, type LaunchRec, type LoopRec } from '../../shared/run-box';
import type { Box, Measurement, Meta, RowSummary, RunBusy, RunView, StateCard, StateView as StateViewData } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
const TODAY = '2026-12-03';
const ID = 'cad';
type Data = NonNullable<StateViewData['state']>;
type Dims = Data['dims'];

function okRow(name = 'claude-agents-dashboard', scope = ''): RowSummary {
  return { id: ID, name, path: `/p/${name}`, scope, state: 'ok', latest: null, repoState: null, runCount: 4, mdOnly: 0, unreadable: [] };
}
const bareRow = (state: Exclude<RowSummary['state'], 'ok'>): RowSummary => ({
  id: ID, name: 'guide-manager', path: '/x/gone', scope: '', state, latest: null, repoState: null, runCount: 0, mdOnly: 0,
  unreadable: state === 'unreadable' ? [{ file: 'audits/', cause: 'could not read the folder — EACCES' }] : []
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
    ],
    plans: { tests: true, docs: true }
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

function mockApi(view: StateViewData, live?: () => RunView | Promise<RunView>) {
  const fetchMock = jest.fn((url: string, init?: { method?: string }) => {
    if (url === `/api/rows/${ID}/state`) return json(view);
    if (live && url === `/api/rows/${ID}/live`) {
      const v = live();
      return v instanceof Promise ? v.then((b) => json(b)) : json(v);
    }
    if (url === `/api/rows/${ID}/live/dismiss` && init?.method === 'POST') return Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, text: () => Promise.resolve('') });
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

const noop = () => undefined;
async function renderState(state: Data | null, o: { row?: RowSummary; staleDays?: number; live?: () => RunView | Promise<RunView>; onRunMoved?: () => void } = {}) {
  const row = o.row ?? okRow();
  const fetchMock = mockApi({ rowState: row.state, state }, o.live);
  render(<StateView rows={[row]} meta={meta} rowId={ID} staleDays={o.staleDays ?? 14} firmReadPct={80} today={TODAY} onRunMoved={o.onRunMoved ?? noop} />);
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
  it('draws one card per dimension in skill order, the not-applicable db last', async () => {
    await renderState(workedExample());
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([...DIMS.filter((d) => d !== 'db'), 'db']);
  });

  it('draws a measured card: score, depth pill, day, age, files, read-share bar and open chips to the newest run', async () => {
    await renderState(workedExample());
    const c = dimCard('architecture');
    expect(within(c).getByText('80')).toBeInTheDocument();
    expect(within(c).getByText('audit')).toBeInTheDocument();
    expect(within(c).getByText('12 Nov')).toBeInTheDocument();
    expect(tile(c, 'since measured')).toHaveTextContent('21 days');
    expect(tile(c, 'files changed')).toHaveTextContent('34 of 212');
    expect(within(c).getByText('on 88% of files')).toBeInTheDocument();
    expect(c.querySelector('.sv-head + .rsb, .rsb')).not.toBeNull();
    expect(within(c).queryByText('Ledger')).toBeNull();
    const open = within(c).getByRole('link', { name: /0 C/ });
    expect(open).toHaveAttribute('href', `#/r/${ID}/run/20261203T100000Z?dim=architecture`);
    expect(within(open).getByText('0 C')).toBeInTheDocument();
    expect(within(open).getByText('0 I')).toBeInTheDocument();
    expect(within(open).getByText('3 M')).toBeInTheDocument();
    expect(tile(dimCard('docs'), 'since measured')).toHaveTextContent(/^today/);
  });

  it('a dimension with nothing open has zero chips and no link', async () => {
    const data = workedExample();
    data.dims.security = card('A', 100, '2026-12-01', { open: { C: 0, I: 0, M: 0 } });
    await renderState(data);
    const c = dimCard('security');
    expect(within(c).getByText('0 M')).toBeInTheDocument();
    expect(within(c).queryByRole('link')).toBeNull();
    expect(within(c).queryByText('›')).toBeNull();
    // One open Minor is enough for the link.
    expect(within(dimCard('docs')).getByRole('link', { name: /1 M/ })).toHaveAttribute('href', `#/r/${ID}/run/20261203T100000Z?dim=docs`);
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

  it('puts the empty cards (never requested, not applicable) after the measured ones, each group in registry order', async () => {
    const data = uncapped();
    data.dims.architecture = null;
    data.dims.tests = null;
    await renderState(data);
    const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(names).toEqual(['fe-be', 'runtime', 'docs', 'bugs', 'security', 'architecture', 'db', 'tests']);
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
    expect(within(c).getByRole('button', { name: 'Copy the command' })).toBeInTheDocument();
  });

  it.each([
    ['an unscoped row', 'claude-agents-dashboard', ''],
    ['a scoped row', 'brick › apps/web', 'apps/web']
  ])('the icon-only copy button copies /audit <dim> on %s', async (_label, name, scope) => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    await renderState(workedExample(), { row: okRow(name, scope) });
    fireEvent.click(within(dimCard('tests')).getByRole('button', { name: 'Copy the command' }));
    expect(writeText).toHaveBeenCalledWith('/audit tests');
  });

  it('the copy button selects the command and says so when the clipboard is unavailable (a non-secure origin)', async () => {
    Object.assign(navigator, { clipboard: undefined });
    await renderState(workedExample());
    const chip = within(dimCard('tests')).getByRole('button', { name: 'Copy the command' });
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
    const row = table.getByText('2 dimensions').closest('[role="row"]') as HTMLElement;
    const measured = within(row).getAllByRole('cell')[2] as HTMLElement;
    expect(Array.from(measured.querySelectorAll('.pill')).map((p) => p.textContent)).toEqual(['fe-be', 'security']);
  });

  it('says "none scored" for a record whose dimension list is empty, with no chips', async () => {
    const data = workedExample();
    data.measurements = [measurement('2026-12-03', { dims: [], dimCount: 0 })];
    await renderState(data);
    const table = within(screen.getByRole('table', { name: 'Runs that built the state' }));
    const row = table.getByText('none scored').closest('[role="row"]') as HTMLElement;
    expect(within(row).getAllByRole('cell')[2]?.querySelectorAll('.pill')).toHaveLength(0);
    expect(table.queryByText('every dimension')).toBeNull();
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
    ['folder-not-found', 'folder not found — /x/gone'],
    ['unreadable', 'registered · audits/: could not read the folder — EACCES']
  ] as const)('a %s row shows the Run view empty state', async (state, text) => {
    await renderState(null, { row: bareRow(state) });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'State summary' })).not.toBeInTheDocument();
  });

  it('an answer with no state shows the empty state for the row state it names', async () => {
    mockApi({ rowState: 'no-run-record', state: null });
    render(<StateView rows={[okRow()]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={noop} />);
    expect(await screen.findByText('registered · no run record — shows here after its next /audit')).toBeInTheDocument();
  });

  it('an unreadable answer for a row listed as ok is an error with Retry, and names no file: the list came before the failure', async () => {
    mockApi({ rowState: 'unreadable', state: null });
    const row = { ...okRow(), unreadable: [{ file: '2026-11-20-audit.json', cause: 'invalid JSON' }] };
    render(<StateView rows={[row]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={noop} />);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText("This repo's run records could not be read.")).toBeInTheDocument();
    mockApi({ rowState: 'ok', state: workedExample() });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'State summary' })).toBeInTheDocument();
  });

  it('an unreadable answer to a refresh keeps the loaded state, with the error and Retry', async () => {
    const view = (runCount: number) => (
      <StateView rows={[{ ...okRow(), runCount }]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={noop} />
    );
    mockApi({ rowState: 'ok', state: workedExample() });
    const { rerender } = render(view(4));
    await screen.findByRole('region', { name: 'State summary' });
    mockApi({ rowState: 'unreadable', state: null });
    rerender(view(5));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("This repo's run records could not be read.");
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'State summary' })).toBeInTheDocument();
  });

  it('a failed state read shows its error under the header, and Retry draws the page', async () => {
    const fetchMock = mockApi({ rowState: 'ok', state: workedExample() });
    const answers = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => (url === `/api/rows/${ID}/state` ? Promise.reject<never>(new TypeError('Failed to fetch')) : answers(url, init)));
    render(<StateView rows={[okRow()]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={noop} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The board API is not reachable.');
    expect(screen.getByRole('link', { name: 'State' })).toHaveClass('on');

    fetchMock.mockImplementation(answers);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'State summary' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says No such repo. for an unknown row', () => {
    mockApi({ rowState: 'ok', state: null });
    render(<StateView rows={[]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={noop} />);
    expect(screen.getByText('No such repo.')).toBeInTheDocument();
  });
});

// ---- live run boxes (board-run spec §6, §8; State.dc.html Tweak `running`) ----

const T0 = '2026-12-04T09:00:00.000Z';
const AT = (min: number) => new Date(Date.parse(T0) + min * 60_000);
const live = { state: 'live' as const, noWord: false };
const launchRec = (extra: Partial<LaunchRec> = {}): LaunchRec => ({ launchId: 'L1', kind: 'measure', surface: 'dashboard', status: 'started', depth: 'quick', startedAt: T0, updatedAt: T0, dims: ['tests'], ...extra });
const loopRec = (extra: Partial<LoopRec> = {}): LoopRec => ({ loopId: 'P1', kind: 'improve', dimension: 'tests', maxRounds: 5, rounds: [], startedAt: T0, ...extra });
const pr = (n: number, extra: object = {}) => ({ number: n, url: `https://gh/pull/${n}`, ...extra });
const boxOf = (l: LaunchRec, p: LoopRec | null, liveness: Parameters<typeof toBox>[0]['liveness'] = live, summary?: number): Box =>
  toBox({ launch: l, loop: p, liveness, agentsPublicUrl: 'http://localhost:4173', summary });
const view = (dims: Record<string, Box>, o: { repo?: Box | null; live?: boolean; what?: string | null; busyDims?: Record<string, string> } = {}): RunView => ({
  live: o.live ?? true,
  repo: o.repo ?? null,
  dims,
  allowAutoMerge: null,
  busy: { repo: (o.what !== undefined ? o.what : (o.live ?? true) ? 'tests' : null) === null ? null : `${o.what ?? 'tests'} is running on this repo: one run per dimension`, dims: o.busyDims ?? {}, several: null } satisfies RunBusy
});
const improving = () =>
  boxOf(
    launchRec({ kind: 'improve', sessionId: 'S0' }),
    loopRec({ rounds: [{ n: 1, score: 84 }, { n: 2, score: 91 }], stopCommand: 'node loop.mjs abandon --loop /x', step: { round: 3, at: 'pr-audit', session: 'S2', prs: { fix: pr(212) } } })
  );
const reached = () =>
  boxOf(launchRec({ kind: 'improve' }), loopRec({ outcome: 'reached', reason: '1 fix round · 3 PRs merged', endedAt: AT(41).toISOString(), rounds: [{ n: 1, score: 88, prs: { audit: pr(1), fix: pr(2) } }, { n: 2, score: 100, prs: { audit: pr(3) } }] }), {
    state: 'ended'
  });
const opened = () => boxOf(launchRec({ outcome: 'opened', updatedAt: AT(5).toISOString() }), loopRec({ kind: 'measure', outcome: 'opened', endedAt: AT(5).toISOString(), step: { at: 'pr-audit', prs: { audit: pr(9) } }, rounds: [{ n: 1, prs: { audit: pr(9) } }] }), { state: 'ended' });
const box = (dim: string) => screen.getByRole('group', { name: new RegExp(`run of ${dim}$`) });

describe('StateView live boxes', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(AT(24));
  });
  afterEach(() => {
    jest.useRealTimers();
    // A test that hides the tab must not leave it hidden for the next one, failed or not; quietly, since the view is still mounted here.
    setVisibility('visible', false);
  });

  const tick = (ms = 0) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });
  /** Sets `document.visibilityState` and, unless `announce` is false, tells the page with a `visibilitychange` event. */
  const setVisibility = (state: DocumentVisibilityState, announce = true) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    if (announce) document.dispatchEvent(new Event('visibilitychange'));
  };
  async function show(v: RunView | (() => RunView | Promise<RunView>), o: { state?: Data; onRunMoved?: () => void } = {}) {
    const fetchMock = await renderState(o.state ?? workedExample(), { live: typeof v === 'function' ? v : () => v, onRunMoved: o.onRunMoved });
    await tick();
    return fetchMock;
  }
  const liveCalls = (f: jest.Mock) => f.mock.calls.filter(([u]) => u === `/api/rows/${ID}/live`).length;
  const runButton = (dim: string) => within(dimCard(dim)).getByRole('button', { name: 'Run' });

  it('greys only the cards a live run claims, with the gate sentence, and the summary with the repo sentence', async () => {
    const dims = { tests: 'tests is running on this repo: one run per dimension (tests)', docs: 'docs is running on this repo: one run per dimension (docs)' };
    await show(view({ tests: improving() }, { busyDims: dims }));
    for (const dim of ['tests', 'docs']) {
      expect(runButton(dim)).toBeDisabled();
      expect(runButton(dim)).toHaveAttribute('title', dims[dim as 'tests' | 'docs']);
    }
    expect(runButton('security')).toBeEnabled();
    expect(runButton('security')).not.toHaveAttribute('title');
    const sumRun = summary().getByRole('button', { name: 'Run' });
    expect(sumRun).toBeDisabled();
    expect(sumRun).toHaveAttribute('title', 'tests is running on this repo: one run per dimension');
  });

  it('keeps every card Run enabled when the view is live but the gate names no dimension; the summary is greyed', async () => {
    await show(view({}, { what: 'A run' }));
    for (const dim of ['architecture', 'tests', 'security']) expect(runButton(dim)).toBeEnabled();
    expect(summary().getByRole('button', { name: 'Run' })).toBeDisabled();
  });

  it('enables every Run, the summary too, when nothing is live', async () => {
    await show(view({}, { live: false }));
    for (const dim of ['architecture', 'tests', 'docs', 'security']) expect(runButton(dim)).toBeEnabled();
    expect(summary().getByRole('button', { name: 'Run' })).toBeEnabled();
  });

  it('draws an ended box on docs and keeps its Run enabled when nothing is live', async () => {
    await show(view({ docs: reached() }, { live: false }));
    expect(within(box('docs')).getByText(/reached/i)).toBeInTheDocument();
    expect(runButton('docs')).toBeEnabled();
  });

  it('keeps Run enabled when the only box is an opened PR, and draws the box', async () => {
    await show(view({ runtime: opened() }, { live: false }));
    expect(runButton('runtime')).toBeEnabled();
    expect(summary().getByRole('button', { name: 'Run' })).toBeEnabled();
    const b = within(box('runtime'));
    expect(b.getByText('PR open · merge it')).toBeInTheDocument();
    expect(b.getByRole('button', { name: /PR #9/ })).toBeInTheDocument();
  });

  it('draws no box and an enabled Run when the repo has no run', async () => {
    await show(view({}, { live: false }));
    expect(screen.queryByRole('group', { name: /run of/ })).not.toBeInTheDocument();
    expect(runButton('tests')).toBeEnabled();
  });

  it('draws an Improve box: head, trail, the current step marked, time, Session and PR on one line, both buttons', async () => {
    await show(view({ tests: improving() }));
    const b = within(box('tests'));
    expect(b.getByText('Improving · 3 of 5')).toBeInTheDocument();
    expect(b.getByText('24 min')).toBeInTheDocument();
    // The mock puts a live run's time at the right of the trail row, not in the head.
    expect(b.getByText('24 min').parentElement).toBe(b.getByText('B 84').closest('.rb-trail')?.parentElement);
    expect(['B 84', 'A 91', '…'].map((t) => b.getByText(t).textContent)).toEqual(['B 84', 'A 91', '…']);
    expect(b.getByText('audits PR')).toHaveAttribute('aria-current', 'step');
    expect(b.getByText('audit + fix')).not.toHaveAttribute('aria-current');
    const session = b.getByRole('button', { name: 'Session' });
    const prBtn = b.getByRole('button', { name: /PR #212/ });
    expect(session.parentElement).toBe(prBtn.parentElement);
    expect(b.queryByRole('link')).not.toBeInTheDocument();
    expect(b.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('a dashboard Session opens in the one claude-agents-dashboard tab, reused by every later click; PR opens the PR in a new window', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    await show(view({ tests: improving() }));
    fireEvent.click(within(box('tests')).getByRole('button', { name: 'Session' }));
    // Named and without noopener: a browser ignores the name of a noopener open, so every click would open a new tab again.
    expect(open).toHaveBeenCalledWith('http://localhost:4173/?session=S2', 'claude-agents-dashboard');
    fireEvent.click(within(box('tests')).getByRole('button', { name: /PR #212/ }));
    expect(open).toHaveBeenCalledWith('https://gh/pull/212', '_blank', 'noopener');
    open.mockRestore();
  });

  it('a desktop Session still opens in a new window: its link hands off to the app, it is not a dashboard page', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    const desk = boxOf(launchRec({ surface: 'desktop', sessionId: 'S7', dims: ['runtime'] }), null);
    await show(view({ runtime: desk }, { live: true }));
    fireEvent.click(within(box('runtime')).getByRole('button', { name: 'Session' }));
    expect(open).toHaveBeenCalledWith('claude://resume?session=S7', '_blank', 'noopener');
    open.mockRestore();
  });

  it('Session hover on a loop shows "To stop it, run:" and the stop command; a Desktop audit says where it opens', async () => {
    const desk = boxOf(launchRec({ surface: 'desktop', sessionId: 'S7', dims: ['runtime'] }), null);
    await show(view({ tests: improving(), runtime: desk }, { live: true }));
    expect(within(box('tests')).getByRole('button', { name: 'Session' })).toHaveAttribute('title', 'To stop it, run: node loop.mjs abandon --loop /x');
    expect(within(box('runtime')).getByRole('button', { name: 'Session' })).toHaveAttribute('title', expect.stringContaining('desktop app'));
  });

  it('marks a CI-fix step with its hover', async () => {
    const ci = boxOf(launchRec({ kind: 'improve' }), loopRec({ rounds: [{ n: 1, score: 84 }], step: { round: 2, at: 'ci-fix' } }));
    await show(view({ tests: ci }));
    expect(within(box('tests')).getByText('fix PR')).toHaveAttribute('title', 'fixing a red check');
  });

  it('draws an ended box: head, trail, reason, and "<k> PRs" opening a list of PR buttons', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    await show(view({ security: reached() }, { live: false }));
    const b = within(box('security'));
    expect(b.getByText('Reached 100')).toBeInTheDocument();
    expect(b.getByText('B 88')).toBeInTheDocument();
    expect(b.getByText('1 fix round · 3 PRs merged')).toBeInTheDocument();
    expect(b.queryByRole('button', { name: /^PR #/ })).not.toBeInTheDocument();
    fireEvent.click(b.getByRole('button', { name: '3 PRs' }));
    expect(['PR #1', 'PR #2', 'PR #3'].map((n) => b.getByRole('button', { name: new RegExp(`^${n}`) }).textContent)).toEqual(['PR #1', 'PR #2', 'PR #3']);
    fireEvent.click(b.getByRole('button', { name: /^PR #2/ }));
    expect(open).toHaveBeenCalledWith('https://gh/pull/2', '_blank', 'noopener');
    open.mockRestore();
  });

  it('draws an ended provisional box amber, with a "1 PR" list button as reached does', async () => {
    const provisional = boxOf(launchRec({ kind: 'improve' }), loopRec({ outcome: 'provisional', endedAt: AT(41).toISOString(), rounds: [{ n: 1, score: 100, prs: { audit: pr(1) } }] }), { state: 'ended' });
    await show(view({ security: provisional }, { live: false }));
    const b = within(box('security'));
    expect(b.getByText('Reached 100 · provisional')).toBeInTheDocument();
    expect(box('security')).toHaveClass('need');
    expect(b.getByRole('button', { name: '1 PR' })).toBeInTheDocument();
  });

  it('× dismisses an ended box: posts the id, the box goes', async () => {
    const fetchMock = await show(view({ security: reached() }, { live: false }));
    fireEvent.click(within(box('security')).getByRole('button', { name: 'Dismiss' }));
    await tick();
    expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/live/dismiss`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ loopId: 'P1' }) }));
    expect(screen.queryByRole('group', { name: /run of security/ })).not.toBeInTheDocument();
  });

  // A refused or failed launch never made a loop: the dismissal names the launch record instead.
  const launchOnly = () => boxOf(launchRec({ status: 'failed', reason: 'the dashboard answered 500' }), null, { state: 'ended' });

  it('× on a launch-only box posts its launchId, and the box goes', async () => {
    const fetchMock = await show(view({ tests: launchOnly() }, { live: false }));
    fireEvent.click(within(box('tests')).getByRole('button', { name: 'Dismiss' }));
    await tick();
    expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/live/dismiss`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ launchId: 'L1' }) }));
    expect(screen.queryByRole('group', { name: /run of tests$/ })).not.toBeInTheDocument();
  });

  /** The State page with the ended box of a failed launch on tests, whose dismissal `answers.dismiss` answers and whose run view `answers.live` does. */
  async function refusedDismissal(dismiss: () => Promise<unknown>) {
    const answers = { dismiss, live: view({ tests: launchOnly() }, { live: false }) };
    const fetchMock = await show(() => answers.live);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: { method?: string }) => (url === `/api/rows/${ID}/live/dismiss` ? (answers.dismiss() as ReturnType<typeof json>) : base(url, init)));
    return { fetchMock, answers };
  }
  const clickDismiss = async () => {
    fireEvent.click(within(box('tests')).getByRole('button', { name: 'Dismiss' }));
    await tick();
  };
  const done = () => Promise.resolve({ ok: true, status: 204, headers: { get: () => null }, text: () => Promise.resolve('') });

  it.each([
    [409, { message: 'tests is running on this repo: one run per dimension (tests)', code: 'run-live' }],
    [404, { message: 'no such run' }],
    [403, { message: 'The board is read-only over the tailnet. Make changes on the machine it runs on.' }]
  ])('a dismissal the server answers %i keeps the box, says why in it and reads the run view again', async (status, body) => {
    const { fetchMock } = await refusedDismissal(() => json(body, status));
    expect(liveCalls(fetchMock)).toBe(1);
    await clickDismiss();
    expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/live/dismiss`, expect.objectContaining({ method: 'POST' }));
    const reason = within(box('tests')).getByText('the dashboard answered 500');
    expect(reason.nextElementSibling).toBe(within(box('tests')).getByRole('alert'));
    expect(within(box('tests')).getByRole('alert').textContent).toBe(body.message);
    expect(liveCalls(fetchMock)).toBe(2);
  });

  it('a dismissal that never reached the API says so in the box', async () => {
    await refusedDismissal(() => Promise.reject(new TypeError('Failed to fetch')));
    await clickDismiss();
    expect(within(box('tests')).getByRole('alert').textContent).toBe('The board API is not reachable.');
  });

  it('the next click on × clears the message at once, and one that succeeds takes the box with it', async () => {
    const { answers } = await refusedDismissal(() => json({ message: 'The board is read-only over the tailnet.' }, 403));
    await clickDismiss();
    expect(within(box('tests')).getByRole('alert')).toBeInTheDocument();
    let release!: () => void;
    answers.dismiss = () => new Promise((resolve) => (release = () => resolve(done())));
    await clickDismiss();
    expect(within(box('tests')).queryByRole('alert')).not.toBeInTheDocument();
    release();
    await tick();
    expect(screen.queryByRole('group', { name: /run of tests$/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a run that is already gone leaves with the view read after its 404', async () => {
    const { answers } = await refusedDismissal(() => json({ message: 'no such run' }, 404));
    answers.live = view({}, { live: false });
    await clickDismiss();
    expect(screen.queryByRole('group', { name: /run of tests$/ })).not.toBeInTheDocument();
    expect(screen.queryByText('no such run')).not.toBeInTheDocument();
  });

  it('the message goes when the box is another run\'s', async () => {
    const { answers } = await refusedDismissal(() => json({ message: 'The board is read-only over the tailnet.' }, 403));
    await clickDismiss();
    expect(within(box('tests')).getByRole('alert')).toBeInTheDocument();
    answers.live = view({ tests: boxOf(launchRec({ launchId: 'L2', status: 'failed', reason: 'another failure' }), null, { state: 'ended' }) }, { live: false });
    setVisibility('visible');
    await tick();
    expect(within(box('tests')).getByText('another failure')).toBeInTheDocument();
    expect(within(box('tests')).queryByRole('alert')).not.toBeInTheDocument();
  });

  describe('onRunMoved', () => {
    /** An Improve loop on tests with these round scores, still running. */
    const looping = (...scores: number[]) =>
      boxOf(launchRec({ kind: 'improve' }), loopRec({ rounds: scores.map((score, i) => ({ n: i + 1, score })), step: { round: scores.length + 1, at: 'audit', session: 'S2' } }));

    async function moving(first: RunView) {
      const answers = { live: first };
      const onRunMoved = jest.fn();
      await show(() => answers.live, { onRunMoved });
      expect(onRunMoved).not.toHaveBeenCalled();
      const poll = async (next: RunView) => {
        answers.live = next;
        await tick(5000);
        // An ended run is not polled: the tab coming back reads its view once more.
        setVisibility('visible');
        await tick();
        return onRunMoved.mock.calls.length;
      };
      return poll;
    }

    it('is called once when the run ends, and never for the first view or a poll that changes nothing', async () => {
      const poll = await moving(view({ tests: improving() }));
      expect(await poll(view({ tests: improving() }))).toBe(0);
      expect(await poll(view({ tests: reached() }, { live: false }))).toBe(1);
      expect(await poll(view({ tests: reached() }, { live: false }))).toBe(1);
    });

    it('is called once when a round adds a score', async () => {
      const poll = await moving(view({ tests: looping(84) }));
      expect(await poll(view({ tests: looping(84, 91) }))).toBe(1);
      expect(await poll(view({ tests: looping(84, 91) }))).toBe(1);
    });

    it('is called once when a box appears, on a card or on the summary', async () => {
      const poll = await moving(view({}));
      expect(await poll(view({ tests: improving() }))).toBe(1);
      expect(await poll(view({ tests: improving() }, { repo: opened() }))).toBe(2);
    });

    it('is not called because the page moved to another repo', async () => {
      const onRunMoved = jest.fn();
      const other = { ...okRow('other'), id: 'oth' };
      const fetchMock = await show(view({ tests: improving() }), { onRunMoved });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
        if (url === '/api/rows/oth/state') return json({ rowState: 'ok', state: workedExample() });
        if (url === '/api/rows/oth/live') return json(view({ docs: reached() }, { live: false }));
        return base(url, init);
      });
      cleanup();
      const page = (rowId: string) => <StateView rows={[okRow(), other]} meta={meta} rowId={rowId} staleDays={14} firmReadPct={80} today={TODAY} onRunMoved={onRunMoved} />;
      const { rerender } = render(page(ID));
      await tick();
      expect(box('tests')).toBeInTheDocument();
      rerender(page('oth'));
      await tick();
      expect(box('docs')).toBeInTheDocument();
      expect(onRunMoved).not.toHaveBeenCalled();
    });
  });

  it('a box with no word keeps the run live and still carries ×', async () => {
    const quiet = boxOf(launchRec(), null, { state: 'live', noWord: true, quietMin: 7 });
    await show(view({ runtime: quiet }, { busyDims: { runtime: 'tests is running on this repo: one run per dimension (runtime)' } }));
    const b = within(box('runtime'));
    expect(b.getByText('no word from the run for 7 min')).toBeInTheDocument();
    expect(b.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    expect(runButton('runtime')).toBeDisabled();
  });

  it('draws the summary box under the facts for a whole-repo Measure, and no box on the cards', async () => {
    const whole = boxOf(launchRec({ dims: null, depth: 'deep' }), loopRec({ kind: 'measure', step: { at: 'pr-audit', prs: { audit: pr(214) } } }), live, 7);
    await show(view({}, { repo: whole }));
    const s = within(screen.getByRole('region', { name: 'State summary' }));
    expect(s.getByText('Auditing the whole repo · deep')).toBeInTheDocument();
    expect(s.getByText('7 dimensions · one PR')).toBeInTheDocument();
    expect(s.getByRole('button', { name: /PR #214/ })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: /run of tests$/ })).toBeNull();
  });

  it('× on the whole-repo Measure box posts its id and the summary box goes at once', async () => {
    const ended = boxOf(launchRec({ dims: null, depth: 'deep', outcome: 'opened' }), loopRec({ kind: 'measure', outcome: 'opened', endedAt: AT(5).toISOString(), step: { at: 'pr-audit', prs: { audit: pr(9) } } }), { state: 'ended' });
    const fetchMock = await show(view({}, { repo: ended, live: false }));
    const s = within(screen.getByRole('region', { name: 'State summary' }));
    fireEvent.click(s.getByRole('button', { name: 'Dismiss' }));
    await tick();
    expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/live/dismiss`, expect.objectContaining({ method: 'POST', body: JSON.stringify({ loopId: 'P1' }) }));
    expect(within(screen.getByRole('region', { name: 'State summary' })).queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });

  it('a failed read keeps what was shown: the box stays and polling goes on', async () => {
    let down = false;
    const f = await show(() => {
      if (down) throw new TypeError('Failed to fetch');
      return view({ tests: improving() });
    });
    expect(box('tests')).toBeInTheDocument();
    down = true;
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    expect(box('tests')).toBeInTheDocument();
    down = false;
    await tick(5000);
    expect(liveCalls(f)).toBe(3);
    expect(box('tests')).toBeInTheDocument();
  });

  it('refetches the run view every 5 s while live', async () => {
    const f = await show(view({ tests: improving() }));
    expect(liveCalls(f)).toBe(1);
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    await tick(5000);
    expect(liveCalls(f)).toBe(3);
  });

  it('sets no timer when nothing is live', async () => {
    const f = await show(view({}, { live: false }));
    await tick(30_000);
    expect(liveCalls(f)).toBe(1);
  });

  it('stops polling once the run is over', async () => {
    let now = view({ tests: improving() });
    const f = await show(() => now);
    now = view({ tests: reached() }, { live: false });
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    await tick(20_000);
    expect(liveCalls(f)).toBe(2);
    expect(within(box('tests')).getByText('Reached 100')).toBeInTheDocument();
  });

  it('refetches when the tab becomes visible', async () => {
    const f = await show(view({}, { live: false }));
    setVisibility('hidden');
    await tick();
    expect(liveCalls(f)).toBe(1);
    setVisibility('visible');
    await tick();
    expect(liveCalls(f)).toBe(2);
  });

  /** A `/live` answer that arrives `ms` after it was asked for: fake timers advance it. */
  const later = (ms: number, v: RunView) => new Promise<RunView>((r) => setTimeout(() => r(v), ms));
  const visible = () => setVisibility('visible');

  it('slow reads land: a poll tick never aborts the read in flight', async () => {
    let first = true;
    const f = await show(() => {
      if (first) {
        first = false;
        return view({ tests: improving() });
      }
      return later(6000, view({ tests: reached() }, { live: false }));
    });
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    await tick(1000);
    expect(within(box('tests')).getByText('Reached 100')).toBeInTheDocument();
    await tick(20_000);
    expect(liveCalls(f)).toBe(2);
  });

  it('a failed read while idle is retried until one lands', async () => {
    let first = true;
    const f = await show(() => {
      if (first) {
        first = false;
        throw new TypeError('Failed to fetch');
      }
      return view({ tests: improving() });
    });
    expect(liveCalls(f)).toBe(1);
    expect(screen.queryByRole('group', { name: /run of tests$/ })).not.toBeInTheDocument();
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    expect(box('tests')).toBeInTheDocument();
    await tick(5000);
    expect(liveCalls(f)).toBe(3);
  });

  it('a failed read while idle stops retrying once a non-live read lands', async () => {
    let first = true;
    const f = await show(() => {
      if (first) {
        first = false;
        throw new TypeError('Failed to fetch');
      }
      return view({}, { live: false });
    });
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    await tick(30_000);
    expect(liveCalls(f)).toBe(2);
  });

  it('a superseded read is not a failure', async () => {
    let first = true;
    const f = await show(() => {
      if (first) {
        first = false;
        return view({}, { live: false });
      }
      return later(6000, view({}, { live: false }));
    });
    visible();
    visible();
    await tick(6000);
    expect(liveCalls(f)).toBe(3);
    await tick(30_000);
    expect(liveCalls(f)).toBe(3);
  });

  it('a hidden tab does not poll, and reads at once when it is shown again', async () => {
    const f = await show(view({ tests: improving() }));
    expect(liveCalls(f)).toBe(1);
    setVisibility('hidden');
    await tick(30_000);
    expect(liveCalls(f)).toBe(1);
    setVisibility('visible');
    await tick();
    expect(liveCalls(f)).toBe(2);
    await tick(5000);
    expect(liveCalls(f)).toBe(3);
  });

  it('a failed read is not retried while the tab is hidden', async () => {
    let down = true;
    const f = await show(() => {
      if (down) throw new TypeError('Failed to fetch');
      return view({ tests: improving() });
    });
    expect(liveCalls(f)).toBe(1);
    setVisibility('hidden');
    await tick(30_000);
    expect(liveCalls(f)).toBe(1);
    down = false;
    setVisibility('visible');
    await tick();
    expect(liveCalls(f)).toBe(2);
    expect(box('tests')).toBeInTheDocument();
  });

  it('a read in flight when the tab is hidden still lands', async () => {
    let first = true;
    const f = await show(() => {
      if (first) {
        first = false;
        return view({ tests: improving() });
      }
      return later(6000, view({ tests: reached() }, { live: false }));
    });
    await tick(5000);
    expect(liveCalls(f)).toBe(2);
    setVisibility('hidden');
    await tick(6000);
    expect(within(box('tests')).getByText('Reached 100')).toBeInTheDocument();
    expect(liveCalls(f)).toBe(2);
  });

  it('a tab opened hidden still reads once', async () => {
    setVisibility('hidden');
    const f = await show(view({ tests: improving() }));
    expect(liveCalls(f)).toBe(1);
    expect(box('tests')).toBeInTheDocument();
  });

  it('opens the Run modal from the card with that dimension', async () => {
    await show(view({}, { live: false }));
    fireEvent.click(runButton('tests'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('StateView missing sync plan', () => {
  const TESTS_LINE = 'coverage not measured · no tests-sync plan';
  const DOCS_LINE = 'docs not tracked · no docs-sync plan';
  const anyLine = () => screen.queryAllByText(/no (tests|docs)-sync plan/);
  const withPlans = (plans: Data['plans']): Data => ({ ...workedExample(), plans });
  const follows = (first: HTMLElement, second: HTMLElement) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

  it.each([
    ['tests', { tests: false, docs: true }, TESTS_LINE, 'Set up once: run /tests-sync in this repo'],
    ['docs', { tests: true, docs: false }, DOCS_LINE, 'Set up once: run /docs-sync in this repo']
  ])('only the %s plan missing: its card alone says so, with the setup command on hover', async (dim, plans, text, hover) => {
    await renderState(withPlans(plans));
    expect(within(dimCard(dim)).getByText(text)).toHaveAttribute('title', hover);
    expect(anyLine()).toHaveLength(1);
  });

  it('says nothing when it could not tell whether the plans are there', async () => {
    await renderState(withPlans({ tests: null, docs: null }));
    expect(anyLine()).toHaveLength(0);
  });

  const showTab = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')));

  it('goes away once the plan is there when the tab comes back', async () => {
    const data = withPlans({ tests: false, docs: true });
    await renderState(data);
    expect(within(dimCard('tests')).getByText(TESTS_LINE)).toBeInTheDocument();
    data.plans = { tests: true, docs: true };
    await showTab();
    await waitFor(() => expect(anyLine()).toHaveLength(0));
  });

  it('coming back leaves the open Run dialog and what was picked in it', async () => {
    const data = withPlans({ tests: false, docs: true });
    await renderState(data);
    fireEvent.click(within(dimCard('tests')).getByRole('button', { name: /^Run/ }));
    const dialog = await screen.findByRole('dialog');
    const quick = within(dialog).getByRole('button', { name: /^Quick/ });
    fireEvent.click(quick);
    expect(quick).toHaveClass('on');
    data.plans = { tests: true, docs: true };
    await showTab();
    await waitFor(() => expect(anyLine()).toHaveLength(0));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(quick).toBeInTheDocument();
    expect(quick).toHaveClass('on');
  });

  it('sits under the provisional line', async () => {
    const data = withPlans({ tests: false, docs: true });
    data.dims.tests = card('B', 84, '2026-12-01', { readShare: 0.35, inScope: 120 });
    await renderState(data);
    const c = within(dimCard('tests'));
    expect(follows(c.getByText('provisional'), c.getByText(TESTS_LINE))).toBe(true);
  });

  it('is on a card not measured yet, between "not measured yet" and Run', async () => {
    const data = withPlans({ tests: false, docs: true });
    data.dims.tests = null;
    await renderState(data);
    const c = within(dimCard('tests'));
    const line = c.getByText(TESTS_LINE);
    expect(follows(c.getByText('not measured yet'), line)).toBe(true);
    expect(follows(line, c.getByRole('button', { name: 'Copy the command' }))).toBe(true);
  });

  it('is not on a card that does not apply', async () => {
    const data = withPlans({ tests: false, docs: true });
    data.dims.tests = { status: 'not-applicable', reason: 'no tests in scope' };
    await renderState(data);
    expect(within(dimCard('tests')).getByText('no tests in scope')).toBeInTheDocument();
    expect(anyLine()).toHaveLength(0);
  });
});

describe('StateView read share', () => {
  const withShare = (share: number | null, inScope: number | null = 120): Data => {
    const data = uncapped();
    data.dims.architecture = card('B', 84, '2026-12-01', { readShare: share, inScope });
    return data;
  };
  const bar = (c: HTMLElement) => c.querySelector('.rsb') as HTMLElement;
  const fill = (c: HTMLElement) => bar(c).querySelector('.rsb-fill') as HTMLElement;
  const rest = (c: HTMLElement) => bar(c).querySelector('.rsb-unread') as HTMLElement;
  const tick = (c: HTMLElement) => bar(c).querySelector('.rsb-tick') as HTMLElement | null;

  it('share 0.35: score-row text, 35 / 65 bar, tick at 80, provisional line', async () => {
    await renderState(withShare(0.35));
    const c = dimCard('architecture');
    expect(within(c).getByText('on 35% of files')).toBeInTheDocument();
    expect(fill(c).style.width).toBe('35%');
    expect(rest(c).style.width).toBe('65%');
    expect(tick(c)!.style.left).toBe('80%');
    expect(within(c).getByText('provisional')).toBeInTheDocument();
    expect(within(c).getByText('· firm at 80% read')).toBeInTheDocument();
    expect(within(c).queryByText('Ledger')).toBeNull();
  });

  it('share 0.86 is firm: no provisional line', async () => {
    await renderState(withShare(0.86));
    const c = dimCard('architecture');
    expect(within(c).getByText('on 86% of files')).toBeInTheDocument();
    expect(within(c).queryByText('provisional')).toBeNull();
  });

  it('share 0.797 shows 79% and is provisional', async () => {
    await renderState(withShare(0.797));
    const c = dimCard('architecture');
    expect(within(c).getByText('on 79% of files')).toBeInTheDocument();
    expect(within(c).getByText('provisional')).toBeInTheDocument();
  });

  it('a null share: no coverage ledger, an empty track without a tick, still provisional', async () => {
    await renderState(withShare(null));
    const c = dimCard('architecture');
    expect(within(c).getByText('no coverage ledger')).toBeInTheDocument();
    expect(tick(c)).toBeNull();
    expect(fill(c).style.width).toBe('0%');
    expect(within(c).getByText('provisional')).toBeInTheDocument();
  });

  it('the hover names the share, the files and, when provisional, the threshold', async () => {
    await renderState(withShare(0.35));
    expect(bar(dimCard('architecture'))).toHaveAttribute('title', '35% of 120 files read; the score counts findings in read files only — provisional until 80% are read');
    cleanup();
    await renderState(withShare(0.9));
    expect(bar(dimCard('architecture'))).toHaveAttribute('title', '90% of 120 files read; the score counts findings in read files only');
  });

  it('legend carries the read-share item', async () => {
    await renderState(uncapped());
    expect(screen.getByText('files read · tick: score firm at 80%')).toBeInTheDocument();
  });

  it('overall: one provisional dimension adds the pill, the suffix and the singular hover', async () => {
    await renderState(withShare(0.35));
    const sum = summary();
    const pill = sum.getByText('provisional');
    expect(pill).toHaveClass('pill', 'a');
    expect(pill).toHaveAttribute('title', '1 of 7 dimensions is under 80% read: its score, and so this one, counts findings in read files only');
    expect(sum.getByText(/ · 1 under 80% read$/)).toBeInTheDocument();
  });

  it('overall: two provisional dimensions use the plural hover', async () => {
    const data = withShare(0.35);
    data.dims.docs = card('B', 84, '2026-12-01', { readShare: 0.1 });
    await renderState(data);
    expect(summary().getByText('provisional')).toHaveAttribute('title', '2 of 7 dimensions are under 80% read: their scores, and so this one, count findings in read files only');
  });

  it('overall: nothing provisional, no pill and no suffix', async () => {
    await renderState(uncapped());
    expect(summary().queryByText('provisional')).toBeNull();
    expect(summary().queryByText(/under 80% read/)).toBeNull();
  });

  it('overall: K and M count measured dimensions only; a null share counts', async () => {
    const data = only(
      {
        architecture: card('B', 84, '2026-12-01', { readShare: 0.35 }),
        'fe-be': card('B', 84, '2026-12-01', { readShare: null }),
        runtime: card('B', 84, '2026-12-01'),
        tests: card('B', 84, '2026-12-01'),
        docs: card('B', 84, '2026-12-01'),
        db: na('no datastore in scope')
      },
      { grade: 'B', score: 84, heldBy: null, mean: 84 }
    );
    await renderState(data);
    expect(summary().getByText('provisional')).toHaveAttribute('title', expect.stringMatching(/^2 of 5 dimensions are under 80% read: /));
    expect(summary().getByText(/ · 2 under 80% read$/)).toBeInTheDocument();
  });

  it('a non-80 threshold flows to the tick, the line, the hover, the legend and the overall', async () => {
    const mk = (share: number) => withShare(share);
    const fetchMock = mockApi({ rowState: 'ok', state: mk(0.65) });
    render(<StateView rows={[okRow()]} meta={meta} rowId={ID} staleDays={14} firmReadPct={70} today={TODAY} onRunMoved={noop} />);
    await screen.findByRole('region', { name: 'State summary' });
    expect(fetchMock).toHaveBeenCalled();
    const c = dimCard('architecture');
    expect(tick(c)!.style.left).toBe('70%');
    expect(within(c).getByText('· firm at 70% read')).toBeInTheDocument();
    expect(bar(c)).toHaveAttribute('title', expect.stringMatching(/ — provisional until 70% are read$/));
    expect(screen.getByText('files read · tick: score firm at 70%')).toBeInTheDocument();
    expect(document.querySelector<HTMLElement>('.rsb-mini .rsb-tick')!.style.left).toBe('70%');
    expect(summary().getByText(/ · 1 under 70% read$/)).toBeInTheDocument();
    cleanup();
    mockApi({ rowState: 'ok', state: mk(0.75) });
    render(<StateView rows={[okRow()]} meta={meta} rowId={ID} staleDays={14} firmReadPct={70} today={TODAY} onRunMoved={noop} />);
    await screen.findByRole('region', { name: 'State summary' });
    expect(within(dimCard('architecture')).queryByText('provisional')).toBeNull();
  });
});

describe('StateView weighed Minors', () => {
  it('says what the Minors weigh, only when the entry says and Minors are open', async () => {
    const data = workedExample();
    data.dims.tests = card('B', 84, '2026-11-29', { open: { C: 0, I: 0, M: 1 }, minorsWeighed: 212 });
    data.dims.security = card('A', 100, '2026-12-01', { open: { C: 0, I: 0, M: 0 }, minorsWeighed: 7 });
    await renderState(data);
    expect(within(dimCard('tests')).getByText('weighs 212')).toHaveClass('muted');
    expect(within(dimCard('security')).queryByText(/weighs/)).toBeNull();
    expect(within(dimCard('docs')).queryByText(/weighs/)).toBeNull();
  });
});
