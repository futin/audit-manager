/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from '../../client/src/App';
import { COVERAGE_REASK_MS } from '../../client/src/hooks/useCoverage';
import { useRoute } from '../../client/src/lib/route';
import { CoverageView } from '../../client/src/views/Coverage/CoverageView';
import type { CoverageFiles } from '../../shared/coverage';
import type { Meta, RowSummary, RunListItem } from '../../shared/types';
import { DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import { BANDS } from '../bands';
import { inCoverage, loadFrame, type CoverageFrame, type FrameRun } from './fixtures/coverage-frames';

const ID = 'cad';
const TODAY = '2026-12-22';
const BASE = `/api/rows/${ID}/coverage/current`;
const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 6, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };

const RUNS = (JSON.parse(readFileSync(join(__dirname, 'fixtures', 'coverage-runs.json'), 'utf8')) as { runs: FrameRun[] }).runs.slice(1);
const runList = (runs: FrameRun[]) => runs.map((r) => ({ runId: r.runId, runDay: r.day, tier: r.tier, imported: r.imported, inCoverage: inCoverage(r) }) as RunListItem);

const okRow = (over: Partial<RowSummary> = {}): RowSummary => ({
  id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
  latest: { runId: RUNS[0].runId, open: { C: 0, I: 0, M: 2 } }, repoState: null, runCount: 12, mdOnly: 0, unreadable: [], ...over
});

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const respond = ({ status, body }: Reply) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, text: () => Promise.resolve(JSON.stringify(body)) });

