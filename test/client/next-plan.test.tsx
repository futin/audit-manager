/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import { COVERAGE_REASK_MS } from '../../client/src/hooks/useCoverage';
import { useRoute } from '../../client/src/lib/route';
import { CoverageView } from '../../client/src/views/Coverage/CoverageView';
import { ReadsView } from '../../client/src/views/Coverage/ReadsView';
import type { CoverageNext, Transition } from '../../shared/coverage';
import type { Meta, RowSummary, RunListItem } from '../../shared/types';
import { DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import { BANDS } from '../bands';
import { frameRuns, inCoverage, loadFrame, type CoverageFrame } from './fixtures/coverage-frames';

const ID = 'cad';
const TODAY = '2026-12-22';
const RUN = '20261217T133200-6fbdf34';
const OLDER = '20261216T081000-b81c2e0';
const LATER = '20261218T081500-a4410de';
const COMMAND = 'node "$AUDIT/verify-preview.mjs" . --evidence 7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44';
const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 6, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
const okRow: RowSummary = {
  id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
  latest: { runId: RUN, open: { C: 0, I: 0, M: 2 } }, repoState: null, runCount: 12, mdOnly: 0, unreadable: []
};

/** The repo's runs, oldest first; the newest exists only when `later`. A Coverage frame names no run, so the fixture list is asked for as one that does. */
const runList = (later: boolean): RunListItem[] =>
  frameRuns({ ...loadFrame('next-match'), newerRun: later ? LATER : undefined })
    .sort((a, b) => a.runId.localeCompare(b.runId))
    .map((r) => ({
      runId: r.runId, runDay: r.day, tier: r.tier, imported: r.imported, overall: { grade: 'B', score: 80, heldBy: null, regraded: null },
      open: { C: 0, I: 0, M: 0 }, measured: { dims: [], all: true }, inCoverage: inCoverage(r)
    }) as RunListItem);

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const respond = ({ status, body }: Reply) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, text: () => Promise.resolve(JSON.stringify(body)) });

type Opts = { answer?(url: string): Reply | Promise<Reply> | undefined; hash?: string; row?: RowSummary };

