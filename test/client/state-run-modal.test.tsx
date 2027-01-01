/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RunModal } from '../../client/src/views/State/RunModal';
import { StateView } from '../../client/src/views/State/StateView';
import { composeCommand } from '../../shared/launch';
import { BANDS } from '../bands';
import type { AgentsHealth, Box, LaunchBody, Meta, RowSummary, RunView, StateCard, StateView as StateViewData } from '../../shared/types';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const ID = 'cad';
type Data = NonNullable<StateViewData['state']>;
type Dims = Data['dims'];

const card = (grade: string, score: number, over: Partial<StateCard> = {}): StateCard => ({
  status: 'measured', grade, score, runDay: '2026-12-01', depth: 'audit', changedSince: 2, runId: '20261201T100000Z', tier: 'deep', inScope: 64, readShare: 1,
  open: { C: 0, I: 0, M: 0 }, buckets: { dependents: 1, sample: 2, backfill: 0 }, ...over
});
const na = (reason: string) => ({ status: 'not-applicable' as const, reason });

function stateWith(over: Dims = {}): Data {
  const dims: Dims = {
    architecture: card('B', 80, { changedSince: 34, inScope: 212, buckets: { dependents: 10, sample: 20, backfill: 40 } }),
    'fe-be': card('C', 71),
    db: na('no datastore in scope'),
    runtime: card('A', 97),
    tests: card('B', 84, { changedSince: 12, inScope: 96, buckets: { dependents: 5, sample: 6, backfill: 0 } }),
    docs: card('A', 92),
    bugs: card('B', 83),
    security: card('A', 100),
    ...over
  };
  return {
    overall: { grade: 'B', score: 86, heldBy: 'fe-be', mean: 87 },
    basis: { size: 1, first: '2026-12-01', last: '2026-12-01' },
    newest: { runDay: '2026-12-01', modeLabel: 'deep · incremental', dims: null },
    open: { C: 0, I: 0, M: 0 },
    dims,
    measurements: [],
    plans: { tests: true, docs: true }
  };
}

const box = (over: Partial<Box> = {}): Box => ({
  state: 'improving', head: 'Improving', sub: null, steps: null, stepAt: null, trail: [], elapsedFrom: null, reason: null, session: null, prs: [],
  elapsedTo: null, tone: null, stepTip: null, dismissable: false, ...over
} as Box);

/** `post: 'down'` rejects the launch's fetch (an ApiDownError); `liveAfter` is what `GET …/live` answers after the first read — `'down'` rejects it;
 *  `liveFirst: 'down'` rejects the read on open. */
type Api = { live?: Partial<RunView>; liveFirst?: 'down'; liveAfter?: Partial<RunView> | 'down'; health?: Partial<AgentsHealth>; post?: Reply | Promise<Reply> | 'down' };
type Reply = { status: number; body: unknown };
const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

function mockApi(api: Api = {}) {
  const live: RunView = { live: false, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: null, dims: {}, several: null }, ...api.live };
  const health: AgentsHealth = { reachable: true, spawnAvailable: true, desktopAvailable: true, ...api.health };
  let liveReads = 0;
  const fetchMock = jest.fn((url: string, init?: { method?: string }) => {
    if (url === `/api/rows/${ID}/live`) {
      liveReads += 1;
      if (liveReads === 1 && api.liveFirst === 'down') return Promise.reject(new TypeError('Failed to fetch'));
      if (liveReads === 1 || api.liveAfter === undefined) return json(live);
      if (api.liveAfter === 'down') return Promise.reject(new TypeError('Failed to fetch'));
      return json({ live: false, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: null, dims: {}, several: null }, ...api.liveAfter });
    }
    if (url === '/api/agents/health') return json(health);
    if (url === `/api/rows/${ID}/launches` && init?.method === 'POST') {
      if (api.post === 'down') return Promise.reject(new TypeError('Failed to fetch'));
      if (api.post instanceof Promise) return api.post.then((r) => json(r.body, r.status));
      return json(api.post?.body ?? { launchId: 'L1' }, api.post?.status ?? 200);
    }
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}
const posted = (fetchMock: jest.Mock): LaunchBody => JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')![1].body);

async function open(o: { from?: string | null; dims?: string[]; state?: Data; api?: Api; onClose?: () => void; onLaunched?: () => void; firmReadPct?: number } = {}) {
  const fetchMock = mockApi(o.api);
  const onClose = o.onClose ?? jest.fn();
  render(
    <RunModal rowId={ID} repoName="claude-agents-dashboard" firmReadPct={o.firmReadPct ?? 80} state={o.state ?? stateWith()} dims={o.dims ?? DIMS} scriptDims={['dependencies']} bands={BANDS} from={{ dim: o.from === undefined ? null : o.from }} onLaunched={o.onLaunched} onClose={onClose} today="2026-12-03" />
  );
  // The live run and the dashboard's health are read on open; wait for both so a note is never one tick late.
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agents/health', expect.anything()));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/api/rows/${ID}/live`, expect.anything()));
  await settle();
  return { fetchMock, onClose };
}

/** Lets the answers already in flight land inside act. */
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const dlg = () => within(screen.getByRole('dialog'));
const chip = (name: string | RegExp) => dlg().getByRole('button', { name });
const runBtn = () => dlg().getByRole('button', { name: /^(Run audit|Start loop|Open in Desktop)$/ });
const tab = (name: string) => dlg().getByRole('tab', { name });
const tileValue = (label: string) => (within(screen.getByRole('dialog')).getByText(label).parentElement!.querySelector('[data-v]') as HTMLElement).textContent;
/** The whole figure a tile draws, its suffix ("of 96") included. */
const tileFigure = (label: string) => dlg().getByText(label).parentElement!.querySelector('b')!.textContent;
const commandText = () => (screen.getByTitle('Copy the command, to type it yourself') as HTMLElement).textContent;
const pressed = (name: string | RegExp) => chip(name).getAttribute('aria-pressed') === 'true';

afterEach(cleanup);