/** Serves a frame's answers. `answer` overrides one request; a promise it returns is answered when the test settles it. */
function serve(frame: CoverageFrame, opts: { runs?: RunListItem[]; answer?(url: string): Reply | Promise<Reply> | undefined } = {}) {
  const { current, files, file } = frame.responses;
  const fetchMock = jest.fn((url: string) => {
    const own = opts.answer?.(url);
    if (own) return Promise.resolve(own).then(respond);
    if (url === `/api/rows/${ID}/runs`) return respond(ok(opts.runs ?? runList(RUNS)));
    if (frame.error && url.startsWith(BASE)) return respond(frame.error);
    if (url === BASE && current) return respond(ok(current));
    if (url.startsWith(`${BASE}/file?`) && file) return respond(ok(file));
    if (url.startsWith(`${BASE}/files`) && files) return respond(ok(files[0]));
    if (url.startsWith(`${BASE}/files`)) return respond(ok({ status: current?.status, code: current?.code, sort: 'coverage', items: [], total: 0, offset: 0, limit: 100 }));
    return respond({ status: 404, body: { message: 'nope' } });
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return {
    fetchMock,
    coverage: () => fetchMock.mock.calls.map((c) => c[0]).filter((url) => url.includes('/coverage/'))
  };
}

function Page({ row }: { row: RowSummary }) {
  const route = useRoute();
  const file = route.view === 'coverage-file' ? route : undefined;
  return <CoverageView rows={[row]} rowId={ID} query={route.view === 'coverage' ? route : file ?? {}} file={file} next={route.view === 'coverage-next'} today={TODAY} />;
}

function open(id: string, opts: Parameters<typeof serve>[1] & { row?: RowSummary; query?: string } = {}) {
  const frame = loadFrame(id);
  const query = opts.query ?? frame.query;
  window.location.hash = `#/r/${ID}/coverage${query ? `?${query}` : ''}`;
  const api = serve(frame, opts);
  const view = render(<Page row={opts.row ?? okRow()} />);
  // A further audit of the repo, as the rows refetch brings it: what makes the page ask again.
  const newAudit = () => view.rerender(<Page row={okRow({ runCount: 13 })} />);
  return { frame, newAudit, ...api };
}

/** What every route of a repo answers while its `audits/` cannot be read. */
const UNREADABLE = { status: 500, body: { message: "This repo's run records could not be read (audits/: could not read the folder — EMFILE).", code: 'records-unreadable' } };

function deferred() {
  let release!: (reply: Reply) => void;
  const reply = new Promise<Reply>((resolve) => (release = resolve));
  return { reply, release };
}

/** What an element says without its tooltips and white space, to compare with the board that draws it. */
const drawnText = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('[role="tooltip"]').forEach((tip) => tip.remove());
  return copy.textContent!.replace(/\s+/g, '');
};
const board = new DOMParser().parseFromString(readFileSync(join(__dirname, '../../docs/design/mockups/html/Coverage.html'), 'utf8'), 'text/html');
const drawn = (id: string, part: string) => drawnText(board.getElementById(id)!.querySelector(part)!);

/** The tab comes back to the front. */
const showTab = () => act(() => void fireEvent(document, new Event('visibilitychange')));
/** What a request that never reached the board answers. */
const unreachable = (): Promise<Reply> => Promise.reject(new TypeError('Failed to fetch'));

const region = (name: string) => screen.findByRole('region', { name });
const fileRows = async () => within(await screen.findByRole('table', { name: 'Files' })).getAllByRole('row').slice(1);
const loadedRows = async () => {
  await waitFor(async () => expect((await fileRows()).length).toBeGreaterThan(0));
  return fileRows();
};
const rowFor = async (path: string) => (await screen.findByRole('link', { name: path })).closest('tr')!;
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);
const text = (el: HTMLElement) => el.textContent!.replace(/\s+/g, ' ');
const dimensionRows = async () => within(await screen.findByRole('table', { name: 'Dimensions' })).getAllByRole('row').slice(1);

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('coverage-now', () => {
  it('asks for current coverage and its first files page only, with no date, range, loop or version control', async () => {
    const api = open('coverage-now');
    await loadedRows();
    expect(api.coverage().sort()).toEqual([BASE, `${BASE}/files`]);
    expect(screen.queryByRole('button', { name: /\bruns?$|Last \d+|2026/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/loop|version/i)).not.toBeInTheDocument();
    const tabs = screen.getByRole('navigation', { name: 'Repo views' });
    expect(within(tabs).getByRole('link', { name: 'Coverage' })).toHaveAttribute('href', `#/r/${ID}/coverage`);
    expect(within(tabs).getByRole('link', { name: 'Coverage' })).toHaveClass('on');
  });

  it('shows the share, the counts, the audits added up and that all have evidence', async () => {
    open('coverage-now');
    const read = text(await region('Read so far'));
    expect(read).toContain('the last 10 deep audits together, 1 Dec to 17 Dec');
    expect(read).toContain('all 10 have evidence');
    expect(read).toContain('83%');
    expect(read).toContain('51,900 of 62,480 lines');
    expect(read).toContain('524 of 530 files opened');
    expect(read).toContain('6 files never opened');
    expect(read).toContain('A file that changed after an audit read it counts as unread again.');
    expect(read).not.toContain('≥');
    expect(read).not.toContain('older audit');
  });

  it('lists the dimensions in the answer order, the script-counted one with its sentence', async () => {
    open('coverage-now');
    const rows = await dimensionRows();
    expect(rows.map((r) => cells(r)[0])).toEqual(['bugs', 'runtime', 'docs', 'architecture', 'security', 'fe-be', 'db', 'tests']);
    expect(cells(rows[0]).slice(2)).toEqual(['64%', '33,480 of 52,310', '309 of 398', '17 Dec']);
    expect(cells(rows[6]).slice(2)).toEqual(['96%', '2,310 of 2,410', '22 of 22', '14 Dec']);
    expect(cells(rows[7])).toEqual(['tests', 'Counted by a script, not read by an auditor.']);
  });

  it('says what the next deep audit would read and links to the plan', async () => {
    open('coverage-now');
    const link = await screen.findByRole('link', { name: /Next deep audit/ });
    expect(text(link)).toContain('would read 61 files · counted per dimension: 58 unread, 38 re-checked, 12 still wait');
    expect(text(link)).toContain('See the plan ›');
    expect(text(link)).not.toContain('planned by');
    expect(link).toHaveAttribute('href', `#/r/${ID}/coverage/next`);
    expect(screen.queryByText(/the run of/)).not.toBeInTheDocument();
  });

  it('lists the files, least read first, with chip counts, the +N decisions and a legend', async () => {
    const api = open('coverage-now');
    const files = await region('Files');
    await loadedRows();
    expect(text(files)).toContain('530 in scope · least read first');
    expect(within(files).getByRole('button', { name: /^Stuck/ })).toHaveTextContent('Stuck 4');
    expect(within(files).getByRole('button', { name: /^Reassigned unchanged/ })).toHaveTextContent('64');
    expect(within(files).getByRole('button', { name: /^Missing evidence/ })).toHaveTextContent('0');
    const head = within(files).getAllByRole('columnheader').map((h) => h.textContent);
    expect(head).toEqual(['File', 'Lines, 1 to end', 'Lines', 'Read ↑', 'Never read', 'Audits', 'Next']);
    const print = await rowFor('client/src/views/Board/BoardPrint.tsx');
    expect(cells(print).slice(2, 6)).toEqual(['310', '0%', '310', '0']);
    expect(cells(print)[6]).toContain('unread');
    expect(cells(print)[6]).toContain('+2');
    // The list is sorted by Read, so its figures are the bold ones.
    expect([...print.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['0%']);
    const more = within(print).getByText('+2');
    // The tooltip's numbers are reachable from the keyboard too.
    expect(more).toHaveAttribute('tabindex', '0');
    expect(within(print).getByRole('tooltip', { hidden: true })).toHaveTextContent('bugs: unread · runtime: skipped · security: skipped');
    expect(within(await rowFor('bin/migrate-home.ts')).queryByText(/^\+\d/)).not.toBeInTheDocument();
    expect(within(print).getByRole('link')).toHaveAttribute('href', `#/r/${ID}/coverage/file?v=7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44%3A401`);
    expect(within(print).getByRole('img', { name: 'Line bands: 100% never read' })).toBeInTheDocument();
    expect(text(files)).toContain('100 of 530');
    expect(within(files).getByRole('button', { name: 'Show 100 more' })).toBeInTheDocument();
    for (const word of ['never read', 'once', '2–3×', '4–9×', '10×+']) expect(within(files).getByRole('list', { name: 'Line bands' })).toHaveTextContent(word);
    expect(within(files).getByRole('list', { name: 'Line bands' })).not.toHaveTextContent('unknown');
    expect(api.coverage()).toHaveLength(2);
  });

  it('bolds the column the list is sorted by, whichever it is', async () => {
    open('coverage-now', { query: 'sort=lines' });
    const print = await rowFor('client/src/views/Board/BoardPrint.tsx');
    expect([...print.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['310']);
  });

  it('appends the next page, keeping what was loaded', async () => {
    const first = loadFrame('coverage-now').responses.files![0];
    const next: CoverageFiles = { ...first, offset: 100, items: first.items.map((f, i) => ({ ...f, fileKey: `${f.fileKey}0${i}`, path: `second/${i}.ts` })) };
    const api = open('coverage-now', { answer: (url) => (url === `${BASE}/files?offset=100` ? ok(next) : undefined) });
    await loadedRows();
    fireEvent.click(screen.getByRole('button', { name: 'Show 100 more' }));
    await screen.findByRole('link', { name: 'second/99.ts' });
    expect(await fileRows()).toHaveLength(200);
    expect(text(await region('Files'))).toContain('200 of 530');
    expect(api.coverage()).toContain(`${BASE}/files?offset=100`);
  });

  it('keeps the loaded rows when the next page is refused, and Retry asks for that page again', async () => {
    const busy = loadFrame('coverage-503-busy').error!;
    const first = loadFrame('coverage-now').responses.files![0];
    let refused = true;
    const api = open('coverage-now', {
      answer: (url) => {
        if (url !== `${BASE}/files?offset=100`) return undefined;
        return refused ? busy : ok({ ...first, offset: 100, items: [{ ...first.items[0], fileKey: 'x', path: 'late.ts' }] });
      }
    });
    await loadedRows();
    fireEvent.click(screen.getByRole('button', { name: 'Show 100 more' }));
    await screen.findByText(busy.body.message);
    expect(screen.queryByRole('region', { name: 'Read so far' })).not.toBeInTheDocument();
    refused = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('link', { name: 'late.ts' });
    expect(await fileRows()).toHaveLength(101);
    expect(api.coverage().filter((u) => u === `${BASE}/files`)).toHaveLength(1);
  });

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The page broke.' } }), 'The page broke.'],
    ['a rejected fetch', unreachable, 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('“Show 100 more” that meets %s keeps the page, the rows and the button, and Retry asks for that page alone', async (_, failure, message) => {
    const first = loadFrame('coverage-now').responses.files![0];
    let broken = true;
    const api = open('coverage-now', {
      answer: (url) => {
        if (url !== `${BASE}/files?offset=100`) return undefined;
        return broken ? failure() : ok({ ...first, offset: 100, items: [{ ...first.items[0], fileKey: 'x', path: 'late.ts' }] });
      }
    });
    await loadedRows();
    const files = await region('Files');
    fireEvent.click(within(files).getByRole('button', { name: 'Show 100 more' }));
    const alert = await within(files).findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(await fileRows()).toHaveLength(100);
    expect(text(files)).toContain('100 of 530');
    expect(within(files).getByRole('button', { name: 'Show 100 more' })).toBeEnabled();
    expect(screen.getByRole('region', { name: 'Read so far' })).toBeInTheDocument();
    broken = false;
    const before = api.coverage().length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('link', { name: 'late.ts' });
    expect(await fileRows()).toHaveLength(101);
    expect(api.coverage().slice(before)).toEqual([`${BASE}/files?offset=100`]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a list that cannot be loaded shows its error alone: no rows, not the old ones either, and no “No files match.”', async () => {
    let broken = false;
    open('coverage-now', { answer: (url) => (broken && url.startsWith(`${BASE}/files`) ? { status: 500, body: { message: 'The list broke.' } } : undefined) });
    await loadedRows();
    broken = true;
    const files = await region('Files');
    fireEvent.click(within(files).getByRole('button', { name: /^Lines/ }));
    const alert = await within(files).findByRole('alert');
    expect(alert).toHaveTextContent('The list broke.');
    expect(files.querySelector('table')).toBeNull();
    expect(files).not.toHaveTextContent('No files match.');
    expect(screen.getByRole('region', { name: 'Read so far' })).toBeInTheDocument();
    broken = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await loadedRows()).toHaveLength(100);
  });

  it('keeps the page when a refresh of the summary fails, with one message and its Retry', async () => {
    let broken = false;
    const api = open('coverage-now', { answer: (url) => (broken && url === BASE ? { status: 500, body: { message: 'The summary broke.' } } : undefined) });
    await loadedRows();
    broken = true;
    await act(async () => api.newAudit());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The summary broke.');
    expect(await region('Read so far')).toBeInTheDocument();
    expect(await loadedRows()).toHaveLength(100);
    broken = false;
    const before = api.coverage().length;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(api.coverage().slice(before)).toEqual([BASE]);
  });

  it.each([
    ['the runs list alone', (url: string) => url === `/api/rows/${ID}/runs`],
    ['the runs list and the summary', (url: string) => url === `/api/rows/${ID}/runs` || url === BASE]
  ])('keeps the page when the run records cannot be read for %s, with one message whose Retry clears it', async (_, meets) => {
    let broken = false;
    const api = open('coverage-now', { answer: (url) => (broken && meets(url) ? UNREADABLE : undefined) });
    await loadedRows();
    broken = true;
    await act(async () => api.newAudit());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(UNREADABLE.body.message);
    expect(await region('Read so far')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No deep audits yet' })).not.toBeInTheDocument();
    broken = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(await region('Read so far')).toBeInTheDocument();
  });

  it('says so beside “No deep audits yet” when the runs list that said it could not be read again', async () => {
    let broken = false;
    const api = open('coverage-no-audits', { runs: [], answer: (url) => (broken && url === `/api/rows/${ID}/runs` ? UNREADABLE : undefined) });
    await screen.findByRole('heading', { name: 'No deep audits yet' });
    broken = true;
    await act(async () => api.newAudit());
    expect(within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});

describe('Read so far variants', () => {
  it('coverage-one-audit names the one audit', async () => {
    open('coverage-one-audit', { runs: runList([RUNS[0]]) });
    const read = text(await region('Read so far'));
    expect(read).toContain('one deep audit, 17 Dec');
    expect(read).toContain('has evidence');
    expect(read).not.toContain('all 1');
    expect(read).toContain('118 files never opened');
  });

  it('coverage-missing-runs gives lower bounds, and “2 missing ›” opens the line naming and linking both', async () => {
    open('coverage-missing-runs');
    const pane = await region('Read so far');
    const read = text(pane);
    expect(read).toContain('8 of 10 have evidence');
    expect(read).toContain('≥ 79%');
    expect(read).toContain('≥ 49,300 of 62,480 lines');
    expect(read).toContain('≥ 522 of 530 files opened');
    expect(read).toContain('8 files with no read known');
    expect(read).not.toContain('never opened');
    expect(within(pane).queryByText(/No evidence for/)).not.toBeInTheDocument();
    const toggle = within(pane).getByRole('button', { name: '2 missing ›' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(text(pane)).toContain('No evidence for Sat 12 Dec · 11:20, Sat 5 Dec · 08:50 · waiting. What they read is not counted.');
    expect(within(pane).getByRole('link', { name: 'Sat 12 Dec · 11:20' })).toHaveAttribute('href', `#/r/${ID}/run/20261212T102000-93fe11d`);
    expect(within(pane).getByRole('link', { name: 'Sat 5 Dec · 08:50' })).toHaveAttribute('href', `#/r/${ID}/run/20261205T075000-71a0c5f`);
  });

  it('marks a rejected audit in the missing line', async () => {
    const current = loadFrame('coverage-missing-runs').responses.current!;
    const missing = [{ ...current.runs.missing[0], state: 'rejected' as const, code: 'digest-mismatch' }];
    open('coverage-missing-runs', { answer: (url) => (url === BASE ? ok({ ...current, runs: { ...current.runs, missing } }) : undefined) });
    fireEvent.click(await screen.findByRole('button', { name: '1 missing ›' }));
    expect(text(await region('Read so far'))).toContain('No evidence for Sat 12 Dec · 11:20 · rejected. What it read is not counted.');
  });

  it('marks a removed audit in the missing line', async () => {
    const current = loadFrame('coverage-missing-runs').responses.current!;
    const missing = [{ ...current.runs.missing[0], state: 'removed' as const, code: null, removedAt: '2026-12-28T10:00:00.000Z' }];
    open('coverage-missing-runs', { answer: (url) => (url === BASE ? ok({ ...current, runs: { ...current.runs, missing } }) : undefined) });
    fireEvent.click(await screen.findByRole('button', { name: '1 missing ›' }));
    expect(text(await region('Read so far'))).toContain('No evidence for Sat 12 Dec · 11:20 · removed. What it read is not counted.');
  });

  it('coverage-newest-rejected names the rejected audit and the one that planned the next', async () => {
    const { runs } = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'coverage-runs.json'), 'utf8')) as { runs: FrameRun[] };
    open('coverage-newest-rejected', { runs: runList(runs) });
    fireEvent.click(await screen.findByRole('button', { name: '1 missing ›' }));
    expect(drawnText(await region('Read so far'))).toBe(drawn('coverage-newest-rejected', 'section'));
    const next = drawnText(await screen.findByRole('link', { name: /Next deep audit/ }));
    expect(next).toBe(drawn('coverage-newest-rejected', 'a.pane'));
    expect(next).toContain('plannedbytheauditof17Dec');
  });

  it('coverage-left-out says how many older audits were not added', async () => {
    open('coverage-left-out');
    const read = text(await region('Read so far'));
    expect(read).toContain('the last 4 deep audits together, 12 Dec to 17 Dec');
    expect(read).toContain('6 older audits hold too much evidence to add as well. A file that changed');
  });

  it('coverage-files-unknown reads “No read”, “≥” per partial row and draws unknown bands', async () => {
    open('coverage-files-unknown');
    const files = await region('Files');
    await loadedRows();
    const head = within(files).getAllByRole('columnheader').map((h) => h.textContent);
    expect(head).toContain('No read');
    expect(head).not.toContain('Never read');
    const row = await rowFor('server/db/events.ts');
    expect(cells(row)[3]).toBe('≥ 45%');
    expect(within(row).getByRole('img', { name: /unknown/ })).toBeInTheDocument();
    expect(within(row).queryByRole('img', { name: /never read/ })).not.toBeInTheDocument();
    expect(within(files).getByRole('list', { name: 'Line bands' })).toHaveTextContent('unknown');
  });
});

describe('By dimension', () => {
  it('coverage-dimension picks one: the files and chip counts follow, the numbers above stay, and picking again clears', async () => {
    const picked = loadFrame('coverage-dimension').responses.files![0];
    const api = open('coverage-now', { answer: (url) => (url === `${BASE}/files?dim=security` ? ok(picked) : undefined) });
    await loadedRows();
    const before = text(await region('Read so far'));
    const button = within(await screen.findByRole('table', { name: 'Dimensions' })).getByRole('button', { name: 'security' });
    fireEvent.click(button);
    await waitFor(async () => expect(text(await region('Files'))).toContain('286 match · least read first'));
    expect(window.location.hash).toBe(`#/r/${ID}/coverage?dim=security`);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    const files = await region('Files');
    expect(within(files).getByRole('combobox', { name: 'Dimension' })).toHaveValue('security');
    expect(within(files).getByRole('button', { name: /^Stuck/ })).toHaveTextContent('Stuck 1');
    expect(within(files).getByRole('button', { name: /^Reassigned unchanged/ })).toHaveTextContent('14');
    // With a dimension picked, a row shows that dimension's decision alone.
    expect(within(files).queryByText(/^\+\d/)).not.toBeInTheDocument();
    expect(text(await region('Read so far'))).toBe(before);
    fireEvent.click(button);
    await waitFor(async () => expect(text(await region('Files'))).toContain('530 in scope'));
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(api.coverage().filter((u) => u === BASE)).toHaveLength(1);
  });

  it('keeps the newest dimension’s files when an older answer lands late', async () => {
    const page = (path: string): CoverageFiles => {
      const base = loadFrame('coverage-dimension').responses.files![0];
      return { ...base, total: 1, items: [{ ...base.items[0], path }] };
    };
    let release!: (reply: Reply) => void;
    const late = new Promise<Reply>((resolve) => (release = resolve));
    open('coverage-now', {
      answer: (url) => (url === `${BASE}/files?dim=security` ? late : url === `${BASE}/files?dim=db` ? ok(page('server/db/kept.ts')) : undefined)
    });
    await loadedRows();
    const table = screen.getByRole('table', { name: 'Dimensions' });
    fireEvent.click(within(table).getByRole('button', { name: 'security' }));
    await act(async () => undefined);
    fireEvent.click(within(table).getByRole('button', { name: 'db' }));
    await screen.findByRole('link', { name: 'server/db/kept.ts' });
    await act(async () => release(ok(page('security/late.ts'))));
    expect(screen.getByRole('link', { name: 'server/db/kept.ts' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'security/late.ts' })).not.toBeInTheDocument();
  });

  it('coverage-dimension-gaps says an uncovered dimension was not part of the audits', async () => {
    open('coverage-dimension-gaps');
    const rows = await dimensionRows();
    expect(rows.map(cells).filter((c) => c.length === 2)).toEqual([
      ['db', 'Not part of the last 10 deep audits.'],
      ['tests', 'Counted by a script, not read by an auditor.']
    ]);
  });

  it('coverage-one-audit-gaps says the only audit did not cover a dimension', async () => {
    open('coverage-one-audit-gaps');
    await screen.findByText('Not part of the only deep audit.');
    expect(drawnText(await region('By dimension'))).toBe(drawn('coverage-one-audit-gaps', 'section'));
  });

  it('says “the only deep audit” when there is one', async () => {
    const current = loadFrame('coverage-one-audit').responses.current!;
    const dimensions = current.dimensions.map((d) => (d.dim === 'db' ? { ...d, runId: null } : d));
    open('coverage-one-audit', { runs: runList([RUNS[0]]), answer: (url) => (url === BASE ? ok({ ...current, dimensions }) : undefined) });
    expect((await dimensionRows()).map(cells)).toContainEqual(['db', 'Not part of the only deep audit.']);
  });
});

describe('Next deep audit', () => {
  it('coverage-no-plan gives the reason there is none', async () => {
    open('coverage-no-plan');
    const link = await screen.findByRole('link', { name: /Next deep audit/ });
    expect(text(link)).toContain('no plan saved');
    expect(text(link)).toContain('Files changed while the preview was being planned.');
    expect(text(link)).not.toContain('would read');
  });

  it.each([
    [1, { unread: 1, deferred: 0 }, 'would read 1 file · counted per dimension: 1 unread'],
    [2, { unread: 3, deferred: 1 }, 'would read 2 files · counted per dimension: 3 unread, 1 still waits'],
    [0, { unread: 0, deferred: 0 }, 'would read 0 filesSee the plan ›'],
  ])('leaves out what nothing waits for or is picked (%i files)', async (files, totals, words) => {
    const current = loadFrame('coverage-now').responses.current!;
    const preview = { ...current.preview!, files, totals: { ...current.preview!.totals!, sample: 0, ...totals } };
    open('coverage-now', { answer: (url) => (url === BASE ? ok({ ...current, preview }) : undefined) });
    expect(text(await screen.findByRole('link', { name: /Next deep audit/ }))).toContain(words);
  });

  it('names the audit that planned it when a newer one has no evidence', async () => {
    const current = loadFrame('coverage-now').responses.current!;
    const missing = [{ runId: '20261218T081500-a4410de', round: null, file: null, state: 'missing' as const, code: null }];
    open('coverage-now', { answer: (url) => (url === BASE ? ok({ ...current, runs: { ...current.runs, missing } }) : undefined) });
    expect(text(await screen.findByRole('link', { name: /Next deep audit/ }))).toContain('· planned by the audit of 17 Dec');
  });

  it('does not name it when only older audits have no evidence', async () => {
    const { frame } = open('coverage-missing-runs');
    const { newestRunId, runs } = frame.responses.current!;
    expect(runs.missing.map((m) => m.runId! < newestRunId!)).toEqual([true, true]);
    expect(text(await screen.findByRole('link', { name: /Next deep audit/ }))).not.toContain('planned by');
  });
});

describe('Files list', () => {
  it('coverage-files-search shows the matches and “Show 30 more”, gone once all are loaded', async () => {
    const first = loadFrame('coverage-files-search').responses.files![0];
    const rest = first.items.slice(0, 30).map((f, i) => ({ ...f, fileKey: `rest${i}`, path: `server/rest/${i}.ts` }));
    const api = open('coverage-files-search', {
      answer: (url) => (url === `${BASE}/files?q=server%2F&offset=100` ? ok({ ...first, offset: 100, items: rest }) : undefined)
    });
    await loadedRows();
    const files = await region('Files');
    expect(text(files)).toContain('130 match · least read first');
    expect(within(files).getByRole('searchbox', { name: 'Search paths' })).toHaveValue('server/');
    expect(api.coverage()).toContain(`${BASE}/files?q=server%2F`);
    fireEvent.click(within(files).getByRole('button', { name: 'Show 30 more' }));
    await waitFor(() => expect(text(files)).toContain('130 of 130'));
    expect(within(files).queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
  });

  it('searches as typed, replacing the history entry', async () => {
    const api = open('coverage-now');
    await loadedRows();
    const length = window.history.length;
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search paths' }), { target: { value: 'bin/' } });
    await waitFor(() => expect(api.coverage()).toContain(`${BASE}/files?q=bin%2F`));
    expect(window.location.hash).toBe(`#/r/${ID}/coverage?q=bin%2F`);
    expect(window.history.length).toBe(length);
  });

  it('keeps a chip picked while the search is still settling', async () => {
    open('coverage-now');
    await loadedRows();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search paths' }), { target: { value: 'bin/' } });
    fireEvent.click(screen.getByRole('button', { name: /^Stuck/ }));
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/coverage?signal=stuck&q=bin%2F`));
  });

  it.each(['tests', 'perf'])('names a dimension of the address the audit has no reader for (%s), and “all” clears it', async (dim) => {
    open('coverage-now', { query: `dim=${dim}` });
    const box = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Dimension' });
    expect(box.selectedOptions[0].textContent).toBe(dim);
    fireEvent.change(box, { target: { value: '' } });
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/coverage`));
    expect([...(await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Dimension' })).options].map((o) => o.value)).not.toContain(dim);
  });

  it('holds the table’s place, its header and the focus while another sort is asked for, with no old row to read', async () => {
    const { reply, release } = deferred();
    const { frame } = open('coverage-now', { answer: (url) => (url === `${BASE}/files?sort=lines` ? reply : undefined) });
    const before = (await loadedRows()).length;
    const table = screen.getByRole('table', { name: 'Files' });
    const head = within(table).getByRole('button', { name: /^Lines/ });
    head.focus();
    await act(async () => {
      fireEvent.click(head);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.getByRole('table', { name: 'Files' })).toBe(table);
    expect(table).toHaveAttribute('aria-busy', 'true');
    expect(document.activeElement).toBe(head);
    expect(within(table).getAllByRole('row')).toHaveLength(1);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(before);
    await act(async () => release(ok({ ...frame.responses.files![0], sort: 'lines', items: frame.responses.files![0].items.slice(0, 2) })));
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(table).toHaveAttribute('aria-busy', 'false');
    expect(document.activeElement).toBe(head);
  });

  it('sorts by a column header and leaves the default out of the address', async () => {
    const api = open('coverage-now');
    await loadedRows();
    fireEvent.click(screen.getByRole('button', { name: 'Lines' }));
    await waitFor(() => expect(api.coverage()).toContain(`${BASE}/files?sort=lines`));
    expect(window.location.hash).toBe(`#/r/${ID}/coverage?sort=lines`);
    await waitFor(() => expect(screen.getByRole('columnheader', { name: /^Lines ↓/ })).toHaveAttribute('aria-sort', 'descending'));
    fireEvent.click(screen.getByRole('button', { name: 'Read' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/coverage`));
  });

  it('coverage-files-stuck puts the reason in the strip’s place', async () => {
    open('coverage-files-stuck');
    const files = await region('Files');
    await loadedRows();
    expect(within(files).getByRole('button', { name: /^Stuck/ })).toHaveAttribute('aria-pressed', 'true');
    const head = within(files).getAllByRole('columnheader').map((h) => h.textContent);
    expect(head).toEqual(['File', 'Lines', 'Read ↑', 'Never read', 'Audits', 'Next', 'Why']);
    expect(within(files).queryByRole('img')).not.toBeInTheDocument();
    expect(within(files).queryByRole('list', { name: 'Line bands' })).not.toBeInTheDocument();
    expect(cells(await rowFor('client/src/views/Board/BoardPrint.tsx'))[6]).toBe('deferred twice in a row');
    expect(cells(await rowFor('server/routes/debug.ts'))[6]).toBe('still unread twice in a row');
    expect(text(files)).toContain('4 of 4');
    expect(within(files).queryByRole('button', { name: /more$/ })).not.toBeInTheDocument();
    fireEvent.click(within(files).getByRole('button', { name: /^Stuck/ }));
    expect(window.location.hash).toBe(`#/r/${ID}/coverage`);
  });
});

describe('in place of the page', () => {
  const nothingBelow = () => {
    for (const name of ['Read so far', 'By dimension', 'Files']) expect(screen.queryByRole('region', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Next deep audit/ })).not.toBeInTheDocument();
    // The header stays.
    expect(screen.getByRole('heading', { name: 'claude-agents-dashboard' })).toBeInTheDocument();
  };
  const retry = () => screen.queryByRole('button', { name: 'Retry' });

  it('coverage-no-audits says so and requests no coverage', async () => {
    const quick = runList(RUNS).map((r, i) => ({ ...r, ...(i % 2 ? { tier: 'quick' } : { imported: true }), inCoverage: false }));
    const api = open('coverage-no-audits', { runs: quick });
    expect(await screen.findByRole('heading', { name: 'No deep audits yet' })).toBeInTheDocument();
    expect(screen.getByText('/audit deep')).toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
    nothingBelow();
  });

  it('a repo whose deep audits are all of another scope has none yet either, and requests no coverage', async () => {
    const api = open('coverage-no-history', { runs: runList(RUNS).map((r) => ({ ...r, inCoverage: false })) });
    expect(await screen.findByRole('heading', { name: 'No deep audits yet' })).toBeInTheDocument();
    expect(screen.queryByText(/recorded on another machine/)).not.toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
    nothingBelow();
  });

  it('a repo with no run record says the same and requests nothing', async () => {
    const api = open('coverage-no-audits', { row: okRow({ state: 'no-run-record', latest: null, runCount: 0 }) });
    expect(await screen.findByRole('heading', { name: 'No deep audits yet' })).toBeInTheDocument();
    expect(api.fetchMock).not.toHaveBeenCalled();
  });

  it('a repo whose audits/ cannot be read says so, not that it has no deep audits, and requests nothing', async () => {
    const unreadable = [{ file: 'audits/', cause: 'could not read the folder — EACCES' }];
    const api = open('coverage-no-audits', { row: okRow({ state: 'unreadable', latest: null, runCount: 0, unreadable }) });
    expect(await screen.findByText('registered · audits/: could not read the folder — EACCES')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No deep audits yet' })).not.toBeInTheDocument();
    expect(api.fetchMock).not.toHaveBeenCalled();
  });

  it('coverage-no-history', async () => {
    open('coverage-no-history');
    expect(await screen.findByRole('heading', { name: 'No local read history' })).toBeInTheDocument();
    expect(screen.getByText(/recorded on another machine, or before evidence was kept/)).toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();
    nothingBelow();
  });

  it('says that the evidence of every audit was removed, and when, with no Retry', async () => {
    const current = { ...loadFrame('coverage-no-history').responses.current!, status: 'removed' as const, removedAt: '2026-12-28T10:00:00.000Z' };
    open('coverage-no-history', { answer: (url) => (url === BASE ? ok(current) : undefined) });
    expect(await screen.findByRole('heading', { name: 'The evidence of these audits was removed' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/The last of it was removed on 28 Dec 2026\. Reports, grades and scheduling are unaffected\./);
    expect(screen.queryByText('No local read history')).not.toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();
    nothingBelow();
  });

  it('coverage-pending offers Retry, which asks again', async () => {
    const now = loadFrame('coverage-now').responses;
    let waiting = true;
    const api = open('coverage-pending', {
      answer: (url) => (waiting ? undefined : url === BASE ? ok(now.current) : url === `${BASE}/files` ? ok(now.files![0]) : undefined)
    });
    expect(await screen.findByRole('heading', { name: 'Evidence is waiting to be ingested.' })).toBeInTheDocument();
    nothingBelow();
    waiting = false;
    fireEvent.click(retry()!);
    await loadedRows();
    expect(screen.queryByText('Evidence is waiting to be ingested.')).not.toBeInTheDocument();
    expect(api.coverage().filter((u) => u === BASE)).toHaveLength(2);
  });

  it('Retry asks for the summary again although the list has an error of its own', async () => {
    let ingested = false;
    const { current } = loadFrame('coverage-now').responses;
    open('coverage-pending', {
      query: 'dim=perf',
      answer: (url) => (url.includes('/files') ? { status: 400, body: { message: 'Unknown dimension.' } } : url === BASE && ingested ? ok(current) : undefined)
    });
    const button = await screen.findByRole('button', { name: 'Retry' });
    ingested = true;
    fireEvent.click(button);
    expect(await region('Read so far')).toBeInTheDocument();
  });

  it('coverage-rejected names the code, with no Retry', async () => {
    open('coverage-rejected');
    expect(await screen.findByRole('alert')).toHaveTextContent('The evidence was rejected (digest-mismatch).Reports, grades and scheduling are unaffected.');
    expect(retry()).not.toBeInTheDocument();
    nothingBelow();
  });

  it('coverage-unsupported-schema names the code, with no Retry', async () => {
    open('coverage-unsupported-schema');
    expect(await screen.findByRole('alert')).toHaveTextContent('The evidence database has an unsupported schema (unsupported-schema).Reports, grades and scheduling are unaffected.');
    expect(retry()).not.toBeInTheDocument();
    nothingBelow();
  });

  it('coverage-too-large says the newest audit does not fit, with the limit', async () => {
    open('coverage-too-large');
    expect(await screen.findByRole('heading', { name: 'The newest audit holds too much evidence to read at once.' })).toBeInTheDocument();
    expect(screen.getByText('It holds over 200,000 evidence rows.')).toBeInTheDocument();
    expect(retry()).not.toBeInTheDocument();
    nothingBelow();
  });

  it.each(['coverage-503-busy', 'coverage-503-unavailable', 'coverage-503-not-configured'])('%s shows its message and Retry', async (id) => {
    const api = open(id);
    const { body } = loadFrame(id).error!;
    expect(await screen.findByRole('heading', { name: body.message })).toBeInTheDocument();
    nothingBelow();
    const before = api.coverage().length;
    fireEvent.click(retry()!);
    await waitFor(() => expect(api.coverage().length).toBeGreaterThan(before));
  });

  it('a 503 on the files alone wins over the rest, and Retry brings the page back', async () => {
    const busy = loadFrame('coverage-503-busy').error!;
    let refused = true;
    open('coverage-now', { answer: (url) => (refused && url === `${BASE}/files` ? busy : undefined) });
    await screen.findByRole('heading', { name: busy.body.message });
    nothingBelow();
    refused = false;
    fireEvent.click(retry()!);
    await loadedRows();
    expect(screen.getByRole('region', { name: 'Read so far' })).toBeInTheDocument();
  });

  it('shows the API-down notice with Retry', async () => {
    open('coverage-now', { answer: (url) => (url === BASE ? { status: 500, body: undefined } : undefined) });
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
    expect(retry()).toBeInTheDocument();
  });

  it('a first summary that breaks shows its message, and Retry draws the page', async () => {
    let broken = true;
    open('coverage-now', { answer: (url) => (broken && url === BASE ? { status: 500, body: { message: 'The summary broke.' } } : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The summary broke.');
    nothingBelow();
    broken = false;
    fireEvent.click(retry()!);
    expect(await region('Read so far')).toBeInTheDocument();
  });

  it('a refused summary has no Retry, and is asked for again when the tab becomes visible', async () => {
    let refused = true;
    open('coverage-now', { answer: (url) => (refused && url === BASE ? { status: 400, body: { message: 'Unknown filter.' } } : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('Unknown filter.');
    expect(retry()).not.toBeInTheDocument();
    refused = false;
    showTab();
    expect(await region('Read so far')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('run records that cannot be read are an error with Retry, not “No deep audits yet”', async () => {
    open('coverage-now', { answer: (url) => (url === `/api/rows/${ID}/runs` ? UNREADABLE : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent(UNREADABLE.body.message);
    expect(retry()).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'No deep audits yet' })).not.toBeInTheDocument();
  });

  it('a failed runs list shows its error, and Retry draws the page', async () => {
    let down = true;
    open('coverage-now', { answer: (url) => (down && url === `/api/rows/${ID}/runs` ? { status: 500, body: undefined } : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The board API is not reachable.');
    nothingBelow();
    down = false;
    fireEvent.click(retry()!);
    expect(await region('Read so far')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('while an audit waits to be ingested', () => {
  afterEach(() => jest.useRealTimers());

  it('counts it once it is in, and asks for the files list once more, for the same evidence', async () => {
    jest.useFakeTimers();
    const waiting = loadFrame('coverage-missing-runs').responses;
    const all = loadFrame('coverage-now').responses;
    let done = false;
    const api = open('coverage-missing-runs', {
      answer: (url) => {
        const { current, files } = done ? all : waiting;
        const snapshot = done ? 's2' : 's1';
        const items = done ? files![0].items.slice(0, 2) : files![0].items;
        return url === BASE ? ok({ ...current, snapshot }) : url.startsWith(`${BASE}/files`) ? ok({ ...files![0], items, snapshot }) : undefined;
      }
    });
    const listed = () => within(screen.getByRole('table', { name: 'Files' })).getAllByRole('row').slice(1);
    await act(() => jest.advanceTimersByTimeAsync(1000));
    expect(listed()).toHaveLength(waiting.files![0].items.length);
    expect(screen.getByRole('button', { name: /^2 missing/ })).toBeInTheDocument();
    done = true;
    await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS));
    expect(screen.queryByRole('button', { name: /missing ›/ })).not.toBeInTheDocument();
    await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS * 20));
    expect(api.coverage().filter((url) => url.startsWith(`${BASE}/files`))).toHaveLength(2);
    expect(listed()).toHaveLength(2);
  });
});

describe('the coverage routes in the app', () => {
  function serveApp() {
    const now = loadFrame('coverage-now');
    const { file, source } = loadFrame('file-read').responses;
    const frame = { ...now, responses: { ...now.responses, file, source } };
    const rows = { registry: { readable: true }, rows: [okRow()] };
    serve(frame, {
      answer: (url) => (url === '/api/meta' ? ok(meta) : url === '/api/rows' ? ok(rows) : url === '/api/settings' ? ok(DEFAULT_BOARD_SETTINGS) : undefined)
    });
  }

  it.each([
    ['coverage', 'Read so far'],
    ['coverage/file?v=7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44%3A401', 'File']
  ])('draws the Coverage page at %s', async (path, pane) => {
    serveApp();
    window.location.hash = `#/r/${ID}/${path}`;
    render(<App />);
    expect(await region(pane)).toBeInTheDocument();
  });

  it('starts anew when the repo is registered again under another scope, which changes neither its newest run nor its run count', async () => {
    let scope = '.';
    let list: Reply | undefined;
    const now = loadFrame('coverage-now');
    serve(now, {
      answer: (url) =>
        url === '/api/meta' ? ok(meta)
        : url === '/api/rows' ? ok({ registry: { readable: true }, rows: [okRow({ scope })] })
        : url === '/api/settings' ? ok(DEFAULT_BOARD_SETTINGS)
        : url === `/api/rows/${ID}/runs` ? list
        : undefined
    });
    window.location.hash = `#/r/${ID}/coverage`;
    render(<App />);
    expect(await region('Read so far')).toBeInTheDocument();
    scope = 'apps/web';
    list = { status: 500, body: { message: 'The list broke.' } };
    showTab();
    // The old scope's numbers and list say nothing about this one, so neither stays behind the error.
    expect(await screen.findByText(/The list broke\./)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Read so far' })).not.toBeInTheDocument();
    list = ok(runList(RUNS).map((r) => ({ ...r, inCoverage: false })));
    showTab();
    expect(await screen.findByRole('heading', { name: 'No deep audits yet' })).toBeInTheDocument();
  });
});

describe('the files list across a new audit', () => {
  const first = () => loadFrame('coverage-now').responses.files![0];
  const named = (prefix: string, offset: number): CoverageFiles => {
    const base = first();
    return { ...base, offset, items: base.items.slice(0, 2).map((f, i) => ({ ...f, fileKey: `${prefix}${i}`, path: `${prefix}/${i}.ts` })) };
  };
  const paths = async () => (await fileRows()).map((r) => cells(r)[0]);
  const NEW = ['new/0.ts', 'new/1.ts'];

  function start() {
    const refresh = deferred();
    const page = deferred();
    let refreshed = false;
    const api = open('coverage-now', {
      answer: (url) => {
        if (url === `${BASE}/files`) return refreshed ? refresh.reply : ok(named('old', 0));
        return url === `${BASE}/files?offset=2` ? page.reply : undefined;
      }
    });
    const newAudit = async () => {
      refreshed = true;
      api.newAudit();
      await act(async () => undefined);
    };
    return { newAudit, landRefresh: () => act(async () => refresh.release(ok(named('new', 0)))), landPage: () => act(async () => page.release(ok(named('old-next', 2)))) };
  }
  const showMore = () => fireEvent.click(screen.getByRole('button', { name: /^Show \d+ more$/ }));

  it('starts again from the first page', async () => {
    const t = start();
    await loadedRows();
    showMore();
    await t.landPage();
    expect(await paths()).toHaveLength(4);
    await t.newAudit();
    expect(await paths()).toHaveLength(4);
    await t.landRefresh();
    expect(await paths()).toEqual(NEW);
  });

  it('drops a further page asked for during the refresh, when the refresh answers first', async () => {
    const t = start();
    await loadedRows();
    await t.newAudit();
    showMore();
    await t.landRefresh();
    await t.landPage();
    expect(await paths()).toEqual(NEW);
  });

  it('drops it too when the page answers first', async () => {
    const t = start();
    await loadedRows();
    await t.newAudit();
    showMore();
    await t.landPage();
    await t.landRefresh();
    expect(await paths()).toEqual(NEW);
  });

  it('“Show more” after a refresh that failed asks for the first page again, not for more of the old list', async () => {
    let state: 'old' | 'broken' | 'new' = 'old';
    const api = open('coverage-now', {
      answer: (url) => {
        if (url === `${BASE}/files`) return state === 'broken' ? { status: 500, body: { message: 'The list broke.' } } : ok(named(state, 0));
        return url === `${BASE}/files?offset=2` ? ok(named('old-next', 2)) : undefined;
      }
    });
    await loadedRows();
    state = 'broken';
    await act(async () => api.newAudit());
    expect(await within(await region('Files')).findByRole('alert')).toHaveTextContent('The list broke.');
    expect(await paths()).toEqual(['old/0.ts', 'old/1.ts']);
    state = 'new';
    const before = api.coverage().length;
    await act(async () => showMore());
    expect(api.coverage().slice(before)).toEqual([`${BASE}/files`]);
    expect(await paths()).toEqual(NEW);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('reason words', () => {
  const noPlan = (code: string, status: string) => {
    const current = loadFrame('coverage-no-plan').responses.current!;
    const preview = { ...current.preview!, status, reasons: [{ code, dim: null }] };
    open('coverage-no-plan', { answer: (url) => (url === BASE ? ok({ ...current, preview }) : undefined) });
  };

  it.each([
    ['preview_withheld', 'withheld', 'The coverage ledger was not written, so no plan was taken.'],
    ['preview_withheld', 'skipped', 'The audit kept no coverage ledger, so no plan was taken.'],
    ['preview_withheld', 'stale', 'Files changed after the audit wrote its ledger, so no plan was taken.'],
    ['preview_failed', 'failed', 'The plan could not be computed.'],
    ['preview_row_unmapped', 'partial', 'Part of the plan names files the preview did not list.']
  ])('words %s with preview status %s', async (code, status, words) => {
    noPlan(code, status);
    expect(text(await screen.findByRole('link', { name: /Next deep audit/ }))).toContain(words);
  });

  it('coverage-files-reassigned gives each file’s reason, cause and charge as the board draws them', async () => {
    open('coverage-files-reassigned');
    await loadedRows();
    const table = screen.getByRole('table', { name: 'Files' });
    expect(drawnText(table)).toBe(drawn('coverage-files-reassigned', '.tbl'));
    expect(drawnText(table)).toContain('therubricchanged·');
  });

  it('opens Reassigned unchanged with each reason in words', async () => {
    const WORDS: [string, string][] = [
      ['sample', 'picked for a re-check'],
      ['docs_freshness', 'the doc was due for a freshness check'],
      ['rubric_or_tier', 'the rubric or the tier changed'],
      ['changed_dependency', 'a file it points to changed'],
      ['unknown_baseline_edge', 'it points into the repo, with no earlier state to compare'],
      ['content_change', 'counted as changed'],
      ['unknown', 'no reason recorded']
    ];
    const base = loadFrame('coverage-now').responses.files![0];
    const items = WORDS.map(([reason], i) => ({ ...base.items[i], path: `again/${reason}.ts`, signalReason: reason }));
    open('coverage-now', { answer: (url) => (url === `${BASE}/files?signal=reassigned_unchanged` ? ok({ ...base, total: items.length, items }) : undefined) });
    await loadedRows();
    fireEvent.click(screen.getByRole('button', { name: /^Reassigned unchanged/ }));
    await screen.findByRole('link', { name: 'again/sample.ts' });
    for (const [reason, words] of WORDS) expect(cells(await rowFor(`again/${reason}.ts`))[6]).toBe(words);
  });

  it('adds the scheduler’s cause and charge to the reason', async () => {
    // [reason, cause, units, the words]
    const WHY: [string, string | null, number | null, string][] = [
      ['rubric_or_tier', 'rubric', 300, 'the rubric changed · 300 units'],
      ['rubric_or_tier', 'tier', 1, 'the tier changed · 1 unit'],
      ['rubric_or_tier', null, null, 'the rubric or the tier changed'],
      ['docs_freshness', 'not_current', 1200, 'the doc is not verified as current · 1,200 units'],
      ['docs_freshness', 'over_budget', null, 'the doc is over its size budget'],
      ['content_change', 'version_missing', 5, 'counted as changed · it has no version to compare · 5 units'],
      ['changed_dependency', 'edge_into_change', 7, 'a file it points to changed · 7 units'],
      ['unknown_baseline_edge', 'no_baseline', 8, 'it points into the repo, with no earlier state to compare · 8 units'],
      ['sample', null, 0, 'picked for a re-check · 0 units'],
      ['full_requested', 'full_requested', 9, 'a full run was asked for · 9 units'],
      ['no_ledger', 'no_ledger', null, 'there was no coverage ledger'],
      ['ledger_scope_differs', 'ledger_scope_differs', null, 'the ledger covered another scope'],
      ['ledger_unreadable', 'ledger_unreadable', null, 'the coverage ledger could not be read'],
      ['sample', 'a_new_cause', 2, 'picked for a re-check · a_new_cause · 2 units'],
    ];
    const base = loadFrame('coverage-now').responses.files![0];
    const items = WHY.map(([signalReason, signalCause, signalUnits], i) => ({ ...base.items[i], path: `why/${i}.ts`, signalReason, signalCause, signalUnits }));
    open('coverage-now', { answer: (url) => (url === `${BASE}/files?signal=reassigned_unchanged` ? ok({ ...base, total: items.length, items }) : undefined) });
    await loadedRows();
    fireEvent.click(screen.getByRole('button', { name: /^Reassigned unchanged/ }));
    await screen.findByRole('link', { name: 'why/0.ts' });
    for (const [i, [, , , words]] of WHY.entries()) expect(cells(await rowFor(`why/${i}.ts`))[6]).toBe(words);
  });
});

describe('shares at the edges', () => {
  function withShares(totals: number | null, dims: Record<string, number | null>, lowerBound = false) {
    const current = loadFrame('coverage-now').responses.current!;
    const body = {
      ...current,
      totals: { ...current.totals!, coverage: totals, lowerBound },
      dimensions: current.dimensions.map((d) => (d.dim in dims ? { ...d, coverage: dims[d.dim], lowerBound } : d))
    };
    open('coverage-now', { answer: (url) => (url === BASE ? ok(body) : undefined) });
  }
  const shares = async () => Object.fromEntries((await dimensionRows()).map((r) => [cells(r)[0], cells(r)[2]]));

  it('reads 100% only for a full share and 0% only for none', async () => {
    withShares(0.996, { bugs: 1, runtime: 0.9999, docs: 0.001, db: 0 });
    expect(text(await region('Read so far'))).toContain('99%of all lines');
    expect(await shares()).toMatchObject({ bugs: '100%', runtime: '99%', docs: '<1%', db: '0%' });
  });

  it('keeps a lower bound under 100% and never puts “≥” on a share there is none of', async () => {
    withShares(null, { bugs: 0.996, runtime: null, docs: 0.001 }, true);
    const pane = await region('Read so far');
    expect(text(pane)).toContain('—of all lines');
    expect(await shares()).toMatchObject({ bugs: '≥ 99%', runtime: '—', docs: '> 0%' });
  });
});

it('shows no “could not be read” notice for the old answer while Retry is being answered', async () => {
  const now = loadFrame('coverage-now').responses;
  const files = deferred();
  let waiting = true;
  open('coverage-pending', {
    answer: (url) => (waiting ? undefined : url === BASE ? ok(now.current) : url === `${BASE}/files` ? files.reply : undefined)
  });
  await screen.findByRole('heading', { name: 'Evidence is waiting to be ingested.' });
  waiting = false;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await region('Read so far');
  expect(screen.queryByText(/could not be read/)).not.toBeInTheDocument();
  await act(async () => files.release(ok(now.files![0])));
  await loadedRows();
});

describe('the files list behind another page', () => {
  const go = (hash: string) =>
    act(async () => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
  const fileHash = `#/r/${ID}/coverage/file?v=${encodeURIComponent('7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:1')}`;

  it.each([
    ['a file open', fileHash],
    ['the plan open', `#/r/${ID}/coverage/next`]
  ])('with %s, a tab that comes back asks for the summary and no list; the way back asks for the list once, over its loaded rows', async (_, hash) => {
    const list = loadFrame('coverage-now').responses.files![0];
    const again = deferred();
    let held = false;
    const api = open('coverage-now', { answer: (url) => (held && url === `${BASE}/files` ? again.reply : undefined) });
    const rows = (await loadedRows()).length;
    await go(hash);
    await waitFor(() => expect(screen.queryByRole('table', { name: 'Files' })).not.toBeInTheDocument());
    held = true;
    const before = api.coverage().length;
    await act(async () => void showTab());
    const since = () => api.coverage().slice(before);
    expect(since()).toContain(BASE);
    expect(since().filter((url) => url.startsWith(`${BASE}/files`))).toEqual([]);
    await go(`#/r/${ID}/coverage`);
    expect(await fileRows()).toHaveLength(rows);
    expect(since().filter((url) => url.startsWith(`${BASE}/files`))).toEqual([`${BASE}/files`]);
    await act(async () => again.release(ok(list)));
    expect(await fileRows()).toHaveLength(rows);
  });

  const busy = loadFrame('coverage-503-busy').error!;
  const busyHeading = () => screen.queryByRole('heading', { name: busy.body.message });

  it.each([
    ['the plan', `#/r/${ID}/coverage/next`, 'Next run'],
    ['a file', fileHash, 'File']
  ])('%s stays when the list behind it meets a 503, which is shown on the way back', async (_, hash, name) => {
    const list = deferred();
    const { file } = loadFrame('file-read').responses;
    const { next } = loadFrame('next-available').responses;
    open('coverage-now', {
      answer: (url) => {
        if (url.startsWith(`${BASE}/files`)) return list.reply;
        if (url.startsWith(`${BASE}/file?`)) return ok(file);
        return url.includes('/next') ? ok(next) : undefined;
      }
    });
    await screen.findByRole('region', { name: 'Read so far' });
    await go(hash);
    expect(await screen.findByRole('region', { name })).toBeInTheDocument();
    await act(async () => list.release(busy));
    expect(busyHeading()).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name })).toBeInTheDocument();
    await go(`#/r/${ID}/coverage`);
    expect(busyHeading()).toBeInTheDocument();
  });

  it('the plan stays when a new audit asks for the list behind it and that meets a 503', async () => {
    let refused = false;
    const { next } = loadFrame('next-available').responses;
    const api = open('coverage-now', {
      answer: (url) => (refused && url.startsWith(`${BASE}/files`) ? busy : url.includes('/next') ? ok(next) : undefined)
    });
    await loadedRows();
    await go(`#/r/${ID}/coverage/next`);
    await screen.findByRole('region', { name: 'Next run' });
    refused = true;
    const lists = () => api.coverage().filter((url) => url.startsWith(`${BASE}/files`)).length;
    const before = lists();
    await act(async () => api.newAudit());
    await waitFor(() => expect(lists()).toBe(before + 1));
    await act(async () => {});
    expect(busyHeading()).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Next run' })).toBeInTheDocument();
  });
});