/** Serves a frame's answers. `answer` overrides one request; a promise it returns is answered when the test settles it. */
function serve(frame: CoverageFrame, opts: Opts = {}) {
  const { current, summary, next } = frame.responses;
  const runs = runList(frame.newerRun !== undefined);
  const fetchMock = jest.fn((url: string) => {
    const own = opts.answer?.(url);
    if (own) return Promise.resolve(own).then(respond);
    const [path] = url.split('?');
    if (path === `/api/rows/${ID}/runs`) return respond(ok(runs));
    const detail = runs.find((r) => path === `/api/rows/${ID}/runs/${r.runId}`);
    if (detail) return respond(ok({ runDay: detail.runDay, run: { runId: detail.runId, tier: detail.tier, commit: `${detail.runId.slice(-7)}0123` } }));
    if (path === `/api/rows/${ID}/coverage/current` && current) return respond(ok(current));
    if (path === `/api/rows/${ID}/coverage/${RUN}` && summary) return respond(ok(summary));
    if (path.endsWith('/files')) return respond(ok({ status: 'ok', code: null, sort: 'coverage', items: [], total: 0, offset: 0, limit: 100 }));
    if (path === `/api/rows/${ID}/coverage/${RUN}/next` && next) return respond(ok(next));
    return respond({ status: 404, body: { message: 'nope' } });
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  const coverage = () => fetchMock.mock.calls.map((c) => c[0]).filter((url) => url.includes('/coverage/'));
  return {
    fetchMock,
    coverage,
    /** The queries of the `/next` requests, oldest first. */
    nexts: () => coverage().filter((url) => url.split('?')[0].endsWith('/next')).map((url) => url.split('?')[1] ?? '')
  };
}

function Page({ row = okRow }: { row?: RowSummary }) {
  const route = useRoute();
  if (route.view === 'coverage' || route.view === 'coverage-next')
    return <CoverageView rows={[row]} rowId={ID} query={route.view === 'coverage' ? route : {}} next={route.view === 'coverage-next'} plan={route.view === 'coverage-next' ? route : undefined} today={TODAY} />;
  if (route.view === 'reads' || route.view === 'reads-next')
    return <ReadsView rows={[okRow]} meta={meta} rowId={ID} runId={route.runId} query={route} next={route.view === 'reads-next'} plan={route.view === 'reads-next' ? route : undefined} today={TODAY} />;
  return null;
}

const hashOf = (frame: CoverageFrame) => (frame.run === null ? `#/r/${ID}/coverage/next` : `#/r/${ID}/run/${frame.run}/reads/next`);

function open(id: string, opts: Opts = {}) {
  const frame = loadFrame(id);
  window.location.hash = opts.hash ?? hashOf(frame);
  const api = serve(frame, opts);
  render(<Page row={opts.row} />);
  return { frame, ...api };
}

function deferred() {
  let release!: (reply: Reply) => void;
  const reply = new Promise<Reply>((resolve) => (release = resolve));
  return { reply, release };
}

const region = (name: string) => screen.findByRole('region', { name });
const text = (el: HTMLElement) => el.textContent!.replace(/\s+/g, ' ');
const rows = async () => within(await screen.findByRole('table', { name: 'Transitions' })).getAllByRole('row').slice(1);
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);
const tab = async (name: string) => within(await region('Transitions')).getByRole('button', { name: new RegExp(`^${name}`) });
const click = (el: HTMLElement) => act(() => void fireEvent.click(el));
const pill = () => document.querySelector('.cv .pill');
/** A tile's number and label, as one string. */
const tiles = async () => within(await region('Next run')).getAllByRole('listitem').map((t) => t.textContent);

const nextOf = (id: string) => loadFrame(id).responses.next!;
const serveNext = (next: CoverageNext) => (url: string) => (url.split('?')[0].endsWith('/next') ? ok(next) : undefined);

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('next-available', () => {
  it('asks for the newest audit’s plan only when the page is opened', async () => {
    const api = open('next-available', { hash: `#/r/${ID}/coverage` });
    const link = await screen.findByRole('link', { name: /See the plan ›/ });
    expect(api.nexts()).toEqual([]);
    window.location.hash = link.getAttribute('href')!;
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    await rows();
    expect(api.nexts()).toEqual(['bucket=picked']);
    expect(api.coverage().filter((u) => u.split('?')[0].endsWith('/next'))[0].split('?')[0]).toBe(`/api/rows/${ID}/coverage/${RUN}/next`);
  });

  it('asks for the plan of the newest audit with evidence, not of a newer one without', async () => {
    const { current } = loadFrame('next-available').responses;
    const missing = [{ runId: LATER, round: null, file: null, state: 'missing' as const, code: null }];
    const api = open('next-available', {
      row: { ...okRow, latest: { ...okRow.latest!, runId: LATER } },
      answer: (url) =>
        url === `/api/rows/${ID}/runs` ? ok(runList(true)) : url.endsWith('/coverage/current') ? ok({ ...current!, runs: { ...current!.runs, missing } }) : undefined
    });
    await rows();
    expect(runList(true).at(-1)!.runId).toBe(LATER);
    expect(api.coverage().filter((u) => u.includes('/next')).map((u) => u.split('?')[0])).toEqual([`/api/rows/${ID}/coverage/${RUN}/next`]);
  });

  it('asks for no files list when the page is opened directly', async () => {
    const api = open('next-available');
    await rows();
    expect(api.coverage().some((u) => u.includes('/files'))).toBe(false);
  });

  it('heads the plan with the way back and the run that planned it, and no comparison', async () => {
    open('next-available', { answer: serveNext({ ...nextOf('next-available'), comparison: { runId: LATER, result: 'differ', differingFiles: 2 } }) });
    await rows();
    const head = await region('Next run');
    expect(within(head).getByRole('link', { name: '‹ Coverage' })).toHaveAttribute('href', `#/r/${ID}/coverage`);
    expect(text(head)).toMatch(/what a deep audit would read, planned when the run of Thu 17 Dec · \d\d:\d\d ended/);
    expect(pill()).toBeNull();
    expect(screen.queryByRole('region', { name: 'Read so far' })).not.toBeInTheDocument();
  });

  it('shows the seven totals, the charge, the overlap and the new files', async () => {
    open('next-available');
    await rows();
    expect(await tiles()).toEqual(['96picked', '0changed', '0dependents', '58unread', '0stale', '38sample', '12deferred', '1,104skipped']);
    const head = text(await region('Next run'));
    expect(head).toContain('61 filesto read, each counted once3 shards · 7,420 unitscharge');
    expect(head).toContain('4,210 linesalready seen, may be read again');
    expect(head).toContain('0 filesgiven to two shards');
    expect(head).toContain('7 fileswith no earlier ledger entry');
    expect(head).toContain('7 dimensionsincremental · tests census only');
    expect(head).toContain(
      'The numbers in the tiles count a file once per dimension. Fixed when this run ended: later edits, merges and audits do not change it.'
    );
  });

  it('lists each file’s way from this run’s ledger to the next run, with why', async () => {
    open('next-available');
    const list = await rows();
    expect(list).toHaveLength(96);
    expect(cells(list[0])).toEqual(['server/lib/spawn.ts', 'bugs', '304 of 760 lines · listed', 'unread', '3', 'never credited: under half read']);
    expect(cells(list[1])).toEqual(['server/src/coverage/ledger.ts', 'security', '3,204 of 4,000 lines · read', 'sample', '2', 'routine re-check']);
    expect(cells(list[3])).toEqual(['server/src/runs/run-plan.ts', 'fe-be', 'no entry', 'unread', '1', 'no read recorded']);
    const pane = await region('Transitions');
    expect(text(pane)).toContain('96 in the list');
    expect(within(pane).queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument();
    expect((await tab('Picked')).textContent).toBe('Picked96');
    expect(await tab('Picked')).toHaveAttribute('aria-pressed', 'true');
    expect(within(pane).getByRole('group', { name: 'Files of the next run' })).toContainElement(await tab('Skipped'));
    // The table scrolls sideways and holds nothing else a keyboard could land on.
    expect(within(pane).getByRole('region', { name: 'Transitions table' })).toHaveAttribute('tabindex', '0');
    expect((await tab('Deferred')).textContent).toBe('Deferred12');
    expect((await tab('Skipped')).textContent).toBe('Skipped1,104');
  });

  it('gives the planner’s own reason codes words, and keeps an unknown one', async () => {
    const next = nextOf('next-available');
    const one = next.transitions.items[0];
    const items: Transition[] = [
      { ...one, path: 'a', reason: 'listed' },
      { ...one, path: 'b', reason: 'first_review', ledgerLines: null, disposition: null },
      { ...one, path: 'c', reason: 'sample' },
      { ...one, path: 'd', reason: 'content_change', shard: null },
      { ...one, path: 'e', reason: 'valid_skip', next: 'skipped' },
      { ...one, path: 'f', reason: 'some_new_code', ledgerLines: null, lines: null, disposition: 'read' },
      { ...one, path: 'g', reason: null }
    ];
    const keyed = items.map((item) => ({ ...item, fileKey: item.path }));
    open('next-available', { answer: serveNext({ ...next, transitions: { items: keyed, total: keyed.length, offset: 0, limit: 100 } }) });
    const list = await rows();
    expect(list.map((r) => cells(r)[5])).toEqual(
      ['never credited: under half read', 'no read recorded', 'routine re-check', 'counted as changed', 'already covered', 'some_new_code', '–']
    );
    expect(cells(list[3])[4]).toBe('–');
    expect(cells(list[5])[2]).toBe('read');
  });

  it('copies the check’s command exactly, under the line that says what AUDIT is', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    open('next-available');
    const check = await region('Check the preview');
    expect(text(check)).toContain('Runs no agents. Set AUDIT to the installed audit skill directory.');
    expect(text(check)).toContain(COMMAND);
    expect(text(check)).toContain('Exit 0: agrees. 1: differs. 2: stale or unavailable.');
    await click(within(check).getByRole('button', { name: 'Copy' }));
    expect(writeText.mock.calls).toEqual([[COMMAND]]);
  });

  it('asks again for a picked bucket or dimension, keeping the plan’s numbers and dropping the old rows', async () => {
    const held = deferred();
    const api = open('next-available', { answer: (url) => (url.includes('bucket=deferred') ? held.reply : undefined) });
    await rows();
    await click(await tab('Deferred'));
    await waitFor(() => expect(api.nexts()[1]).toBe('bucket=deferred'));
    expect(await tiles()).toHaveLength(8);
    expect(screen.queryByRole('table', { name: 'Transitions' })).not.toBeInTheDocument();
    const one = nextOf('next-available').transitions.items[0];
    const items: Transition[] = [{ ...one, path: 'late.ts', next: 'deferred', shard: null }];
    await act(async () => held.release(ok({ ...nextOf('next-available'), transitions: { items, total: 1, offset: 0, limit: 100 } })));
    expect((await rows()).map((r) => cells(r)[0])).toEqual(['late.ts']);
    expect(await tab('Deferred')).toHaveAttribute('aria-pressed', 'true');

    const box = within(await region('Transitions')).getByRole('combobox', { name: 'Dimension' });
    expect(within(box).getAllByRole('option').map((o) => o.textContent)).toEqual(['all', ...DIMS.filter((d) => d !== 'tests')]);
    act(() => void fireEvent.change(box, { target: { value: 'bugs' } }));
    await waitFor(() => expect(api.nexts().pop()).toBe('dim=bugs&bucket=deferred'));
    // The tabs' numbers are the whole plan's, so under a dimension they would read as that dimension's.
    expect((await tab('Picked')).textContent).toBe('Picked');
  });

  it('says so when the filters match nothing', async () => {
    open('next-available', { answer: serveNext({ ...nextOf('next-available'), transitions: { items: [], total: 0, offset: 0, limit: 100 } }) });
    expect(text(await region('Transitions'))).toContain('No files match.');
  });

  it('appends the next page under the count, then the rest, then drops the button', async () => {
    const next = nextOf('next-available');
    const one = next.transitions.items[0];
    const all = Array.from({ length: 230 }, (_, i) => ({ ...one, fileKey: `k:${i}`, path: `f/${i}.ts` }));
    const api = open('next-available', {
      answer: (url) => {
        const [path, query = ''] = url.split('?');
        if (!path.endsWith('/next')) return undefined;
        const offset = Number(new URLSearchParams(query).get('offset') ?? 0);
        return ok({ ...next, transitions: { items: all.slice(offset, offset + 100), total: 230, offset, limit: 100 } });
      }
    });
    await rows();
    const pane = await region('Transitions');
    expect(text(pane)).toContain('100 of 230');
    await click(within(pane).getByRole('button', { name: 'Show 100 more' }));
    await waitFor(async () => expect(await rows()).toHaveLength(200));
    expect(api.nexts()[1]).toBe('bucket=picked&offset=100');
    await click(within(pane).getByRole('button', { name: 'Show 30 more' }));
    await waitFor(async () => expect(await rows()).toHaveLength(230));
    expect(cells((await rows())[229])[0]).toBe('f/229.ts');
    expect(within(pane).queryByRole('button', { name: /^Show/ })).not.toBeInTheDocument();
  });

  it('keeps the loaded rows and the message when a further page fails, with no Retry', async () => {
    const next = nextOf('next-available');
    let failed = false;
    open('next-available', {
      answer: (url) => {
        if (!url.split('?')[0].endsWith('/next')) return undefined;
        if (!url.includes('offset=')) return ok({ ...next, transitions: { ...next.transitions, total: 97 } });
        const last = [{ ...next.transitions.items[0], fileKey: 'last', path: 'last.ts' }];
        if (failed) return ok({ ...next, transitions: { items: last, total: 97, offset: 96, limit: 100 } });
        failed = true;
        return { status: 400, body: { message: 'Bad page.' } };
      }
    });
    await rows();
    const pane = await region('Transitions');
    await click(within(pane).getByRole('button', { name: 'Show 1 more' }));
    await waitFor(() => expect(text(pane)).toContain('Bad page.'));
    expect(await rows()).toHaveLength(96);
    expect(within(pane).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await click(within(pane).getByRole('button', { name: 'Show 1 more' }));
    await waitFor(async () => expect(await rows()).toHaveLength(97));
  });

  it('keeps the loaded rows when a further page breaks, and Retry asks for that page alone', async () => {
    const next = nextOf('next-available');
    let broken = true;
    const api = open('next-available', {
      answer: (url) => {
        if (!url.split('?')[0].endsWith('/next')) return undefined;
        if (!url.includes('offset=')) return ok({ ...next, transitions: { ...next.transitions, total: 97 } });
        const last = [{ ...next.transitions.items[0], fileKey: 'last', path: 'last.ts' }];
        return broken ? { status: 500, body: { message: 'The page broke.' } } : ok({ ...next, transitions: { items: last, total: 97, offset: 96, limit: 100 } });
      }
    });
    await rows();
    const pane = await region('Transitions');
    await click(within(pane).getByRole('button', { name: 'Show 1 more' }));
    const alert = await within(pane).findByRole('alert');
    expect(alert).toHaveTextContent('The page broke.');
    expect(await rows()).toHaveLength(96);
    broken = false;
    const before = api.nexts().length;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(async () => expect(await rows()).toHaveLength(97));
    expect(api.nexts().slice(before)).toEqual(['bucket=picked&offset=96']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a plan that breaks on its first load shows its message, and Retry draws it', async () => {
    let broken = true;
    open('next-available', {
      answer: (url) => (broken && url.split('?')[0].endsWith('/next') ? { status: 500, body: { message: 'The plan broke.' } } : undefined)
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The plan broke.');
    broken = false;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await region('Next run')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The tab broke.' } }), 'The tab broke.'],
    ['a rejected fetch', () => Promise.reject(new TypeError('Failed to fetch')), 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('another tab that meets %s keeps the plan and offers Retry in its list', async (_, failure, message) => {
    let broken = true;
    open('next-available', { answer: (url) => (broken && url.includes('bucket=deferred') ? failure() : undefined) });
    await rows();
    await click(await tab('Deferred'));
    const pane = await region('Transitions');
    const alert = await within(pane).findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(await region('Next run')).toBeInTheDocument();
    broken = false;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(await rows()).not.toHaveLength(0);
  });

  it('words each mode, counting them where the dimensions differ and keeping an unknown code', async () => {
    const next = nextOf('next-available');
    const modeOf = ['delta', 'delta', 'full', 'sideways'];
    const dimensions = modeOf.map((mode, i) => ({ dim: DIMS[i], mode, reason: null, censusOnly: false }));
    open('next-available', { answer: serveNext({ ...next, assumptions: { ...next.assumptions, dimensions } }) });
    await rows();
    expect(text(await region('Next run'))).toContain('4 dimensions2 incremental · 1 full · 1 sideways');
  });

  it('names the dimensions a partial preview left out', async () => {
    const next = nextOf('next-available');
    open('next-available', {
      answer: serveNext({ ...next, assumptions: { ...next.assumptions, previewStatus: 'partial', reasons: [{ code: 'template_mismatch', dim: 'docs' }] } })
    });
    await rows();
    expect(text(await region('Next run'))).toContain('No preview for docs. The audit instructions changed during the audit.');
  });

  it('keeps the list’s filter on the way back to Coverage', async () => {
    open('next-available', { hash: `#/r/${ID}/coverage?dim=bugs` });
    window.location.hash = (await screen.findByRole('link', { name: /See the plan ›/ })).getAttribute('href')!;
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    expect(await screen.findByRole('link', { name: '‹ Coverage' })).toHaveAttribute('href', `#/r/${ID}/coverage?dim=bugs`);
  });
});

describe('next-unavailable', () => {
  it('shows the reason and the command in place of totals and files', async () => {
    open('next-unavailable');
    const head = await region('Next run');
    expect(within(head).getByRole('alert')).toHaveTextContent(
      'There is no preview for this run. Files changed while the preview was being planned. The next deep audit plans on its own when it starts.'
    );
    expect(within(head).queryAllByRole('listitem')).toHaveLength(0);
    expect(text(head)).not.toMatch(/\b0\b|charge|given to two shards|with no earlier|counted once|once per dimension/);
    expect(text(head)).not.toMatch(/dimension|census/);
    expect(screen.queryByRole('region', { name: 'Transitions' })).not.toBeInTheDocument();
    expect(text(await region('Check the preview'))).toContain(COMMAND);
  });
});

it('names no dimensions of a plan that has no totals', async () => {
  const next = nextOf('next-unavailable');
  const dimensions = nextOf('next-available').assumptions.dimensions.slice(0, 1);
  expect(dimensions).toHaveLength(1);
  open('next-unavailable', { answer: serveNext({ ...next, assumptions: { ...next.assumptions, dimensions } }) });
  const head = await region('Next run');
  await within(head).findByRole('alert');
  expect(text(head)).not.toMatch(/dimension|census/);
});

describe('several reasons for no preview', () => {
  const reasons = [
    { code: 'drift_during_planning', dim: null },
    { code: 'dimension_missing', dim: 'bugs' },
    { code: 'dimension_missing', dim: 'docs' }
  ];
  const words = 'Files changed while the preview was being planned. The audit’s own description of a dimension is gone.';

  it('says each once on the plan', async () => {
    const next = nextOf('next-unavailable');
    open('next-unavailable', { answer: serveNext({ ...next, assumptions: { ...next.assumptions, reasons } }) });
    expect(within(await region('Next run')).getByRole('alert')).toHaveTextContent(
      `There is no preview for this run. ${words} The next deep audit plans on its own when it starts.`
    );
  });

  it('says each once on the Coverage card', async () => {
    const current = loadFrame('next-unavailable').responses.current!;
    const preview = { ...current.preview!, status: 'unavailable', reasons, totals: null, files: null, shards: null };
    open('next-unavailable', {
      hash: `#/r/${ID}/coverage`,
      answer: (url) => (url === `/api/rows/${ID}/coverage/current` ? ok({ ...current, preview }) : undefined)
    });
    expect(text(await screen.findByRole('link', { name: /See the plan ›/ }))).toContain(`no plan saved${words}`);
  });
});

describe('next-match and next-differs', () => {
  it('says the later run planned the same', async () => {
    const api = open('next-match', { hash: `#/r/${ID}/run/${RUN}/reads/next?dim=bugs&confidence=both` });
    await rows();
    expect(pill()).toHaveTextContent('Matches the run of Fri 18 Dec');
    expect(pill()).toHaveClass('g');
    // The page's filters are about observed reads and do not reach the saved plan.
    expect(api.nexts()).toEqual(['bucket=picked']);
    expect(screen.getByRole('link', { name: '‹ Reads' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}/reads?dim=bugs&confidence=both`);
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /^17 Dec 2026 · \d\d:\d\d · deep · 6fbdf34$/ })).toBeInTheDocument();
    await waitFor(async () => expect(text(await region('Next run'))).toContain('3 shards · 7,420 units'));
  });

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The summary broke.' } }), 'The summary broke.'],
    ['a rejected fetch', () => Promise.reject(new TypeError('Failed to fetch')), 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('a run summary that meets %s keeps the plan, and its Retry brings the shard count', async (_, failure, message) => {
    let broken = true;
    const summary = `/api/rows/${ID}/coverage/${RUN}`;
    const api = open('next-match', { answer: (url) => (broken && url === summary ? failure() : undefined) });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    await rows();
    expect(text(await region('Next run'))).toContain('7,420 units');
    expect(text(await region('Next run'))).not.toContain('3 shards');
    broken = false;
    const before = api.coverage().length;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(async () => expect(text(await region('Next run'))).toContain('3 shards · 7,420 units'));
    expect(api.coverage().slice(before)).toEqual([summary]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stays on the plan when a link names an agent without the toggle that counts it', async () => {
    const summary = loadFrame('next-match').responses.summary!;
    const agent = summary.dimensions[0].shards[0].agent!;
    const retry = { ...agent, agentId: 'retry1', accepted: false, attempt: 2 };
    const dimensions = summary.dimensions.map((d, i) =>
      i === 0 ? { ...d, shards: d.shards.map((s, k) => (k === 0 ? { ...s, otherAttempts: [retry] } : s)) } : d
    );
    const hash = `#/r/${ID}/run/${RUN}/reads/next?agent=retry1`;
    open('next-match', { hash, answer: (url) => (url.split('?')[0] === `/api/rows/${ID}/coverage/${RUN}` ? ok({ ...summary, dimensions }) : undefined) });
    await rows();
    await waitFor(async () => expect(text(await region('Next run'))).toContain('3 shards'));
    await act(async () => undefined);
    expect(window.location.hash).toBe(hash);
  });

  it('says how many files the later run planned differently', async () => {
    open('next-differs');
    await rows();
    expect(pill()).toHaveTextContent('Differs from the run of Fri 18 Dec · 2 files');
    expect(pill()).toHaveClass('a');
  });

  it('counts one differing file, and none when only a dimension differs', async () => {
    const next = nextOf('next-differs');
    open('next-differs', { answer: serveNext({ ...next, comparison: { runId: LATER, result: 'differ', differingFiles: 1 } }) });
    await rows();
    expect(pill()!.textContent).toBe('Differs from the run of Fri 18 Dec · 1 file');
    cleanup();
    open('next-differs', { answer: serveNext({ ...next, comparison: { runId: LATER, result: 'differ', differingFiles: 0 } }) });
    await rows();
    expect(pill()!.textContent).toBe('Differs from the run of Fri 18 Dec');
  });

  it('draws no pill when no later run had the same inputs', async () => {
    open('next-match', { answer: serveNext({ ...nextOf('next-match'), comparison: null }) });
    await rows();
    expect(pill()).toBeNull();
  });

  it('keeps the plan on screen when another run is picked from the header', async () => {
    open('next-match');
    await rows();
    expect(screen.getByRole('link', { name: 'Older run' })).toHaveAttribute('href', `#/r/${ID}/run/${OLDER}/reads/next`);
  });

  it('is what “What it planned next ›” opens', async () => {
    const api = open('next-match', { hash: `#/r/${ID}/run/${RUN}/reads` });
    const link = await screen.findByRole('link', { name: 'What it planned next ›' });
    expect(api.nexts()).toEqual([]);
    window.location.hash = link.getAttribute('href')!;
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    await rows();
    expect(api.nexts()).toEqual(['bucket=picked']);
  });
});

describe('states of the plan', () => {
  const TOO_LARGE = { rows: 200001, limit: 200000, runs: 1, fit: 0 };
  const nextOnly = (reply: Reply) => (url: string) => (url.split('?')[0].endsWith('/next') ? reply : undefined);
  const unread = (status: CoverageNext['status'], code: string | null = null, more: Partial<CoverageNext> = {}): Reply =>
    ok({ ...nextOf('next-available'), totals: null, transitions: { items: [], total: 0, offset: 0, limit: 100 }, status, code, ...more });

  it.each(['next-available', 'next-match'])('takes a 503 with Retry in place of the plan (%s)', async (id) => {
    let busy = true;
    const refused = { status: 503, body: { message: 'The database is busy.', code: 'busy' } };
    open(id, { answer: (url) => (busy && url.split('?')[0].endsWith('/next') ? refused : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The database is busy.');
    expect(screen.queryByRole('region', { name: 'Next run' })).not.toBeInTheDocument();
    busy = false;
    await click(screen.getByRole('button', { name: 'Retry' }));
    expect(await rows()).toHaveLength(96);
  });

  it.each([
    ['pending', unread('pending'), 'Evidence for this run is waiting to be ingested.', true],
    ['rejected', unread('rejected', 'bad_digest'), 'This run’s evidence was rejected (bad_digest).', false],
    ['unsupported-schema', unread('unsupported-schema', 'newer'), 'The evidence database has an unsupported schema (newer).', false],
    ['range-too-large', unread('range-too-large', null, { tooLarge: TOO_LARGE }),
      'This plan holds too much evidence to read at once.' +
        'The audit, together with any later plan it is compared with, holds over 200,000 evidence rows.', false],
    ['missing', unread('missing'), 'No local read history', false],
    ['removed', unread('removed', null, { removedAt: '2026-12-28T10:00:00.000Z' }), 'This run’s was removed on 28 Dec 2026.', false]
  ])('shows the %s notice and no totals', async (_status, reply, words, retry) => {
    open('next-available', { answer: nextOnly(reply) });
    await waitFor(() => expect(text(document.body)).toContain(words));
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.queryByRole('region', { name: 'Check the preview' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' }) !== null).toBe(retry);
  });

  it('shows another error’s message', async () => {
    open('next-available', { answer: nextOnly({ status: 400, body: { message: 'Bad filter.' } }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('Bad filter.');
  });

  it('asks for no plan of a run that keeps no evidence', async () => {
    const api = open('next-match', { hash: `#/r/${ID}/run/quick1/reads/next`, answer: (url) =>
      url === `/api/rows/${ID}/runs` ? ok([{ ...runList(false)[0], runId: 'quick1', tier: 'quick', inCoverage: false }])
      : url === `/api/rows/${ID}/runs/quick1` ? ok({ runDay: '2026-12-01', run: { runId: 'quick1', tier: 'quick' } })
      : undefined });
    expect(await screen.findByRole('heading', { name: 'Summary only' })).toBeInTheDocument();
    expect(api.nexts()).toEqual([]);
  });
});

describe('the tab and the dimension in the address', () => {
  it.each([
    ['Coverage', 'next-available', `#/r/${ID}/coverage/next`, '?bucket=deferred&planDim=bugs', '‹ Coverage', `#/r/${ID}/coverage`],
    ['Run › Reads', 'next-match', `#/r/${ID}/run/${RUN}/reads/next?dim=tests`, '&bucket=deferred&planDim=bugs', '‹ Reads', `#/r/${ID}/run/${RUN}/reads?dim=tests`]
  ])('keeps both through a reload under %s, and gives neither to the way back', async (_page, frame, hash, added, back, list) => {
    const first = open(frame, { hash });
    await rows();
    const before = window.history.length;
    await click(await tab('Deferred'));
    await waitFor(() => expect(first.nexts().at(-1)).toBe('bucket=deferred'));
    act(() => void fireEvent.change(within(document.querySelector('[aria-label="Transitions"]') as HTMLElement).getByRole('combobox', { name: 'Dimension' }), { target: { value: 'bugs' } }));
    await waitFor(() => expect(first.nexts().at(-1)).toBe('dim=bugs&bucket=deferred'));
    expect(window.location.hash).toBe(`${hash}${added}`);
    // A pick is a step the browser's Back undoes.
    expect(window.history.length).toBe(before + 2);
    cleanup();

    const again = open(frame, { hash: window.location.hash });
    await rows();
    expect(again.nexts()).toEqual(['dim=bugs&bucket=deferred']);
    expect(await tab('Deferred')).toHaveAttribute('aria-pressed', 'true');
    expect(within(await region('Transitions')).getByRole('combobox', { name: 'Dimension' })).toHaveValue('bugs');
    expect(screen.getByRole('link', { name: back })).toHaveAttribute('href', list);

    await click(await tab('Picked'));
    await waitFor(() => expect(window.location.hash).toBe(`${hash}${added.replace('bucket=deferred&', '')}`));
    await waitFor(() => expect(again.nexts().at(-1)).toBe('dim=bugs&bucket=picked'));
  });

  it('never sends the Reads list’s own dimension to the plan', async () => {
    const api = open('next-match', { hash: `#/r/${ID}/run/${RUN}/reads/next?dim=bugs` });
    await rows();
    expect(api.nexts()).toEqual(['bucket=picked']);
  });
});

describe('while an audit waits to be ingested', () => {
  afterEach(() => jest.useRealTimers());

  it.each([['Coverage', 'next-available'], ['Reads', 'next-match']])('the plan follows the summary’s evidence, from %s', async (_, id) => {
    jest.useFakeTimers();
    const { current, summary, next } = loadFrame(id).responses;
    const waiting = { runId: OLDER, round: null, file: null, state: 'pending' as const, code: null };
    let done = false;
    const api = open(id, {
      answer: (url) => {
        const snapshot = done ? 's2' : 's1';
        const path = url.split('?')[0];
        if (path.endsWith('/next')) return ok({ ...next!, snapshot });
        const page = path.endsWith('/coverage/current') ? current! : path.endsWith(`/coverage/${RUN}`) ? summary! : undefined;
        return page && ok({ ...page, snapshot, runs: { ...page.runs, missing: done ? [] : [waiting] } });
      }
    });
    await act(() => jest.advanceTimersByTimeAsync(1000));
    expect(api.nexts()).toHaveLength(1);
    done = true;
    await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS * 20));
    expect(api.nexts()).toHaveLength(2);
  });
});

describe('late answers', () => {
  const next = () => nextOf('next-available');
  const named = (names: string[], offset = 0, total = 4) =>
    ok({ ...next(), transitions: { items: names.map((path) => ({ ...next().transitions.items[0], fileKey: path, path })), total, offset, limit: 100 } });
  const paths = async () => (await rows()).map((r) => cells(r)[0]);

  it('drops a further page when a new audit restarted the list meanwhile', async () => {
    const page = deferred();
    let refreshed = false;
    window.location.hash = `#/r/${ID}/coverage/next`;
    serve(loadFrame('next-available'), {
      answer: (url) => {
        const [path, query = ''] = url.split('?');
        if (!path.endsWith('/next')) return undefined;
        if (query.includes('offset=')) return page.reply;
        return refreshed ? named(['new/0', 'new/1']) : named(['old/0', 'old/1']);
      }
    });
    const view = (runCount: number) => <CoverageView rows={[{ ...okRow, runCount }]} rowId={ID} query={{}} next today={TODAY} />;
    const { rerender } = render(view(12));
    await rows();
    await click(screen.getByRole('button', { name: 'Show 2 more' }));
    refreshed = true;
    await act(async () => rerender(view(13)));
    await waitFor(async () => expect(await paths()).toEqual(['new/0', 'new/1']));
    await act(async () => page.release(named(['old/2', 'old/3'], 2)));
    expect(await paths()).toEqual(['new/0', 'new/1']);
  });

  it('ignores an earlier tab’s answer that arrives after a later one’s', async () => {
    const deferredTab = deferred();
    const api = open('next-available', {
      answer: (url) =>
        url.includes('bucket=deferred') ? deferredTab.reply : url.includes('bucket=skipped') ? named(['skipped.ts'], 0, 1) : undefined
    });
    await rows();
    await click(await tab('Deferred'));
    // The pick goes through the hash, whose event is a task of its own: the second pick waits until the first one has asked.
    await waitFor(() => expect(api.nexts()).toContain('bucket=deferred'));
    await click(await tab('Skipped'));
    await waitFor(async () => expect(await paths()).toEqual(['skipped.ts']));
    await act(async () => deferredTab.release(named(['deferred.ts'], 0, 1)));
    expect(await paths()).toEqual(['skipped.ts']);
  });
});

describe('routes', () => {
  it.each(['coverage/next', `run/${RUN}/reads/next`])('draws Next run at %s', async (path) => {
    const registry = { registry: { readable: true }, rows: [okRow] };
    const frame = loadFrame(path.startsWith('coverage') ? 'next-available' : 'next-match');
    serve(frame, {
      answer: (url) => (url === '/api/meta' ? ok(meta) : url === '/api/rows' ? ok(registry) : url === '/api/settings' ? ok(DEFAULT_BOARD_SETTINGS) : undefined)
    });
    window.location.hash = `#/r/${ID}/${path}`;
    render(<App />);
    expect(await region('Next run')).toBeInTheDocument();
  });
});