describe('RunModal: focus trap', () => {
  const focusables = () => Array.from(screen.getByRole('dialog').querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'));

  it('wraps Tab from the last control to the first and Shift+Tab from the first to the last', async () => {
    await open();
    const items = focusables();
    const first = items[0] as HTMLElement;
    const end = items[items.length - 1] as HTMLElement;
    end.focus();
    expect(fireEvent.keyDown(end, { key: 'Tab' })).toBe(false);
    expect(first).toHaveFocus();
    expect(fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(end).toHaveFocus();
  });

  it('lets Tab move on between controls inside the panel', async () => {
    await open();
    const items = focusables();
    items[1]?.focus();
    expect(fireEvent.keyDown(items[1] as Element, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(items[1] as Element, { key: 'Tab', shiftKey: true })).toBe(true);
  });

  it('pulls focus back in when it is outside the panel, and Shift+Tab from the panel itself goes to the last control', async () => {
    await open();
    const items = focusables();
    const outside = document.body.appendChild(document.createElement('button'));
    outside.focus();
    expect(fireEvent.keyDown(outside, { key: 'Tab' })).toBe(false);
    expect(items[0]).toHaveFocus();
    outside.focus();
    expect(fireEvent.keyDown(outside, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(items[items.length - 1]).toHaveFocus();
    (screen.getByRole('dialog') as HTMLElement).focus();
    expect(fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(items[items.length - 1]).toHaveFocus();
    outside.remove();
  });

  it('"Run audit" disabling itself while it has focus pulls focus back to the dialog, where Escape closes once the launch answered', async () => {
    const { onClose } = await open({ from: 'tests', api: { post: { status: 500, body: { message: 'boom' } } } });
    const run = runBtn();
    run.focus();
    fireEvent.click(run);
    // The same tick, before the POST answers.
    expect(run).toBeDisabled();
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await dlg().findByRole('alert');
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('RunModal: where it opens', () => {
  it('from a card: Measure with that dimension selected', async () => {
    await open({ from: 'tests' });
    expect(tab('Measure')).toHaveAttribute('aria-selected', 'true');
    expect(pressed('tests')).toBe(true);
    expect(pressed('All')).toBe(false);
    expect(pressed('fe-be')).toBe(false);
  });

  it('the header says when the dimension was measured and how long ago, as the mock draws it', async () => {
    await open({ from: 'tests' });
    expect(screen.getByText(/84 now · measured 1 Dec, 2 days ago/)).toBeInTheDocument();
  });

  // #246: the header names the selection, not the measured part of it; a never-measured pick gets the empty chip and its own sub line.
  const header = () => {
    const panel = screen.getByRole('dialog');
    return { title: panel.querySelector('.rm-title')!.textContent, chip: panel.querySelector('.rm-g')!.textContent, sub: panel.querySelector('.rm-ht .xs')!.textContent };
  };

  it('a measured and a never-measured pick: the header counts two dimensions and shows the overall line', async () => {
    await open({ from: null, state: stateWith({ bugs: null }) });
    fireEvent.click(chip('tests'));
    fireEvent.click(chip('bugs'));
    expect(header().title).toBe('Run · 2 dimensions');
    expect(header().sub).toBe('overall 86 · claude-agents-dashboard');
    expect(screen.queryByText(/84 now/)).not.toBeInTheDocument();
  });

  it('only a never-measured pick: the header names it, with the empty chip and "never measured"', async () => {
    await open({ from: null, state: stateWith({ bugs: null }) });
    fireEvent.click(chip('bugs'));
    expect(header().title).toBe('Run · bugs');
    expect(header().chip).toBe('–');
    expect(header().sub).toBe('never measured · claude-agents-dashboard');
    expect(screen.queryByText(/1 dimensions/)).not.toBeInTheDocument();
  });

  it('only a measured pick: the header names it with its measured line', async () => {
    await open({ from: null, state: stateWith({ bugs: null }) });
    fireEvent.click(chip('tests'));
    expect(header().title).toBe('Run · tests');
    expect(header().sub).toBe('84 now · measured 1 Dec, 2 days ago');
  });

  it('the header ends with "caps overall at N" only on the dimension that holds the overall, on both tabs', async () => {
    await open({ from: 'fe-be' });
    expect(header().sub).toBe('71 now · measured 1 Dec, 2 days ago · caps overall at 86');
    fireEvent.click(tab('Improve'));
    expect(header().sub).toBe('71 now · measured 1 Dec, 2 days ago · caps overall at 86');
    fireEvent.click(chip(/^tests/));
    expect(header().sub).toBe('84 now · measured 1 Dec, 2 days ago');
  });

  it('from the summary: Measure with All; its Improve tab starts on the weakest scored dimension', async () => {
    await open({ from: null });
    expect(pressed('All')).toBe(true);
    fireEvent.click(tab('Improve'));
    expect(pressed(/^fe-be/)).toBe(true);
    expect(tileValue('now')).toBe('71');
  });

  it('a card at 100 opens Improve on the weakest instead', async () => {
    await open({ from: 'security' });
    fireEvent.click(tab('Improve'));
    expect(pressed(/^fe-be/)).toBe(true);
  });

  it('a card Improve starts on that dimension when it can improve', async () => {
    await open({ from: 'tests' });
    fireEvent.click(tab('Improve'));
    expect(pressed(/^tests/)).toBe(true);
  });
});

describe('RunModal: opened from the State page', () => {
  const meta: Meta = { projectsRoot: '/p', registryCount: 1, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
  const row: RowSummary = { id: ID, name: 'claude-agents-dashboard', path: '/p/x', scope: '', state: 'ok', latest: null, repoState: null, runCount: 1, mdOnly: 0, unreadable: [] };

  async function stateView() {
    const base = mockApi();
    const fetchMock = jest.fn((url: string, init?: { method?: string }) => (url === `/api/rows/${ID}/state` ? json({ rowState: 'ok', state: stateWith() }) : base(url, init)));
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
    render(<StateView rows={[row]} meta={meta} rowId={ID} staleDays={14} firmReadPct={80} today="2026-12-03" onRunMoved={() => undefined} />);
    await screen.findByRole('region', { name: 'State summary' });
  }

  it('the tests card Run opens Measure with tests selected', async () => {
    await stateView();
    const testsCard = screen.getByRole('heading', { name: 'tests', level: 3 }).closest('.sv-card') as HTMLElement;
    fireEvent.click(within(testsCard).getByRole('button', { name: 'Run' }));
    expect(pressed('tests')).toBe(true);
    expect(pressed('All')).toBe(false);
    await settle();
  });

  it('the summary Run opens Measure with All, and Close closes it', async () => {
    await stateView();
    fireEvent.click(within(screen.getByRole('region', { name: 'State summary' })).getByRole('button', { name: 'Run' }));
    expect(pressed('All')).toBe(true);
    await settle();
    fireEvent.click(dlg().getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closing gives focus back to the Run button that opened it: a card Run with Close, the summary Run with Escape', async () => {
    await stateView();
    const testsCard = screen.getByRole('heading', { name: 'tests', level: 3 }).closest('.sv-card') as HTMLElement;
    const cardRun = within(testsCard).getByRole('button', { name: 'Run' });
    cardRun.focus();
    fireEvent.click(cardRun);
    await settle();
    expect(cardRun).not.toHaveFocus();
    fireEvent.click(dlg().getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(cardRun).toHaveFocus();

    const summaryRun = within(screen.getByRole('region', { name: 'State summary' })).getByRole('button', { name: 'Run' });
    summaryRun.focus();
    fireEvent.click(summaryRun);
    await settle();
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(summaryRun).toHaveFocus();
  });

  it('a successful launch reads the run view again, so the card can show the new run', async () => {
    await stateView();
    const liveReads = () => (global.fetch as jest.Mock).mock.calls.filter(([u]) => u === `/api/rows/${ID}/live`).length;
    const testsCard = screen.getByRole('heading', { name: 'tests', level: 3 }).closest('.sv-card') as HTMLElement;
    fireEvent.click(within(testsCard).getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(dlg().getByRole('button', { name: /^Run audit$/ })).toBeEnabled());
    await settle();
    const before = liveReads();
    fireEvent.click(runBtn());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await settle();
    // One read for the modal's own open is already counted; the page's reload after the 200 is the extra one.
    expect(liveReads()).toBeGreaterThan(before);
  });
});

describe('RunModal: Improve', () => {
  const improve = async (o: Parameters<typeof open>[0] = {}) => {
    const r = await open({ from: 'tests', ...o });
    fireEvent.click(tab('Improve'));
    return r;
  };

  it('a dimension at 100 is disabled with "Already at 100"; an unscored one with "measure it first"; not applicable with its reason', async () => {
    await improve({ state: stateWith({ bugs: null }) });
    expect(chip(/^security/)).toBeDisabled();
    expect(chip(/^security/)).toHaveAttribute('title', 'Already at 100');
    expect(chip(/^bugs/)).toBeDisabled();
    expect(chip(/^bugs/)).toHaveAttribute('title', expect.stringContaining('measure it first'));
    expect(chip(/^db/)).toBeDisabled();
    expect(chip(/^db/)).toHaveAttribute('title', 'no datastore in scope');
  });

  it('no scored dimension below 100: says so and Run is disabled', async () => {
    const all100 = Object.fromEntries(DIMS.filter((d) => d !== 'db').map((d) => [d, card('A', 100)]));
    await improve({ state: stateWith(all100) });
    expect(dlg().getByText('Nothing to improve: no scored dimension is below 100')).toBeInTheDocument();
    expect(runBtn()).toBeDisabled();
  });

  it('target letters at or below the current band floor are disabled; the others set the score', async () => {
    await improve({ from: 'fe-be' });
    // fe-be is 71: A 90 and B 75 are above it, C 60 and D 45 are not.
    expect(chip(/^A ?90$/)).toBeEnabled();
    expect(chip(/^B ?75$/)).toBeEnabled();
    expect(chip(/^C ?60$/)).toBeDisabled();
    expect(chip(/^D ?45$/)).toBeDisabled();
    fireEvent.click(chip(/^B ?75$/));
    expect(dlg().getByLabelText('Target')).toHaveValue(75);
    expect(commandText()).toBe('/improve fe-be to 75 max 3 read 80');
  });

  it('the now and target tiles draw the score with its band letter, and the target tile follows the pick', async () => {
    await improve({ from: 'fe-be' });
    expect(tileFigure('now')).toBe('71 C');
    expect(tileFigure('target')).toBe('100 A');
    fireEvent.click(chip(/^B ?75$/));
    expect(tileFigure('target')).toBe('75 B');
    expect(tileFigure('now')).toBe('71 C');
  });

  it('picking another dimension sets the target back to 100', async () => {
    await improve({ from: 'fe-be' });
    fireEvent.click(chip(/^B ?75$/));
    expect(dlg().getByLabelText('Target')).toHaveValue(75);
    // tests is 84: a target left at 75 would be below it and would disable Start loop.
    fireEvent.click(chip(/^tests/));
    expect(dlg().getByLabelText('Target')).toHaveValue(100);
    expect(runBtn()).toBeEnabled();
  });

  it('the score field rejects a value at or below the current score: invalid, Run disabled', async () => {
    await improve({ from: 'fe-be' });
    const field = dlg().getByLabelText('Target');
    fireEvent.change(field, { target: { value: '71' } });
    expect(field).toBeInvalid();
    expect(runBtn()).toBeDisabled();
    fireEvent.change(field, { target: { value: '72' } });
    expect(field).toBeValid();
    expect(runBtn()).toBeEnabled();
    fireEvent.change(field, { target: { value: '101' } });
    expect(field).toBeInvalid();
  });

  it('Desktop is disabled with the loop reason, even when the dashboard offers it', async () => {
    await improve();
    const desktop = dlg().getByRole('button', { name: 'Desktop' });
    expect(desktop).toBeDisabled();
    expect(desktop).toHaveAttribute('title', 'A loop runs one headless session per round');
    expect(dlg().getByText('a loop is headless: one session per round')).toBeInTheDocument();
  });

  it('rounds step between 1 and 5', async () => {
    await improve();
    const group = within(dlg().getByRole('group', { name: 'Fix rounds' }));
    for (let i = 0; i < 5; i += 1) fireEvent.click(group.getByRole('button', { name: 'One round more' }));
    expect(group.getByRole('button', { name: 'One round more' })).toBeDisabled();
    expect(commandText()).toContain('max 5');
    for (let i = 0; i < 5; i += 1) fireEvent.click(group.getByRole('button', { name: 'One round fewer' }));
    expect(group.getByRole('button', { name: 'One round fewer' })).toBeDisabled();
    expect(commandText()).toContain('max 1');
  });

  it('the round tiles follow the stepper: the fix rounds, and one audit more than them', async () => {
    await improve();
    const group = within(dlg().getByRole('group', { name: 'Fix rounds' }));
    expect(tileValue('fix rounds, at most')).toBe('3');
    expect(tileValue('audits, at most')).toBe('4');
    fireEvent.click(group.getByRole('button', { name: 'One round more' }));
    expect(tileValue('fix rounds, at most')).toBe('4');
    expect(tileValue('audits, at most')).toBe('5');
    for (let i = 0; i < 3; i += 1) fireEvent.click(group.getByRole('button', { name: 'One round fewer' }));
    expect(tileValue('fix round')).toBe('1');
    expect(tileValue('audits, at most')).toBe('2');
  });

  it('"One round more" disabling itself at 5 while it has focus leaves focus on the dialog, not the button or <body>', async () => {
    await improve();
    const more = within(dlg().getByRole('group', { name: 'Fix rounds' })).getByRole('button', { name: 'One round more' });
    more.focus();
    while (!(more as HTMLButtonElement).disabled) fireEvent.click(more);
    expect(commandText()).toContain('max 5');
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
  });
});

describe('RunModal: Measure', () => {
  it('full is enabled only with Deep', async () => {
    await open({ from: 'tests' });
    expect(chip('Ignore the ledger')).toBeEnabled();
    fireEvent.click(chip('Quick'));
    expect(chip('Ignore the ledger')).toBeDisabled();
    fireEvent.click(chip('Deep'));
    expect(chip('Ignore the ledger')).toBeEnabled();
  });

  it('turning Quick on drops full from the command', async () => {
    await open({ from: 'tests' });
    fireEvent.click(chip('Ignore the ledger'));
    expect(commandText()).toBe('/improve measure deep full tests');
    fireEvent.click(chip('Quick'));
    expect(commandText()).toBe('/improve measure tests');
  });

  it('a not-applicable dimension is a disabled chip carrying its reason', async () => {
    await open({ from: 'tests' });
    expect(chip('db')).toBeDisabled();
    expect(chip('db')).toHaveAttribute('title', 'no datastore in scope');
  });

  it('chips toggle: All clears the picks, the last pick going off leaves none picked (not All)', async () => {
    await open({ from: 'tests' });
    fireEvent.click(chip('docs'));
    expect(commandText()).toBe('/improve measure deep tests,docs');
    fireEvent.click(chip('All'));
    expect(pressed('All')).toBe(true);
    fireEvent.click(chip('docs'));
    fireEvent.click(chip('docs'));
    expect(pressed('All')).toBe(false);
    expect(pressed('docs')).toBe(false);
  });

  it('All is the recon case: the command has no dimension words and the body has dims null', async () => {
    const { fetchMock } = await open({ from: null });
    expect(commandText()).toBe('/improve measure deep');
    fireEvent.click(runBtn());
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    expect(posted(fetchMock)).toMatchObject({ kind: 'measure', dims: null });
  });
});

describe('RunModal: estimate tiles', () => {
  it('Quick: files to read is the sum of the selected dimensions\' in-scope counts', async () => {
    await open({ from: 'tests', state: stateWith({ tests: card('B', 84, { inScope: 37 }) }) });
    fireEvent.click(chip('Quick'));
    expect(tileValue('files to read')).toBe('37');
  });

  it('Deep: changedSince + dependents + sample + backfill (12 + 5 + 6 + 0 = 23), summed over the selected dimensions', async () => {
    await open({ from: 'tests' });
    expect(tileValue('files to read')).toBe('23');
    expect(tileValue('changed')).toBe('12');
    fireEvent.click(chip('architecture'));
    expect(tileValue('files to read')).toBe(String(23 + 34 + 10 + 20 + 40));
    expect(tileValue('changed')).toBe(String(12 + 34));
  });

  it('files to read ends in "of <total>": the files in scope of the selected dimensions', async () => {
    await open({ from: 'tests' });
    expect(tileFigure('files to read')).toBe('23 of 96');
    fireEvent.click(chip('architecture'));
    expect(tileFigure('files to read')).toBe(`${23 + 34 + 10 + 20 + 40} of ${96 + 212}`);
  });

  it('Deep counts the files not read yet though nothing changed; Quick still shows the scope', async () => {
    const tests = card('B', 84, { changedSince: 0, inScope: 168, buckets: { dependents: 0, sample: 0, backfill: 80 } });
    await open({ from: 'tests', state: stateWith({ tests }) });
    expect(tileValue('files to read')).toBe('80');
    expect(tileValue('est. tokens')).toBe('~9.6M');
    expect(dlg().getByText('changed files, what imports them, files not yet read, and a 15% sample')).toBeInTheDocument();
    fireEvent.click(chip('Quick'));
    expect(tileValue('files to read')).toBe('168');
  });

  it('Deep caps each dimension at its own scope, not the total, and not at all when the scope is unknown', async () => {
    const over = { changedSince: 30, buckets: { dependents: 10, sample: 5, backfill: 60 } };
    await open({ from: 'tests', state: stateWith({ tests: card('B', 84, { ...over, inScope: 90 }), docs: card('A', 92, { ...over, inScope: null }) }) });
    expect(tileValue('files to read')).toBe('90');
    fireEvent.click(chip('architecture'));
    expect(tileValue('files to read')).toBe(String(90 + 34 + 10 + 20 + 40));
    fireEvent.click(chip('architecture'));
    fireEvent.click(chip('docs'));
    expect(tileValue('files to read')).toBe(String(90 + 105));
  });

  it('est. tokens is 120k per file to read: 23 files (Deep) is ~2.8M, 96 files (Quick) is ~11.5M', async () => {
    await open({ from: 'tests' });
    expect(tileValue('est. tokens')).toBe('~2.8M');
    fireEvent.click(chip('Quick'));
    expect(tileValue('files to read')).toBe('96');
    expect(tileValue('est. tokens')).toBe('~11.5M');
  });

  it('a script dimension has no files to read, since no agent reads any: 0 alone, nothing added to another pick, on Quick and on Deep', async () => {
    const dependencies = card('C', 66, { changedSince: 3, inScope: 5, buckets: { dependents: 0, sample: 0, backfill: 5 } });
    await open({ from: 'dependencies', dims: [...DIMS, 'dependencies'], state: stateWith({ dependencies }) });
    for (const depth of ['Deep', 'Quick']) {
      fireEvent.click(chip(depth));
      expect(tileValue('files to read')).toBe('0');
      expect(tileValue('est. tokens')).toBe('~0M');
    }
    expect(tileValue('changed')).toBe('3');
    fireEvent.click(chip('tests'));
    expect(tileValue('files to read')).toBe('96');
    fireEvent.click(chip('Deep'));
    expect(tileValue('files to read')).toBe('23');
  });

  it('a selected dimension with changedSince null makes the Deep tiles read "—"', async () => {
    await open({ from: 'tests', state: stateWith({ tests: card('B', 84, { changedSince: null }) }) });
    expect(tileValue('files to read')).toBe('—');
    expect(tileValue('changed')).toBe('—');
    expect(tileValue('est. tokens')).toBe('—');
  });

  it('a selected dimension whose record has no counts makes the Deep tiles read "—", alone or beside another', async () => {
    const imported = card('B', 84, { changedSince: 0, inScope: null, buckets: null });
    await open({ from: 'tests', state: stateWith({ tests: imported }) });
    expect(tileValue('files to read')).toBe('—');
    expect(tileValue('est. tokens')).toBe('—');
    fireEvent.click(chip('docs'));
    expect(tileValue('files to read')).toBe('—');
    expect(tileValue('est. tokens')).toBe('—');
    fireEvent.click(chip('tests'));
    expect(tileValue('files to read')).toBe('5');
  });

  it('a script dimension without counts still has 0 files to read on Deep', async () => {
    const dependencies = card('C', 66, { changedSince: 0, inScope: null, buckets: null });
    await open({ from: 'dependencies', dims: [...DIMS, 'dependencies'], state: stateWith({ dependencies }) });
    expect(tileValue('files to read')).toBe('0');
    expect(tileValue('est. tokens')).toBe('~0M');
  });

  it('full estimates the entire scope and warns that the read budget still applies', async () => {
    await open({ from: 'tests' });
    fireEvent.click(chip('Ignore the ledger'));
    expect(chip('Ignore the ledger')).toHaveAttribute('title', expect.stringContaining('read budget'));
    expect(dlg().getByText('read budget still applies')).toBeInTheDocument();
    expect(tileValue('files to read')).toBe('96');
    expect(screen.getByText('est. tokens').closest('[title]')).toHaveAttribute('title', expect.stringMatching(/estimate/i));
    // 96 files × 120 000 tokens per file = 11.52M.
    expect(tileValue('est. tokens')).toBe('~11.5M');
  });
});

describe('RunModal: surface, model and effort', () => {
  it('Desktop disables model and effort with the hint, and the body carries neither', async () => {
    const { fetchMock } = await open({ from: 'tests' });
    fireEvent.change(dlg().getByLabelText('Model'), { target: { value: 'opus' } });
    fireEvent.click(dlg().getByRole('button', { name: 'Desktop' }));
    expect(dlg().getByLabelText('Model')).toBeDisabled();
    expect(dlg().getByLabelText(/^effort$/i)).toBeDisabled();
    expect(dlg().getByText('the desktop app uses its own')).toBeInTheDocument();
    expect(dlg().getByText('opens in the desktop app · you steer it')).toBeInTheDocument();
    fireEvent.click(runBtn());
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const body = posted(fetchMock);
    expect(body).toMatchObject({ kind: 'measure', surface: 'desktop' });
    expect(body).not.toHaveProperty('model');
    expect(body).not.toHaveProperty('effort');
  });

  it('Desktop is disabled when the dashboard does not offer it', async () => {
    await open({ from: 'tests', api: { health: { desktopAvailable: false } } });
    expect(dlg().getByRole('button', { name: 'Desktop' })).toBeDisabled();
  });

  it('a chosen model and effort travel in the body; "default" sends neither', async () => {
    const { fetchMock } = await open({ from: 'tests' });
    expect(dlg().getByText('headless · follow it from the card')).toBeInTheDocument();
    fireEvent.change(dlg().getByLabelText('Model'), { target: { value: 'opus' } });
    fireEvent.change(dlg().getByLabelText(/^effort$/i), { target: { value: 'high' } });
    fireEvent.click(runBtn());
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    expect(posted(fetchMock)).toMatchObject({ surface: 'dashboard', model: 'opus', effort: 'high' });
  });
});

describe('RunModal: notes', () => {
  const busyOf = (names: string[], extra: Partial<RunView['busy']> = {}): Partial<RunView> => ({
    live: names.length > 0,
    dims: Object.fromEntries(names.map((d) => [d, box()])),
    busy: { repo: names.length ? `${names.join(', ')} are running` : null, dims: Object.fromEntries(names.map((d) => [d, `${d} is running on this repo: one run per dimension (${d})`])), several: null, ...extra }
  });

  it('busy dimensions: the neutral note in DIMENSIONS order, whatever the keys\' order, Run enabled', async () => {
    await open({ from: 'bugs', api: { live: { live: true, busy: { repo: 'x', dims: { docs: 'd', tests: 't' }, several: null } } } });
    const note = await dlg().findByText('tests, docs are running on this repo, so they are greyed: one run per dimension.');
    expect(note.closest('.rm-note')).not.toHaveClass('r');
    expect(runBtn()).toBeEnabled();
  });

  it('one busy dimension: singular wording; none busy: no note', async () => {
    await open({ from: 'bugs', api: { live: busyOf(['docs']) } });
    expect(await dlg().findByText('docs is running on this repo, so it is greyed: one run per dimension.')).toBeInTheDocument();
    cleanup();
    await open({ from: 'bugs', api: { live: busyOf([]) } });
    expect(dlg().queryByText(/greyed/)).toBeNull();
  });

  it('the old "one run at a time" red note never appears', async () => {
    await open({ from: 'bugs', api: { live: { ...busyOf(['tests', 'docs']), busy: { repo: 'tests, docs are running on this repo: one run at a time', dims: { tests: 't', docs: 'd' }, several: null } } } });
    await settle();
    expect(dlg().queryByText(/one run at a time/)).toBeNull();
    expect(runBtn()).toBeEnabled();
  });

  it('busy.several: red note and Run disabled for a Measure of several free dimensions; one dimension or Improve: no red note', async () => {
    const several = 'An audit of 2 dimensions is running on this repo: one audit of several dimensions at a time';
    await open({ from: 'architecture', api: { live: busyOf(['tests', 'docs'], { several }) } });
    fireEvent.click(chip('security'));
    const note = await dlg().findByText(several);
    expect(note.closest('.rm-note')).toHaveClass('r');
    expect(runBtn()).toBeDisabled();
    fireEvent.click(chip('security'));
    expect(dlg().queryByText(several)).toBeNull();
    expect(runBtn()).toBeEnabled();
    fireEvent.click(chip('security'));
    fireEvent.click(tab('Improve'));
    expect(dlg().queryByText(several)).toBeNull();
    expect(runBtn()).toBeEnabled();
  });

  it('the dashboard not answering: the agents-down message, red, Run disabled', async () => {
    await open({ from: 'tests', api: { health: { reachable: false, spawnAvailable: false, desktopAvailable: false } } });
    const note = await dlg().findByText('The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead.');
    expect(note.closest('.rm-note')).toHaveClass('r');
    expect(runBtn()).toBeDisabled();
  });

  it('the dashboard answering but unable to start sessions: its own message, red, Run disabled', async () => {
    await open({ from: 'tests', api: { health: { reachable: true, spawnAvailable: false, desktopAvailable: false } } });
    const note = await dlg().findByText(
      'The dashboard on this machine answered, but it cannot start sessions, so nothing can be started from here. Copy the command and type it instead.'
    );
    expect(note.closest('.rm-note')).toHaveClass('r');
    expect(dlg().queryByText(/did not answer/)).toBeNull();
    expect(runBtn()).toBeDisabled();
  });

  it('auto-merge false on Measure: the amber note, Run enabled', async () => {
    await open({ from: 'tests', api: { live: { allowAutoMerge: false } } });
    const note = await dlg().findByText('Auto-merge is off for this repo: the audit PR stays open for you to merge.');
    expect(note.closest('.rm-note')).not.toHaveClass('r');
    expect(runBtn()).toBeEnabled();
  });

  it('the Measure tab\'s Result line says "PR left open" when auto-merge is off and "merged when green" when on or unknown', async () => {
    await open({ from: 'tests', api: { live: { allowAutoMerge: false } } });
    await dlg().findByText('Auto-merge is off for this repo: the audit PR stays open for you to merge.');
    expect(dlg().getByText('PR left open')).toBeInTheDocument();
    expect(dlg().queryByText('merged when green')).toBeNull();
    cleanup();
    await open({ from: 'tests', api: { live: { allowAutoMerge: true } } });
    expect(await dlg().findByText('merged when green')).toBeInTheDocument();
    expect(dlg().queryByText('PR left open')).toBeNull();
    cleanup();
    await open({ from: 'tests', api: { live: { allowAutoMerge: null } } });
    expect(await dlg().findByText('merged when green')).toBeInTheDocument();
    expect(dlg().queryByText('PR left open')).toBeNull();
  });

  it('auto-merge false on Improve: the red note with the as-last-seen tail, Run stays enabled', async () => {
    await open({ from: 'tests', api: { live: { allowAutoMerge: false } } });
    fireEvent.click(tab('Improve'));
    const note = await dlg().findByText(
      'A loop needs auto-merge: every round must land on main before the next one measures. Turn it on in the repo settings. (as last seen; the session checks again)'
    );
    expect(note.closest('.rm-note')).toHaveClass('r');
    expect(runBtn()).toBeEnabled();
  });

  it.each([
    ['true', true],
    ['unknown', null]
  ])('auto-merge %s draws no note, on Measure or on Improve', async (_, allowAutoMerge) => {
    await open({ from: 'tests', api: { live: { allowAutoMerge } } });
    expect(dlg().queryByText(/Auto-merge is off/)).toBeNull();
    fireEvent.click(tab('Improve'));
    expect(tab('Improve')).toHaveAttribute('aria-selected', 'true');
    expect(dlg().queryByText(/A loop needs auto-merge/)).toBeNull();
  });
});

describe('RunModal: missing sync plan', () => {
  const TESTS_NOTE =
    'No tests-sync plan in this repo. This run fixes audit findings only: it does not measure coverage or write tests for under-covered files. Set it up once, then merge the plan:';
  const DOCS_NOTE =
    'No docs-sync plan in this repo. This run fixes audit findings only: it does not check the docs against the code they describe. Set it up once, then merge the plan:';
  const improve = async (from: string, plans: Data['plans'], api?: Api) => {
    await open({ from, state: { ...stateWith(), plans }, api });
    fireEvent.click(tab('Improve'));
  };
  const planNote = () => dlg().queryByText(/^No (tests|docs)-sync plan in this repo/);

  it('tests picked without a tests-sync plan: an amber note with the setup command, and the loop can still start', async () => {
    await improve('tests', { tests: false, docs: true });
    expect(dlg().getByText(TESTS_NOTE).closest('.rm-note')).not.toHaveClass('r');
    expect(dlg().getByRole('button', { name: 'Copy /tests-sync' })).toHaveTextContent('/tests-sync');
    expect(runBtn()).toBeEnabled();
  });

  it('follows the picked dimension', async () => {
    await improve('tests', { tests: false, docs: true });
    fireEvent.click(chip(/^docs/));
    expect(planNote()).toBeNull();
    fireEvent.click(chip(/^tests/));
    expect(dlg().getByText(TESTS_NOTE)).toBeInTheDocument();
  });

  it('both plans missing: only the picked one is said, and its own command is copied', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    await improve('tests', { tests: false, docs: false });
    fireEvent.click(chip(/^docs/));
    expect(dlg().getByText(DOCS_NOTE)).toBeInTheDocument();
    expect(dlg().queryByText(TESTS_NOTE)).toBeNull();
    fireEvent.click(dlg().getByRole('button', { name: 'Copy /docs-sync' }));
    await settle();
    expect(writeText.mock.calls).toEqual([['/docs-sync']]);
  });

  it('is not on Measure: an audit needs no plan', async () => {
    await open({ from: 'tests', state: { ...stateWith(), plans: { tests: false, docs: false } } });
    expect(planNote()).toBeNull();
  });

  it('says nothing when it could not tell whether the plan is there', async () => {
    await improve('tests', { tests: null, docs: null });
    expect(planNote()).toBeNull();
  });

  it('comes after the red auto-merge note', async () => {
    await improve('tests', { tests: false, docs: true }, { live: { allowAutoMerge: false } });
    const red = await dlg().findByText(/^A loop needs auto-merge/);
    expect(red.compareDocumentPosition(dlg().getByText(TESTS_NOTE)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('its button copies the setup command, the launch command keeps its own', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    await improve('tests', { tests: false, docs: true });
    fireEvent.click(dlg().getByRole('button', { name: 'Copy /tests-sync' }));
    const launch = commandText();
    fireEvent.click(screen.getByTitle('Copy the command, to type it yourself'));
    await settle();
    expect(launch).toMatch(/^\/improve tests /);
    expect(writeText.mock.calls).toEqual([['/tests-sync'], [launch]]);
  });

  it('without a clipboard it selects the setup command and says so; another dimension starts clean', async () => {
    Object.assign(navigator, { clipboard: undefined });
    await improve('tests', { tests: false, docs: false });
    const button = dlg().getByRole('button', { name: 'Copy /tests-sync' });
    fireEvent.click(button);
    expect(button).toHaveAttribute('title', 'Copy failed: the command is selected, press Ctrl+C');
    expect(window.getSelection()?.toString()).toBe('/tests-sync');
    fireEvent.click(chip(/^docs/));
    expect(dlg().getByRole('button', { name: 'Copy /docs-sync' })).toHaveAttribute('title', 'Copy /docs-sync');
  });
});

describe('RunModal: command chip and Run', () => {
  const measureBody = (b: Partial<Extract<LaunchBody, { kind: 'measure' }>>): LaunchBody => ({ kind: 'measure', surface: 'dashboard', dims: ['tests'], depth: 'deep', serial: false, full: false, ...b });

  it('the chip is composeCommand of the body, with no --launch, on each tab', async () => {
    await open({ from: 'tests' });
    expect(commandText()).toBe(composeCommand(measureBody({}), 80));
    fireEvent.click(chip('One agent at a time'));
    expect(commandText()).toBe(composeCommand(measureBody({ serial: true }), 80));
    expect(commandText()).not.toContain('--launch');
    fireEvent.click(tab('Improve'));
    const improve: LaunchBody = { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 100, rounds: 3 };
    expect(commandText()).toBe(composeCommand(improve, 80));
    expect(commandText()).not.toContain('--launch');
  });

  it('the Improve chip carries read <firmReadPct> from the setting', async () => {
    await open({ from: 'tests', firmReadPct: 70 });
    fireEvent.click(tab('Improve'));
    expect(commandText()).toBe('/improve tests to 100 max 3 read 70');
  });

  it('Run posts the body as chosen and closes on 200', async () => {
    const { fetchMock, onClose } = await open({ from: 'tests' });
    fireEvent.click(chip('Quick'));
    fireEvent.click(chip('One agent at a time'));
    fireEvent.click(runBtn());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(posted(fetchMock)).toEqual({ kind: 'measure', surface: 'dashboard', dims: ['tests'], depth: 'quick', serial: true, full: false });
  });

  it('an Improve Run posts dim, target and rounds', async () => {
    const { fetchMock, onClose } = await open({ from: 'fe-be' });
    fireEvent.click(tab('Improve'));
    fireEvent.click(chip(/^B ?75$/));
    fireEvent.click(dlg().getByRole('button', { name: 'One round fewer' }));
    fireEvent.click(runBtn());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(posted(fetchMock)).toEqual({ kind: 'improve', surface: 'dashboard', dim: 'fe-be', target: 75, rounds: 2 });
  });

  it.each([
    [409, 'tests is running on this repo: one run per dimension (tests)', 'run-live'],
    [502, 'the dashboard refused the spawn', undefined]
  ])('a %i stays open and shows the message', async (status, message, code) => {
    const { onClose } = await open({ from: 'tests', api: { post: { status, body: { message, ...(code ? { code } : {}) } } } });
    fireEvent.click(runBtn());
    expect(await dlg().findByRole('alert')).toHaveTextContent(message);
    expect(onClose).not.toHaveBeenCalled();
    expect(runBtn()).toBeEnabled();
  });

  describe('a 409 run-live reads the run view again', () => {
    const MSG = 'tests is running on this repo: one run per dimension (tests)';
    const refused = (message = MSG, code = 'run-live') => ({ status: 409, body: { message, code } });
    const busyView = (names: string[], live = true): Partial<RunView> => ({
      live,
      busy: { repo: names.length ? 'x' : null, dims: Object.fromEntries(names.map((d) => [d, `${d} is running on this repo: one run per dimension (${d})`])), several: null }
    });
    const never = stateWith({ architecture: { status: 'never-measured' } as unknown as Dims[string] });
    const liveReads = (fetchMock: jest.Mock) => fetchMock.mock.calls.filter(([u]) => u === `/api/rows/${ID}/live`).length;

    it('a tests Improve opened from the tests card: tests greys but stays pressed, Run disabled, the 409 message shows, bugs frees Run', async () => {
      const { fetchMock } = await open({ from: 'tests', api: { post: refused(), liveAfter: busyView(['tests']) } });
      fireEvent.click(tab('Improve'));
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(MSG);
      await settle();
      expect(liveReads(fetchMock)).toBe(2);
      expect(chip(/^tests/)).toBeDisabled();
      expect(pressed(/^tests/)).toBe(true);
      expect(runBtn()).toBeDisabled();
      fireEvent.click(chip(/^bugs/));
      expect(runBtn()).toBeEnabled();
    });

    it('a Measure pick that turned busy after a refused launch can be unpicked; a busy chip that is not picked stays disabled', async () => {
      await open({ from: 'tests', api: { post: refused(), liveAfter: busyView(['tests', 'docs']) } });
      fireEvent.click(runBtn());
      await dlg().findByRole('alert');
      await settle();
      expect(pressed(/^tests/)).toBe(true);
      expect(chip(/^tests/)).toBeEnabled();
      expect(runBtn()).toBeDisabled();
      expect(pressed(/^docs/)).toBe(false);
      expect(chip(/^docs/)).toBeDisabled();
      fireEvent.click(chip(/^tests/));
      fireEvent.click(chip(/^bugs/));
      expect(runBtn()).toBeEnabled();
      expect(commandText()).toBe('/improve measure deep bugs');
    });

    it('an Improve opened from a never-measured card: the fallback moves to the next free weakest dimension', async () => {
      await open({ from: 'architecture', state: never, api: { post: refused('fe-be is running on this repo: one run per dimension (fe-be)'), liveAfter: busyView(['fe-be']) } });
      fireEvent.click(tab('Improve'));
      expect(pressed(/^fe-be/)).toBe(true);
      fireEvent.click(runBtn());
      await dlg().findByRole('alert');
      await settle();
      expect(pressed(/^bugs/)).toBe(true);
      expect(chip(/^fe-be/)).toBeDisabled();
    });

    it('the same from the summary (architecture is measured there, so it is the next free weakest)', async () => {
      await open({ from: null, api: { post: refused(), liveAfter: busyView(['fe-be']) } });
      fireEvent.click(tab('Improve'));
      fireEvent.click(runBtn());
      await dlg().findByRole('alert');
      await settle();
      expect(pressed(/^architecture/)).toBe(true);
    });

    it('an All Measure from the summary: All stays pressed and disabled, Run disabled, the 409 message shows', async () => {
      await open({ from: null, api: { post: refused('docs is running on this repo: one run per dimension (docs)'), liveAfter: busyView(['docs']) } });
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent('docs is running on this repo');
      await settle();
      expect(pressed('All')).toBe(true);
      expect(chip('All')).toBeDisabled();
      expect(runBtn()).toBeDisabled();
    });

    it.each([
      [409, 'the agents are down', 'agents-down'],
      [400, 'dims must be dimension names', undefined]
    ])('a %i (%s) does not read the run view again', async (status, message, code) => {
      const { fetchMock } = await open({ from: 'tests', api: { post: { status, body: { message, ...(code ? { code } : {}) } } } });
      fireEvent.click(runBtn());
      await dlg().findByRole('alert');
      await settle();
      expect(liveReads(fetchMock)).toBe(1);
    });
  });

  describe('a launch the board could not confirm (ApiDownError) reads the run view again', () => {
    const liveReads = (fetchMock: jest.Mock) => fetchMock.mock.calls.filter(([u]) => u === `/api/rows/${ID}/live`).length;
    const busyView = (names: string[], live = true): Partial<RunView> => ({
      live,
      busy: { repo: names.length ? 'x' : null, dims: Object.fromEntries(names.map((d) => [d, `${d} is running on this repo: one run per dimension (${d})`])), several: null }
    });
    const NOT_REACHABLE = 'The board API is not reachable.';

    it('a tests launch with docs already live: re-read shows docs only, so the error shows, Run enabled, onLaunched not called', async () => {
      const onLaunched = jest.fn();
      const { fetchMock } = await open({ from: 'tests', onLaunched, api: { live: busyView(['docs']), post: 'down', liveAfter: busyView(['docs']) } });
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(runBtn()).toBeEnabled();
      expect(onLaunched).not.toHaveBeenCalled();
      expect(liveReads(fetchMock)).toBe(2);
    });

    it('re-read shows tests and docs: no error, onLaunched once, modal open, tests pressed (and still unpickable), Run disabled', async () => {
      const onLaunched = jest.fn();
      const { onClose } = await open({ from: 'tests', onLaunched, api: { live: busyView(['docs']), post: 'down', liveAfter: busyView(['tests', 'docs']) } });
      fireEvent.click(runBtn());
      await waitFor(() => expect(onLaunched).toHaveBeenCalledTimes(1));
      await settle();
      expect(dlg().queryByRole('alert')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(chip('tests')).toBeEnabled();
      expect(pressed('tests')).toBe(true);
      expect(runBtn()).toBeDisabled();
    });

    it('an All Measure: a live run in the re-read is taken', async () => {
      const onLaunched = jest.fn();
      await open({ from: null, onLaunched, api: { post: 'down', liveAfter: busyView(['docs']) } });
      fireEvent.click(runBtn());
      await waitFor(() => expect(onLaunched).toHaveBeenCalledTimes(1));
      expect(dlg().queryByRole('alert')).toBeNull();
    });

    it('an All Measure: no live run in the re-read is the error', async () => {
      const onLaunched = jest.fn();
      await open({ from: null, onLaunched, api: { post: 'down', liveAfter: busyView([], false) } });
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(onLaunched).not.toHaveBeenCalled();
    });

    it('an Improve from the tests card: tests newly busy in the re-read is taken', async () => {
      const onLaunched = jest.fn();
      await open({ from: 'tests', onLaunched, api: { post: 'down', liveAfter: busyView(['tests']) } });
      fireEvent.click(tab('Improve'));
      expect(pressed(/^tests/)).toBe(true);
      fireEvent.click(runBtn());
      await waitFor(() => expect(onLaunched).toHaveBeenCalledTimes(1));
      await settle();
      expect(dlg().queryByRole('alert')).toBeNull();
      expect(pressed(/^tests/)).toBe(true);
      expect(runBtn()).toBeDisabled();
    });

    it('an Improve on the fallback pick from the summary: taken keeps the pick on fe-be with Run disabled (it does not move to the next free weakest)', async () => {
      const onLaunched = jest.fn();
      await open({ from: null, onLaunched, api: { post: 'down', liveAfter: busyView(['fe-be']) } });
      fireEvent.click(tab('Improve'));
      expect(pressed(/^fe-be/)).toBe(true);
      fireEvent.click(runBtn());
      await waitFor(() => expect(onLaunched).toHaveBeenCalledTimes(1));
      await settle();
      expect(dlg().queryByRole('alert')).toBeNull();
      expect(pressed(/^fe-be/)).toBe(true);
      expect(pressed(/^architecture/)).toBe(false);
      expect(runBtn()).toBeDisabled();
    });

    it('a Measure of security,architecture with only security busy: the error (not every claimed dimension is busy)', async () => {
      const onLaunched = jest.fn();
      await open({ from: 'security', onLaunched, api: { post: 'down', liveAfter: busyView(['security']) } });
      fireEvent.click(chip('architecture'));
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(onLaunched).not.toHaveBeenCalled();
    });

    it('the read on open failed: a tests launch the re-read shows busy is still the error (the board never saw tests free)', async () => {
      const onLaunched = jest.fn();
      const { fetchMock } = await open({ from: 'tests', onLaunched, api: { liveFirst: 'down', post: 'down', liveAfter: busyView(['tests']) } });
      expect(runBtn()).toBeEnabled();
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(onLaunched).not.toHaveBeenCalled();
      expect(liveReads(fetchMock)).toBe(2);
    });

    it('the read on open failed: an All Measure the re-read shows live is still the error', async () => {
      const onLaunched = jest.fn();
      await open({ from: null, onLaunched, api: { liveFirst: 'down', post: 'down', liveAfter: busyView(['docs']) } });
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(onLaunched).not.toHaveBeenCalled();
    });

    it('the re-read fails too: the original error, Run enabled', async () => {
      const onLaunched = jest.fn();
      await open({ from: 'tests', onLaunched, api: { post: 'down', liveAfter: 'down' } });
      fireEvent.click(runBtn());
      expect(await dlg().findByRole('alert')).toHaveTextContent(NOT_REACHABLE);
      expect(runBtn()).toBeEnabled();
      expect(onLaunched).not.toHaveBeenCalled();
    });
  });

  it('Escape and Cancel close without posting', async () => {
    const { fetchMock, onClose } = await open({ from: 'tests' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(dlg().getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

describe('RunModal: while the launch is on its way', () => {
  /** Clicks Run with the POST held; `answer` releases it. */
  async function launching() {
    let answer!: (r: Reply) => void;
    const post = new Promise<Reply>((resolve) => (answer = resolve));
    const onClose = jest.fn();
    const onLaunched = jest.fn();
    const { fetchMock } = await open({ from: 'tests', onClose, onLaunched, api: { post } });
    fireEvent.click(runBtn());
    return { answer: async (r: Reply) => { answer(r); await settle(); await settle(); }, onClose, onLaunched, fetchMock };
  }
  const tryToClose = () => {
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(dlg().getByRole('button', { name: 'Cancel' }));
    fireEvent.click(dlg().getByRole('button', { name: 'Close' }));
    fireEvent.click(document.querySelector('.rm-scrim') as HTMLElement);
  };

  it('nothing closes the dialog; a 200 then closes it once', async () => {
    const { answer, onClose, onLaunched } = await launching();
    tryToClose();
    expect(onClose).not.toHaveBeenCalled();
    expect(dlg().getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(dlg().getByRole('button', { name: 'Close' })).toBeDisabled();
    await answer({ status: 200, body: { launchId: 'L1' } });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onLaunched).toHaveBeenCalledTimes(1);
  });

  it('a 409 shows its message and the dialog can be closed again', async () => {
    const { answer, onClose } = await launching();
    tryToClose();
    await answer({ status: 409, body: { message: 'tests is running on this repo', code: 'run-live' } });
    expect(onClose).not.toHaveBeenCalled();
    expect(dlg().getByRole('alert')).toHaveTextContent('tests is running on this repo');
    fireEvent.click(document.querySelector('.rm-scrim') as HTMLElement);
    fireEvent.click(dlg().getByRole('button', { name: 'Cancel' }));
    fireEvent.click(dlg().getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['200', { status: 200, body: { launchId: 'L1' } }],
    ['409', { status: 409, body: { message: 'tests is running on this repo', code: 'run-live' } }]
  ])('a %s that lands after the page went away calls nothing and reads nothing', async (_status, reply) => {
    const { answer, onClose, onLaunched, fetchMock } = await launching();
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')! as unknown as [string, { signal?: AbortSignal }];
    cleanup();
    const before = fetchMock.mock.calls.length;
    await answer(reply);
    expect(onClose).not.toHaveBeenCalled();
    expect(onLaunched).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls).toHaveLength(before);
    // The launch itself is left to run: the server may have taken it already.
    expect(post[1].signal?.aborted ?? false).toBe(false);
  });
});

describe('RunModal: busy pickers and opening selection', () => {
  const busy = (dimsBusy: string[], extra: Partial<RunView['busy']> = {}): Partial<RunView> => ({
    live: dimsBusy.length > 0,
    busy: { repo: dimsBusy.length ? 'x' : null, dims: Object.fromEntries(dimsBusy.map((d) => [d, `${d} is running on this repo: one run per dimension (${d})`])), several: null, ...extra }
  });
  const never = stateWith({ architecture: { status: 'never-measured' } as unknown as Dims[string] });

  it('opening from the bugs card: Measure and Improve both on bugs', async () => {
    await open({ from: 'bugs', api: { live: busy(['tests', 'docs']) } });
    expect(pressed('bugs')).toBe(true);
    fireEvent.click(tab('Improve'));
    expect(pressed(/^bugs/)).toBe(true);
  });

  it('a never-measured card: Improve opens on the weakest free improvable dimension once the view arrives', async () => {
    await open({ from: 'architecture', state: never, api: { live: busy(['fe-be', 'bugs']) } });
    fireEvent.click(tab('Improve'));
    expect(pressed(/^tests/)).toBe(true);
    expect(runBtn()).toBeEnabled();
  });

  it('every improvable dimension busy: no Improve chip pressed, Run disabled', async () => {
    await open({ from: 'architecture', state: never, api: { live: busy(['fe-be', 'bugs', 'tests', 'docs', 'runtime']) } });
    fireEvent.click(tab('Improve'));
    for (const d of ['fe-be', 'bugs', 'tests', 'docs', 'runtime']) expect(pressed(new RegExp(`^${d}`))).toBe(false);
    expect(runBtn()).toBeDisabled();
    // Nothing picked: the title asks for a dimension and no command chip (it would read `/improve  to 100 max 3`) or target hint is drawn.
    expect(dlg().getByText('Run · pick a dimension')).toBeInTheDocument();
    expect(dlg().queryByTitle(/Copy the command/)).toBeNull();
    expect(dlg().queryByText(/at most 100/)).toBeNull();
  });

  it('the view read fails: Improve on the plain weakest, Run enabled, no note', async () => {
    const fetchMock = mockApi();
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: unknown) =>
      url === `/api/rows/${ID}/live` ? Promise.reject(new TypeError('Failed to fetch')) : fetchMock(url, init as never)
    );
    render(<RunModal rowId={ID} repoName="r" firmReadPct={80} state={never} dims={DIMS} scriptDims={['dependencies']} bands={BANDS} from={{ dim: 'architecture' }} onClose={jest.fn()} today="2026-12-03" />);
    await settle();
    await settle();
    fireEvent.click(tab('Improve'));
    expect(pressed(/^fe-be/)).toBe(true);
    expect(runBtn()).toBeEnabled();
    expect(dlg().queryByText(/greyed/)).toBeNull();
    expect(dlg().queryByRole('alert')).toBeNull();
  });

  it('before the view resolves Run is disabled; after it resolves with nothing live, enabled', async () => {
    let resolve!: (v: unknown) => void;
    const fetchMock = mockApi();
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: unknown) =>
      url === `/api/rows/${ID}/live` ? new Promise((r) => (resolve = r)) : fetchMock(url, init as never)
    );
    render(<RunModal rowId={ID} repoName="r" firmReadPct={80} state={stateWith()} dims={DIMS} scriptDims={['dependencies']} bands={BANDS} from={{ dim: 'tests' }} onClose={jest.fn()} today="2026-12-03" />);
    await settle();
    expect(runBtn()).toBeDisabled();
    await act(async () => resolve(await json({ live: false, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: null, dims: {}, several: null } })));
    await settle();
    expect(runBtn()).toBeEnabled();
  });

  it('a later view does not move the Improve pick once the user clicked an Improve chip', async () => {
    let resolve!: (v: unknown) => void;
    const fetchMock = mockApi();
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string, init?: unknown) =>
      url === `/api/rows/${ID}/live` ? new Promise((r) => (resolve = r)) : fetchMock(url, init as never)
    );
    render(<RunModal rowId={ID} repoName="r" firmReadPct={80} state={never} dims={DIMS} scriptDims={['dependencies']} bands={BANDS} from={{ dim: 'architecture' }} onClose={jest.fn()} today="2026-12-03" />);
    await settle();
    fireEvent.click(tab('Improve'));
    fireEvent.click(chip(/^docs/));
    await act(async () =>
      resolve(await json({ live: true, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: 'x', dims: { 'fe-be': 'busy', bugs: 'busy' }, several: null } }))
    );
    await settle();
    expect(pressed(/^docs/)).toBe(true);
    expect(pressed(/^tests/)).toBe(false);
  });

  it('a card at its own improvable dimension is never moved by a view that makes it busy', async () => {
    await open({ from: 'tests', api: { live: busy(['tests']) } });
    fireEvent.click(tab('Improve'));
    expect(pressed(/^tests/)).toBe(true);
    expect(chip(/^tests/)).toBeDisabled();
    expect(runBtn()).toBeDisabled();
  });

  it('Measure: busy chips and All are disabled with their messages; Improve chips too', async () => {
    await open({ from: 'bugs', api: { live: busy(['tests', 'docs']) } });
    expect(chip('tests')).toBeDisabled();
    expect(chip('tests')).toHaveAttribute('title', 'tests is running on this repo: one run per dimension (tests)');
    expect(chip('docs')).toBeDisabled();
    expect(chip('All')).toBeDisabled();
    expect(chip('All')).toHaveAttribute('title', 'Not while a dimension has a run: pick the free ones');
    expect(chip('security')).toBeEnabled();
    fireEvent.click(tab('Improve'));
    expect(chip(/^tests/)).toBeDisabled();
    expect(chip(/^tests/)).toHaveAttribute('title', 'tests is running on this repo: one run per dimension (tests)');
    expect(chip(/^docs/)).toBeDisabled();
    expect(chip(/^bugs/)).toBeEnabled();
  });

  it('Measure: unpicking the only chip leaves nothing pressed, Run disabled, title, no command chip, dash tiles', async () => {
    await open({ from: 'bugs' });
    fireEvent.click(chip('bugs'));
    expect(pressed('bugs')).toBe(false);
    expect(pressed('All')).toBe(false);
    expect(runBtn()).toBeDisabled();
    expect(dlg().getByText('Run · pick a dimension')).toBeInTheDocument();
    expect(screen.queryByTitle('Copy the command, to type it yourself')).toBeNull();
    expect(tileValue('files to read')).toBe('—');
    expect(tileValue('est. tokens')).toBe('—');
    expect(tileValue('changed')).toBe('—');
  });

  it('the summary opening with a view already live: All stays pressed and disabled, Run disabled; picking bugs enables Run', async () => {
    await open({ from: null, api: { live: busy(['tests']) } });
    expect(pressed('All')).toBe(true);
    expect(chip('All')).toBeDisabled();
    expect(runBtn()).toBeDisabled();
    fireEvent.click(chip('bugs'));
    expect(runBtn()).toBeEnabled();
  });
});
