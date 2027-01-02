/** @jest-environment jsdom */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import '@testing-library/jest-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../../client/src/App';
import { COVERAGE_REASK_MS } from '../../client/src/hooks/useCoverage';
import { useRoute } from '../../client/src/lib/route';
import { ReadsView } from '../../client/src/views/Coverage/ReadsView';
import { signalReasonText } from '../../client/src/views/Coverage/words';
import type { CoverageFiles, CoverageSummary, FileRow } from '../../shared/coverage';
import type { Meta, RowSummary, RunListItem } from '../../shared/types';
import { DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import { BANDS } from '../bands';
import { frameRuns, inCoverage, loadFrame, type CoverageFrame, type FrameRun } from './fixtures/coverage-frames';

const ID = 'cad';
const TODAY = '2026-12-22';
const RUN = '20261217T133200-6fbdf34';
const AGENTS = 'http://localhost:4173';
const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 6, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS, agentsUrl: AGENTS };

const okRow: RowSummary = {
  id: ID, name: 'claude-agents-dashboard', path: '/p/cad', scope: '', state: 'ok',
  latest: { runId: RUN, open: { C: 0, I: 0, M: 2 } }, repoState: null, runCount: 12, mdOnly: 0, unreadable: []
};

/** As `GET …/runs` answers: oldest first. */
const runList = (runs: FrameRun[]) =>
  [...runs].sort((a, b) => a.runId.localeCompare(b.runId)).map((r) => ({
    runId: r.runId, runDay: r.day, tier: r.tier, imported: r.imported, overall: { grade: 'B', score: 80, heldBy: null, regraded: null },
    open: { C: 0, I: 0, M: 0 }, measured: { dims: [], all: true }, inCoverage: inCoverage(r)
  }) as RunListItem);
const detailOf = (run: RunListItem) => ({ runDay: run.runDay, run: { runId: run.runId, tier: run.tier, commit: `${run.runId.slice(-7)}0123` } });

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const respond = ({ status, body }: Reply) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, text: () => Promise.resolve(JSON.stringify(body)) });

type Opts = { runs?: RunListItem[]; answer?(url: string): Reply | Promise<Reply> | undefined };

/** Serves a frame's answers on the run's routes. `answer` overrides one request; a promise it returns is answered when the test settles it. */
function serve(frame: CoverageFrame, opts: Opts = {}) {
  const { summary, files, file } = frame.responses;
  const runs = opts.runs ?? runList(frameRuns(frame));
  const base = `/api/rows/${ID}/coverage/${frame.run}`;
  const fetchMock = jest.fn((url: string) => {
    const own = opts.answer?.(url);
    if (own) return Promise.resolve(own).then(respond);
    const [path, query = ''] = url.split('?');
    if (path === `/api/rows/${ID}/runs`) return respond(ok(runs));
    const detail = runs.find((r) => path === `/api/rows/${ID}/runs/${r.runId}`);
    if (detail) return respond(ok(detailOf(detail)));
    if (frame.error && path.startsWith(base)) return respond(frame.error);
    if (path === base && summary) return respond(ok(summary));
    if (path === `${base}/file` && file) return respond(ok(file));
    if (path === `${base}/files`) {
      const page = files?.[new URLSearchParams(query).has('offset') ? 1 : 0];
      return respond(ok(page ?? { status: summary?.status, code: summary?.code, sort: 'repeats', items: [], total: 0, offset: 0, limit: 100 }));
    }
    return respond({ status: 404, body: { message: 'nope' } });
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  const coverage = () => fetchMock.mock.calls.map((c) => c[0]).filter((url) => url.includes('/coverage/'));
  return {
    fetchMock,
    coverage,
    base,
    /** The query of the newest request of the summary or of the files list, as name → value. */
    asked: (kind: 'summary' | 'files') => {
      const want = kind === 'summary' ? base : `${base}/files`;
      const last = coverage().filter((url) => url.split('?')[0] === want).pop();
      return last === undefined ? undefined : Object.fromEntries(new URLSearchParams(last.split('?')[1] ?? ''));
    }
  };
}

function Page({ row = okRow }: { row?: RowSummary }) {
  const route = useRoute();
  if (route.view !== 'reads' && route.view !== 'reads-next' && route.view !== 'reads-file') return null;
  const file = route.view === 'reads-file' ? route : undefined;
  return <ReadsView rows={[row]} meta={meta} rowId={ID} runId={route.runId} query={route} file={file} next={route.view === 'reads-next'} today={TODAY} />;
}

function open(id: string, opts: Opts & { query?: string } = {}) {
  const frame = loadFrame(id);
  const query = opts.query ?? frame.query;
  window.location.hash = `#/r/${ID}/run/${frame.run}/reads${query ? `?${query}` : ''}`;
  const api = serve(frame, opts);
  const view = render(<Page />);
  // A further audit of the repo, as the rows refetch brings it: what makes the page ask again.
  const newAudit = () => view.rerender(<Page row={{ ...okRow, runCount: 13 }} />);
  return { frame, newAudit, ...api };
}

function deferred() {
  let release!: (reply: Reply) => void;
  const reply = new Promise<Reply>((resolve) => (release = resolve));
  return { reply, release };
}

const region = (name: string) => screen.findByRole('region', { name });
const text = (el: HTMLElement) => el.textContent!.replace(/\s+/g, ' ');
const summaryText = async () => text(await region('Summary'));
const metric = async (name: string) => within(await region('Summary')).getByRole('button', { name: new RegExp(`^${name}`) });
const card = (dim: string) => screen.findByRole('article', { name: dim });
const fileRows = async () => within(await screen.findByRole('table', { name: 'Files' })).getAllByRole('row').slice(1);
const loadedRows = async () => {
  await waitFor(async () => expect((await fileRows()).length).toBeGreaterThan(0));
  return fileRows();
};
const heads = async () => within(await screen.findByRole('table', { name: 'Files' })).getAllByRole('columnheader').map((h) => h.textContent);
/** What each cell shows, without the text of the tooltips it holds. */
const cells = (row: HTMLElement) =>
  within(row).getAllByRole('cell').map((cell) => {
    const copy = cell.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('[role="tooltip"]').forEach((tip) => tip.remove());
    return copy.textContent;
  });
/** The bold figures of a row's cells. */
const boldCells = (row: HTMLElement) => within(row).getAllByRole('cell').flatMap((c) => [...c.querySelectorAll('b')].map((b) => b.textContent));
const chip = async (label: string) => within(await region('Files')).getByRole('button', { name: new RegExp(`^${label} `) });
const paths = async () => (await loadedRows()).map((r) => within(r).getByRole('link').textContent);
const select = (name: string) => screen.findByRole('combobox', { name }) as Promise<HTMLSelectElement>;
const change = async (name: string, value: string) => {
  const box = await select(name);
  act(() => void fireEvent.change(box, { target: { value } }));
};
const click = (el: HTMLElement) => act(() => void fireEvent.click(el));
const go = (hash: string) =>
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

/** What an element says without its tooltips and white space, to compare with the board that draws it. */
const drawnText = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('[role="tooltip"]').forEach((tip) => tip.remove());
  return copy.textContent!.replace(/\s+/g, '');
};
const board = new DOMParser().parseFromString(readFileSync(join(__dirname, '../../docs/design/mockups/html/RunReads.html'), 'utf8'), 'text/html');
const drawn = (id: string, part: string) => drawnText(board.getElementById(id)!.querySelector(part)!);

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('reads-complete', () => {
  it('asks for the summary and the first files page only, and heads the page with the run', async () => {
    const api = open('reads-complete');
    await loadedRows();
    expect(api.coverage().sort()).toEqual([api.base, `${api.base}/files`]);
    expect(screen.getByRole('button', { name: /^17 Dec 2026 · \d\d:\d\d · deep · 6fbdf34$/ })).toBeInTheDocument();
    const tabs = screen.getByRole('navigation', { name: 'Repo views' });
    expect(within(tabs).getByRole('link', { name: 'Run' })).toHaveClass('on');
    expect(screen.getByRole('link', { name: '‹ Run' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}`);
    expect(screen.getByRole('link', { name: 'What it planned next ›' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}/reads/next`);
  });

  it('shows complete evidence, the observed totals and the repeats in three named parts, repeats open', async () => {
    open('reads-complete');
    const summary = await summaryText();
    expect(summary).toContain('Evidence complete. 14 of 14 expected shards have accepted transcripts.');
    expect(summary).toContain('412 of 530 in scope · 78%');
    expect(summary).toContain('38,150 of 62,480 eligible · 61%');
    expect(summary).toContain('9,150 of 47,300 read · 19%');
    expect(summary).toContain('within an agent 5,210');
    expect(summary).toContain('between agents of a dimension 1,480');
    expect(summary).toContain('across dimensions 2,460');
    expect(summary).toContain('14 of 318 targets');
    expect(summary).toContain('4.1M · 14 auditors');
    expect(summary).toContain('3.6M cache read · 380K cache write · 120K output · 26K input');
    expect(summary).not.toContain('partial');
    expect(summary).not.toContain('≥');
    expect(await metric('Repeats')).toHaveAttribute('aria-expanded', 'true');
    expect(summary).toContain('Leaves out 3 retries and 11 verification agents. The list below is sorted to match.');
  });

  it('lists the files by repeats with the columns of one audit, every signal a chip and no reason column', async () => {
    open('reads-complete');
    const rows = await loadedRows();
    expect(rows).toHaveLength(100);
    expect(await heads()).toEqual(['File', 'Lines, 1 to end', 'Lines', 'Coverage', 'Calls', 'Repeats ↓', 'Plan', 'Credit', 'Next']);
    expect(cells(rows[0]).slice(2)).toEqual(['4,000', '80%', '22', '1,760', 'bugs · 2 +2', 'read', 'sample +2']);
    expect(cells(rows[1]).slice(6)).toEqual(['fe-be · 1 +1', 'read', 'skipped +1']);
    const list = await region('Files');
    expect(text(list)).toContain('530 in the list');
    // The list's header names no sort: the arrow on the column does.
    expect(text(list)).not.toContain('repeats first');
    expect(text(list)).toContain('100 of 530');
    const chips = within(list).getAllByRole('button', { pressed: false }).map((b) => text(b));
    expect(chips).toEqual([
      'Missing evidence 0', 'Assigned, no read 14', 'Overlap 6', 'Repeated in agent 31', 'Outside assignment 94', 'Ledger discrepancy 3',
      'Reassigned unchanged 12', 'Stuck 0'
    ]);
    expect(within(rows[0]).getByRole('link')).toHaveAttribute(
      'href', `#/r/${ID}/run/${RUN}/reads/file?v=7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44%3A1`
    );
  });

  it('bolds the figures of the column the list is sorted by, and no other', async () => {
    open('reads-complete');
    expect(boldCells((await loadedRows())[0])).toEqual(['1,760']);
    cleanup();
    open('reads-complete', { query: 'sort=calls' });
    expect(boldCells((await loadedRows())[0])).toEqual(['22']);
    cleanup();
    open('reads-complete', { query: 'sort=path' });
    expect(boldCells((await loadedRows())[0])).toEqual([]);
  });

  it('draws “+ retries” and “+ verification” as chips that are still checkboxes, ringed while on', async () => {
    open('reads-complete');
    for (const name of ['+ retries', '+ verification']) {
      const box = await screen.findByRole('checkbox', { name });
      expect(box.closest('label')).toHaveClass('chip', 'cv-chip');
      expect(box.closest('label')).not.toHaveClass('on');
    }
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(async () => expect((await screen.findByRole('checkbox', { name: '+ retries' })).closest('label')).toHaveClass('on'));
  });

  it('draws one card per dimension with plan, bar, observed beside ledger credit, shards and the parent session', async () => {
    open('reads-complete');
    const architecture = text(await card('architecture'));
    expect(architecture).toContain('52 files · 6,940 units in 2 shards');
    expect(architecture).toContain('86% picked · 3 files deferred');
    expect(architecture).toContain('6,420 linesobserved');
    expect(architecture).toContain('6,110 linesledger credit');
    expect(architecture).toContain('3 not read');
    expect(text(await card('db'))).toContain('18 files · 2,180 units in 1 shard');
    expect(text(await card('db'))).toContain('all picked, none deferred');
    expect(text(await card('tests'))).toContain('Census only: no auditor reads this dimension here.');
    const bugs = await card('bugs');
    expect(within(bugs).getByRole('button', { name: '1 · retry' })).toBeInTheDocument();
    expect(within(bugs).getByRole('link', { name: 'Session ›' })).toHaveAttribute('href', `${AGENTS}/?session=3f0d5c1e-8a77-4b52-9c0e-51f2a6b7d9e0`);
  });

  it('expands a shard chip with every field of its shard and its agent’s session', async () => {
    open('reads-complete');
    const fe = await card('fe-be');
    const two = within(fe).getByRole('button', { name: '2 · retry' });
    expect(two).toHaveAttribute('aria-expanded', 'false');
    click(two);
    expect(two).toHaveAttribute('aria-expanded', 'true');
    const open2 = text(fe);
    expect(open2).toContain('fe-be · shard 2trace complete');
    expect(open2).toContain('22 files · 3,570 unitsassigned');
    expect(open2).toContain('138 KBdispatched');
    expect(open2).toContain('3,020 linesunique, observed');
    expect(open2).toContain('480 linesrepeated');
    expect(open2).toContain('190 linesoutside its files');
    expect(open2).toContain('5 filesassigned, not read');
    expect(open2).toContain('1.9K · 254K · 29K · 8.6Ktokens: in · cache read · cache write · out');
    expect(open2).toContain('1 retryother attempts, not counted');
    const summary = loadFrame('reads-complete').responses.summary!;
    const session = summary.dimensions[1].shards[1].agent!.sessionId;
    expect(within(fe).getByRole('link', { name: 'Agent session ›' })).toHaveAttribute('href', `${AGENTS}/?session=${session}`);
    click(two);
    expect(text(fe)).not.toContain('dispatched');
  });
});

describe('reads-incomplete', () => {
  it('warns in amber, gives lower bounds and no repeat percentage', async () => {
    open('reads-incomplete');
    const summary = await summaryText();
    expect(summary).toContain('Evidence incomplete. 12 of 14 expected shards have accepted transcripts. Counts below are lower bounds.');
    expect(summary).toContain('≥ 371 of 530 in scope · ≥ 70%');
    expect(summary).toContain('≥ 33,410 of 62,480 eligible · ≥ 53%');
    expect(summary).toContain('≥ 7,570 of 40,980 read');
    expect(summary).not.toContain('40,980 read · ');
    expect(summary).toContain('14 of 296 targets with a trace');
    expect(summary).toContain('≥ 3.5M · 13 auditors');
    expect(summary).toContain('partial');
    expect(within(await region('Summary')).getByText('Evidence incomplete.').closest('.rd-note')).toHaveClass('a');
  });

  it('“2 missing ›” sets the missing-evidence signal', async () => {
    const api = open('reads-incomplete');
    click(await screen.findByRole('button', { name: '2 missing ›' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ signal: 'missing_evidence' }));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads?signal=missing_evidence`);
  });

  it('marks a dimension with a shard without trace, with “≥” on what was observed', async () => {
    open('reads-incomplete');
    const bugs = await card('bugs');
    expect(text(bugs)).toContain('1 without trace');
    // Lost evidence leads the card's pills.
    expect([...bugs.querySelectorAll('.pill')].map((p) => p.textContent)).toEqual(['1 without trace', '3 not read']);
    expect(text(bugs)).toContain('≥ 9,233 linesobserved');
    expect(text(await card('architecture'))).not.toContain('≥');
    click(within(bugs).getByRole('button', { name: '3 · no transcript' }));
    expect(text(bugs)).toContain('no agent session');
    expect(text(bugs)).toContain('? linesunique, observed');
    expect(text(bugs)).toContain('? filesassigned, not read');
  });
});

describe('the other states of one audit’s page', () => {
  it('reads-plan-cards: nothing planned reads “—”, an unreadable and a lost transcript are named', async () => {
    open('reads-plan-cards');
    const db = text(await card('db'));
    expect(db).toContain('0 files · 0 units in 0 shards');
    expect(db).toContain('—');
    expect(db).not.toContain('picked');
    expect(db).toContain('no shard was planned');
    const fe = await card('fe-be');
    click(within(fe).getByRole('button', { name: '2 · transcript unreadable · retry' }));
    expect(text(fe)).toContain('? linesunique, observed');
    expect(within(fe).getByRole('link', { name: 'Agent session ›' })).toBeInTheDocument();
    expect(within(await card('security')).getByRole('button', { name: '2 · transcript lost · retry' })).toBeInTheDocument();
  });

  it('reads-metric-touched: opens its denominator and starts the list with the least covered', async () => {
    const api = open('reads-metric-touched');
    click(await metric('Files touched'));
    expect(await metric('Files touched')).toHaveAttribute('aria-expanded', 'true');
    expect(await metric('Repeats')).toHaveAttribute('aria-expanded', 'false');
    await waitFor(async () =>
      expect(await summaryText()).toContain(
        'Of the 530 files the run had in scope, how many an auditor opened. Leaves out 41 files read outside that scope. The list below starts with the least covered.'
      )
    );
    await waitFor(() => expect(api.asked('files')).toEqual({ sort: 'coverage' }));
  });

  it('reads-metric-unique: names what it leaves out and sorts the same way', async () => {
    const api = open('reads-metric-unique');
    click(await metric('Unique lines'));
    expect(await metric('Unique lines')).toHaveAttribute('aria-expanded', 'true');
    expect(await metric('Files touched')).toHaveAttribute('aria-expanded', 'false');
    await waitFor(async () =>
      expect(await summaryText()).toContain(
        'Of every line of the files in scope, how many reached an auditor at least once. Leaves out 3 files whose version is not confirmed.'
      )
    );
    await waitFor(() => expect(api.asked('files')).toEqual({ sort: 'coverage' }));
  });

  it.each([
    ['sort=coverage', {}],
    ['signal=assigned_no_read', {}],
    ['sort=lines&q=server', { q: 'server' }]
  ])('Repeats, pressed at ?%s, puts the list back to most repeats first', async (query, asked) => {
    const api = open('reads-complete', { query });
    await loadedRows();
    expect(await metric('Repeats')).toHaveAttribute('aria-expanded', 'false');
    click(await metric('Repeats'));
    await waitFor(() => expect(api.asked('files')).toEqual(asked));
    expect(await metric('Repeats')).toHaveAttribute('aria-expanded', 'true');
    expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads${'q' in asked ? '?q=server' : ''}`);
  });

  it.each([
    [0, 'Retries and verification used an unknown amount more.'],
    [1_500_000, 'Retries and verification used at least 1.5M more.']
  ])('says what the agents left out used is not known when one of them left no usage (%i known)', async (known, words) => {
    const lost = changed('reads-complete', (s) => {
      s.allAttemptUsage = { ...s.usage, output: s.usage.output + known, agents: s.usage.agents + 2, agentsWithoutUsage: 1, partial: true };
    });
    open('reads-complete', { answer: summaries(lost) });
    click(await metric('Tokens'));
    expect(await summaryText()).toContain(words);
  });

  it('reads-metric-usage: says where the tokens come from and leaves the list alone', async () => {
    const api = open('reads-metric-usage');
    await loadedRows();
    const before = api.coverage().length;
    click(await metric('Tokens'));
    expect(await summaryText()).toContain(
      'From the messages of the accepted auditors, once per agent. Retries and verification used 708K more. Not a price, and not split by file.'
    );
    expect(api.coverage()).toHaveLength(before);
    expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads`);
  });

  it('reads-assigned-no-read: the metric sets the signal, which adds its reason in the strip’s place', async () => {
    const api = open('reads-assigned-no-read', { query: '' });
    click(await metric('Assigned, not read'));
    await waitFor(() => expect(api.asked('files')).toEqual({ signal: 'assigned_no_read' }));
    expect(await metric('Assigned, not read')).toHaveAttribute('aria-expanded', 'true');
    await waitFor(async () => expect(await heads()).toEqual(['File', 'Lines', 'Coverage', 'Calls', 'Repeats ↓', 'Plan', 'Credit', 'Next', 'Why']));
    const rows = await loadedRows();
    expect(cells(rows[0]).pop()).toBe('no read in its trace');
    expect(await chip('Assigned, no read')).toHaveAttribute('aria-pressed', 'true');
    expect(text(await region('Files'))).toContain('14 match');
  });

  it.each(['reads-assigned-no-read', 'reads-files-reassigned'])('%s: the list reads as the board draws it', async (id) => {
    open(id);
    await loadedRows();
    expect(drawnText(screen.getByRole('table', { name: 'Files' }))).toBe(drawn(id, '.tbl'));
  });

  it('reads-metric-assigned: the open metric says what it is a share of', async () => {
    open('reads-metric-assigned');
    await loadedRows();
    const button = await metric('Assigned, not read');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(drawnText(button)).toBe(drawn('reads-metric-assigned', 'button.met.on'));
    expect(drawnText(button)).toContain('Emptyfilesareleftout.');
  });

  it('reads-missing-evidence: per-file lower bounds, no ledger credit and unknown in the reason', async () => {
    open('reads-missing-evidence');
    const rows = await loadedRows();
    expect(cells(rows[0]).slice(1)).toEqual(['137', '≥ 40%', '1', '0', 'bugs · 3', '–', 'unread', 'no accepted transcript']);
    expect(text(await region('Files'))).toContain('22 match');
  });

  it('gives no share for a version that was not confirmed, under a signal too', async () => {
    const base = loadFrame('reads-complete').responses.files![0];
    const items: FileRow[] = [
      { ...base.items[0], path: 'unsure.ts', evidence: 'uncertain', coverage: 0, calls: 3, repeated: 41 },
      { ...base.items[1], path: 'short.ts', evidence: 'partial', coverage: 0.4 },
    ];
    const answer = (url: string) => (url.split('?')[0].endsWith('/files') ? ok({ ...base, total: items.length, items }) : undefined);
    for (const query of ['', 'signal=missing_evidence']) {
      open('reads-complete', { query, answer });
      const rows = await loadedRows();
      expect(cells(rows[0]).slice(1, query ? 5 : 6)).toContain('not confirmed');
      expect(cells(rows[0]).join(' ')).not.toContain('%');
      expect(cells(rows[0])).toEqual(expect.arrayContaining(['3', '41']));
      expect(within(rows[0]).getByText('not confirmed')).toHaveAccessibleDescription(
        'The version the auditors read was not confirmed, so its lines are not known.'
      );
      if (!query) expect(within(rows[0]).getByRole('img', { name: /^Line bands/ })).toBeInTheDocument();
      expect(cells(rows[1]).join(' ')).toContain('≥ 40%');
      cleanup();
    }
  });

  it('never rounds a plan with a deferred file up to 100% picked', async () => {
    const summary = loadFrame('reads-complete').responses.summary!;
    const dimensions = summary.dimensions.map((d) => (d.dim === 'architecture' ? { ...d, pickedShare: 0.996, deferred: 1 } : d));
    open('reads-complete', { answer: (url) => (url.endsWith(`/coverage/${RUN}`) ? ok({ ...summary, dimensions }) : undefined) });
    expect(text(await card('architecture'))).toContain('99% picked · 1 file deferred');
  });

  it('hides the plan cards, as the summary, until a toggle’s answer is there', async () => {
    const next = deferred();
    open('reads-complete', { answer: (url) => (url.endsWith(`/coverage/${RUN}?attempts=1`) ? next.reply : undefined) });
    await loadedRows();
    const old = await card('architecture');
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(old).not.toBeVisible());
    expect(old).toBeInTheDocument();
    await act(async () => void next.release(ok(loadFrame('reads-complete').responses.summary!)));
    await waitFor(() => expect(old).toBeVisible());
  });

  it('keeps the plan cards on screen while a picked dimension loads: they are not narrowed by it', async () => {
    const held = deferred();
    open('reads-complete', { answer: (url) => (url.includes('dim=security') ? held.reply : undefined) });
    await loadedRows();
    const bugs = await card('bugs');
    click(within(await card('security')).getByRole('button', { name: 'security' }));
    await waitFor(async () => expect(within(await card('security')).getByRole('button', { name: 'security' })).toHaveAttribute('aria-pressed', 'true'));
    expect(bugs).toBeVisible();
  });

  it('titles the picked shard or agent with its whole label, which the box may cut', async () => {
    const summary = loadFrame('reads-complete').responses.summary!;
    const agent = summary.dimensions[1].shards[1].agent!;
    open('reads-complete', { query: `agent=${agent.agentId}` });
    await loadedRows();
    const box = await select('Shard / agent');
    expect(box).toHaveAttribute('title', box.selectedOptions[0].textContent);
    expect(box.title).toMatch(/ · shard \d+ · attempt \d+$/);
    await change('Shard / agent', '');
    await waitFor(async () => expect(await select('Shard / agent')).not.toHaveAttribute('title'));
  });

  it('reads-dimension: a card sets the header’s dimension, the list follows, the cards stay and picking again clears', async () => {
    const complete = loadFrame('reads-complete').responses.summary!;
    const scoped: CoverageSummary = { ...complete, dimensions: complete.dimensions.filter((d) => d.dim === 'security') };
    const api = open('reads-dimension', {
      query: '',
      answer: (url) => (url.split('?')[0].endsWith(RUN) && url.includes('dim=security') ? ok(scoped) : undefined)
    });
    click(within(await card('security')).getByRole('button', { name: 'security' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ dim: 'security' }));
    expect(api.coverage()).toContain(`${api.base}?dim=security`);
    await waitFor(async () => expect(within(await card('security')).getByRole('button', { name: 'security' })).toHaveAttribute('aria-pressed', 'true'));
    expect((await select('Dimension')).value).toBe('security');
    expect(await card('bugs')).toBeInTheDocument();
    expect(text(await region('Files'))).toContain('42 in the list');
    click(within(await card('security')).getByRole('button', { name: 'security' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads`));
  });

  it('reads-files-paged: “Show 100 more” appends and counts “200 of 530”', async () => {
    const api = open('reads-files-paged');
    expect(await loadedRows()).toHaveLength(100);
    click(screen.getByRole('button', { name: 'Show 100 more' }));
    await waitFor(async () => expect(await fileRows()).toHaveLength(200));
    expect(api.asked('files')).toEqual({ offset: '100' });
    expect(text(await region('Files'))).toContain('200 of 530');
  });

  it('a further page has the 30 s of a coverage read', async () => {
    const api = open('reads-files-paged');
    await loadedRows();
    const timers = jest.spyOn(globalThis, 'setTimeout');
    click(screen.getByRole('button', { name: 'Show 100 more' }));
    await waitFor(async () => expect(await fileRows()).toHaveLength(200));
    expect(api.asked('files')).toEqual({ offset: '100' });
    expect(timers.mock.calls.map(([, delay]) => delay).filter((delay) => delay === 30_000 || delay === 15_000)).toEqual([30_000]);
    timers.mockRestore();
  });

  it('with 30 left reads “Show 30 more”, and it goes when the list is complete', async () => {
    const pages = loadFrame('reads-files-paged').responses.files!;
    const first: CoverageFiles = { ...pages[0], total: 130 };
    const second: CoverageFiles = { ...pages[1], items: pages[1].items.slice(0, 30), total: 130 };
    open('reads-files-paged', { answer: (url) => (url.includes('/files') ? ok(url.includes('offset=') ? second : first) : undefined) });
    await loadedRows();
    click(screen.getByRole('button', { name: 'Show 30 more' }));
    await waitFor(async () => expect(await fileRows()).toHaveLength(130));
    expect(screen.queryByRole('button', { name: /^Show \d+ more$/ })).not.toBeInTheDocument();
  });

  it('reads-summary-only: a quick run says so, links its report and asks for no coverage', async () => {
    const api = open('reads-summary-only');
    expect(await screen.findByRole('heading', { name: 'Summary only' })).toBeInTheDocument();
    expect(screen.getByText('Quick and imported runs keep no record of which lines were read.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open its report ›' })).toHaveAttribute('href', `#/r/${ID}/run/20261215T100300-7be19d2`);
    expect(api.coverage()).toEqual([]);
  });

  it('an imported run is summary only too', async () => {
    const runs = runList(frameRuns(loadFrame('reads-complete'))).map((r) => (r.runId === RUN ? { ...r, imported: true, inCoverage: false } : r));
    const api = open('reads-complete', { runs });
    expect(await screen.findByRole('heading', { name: 'Summary only' })).toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
  });

  it('a deep run of another scope says so, links its report and asks for no coverage', async () => {
    const runs = runList(frameRuns(loadFrame('reads-complete'))).map((r) => (r.runId === RUN ? { ...r, inCoverage: false } : r));
    const api = open('reads-complete', { runs });
    expect(await screen.findByRole('heading', { name: 'Audited under another scope' })).toBeInTheDocument();
    expect(
      screen.getByText('This repo is registered under a different scope now, so what this run read is not looked up here. Its report and grades are unaffected.')
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open its report ›' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}`);
    expect(screen.queryByRole('heading', { name: 'Summary only' })).not.toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
  });

  it('reads-no-history: the run stays selected, with no totals', async () => {
    open('reads-no-history');
    expect(await screen.findByRole('heading', { name: 'No local read history' })).toBeInTheDocument();
    expect(screen.getByText(/This run’s evidence was recorded on another machine, or before evidence was kept\. Its report and grades are unaffected\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open its report ›' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}`);
    expect(screen.getByRole('button', { name: /^17 Dec 2026 · / })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Files' })).not.toBeInTheDocument();
  });

  it('a removed run says so, when, and that its report stays, with no totals and no Retry', async () => {
    const frame = loadFrame('reads-no-history');
    const removed = { ...frame.responses.summary!, status: 'removed', removedAt: '2026-12-28T10:00:00.000Z' };
    open('reads-no-history', { answer: (url) => (url.split('?')[0].endsWith(`/coverage/${RUN}`) ? ok(removed) : undefined) });
    expect(await screen.findByRole('heading', { name: 'This run’s evidence was removed' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'The board keeps the detailed evidence of each repo’s newest 50 deep audits, and drops a repo’s evidence 30 days after it leaves the board. ' +
        'This run’s was removed on 28 Dec 2026. Its report and grades are unaffected.'
    );
    expect(screen.getByRole('link', { name: 'Open its report ›' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}`);
    expect(screen.queryByText('No local read history')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('has words for a signal whose run’s evidence was removed', () => {
    expect(signalReasonText('run_removed')).toBe('the run’s evidence was removed');
  });

  it('reads-pending: offers Retry, which asks again', async () => {
    const api = open('reads-pending');
    expect(await screen.findByRole('heading', { name: 'Evidence for this run is waiting to be ingested.' })).toBeInTheDocument();
    const before = api.coverage().filter((u) => u === api.base).length;
    click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.coverage().filter((u) => u === api.base).length).toBeGreaterThan(before));
  });

  it('reads-rejected: one red notice with the code and no Retry', async () => {
    open('reads-rejected');
    const notice = await screen.findByRole('alert');
    expect(text(notice)).toContain('This run’s evidence was rejected (digest-mismatch).');
    expect(text(notice)).toContain('Reports, grades and scheduling are unaffected.');
    expect(notice).toHaveClass('r');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('an unsupported schema reads as on Coverage', async () => {
    const body = loadFrame('coverage-unsupported-schema').responses.current!;
    open('reads-complete', { answer: (url) => (url.includes('/coverage/') ? ok({ ...loadFrame('reads-rejected').responses.summary!, status: body.status, code: body.code }) : undefined) });
    const notice = await screen.findByRole('alert');
    expect(text(notice)).toContain(`The evidence database has an unsupported schema (${body.code}).`);
    expect(notice).toHaveClass('r');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('reads-too-large: the sentence, the limit and the report link, no totals and no Retry', async () => {
    open('reads-too-large');
    expect(await screen.findByRole('heading', { name: 'This audit holds too much evidence to read at once.' })).toBeInTheDocument();
    expect(screen.getByText(/It holds over 200,000 evidence rows\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open its report ›' })).toHaveAttribute('href', `#/r/${ID}/run/${RUN}`);
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('reads-update-pending: the page as usual under one header line', async () => {
    open('reads-update-pending');
    expect(await screen.findByText('An evidence update for this run is waiting to be ingested.')).toBeInTheDocument();
    expect(await region('Summary')).toBeInTheDocument();
  });

  it('reads-update-rejected: the line names the code', async () => {
    open('reads-update-rejected');
    const line = await screen.findByText(/An evidence update for this run was rejected/);
    expect(text(line)).toBe('An evidence update for this run was rejected (attempt-mismatch).');
  });
});

describe('a failed run load', () => {
  it('shows its error, and Retry draws the page', async () => {
    let down = true;
    open('reads-complete', { answer: (url) => (down && url === `/api/rows/${ID}/runs` ? { status: 500, body: undefined } : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The board API is not reachable.');
    down = false;
    click(screen.getByRole('button', { name: 'Retry' }));
    expect(await region('Summary')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['its run', '/runs'],
    ['its run and its summary', '']
  ])('keeps the page when the run records cannot be read for %s, with one message whose Retry clears it', async (_, under) => {
    let broken = false;
    const unreadable = { status: 500, body: { message: "This repo's run records could not be read (audits/: could not read the folder — EMFILE).", code: 'records-unreadable' } };
    const api = open('reads-complete', { answer: (url) => (broken && url.startsWith(`/api/rows/${ID}${under}`) && !url.includes('/files') ? unreadable : undefined) });
    await region('Summary');
    broken = true;
    await act(async () => api.newAudit());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(unreadable.body.message);
    expect(await region('Summary')).toBeInTheDocument();
    broken = false;
    click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(await region('Summary')).toBeInTheDocument();
  });

  it('a run that is not there links to the latest one, with no Retry', async () => {
    const gone = { status: 404, body: { message: 'No such run.', code: 'no-such-run' } };
    open('reads-complete', { answer: (url) => (url.startsWith(`/api/rows/${ID}/runs/`) ? gone : undefined) });
    expect(await screen.findByRole('alert')).toHaveTextContent('No such run.');
    expect(screen.getByRole('link', { name: 'Latest run' })).toHaveAttribute('href', `#/r/${ID}/run`);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });
});

describe('while an evidence update waits to be ingested', () => {
  afterEach(() => jest.useRealTimers());

  it.each([['with no filter', ''], ['under a dimension', 'dim=bugs']])('the files list follows the summary’s evidence, %s', async (_, query) => {
    jest.useFakeTimers();
    const { summary, files } = loadFrame('reads-update-pending').responses;
    let done = false;
    const api = open('reads-update-pending', {
      query,
      answer: (url) => {
        const snapshot = done ? 's2' : 's1';
        const path = url.split('?')[0];
        if (path.endsWith('/files')) return ok({ ...files![0], snapshot });
        return path.endsWith(`/coverage/${RUN}`) ? ok({ ...summary!, snapshot, update: done ? null : summary!.update }) : undefined;
      }
    });
    const lists = () => api.coverage().filter((url) => url.split('?')[0].endsWith('/files'));
    await act(() => jest.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('An evidence update for this run is waiting to be ingested.')).toBeInTheDocument();
    expect(lists()).toHaveLength(1);
    done = true;
    await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS * 20));
    expect(screen.queryByText('An evidence update for this run is waiting to be ingested.')).not.toBeInTheDocument();
    expect(lists()).toHaveLength(2);
  });
});

describe('a 503', () => {
  const body = () => loadFrame('coverage-503-busy').error!;

  it.each(['reads-complete', 'reads-pending'])('takes the place of everything below the header over %s, and Retry brings it back', async (id) => {
    let down = true;
    open(id, { answer: (url) => (down && url.includes('/files') ? body() : undefined) });
    expect(await screen.findByRole('heading', { name: (body().body as { message: string }).message })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '‹ Run' })).not.toBeInTheDocument();
    down = false;
    click(screen.getByRole('button', { name: 'Retry' }));
    if (id === 'reads-pending') expect(await screen.findByRole('heading', { name: 'Evidence for this run is waiting to be ingested.' })).toBeInTheDocument();
    else expect(await region('Summary')).toBeInTheDocument();
  });
});

describe('the header filters', () => {
  it('picks a shard or an agent, and each replaces the other', async () => {
    const api = open('reads-complete');
    await loadedRows();
    await change('Shard / agent', 'shard:fe-be:2');
    await waitFor(() => expect(api.asked('files')).toEqual({ dim: 'fe-be', shard: '2' }));
    expect(api.coverage()).toContain(`${api.base}?dim=fe-be&shard=2`);
    await change('Shard / agent', 'agent:a-bugs-1');
    // That attempt was not accepted, so picking it counts retries too.
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'a-bugs-1', attempts: '1' }));
    expect((await select('Shard / agent')).value).toBe('agent:a-bugs-1');
  });

  it('toggles retries and verification on their own, and the reads confidence', async () => {
    const api = open('reads-complete');
    await loadedRows();
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(api.asked('summary')).toEqual({ attempts: '1' }));
    click(await screen.findByRole('checkbox', { name: '+ verification' }));
    await waitFor(() => expect(api.asked('summary')).toEqual({ attempts: '1', verification: '1' }));
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ verification: '1' }));
    await change('Reads', 'both');
    await waitFor(() => expect(api.asked('files')).toEqual({ confidence: 'both', verification: '1' }));
  });

  it('keeps the filters in the address, so going back restores them', async () => {
    const api = open('reads-complete', { query: 'attempts=1&sort=calls' });
    await loadedRows();
    expect(api.asked('files')).toEqual({ attempts: '1', sort: 'calls' });
    const before = window.location.hash;
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ sort: 'calls' }));
    go(before);
    await waitFor(() => expect(api.asked('files')).toEqual({ attempts: '1', sort: 'calls' }));
    expect(await screen.findByRole('checkbox', { name: '+ retries' })).toBeChecked();
  });

  it('searches paths and sorts by a column, keeping the answer’s order', async () => {
    const api = open('reads-complete');
    const answered = loadFrame('reads-complete').responses.files![0].items.map((f) => f.path);
    expect(await paths()).toEqual(answered);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search paths' }), { target: { value: 'ledger' } });
    await waitFor(() => expect(api.asked('files')).toEqual({ q: 'ledger' }));
    await loadedRows();
    click(within(await screen.findByRole('table', { name: 'Files' })).getByRole('button', { name: 'Calls' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ q: 'ledger', sort: 'calls' }));
    expect(api.asked('summary')).toEqual({});
    expect(await paths()).toEqual(answered);
  });

  it('keeps the newest filter’s answer when an older one lands late', async () => {
    const late = deferred();
    const complete = loadFrame('reads-complete').responses.summary!;
    const named = (n: number): CoverageSummary => ({ ...complete, totals: { ...complete.totals!, filesTouched: n } });
    open('reads-complete', {
      answer: (url) => {
        const [path, query] = url.split('?');
        if (!path.endsWith(RUN)) return undefined;
        if (query === 'attempts=1') return late.reply;
        return query === 'verification=1' ? ok(named(222)) : undefined;
      }
    });
    await loadedRows();
    go(`#/r/${ID}/run/${RUN}/reads?attempts=1`);
    go(`#/r/${ID}/run/${RUN}/reads?verification=1`);
    await waitFor(async () => expect(await summaryText()).toContain('222 of 530'));
    await act(async () => void late.release(ok(named(111))));
    expect(await summaryText()).toContain('222 of 530');
  });
});

describe('the run chip', () => {
  const older = async () => (await screen.findByRole('link', { name: 'Older run' })).getAttribute('href');

  it('steps over deep runs that are not imported, on the Reads route', async () => {
    const runs = runList(frameRuns(loadFrame('reads-complete'))).map((r) => (r.runId.startsWith('20261216') ? { ...r, imported: true, inCoverage: false } : r));
    open('reads-complete', { runs });
    // 16 Dec is imported and 15 Dec is a quick run.
    expect(await older()).toBe(`#/r/${ID}/run/20261214T170500-4da90c1/reads`);
    expect(screen.getByRole('button', { name: 'Newer run' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('steps over a deep run of another scope', async () => {
    const runs = runList(frameRuns(loadFrame('reads-complete'))).map((r) => (r.runId.startsWith('20261216') ? { ...r, inCoverage: false } : r));
    open('reads-complete', { runs });
    expect(await older()).toBe(`#/r/${ID}/run/20261214T170500-4da90c1/reads`);
  });
});

describe('the reads routes in the app', () => {
  it('starts anew when the repo is registered again under another scope', async () => {
    let scope = '.';
    const reads = loadFrame('reads-complete');
    serve(reads, {
      answer: (url) =>
        url === '/api/meta' ? ok(meta)
        : url === '/api/rows' ? ok({ registry: { readable: true }, rows: [{ ...okRow, scope }] })
        : url === '/api/settings' ? ok(DEFAULT_BOARD_SETTINGS)
        : url === `/api/rows/${ID}/runs` && scope !== '.' ? ok(runList(frameRuns(reads)).map((r) => ({ ...r, inCoverage: false })))
        : undefined
    });
    window.location.hash = `#/r/${ID}/run/${RUN}/reads`;
    render(<App />);
    expect(await region('Summary')).toBeInTheDocument();
    scope = 'apps/web';
    act(() => void fireEvent(document, new Event('visibilitychange')));
    expect(await screen.findByRole('heading', { name: 'Audited under another scope' })).toBeInTheDocument();
  });

  it.each([
    ['reads', 'Summary'],
    ['reads/file?v=7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44%3A401', 'File']
  ])('draws Run › Reads at %s', async (path, pane) => {
    const rows = { registry: { readable: true }, rows: [okRow] };
    const reads = loadFrame('reads-complete');
    const { file, source } = loadFrame('file-read').responses;
    const api = serve({ ...reads, responses: { ...reads.responses, file, source } }, {
      answer: (url) => (url === '/api/meta' ? ok(meta) : url === '/api/rows' ? ok(rows) : url === '/api/settings' ? ok(DEFAULT_BOARD_SETTINGS) : undefined)
    });
    window.location.hash = `#/r/${ID}/run/${RUN}/${path}`;
    render(<App />);
    expect(await region(pane)).toBeInTheDocument();
    expect(api.coverage().some((url) => url.includes('/next'))).toBe(false);
  });
});

/** The filters the address holds. */
const addressed = () => Object.fromEntries(new URLSearchParams(window.location.hash.split('?')[1] ?? ''));
/** A frame's summary, changed. */
const changed = (id: string, change: (s: CoverageSummary) => void): CoverageSummary => {
  const copy = JSON.parse(JSON.stringify(loadFrame(id).responses.summary!)) as CoverageSummary;
  change(copy);
  return copy;
};
/** Answers every summary request of the run with `body`. */
const summaries = (body: CoverageSummary) => (url: string) => (url.split('?')[0].endsWith(RUN) && url.includes('/coverage/') ? ok(body) : undefined);
const tips = (cell: HTMLElement) => [...cell.querySelectorAll('[role="tooltip"]')].map((t) => t.textContent);
const openShard = async (dim: string, name: RegExp) => {
  const el = await card(dim);
  click(within(el).getByRole('button', { name }));
  return text(el);
};
const optionLabels = async () => [...(await select('Shard / agent')).options].map((o) => o.textContent);

describe('what each number counts', () => {
  it('“Assigned, not read” says its denominator and draws the amber share', async () => {
    open('reads-assigned-no-read');
    const button = await metric('Assigned, not read');
    expect(text(button)).toContain('Of the files an auditor was given, how many it never opened. Empty files are left out. The list below shows only these.');
    const bar = button.querySelector('.bar.cv-bar-lg > i')!;
    expect(bar).toHaveClass('w');
    expect(bar).toHaveStyle({ width: '4.4%' });
  });

  it('with incomplete evidence, it also says how many targets had no transcript', async () => {
    open('reads-incomplete', { query: 'signal=assigned_no_read' });
    expect(text(await metric('Assigned, not read'))).toContain(
      'Of the files an auditor was given, how many it never opened. Empty files are left out, and so are 22 whose shard left no transcript. The list below shows only these.'
    );
  });

  it('the “+N” of Plan and of Next names each dimension once, with its bucket', async () => {
    open('reads-complete');
    const cellsOfFirst = within((await loadedRows())[0]).getAllByRole('cell');
    expect(tips(cellsOfFirst[6])).toEqual(['bugs: unread · fe-be: unread · security: unread']);
    expect(tips(cellsOfFirst[8])).toEqual(['security: sample · bugs: skipped · fe-be: skipped']);
  });

  it('with retries and verification counted, nothing says they are not', async () => {
    const all = changed('reads-complete', (s) => {
      s.excluded = { retryAgents: 0, skepticAgents: 0, inferredFragments: 0 };
      s.usage = { ...s.allAttemptUsage };
    });
    open('reads-complete', { query: 'attempts=1&verification=1', answer: summaries(all) });
    await loadedRows();
    expect(await summaryText()).toContain('Of every line returned to an auditor, how many it or another had already seen. Counts retries and verification agents too.');
    expect(await summaryText()).not.toContain('Leaves out 0');
    click(await metric('Tokens'));
    expect(await summaryText()).toContain(
      'From the messages of the accepted auditors, their retries and the verification agents, once per agent. Not a price, and not split by file.'
    );
    expect(await summaryText()).toContain('28 agents');
    expect(await openShard('bugs', /^1 · retry$/)).toContain('1 retryother attempts, counted');
    expect((await optionLabels()).filter((l) => l!.includes('not counted'))).toEqual([]);
    expect(document.body.textContent).not.toMatch(/not counted|used .* more/);
  });

  it('with retries alone, only verification is still out', async () => {
    const some = changed('reads-complete', (s) => {
      s.excluded = { retryAgents: 0, skepticAgents: 11, inferredFragments: 18 };
    });
    open('reads-complete', { query: 'attempts=1', answer: summaries(some) });
    await loadedRows();
    expect(await summaryText()).toContain('Counts retries. Leaves out 11 verification agents. The list below is sorted to match.');
    click(await metric('Tokens'));
    expect(await summaryText()).toContain('From the messages of the accepted auditors and their retries, once per agent. Verification used 708K more.');
    expect(await openShard('bugs', /^1 · retry$/)).toContain('1 retryother attempts, counted');
    expect(await optionLabels()).toContain('verification agent 7, not counted');
    expect((await optionLabels()).filter((l) => l!.startsWith('bugs · shard 1 · attempt') && l!.includes('not counted'))).toEqual([]);
  });

  it('with verification alone, only retries are still out', async () => {
    const some = changed('reads-complete', (s) => {
      s.excluded = { retryAgents: 3, skepticAgents: 0, inferredFragments: 18 };
    });
    open('reads-complete', { query: 'verification=1', answer: summaries(some) });
    await loadedRows();
    expect(await summaryText()).toContain('Counts verification agents. Leaves out 3 retries. The list below is sorted to match.');
    click(await metric('Tokens'));
    expect(await summaryText()).toContain('From the messages of the accepted auditors and the verification agents, once per agent. Retries used 708K more.');
    expect(await openShard('bugs', /^1 · retry$/)).toContain('1 retryother attempts, not counted');
    expect((await optionLabels()).filter((l) => l!.startsWith('verification agent')))
      .toEqual(Array.from({ length: 11 }, (_, i) => `verification agent ${i + 1}`));
  });

  it.each([
    ['', 'Leaves out 3 retries. Verification agents belong to no dimension.',
      'From the messages of the accepted auditors, once per agent. Retries used 708K more. Verification agents belong to no dimension. Not a price'],
    ['&verification=1', 'Leaves out 3 retries. Verification agents belong to no dimension.',
      'From the messages of the accepted auditors, once per agent. Retries used 708K more. Verification agents belong to no dimension. Not a price'],
    ['&attempts=1', 'Counts retries. Verification agents belong to no dimension.',
      'From the messages of the accepted auditors and their retries, once per agent. Verification agents belong to no dimension. Not a price'],
    ['&attempts=1&verification=1', 'Counts retries. Verification agents belong to no dimension.',
      'From the messages of the accepted auditors and their retries, once per agent. Verification agents belong to no dimension. Not a price']
  ])('under a dimension, verification agents are neither counted nor left out (dim=security%s)', async (toggles, repeats, tokens) => {
    const scoped = changed('reads-complete', (s) => {
      s.excluded = { retryAgents: toggles.includes('attempts') ? 0 : 3, skepticAgents: 0, inferredFragments: 18 };
    });
    open('reads-complete', { query: `dim=security${toggles}`, answer: summaries(scoped) });
    await loadedRows();
    expect(await summaryText()).toContain(`had already seen. ${repeats} The list below`);
    click(await metric('Tokens'));
    expect(await summaryText()).toContain(tokens);
    expect(await summaryText()).toMatch(/14 auditors/);
  });
});

describe('picking an attempt the toggles leave out', () => {
  it('turns “+ retries” on, and turning it off again drops the pick', async () => {
    const api = open('reads-complete');
    await loadedRows();
    await change('Shard / agent', 'agent:a-bugs-1');
    await waitFor(() => expect(addressed()).toEqual({ attempts: '1', agent: 'a-bugs-1' }));
    expect(await screen.findByRole('checkbox', { name: '+ retries' })).toBeChecked();
    click(await screen.findByRole('checkbox', { name: '+ retries' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads`));
    await waitFor(() => expect(api.asked('files')).toEqual({}));
    expect((await select('Shard / agent')).value).toBe('');
  });

  it('turns “+ verification” on for a verification agent', async () => {
    const api = open('reads-complete');
    await loadedRows();
    await change('Shard / agent', 'agent:a-check-7');
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'a-check-7', verification: '1' }));
    expect(await screen.findByRole('checkbox', { name: '+ verification' })).toBeChecked();
  });

  it('lists the verification agents after the auditors, and turning “+ verification” off drops the pick', async () => {
    open('reads-complete', { query: 'verification=1&agent=a-check-7' });
    await loadedRows();
    expect((await select('Shard / agent')).selectedOptions[0].textContent).toBe('verification agent 7');
    expect((await optionLabels()).slice(-11)).toEqual(Array.from({ length: 11 }, (_, i) => `verification agent ${i + 1}`));
    click(await screen.findByRole('checkbox', { name: '+ verification' }));
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads`));
  });

  it('a link to a verification agent without the toggle turns it on', async () => {
    const api = open('reads-complete', { query: 'agent=a-check-3' });
    await waitFor(() => expect(addressed()).toEqual({ verification: '1', agent: 'a-check-3' }));
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'a-check-3', verification: '1' }));
  });

  it('a link without the toggle shows no zeros: it waits for the run’s agents and turns it on', async () => {
    const all = deferred();
    const zero = changed('reads-complete', (s) => {
      s.totals!.filesTouched = 0;
    });
    open('reads-complete', {
      query: 'agent=a-bugs-1',
      answer: (url) => {
        const [path, query] = url.split('?');
        if (!path.endsWith(`/coverage/${RUN}`)) return undefined;
        if (query === undefined) return all.reply;
        return query === 'agent=a-bugs-1' ? ok(zero) : undefined;
      }
    });
    await screen.findByRole('button', { name: /^17 Dec 2026/ });
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    await act(async () => void all.release(ok(loadFrame('reads-complete').responses.summary!)));
    await waitFor(() => expect(addressed()).toEqual({ attempts: '1', agent: 'a-bugs-1' }));
    expect(await summaryText()).toContain('412 of 530');
  });
});

describe('the edges of one audit’s page', () => {
  it.each([
    ['reads-update-pending', 'a'],
    ['reads-update-rejected', 'r']
  ])('%s: the update line is a tinted status below the filters', async (id, tone) => {
    open(id);
    const line = await screen.findByRole('status');
    expect(text(line)).toContain('An evidence update for this run');
    expect(line).toHaveClass('rd-note', tone);
    expect(line.querySelector('.dot')).toHaveClass(tone);
    const back = screen.getByRole('link', { name: '‹ Run' });
    expect(back.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a dimension with no shard rows whose transcript is missing has only a lower bound, though no file was assigned', async () => {
    const lost = changed('reads-incomplete', (s) => {
      const db = s.dimensions.find((d) => d.dim === 'db')!;
      Object.assign(db, { shards: [], files: 0, units: 0, uniqueLines: 0, traceMissing: true });
    });
    open('reads-incomplete', { answer: summaries(lost) });
    const db = await card('db');
    expect(text(db)).toContain('≥ 0 linesobserved');
    expect(within(db).getByRole('link', { name: 'Session ›' })).toBeInTheDocument();
  });

  it('a dispatched dimension with no shards and no files read an exact 0 lines, with no session to open', async () => {
    const empty = changed('reads-incomplete', (s) => {
      const db = s.dimensions.find((d) => d.dim === 'db')!;
      Object.assign(db, { dispatchState: 'created', shards: [], files: 0, units: 0, uniqueLines: 0 });
    });
    open('reads-incomplete', { answer: summaries(empty) });
    const db = await card('db');
    expect(text(db)).toContain('0 linesobserved');
    expect(text(db)).not.toContain('≥');
    expect(within(db).queryByRole('link', { name: 'Session ›' })).not.toBeInTheDocument();
  });

  it('a failed unfiltered summary says why where the cards go', async () => {
    open('reads-complete', {
      query: 'dim=security',
      answer: (url) => (url.endsWith(`/coverage/${RUN}`) ? { status: 500, body: { message: 'The cards broke.' } } : undefined)
    });
    expect(await screen.findByText('The cards broke.')).toHaveAttribute('role', 'alert');
    expect(await region('Summary')).toBeInTheDocument();
  });

  it.each([
    ['a JSON 500', () => ({ status: 500, body: { message: 'The cards broke.' } }), 'The cards broke.'],
    ['a rejected fetch', () => Promise.reject(new TypeError('Failed to fetch')), 'The board API is not reachable.']
  ] as [string, () => Reply | Promise<Reply>, string][])('an unfiltered summary that meets %s offers Retry where the cards go, which asks for it alone', async (_, failure, message) => {
    let broken = true;
    const api = open('reads-complete', { query: 'dim=security', answer: (url) => (broken && url.endsWith(`/coverage/${RUN}`) ? failure() : undefined) });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(await region('Summary')).toBeInTheDocument();
    expect(await loadedRows()).not.toHaveLength(0);
    broken = false;
    const before = api.coverage().length;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await card('security')).toBeInTheDocument();
    expect(api.coverage().slice(before)).toEqual([api.base]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a shard no card has is still named in its box, and “all” clears it', async () => {
    open('reads-complete', { query: 'dim=security&shard=9' });
    await waitFor(async () => expect((await optionLabels()).length).toBeGreaterThan(2));
    const box = await select('Shard / agent');
    expect(box.selectedOptions[0].textContent).toBe('security · shard 9');
    await change('Shard / agent', '');
    await waitFor(() => expect(window.location.hash).toBe(`#/r/${ID}/run/${RUN}/reads?dim=security`));
    expect((await optionLabels()).filter((l) => l === 'security · shard 9')).toEqual([]);
  });

  it('a failed summary keeps the filter row, so the filter can be cleared', async () => {
    open('reads-complete', {
      query: 'dim=security',
      answer: (url) => (url.includes(`/coverage/${RUN}?dim=security`) ? { status: 500, body: { message: 'No answer.' } } : undefined)
    });
    expect(await screen.findByText('No answer.')).toBeInTheDocument();
    await change('Dimension', '');
    expect(await region('Summary')).toBeInTheDocument();
  });

  it('a filtered summary that breaks keeps the filter row, and its Retry draws the page', async () => {
    let broken = true;
    open('reads-complete', {
      query: 'dim=security',
      answer: (url) => (broken && url.includes(`/coverage/${RUN}?dim=security`) ? { status: 500, body: { message: 'No answer.' } } : undefined)
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('No answer.');
    expect(await select('Dimension')).toBeInTheDocument();
    broken = false;
    await click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await region('Summary')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('no line returned reads “—” for Repeats', async () => {
    const none = changed('reads-complete', (s) => {
      Object.assign(s.totals!, { repeated: 0, occurrences: 0, repeatShare: null });
    });
    open('reads-complete', { answer: summaries(none) });
    expect(text(await metric('Repeats'))).toContain('Repeats—');
    expect(await summaryText()).not.toContain('0 of 0');
  });

  it('the ends of the date picker speak of deep runs', async () => {
    const runs = runList(frameRuns(loadFrame('reads-complete'))).filter((r) => r.runId === RUN);
    open('reads-complete', { runs });
    expect(await screen.findByRole('button', { name: 'Older run' })).toHaveAccessibleDescription('This is the first deep run');
    expect(screen.getByRole('button', { name: 'Newer run' })).toHaveAccessibleDescription('This is the latest deep run');
  });

  it('keeps the open metric across a filter change and holds the summary’s place without its old numbers', async () => {
    const next = deferred();
    open('reads-complete', { answer: (url) => (url.endsWith(`/coverage/${RUN}?verification=1`) ? next.reply : undefined) });
    await loadedRows();
    click(await metric('Tokens'));
    const old = await region('Summary');
    click(await screen.findByRole('checkbox', { name: '+ verification' }));
    await waitFor(() => expect(old).not.toBeVisible());
    expect(old).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Summary' })).not.toBeInTheDocument();
    await act(async () => void next.release(ok(loadFrame('reads-complete').responses.summary!)));
    await waitFor(() => expect(old).toBeVisible());
    expect(await metric('Tokens')).toHaveAttribute('aria-expanded', 'true');
  });

  it('every metric is a button the keyboard reaches, and incomplete evidence adds “unknown” to the legend', async () => {
    open('reads-incomplete');
    for (const name of ['Files touched', 'Unique lines', 'Repeats', 'Assigned, not read', 'Tokens']) {
      const button = await metric(name);
      expect(button.tagName).toBe('BUTTON');
      button.focus();
      expect(button).toHaveFocus();
    }
    await loadedRows();
    expect(text(await region('Files'))).toContain('unknown');
  });
});

describe('two rows with the same run id', () => {
  it('never holds one row’s summary in the other’s place', async () => {
    const other = { ...okRow, id: 'cad-web', scope: 'web' };
    const frame = loadFrame('reads-complete');
    const api = serve(frame, { answer: (url) => (url.includes('/rows/cad-web/coverage/') ? deferred().reply : undefined) });
    // The second row lists the same runs.
    const served = api.fetchMock.getMockImplementation()!;
    api.fetchMock.mockImplementation((url: string) => served(url.includes('/coverage/') ? url : url.replace('/rows/cad-web/', `/rows/${ID}/`)));
    const view = (rowId: string) => <ReadsView rows={[okRow, other]} meta={meta} rowId={rowId} runId={RUN} query={{}} today={TODAY} />;
    const { rerender } = render(view(ID));
    const old = await region('Summary');
    rerender(view('cad-web'));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(old).not.toBeInTheDocument();
    // Not even hidden: nothing of this row has been answered yet.
    expect(document.querySelectorAll('section[aria-label="Summary"]')).toHaveLength(0);
  });
});

describe('a paired auditor', () => {
  /** fe-be 2 and bugs 3 read by one agent, `accepted` for each of the two. */
  const paired = (first = true, second = true) =>
    changed('reads-complete', (s) => {
      const of = (dim: string, k: number) => s.dimensions.find((d) => d.dim === dim)!.shards.find((x) => x.k === k)!;
      const [a, b] = [of('fe-be', 2), of('bugs', 3)];
      const agent = { ...a.agent!, agentId: 'pair', attempt: 1 };
      const put = (on: typeof a, other: typeof a, accepted: boolean) => {
        const own = { ...agent, accepted, pairedWith: { dim: other.dim, k: other.k } };
        on.otherAttempts = accepted ? [] : [own];
        on.agent = accepted ? own : null;
      };
      put(a, b, first);
      put(b, a, second);
    });
  const named = async () => (await optionLabels()).filter((l) => l!.includes('fe-be · shard 2') && l!.includes('attempt'));

  it('says on each card which shard it is paired with, and that the tokens are of both', async () => {
    open('reads-complete', { answer: summaries(paired()) });
    await loadedRows();
    const fe = await openShard('fe-be', /^2/);
    expect(fe).toContain('paired with bugs · shard 3');
    expect(fe).toContain('tokens, shared by both shards: in · cache read · cache write · out');
    const bugs = await openShard('bugs', /^3/);
    expect(bugs).toContain('paired with fe-be · shard 2');
    expect(bugs).toContain('tokens, shared by both shards');
    expect(await openShard('bugs', /^1/)).not.toMatch(/paired with|shared by both/);
  });

  it('is one choice of the agent filter, named with both shards', async () => {
    const api = open('reads-complete', { answer: summaries(paired()) });
    await loadedRows();
    expect(await named()).toEqual(['fe-be · shard 2 + bugs · shard 3 · attempt 1']);
    await change('Shard / agent', 'agent:pair');
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'pair' }));
  });

  it.each([[true, false], [false, true]])('needs no toggle while one of its halves is accepted (%s, %s)', async (first, second) => {
    const api = open('reads-complete', { answer: summaries(paired(first, second)) });
    await loadedRows();
    expect(await named()).toEqual(['fe-be · shard 2 + bugs · shard 3 · attempt 1']);
    await change('Shard / agent', 'agent:pair');
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'pair' }));
    expect(addressed()).toEqual({ agent: 'pair' });
  });

  it('needs “+ retries” when neither half was accepted', async () => {
    const api = open('reads-complete', { answer: summaries(paired(false, false)) });
    await loadedRows();
    expect(await named()).toEqual(['fe-be · shard 2 + bugs · shard 3 · attempt 1, not counted']);
    await change('Shard / agent', 'agent:pair');
    await waitFor(() => expect(api.asked('files')).toEqual({ agent: 'pair', attempts: '1' }));
  });
});

describe('the files list behind another page', () => {
  it.each([
    ['a file open', `#/r/${ID}/run/${RUN}/reads/file?v=${encodeURIComponent('7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:1')}`],
    ['the plan open', `#/r/${ID}/run/${RUN}/reads/next`]
  ])('with %s, a tab that comes back asks for the summary and no list; the way back asks for the list once, over its loaded rows', async (_, hash) => {
    const list = loadFrame('reads-complete').responses.files![0];
    const again = deferred();
    let held = false;
    const api = open('reads-complete', { answer: (url) => (held && url === `${api.base}/files` ? again.reply : undefined) });
    const before = await paths();
    await act(async () => void go(hash));
    await waitFor(() => expect(screen.queryByRole('table', { name: 'Files' })).not.toBeInTheDocument());
    held = true;
    const made = api.coverage().length;
    await act(async () => void fireEvent(document, new Event('visibilitychange')));
    const since = () => api.coverage().slice(made);
    const lists = () => since().filter((url) => url.split('?')[0] === `${api.base}/files`);
    expect(since()).toContain(api.base);
    expect(lists()).toEqual([]);
    await act(async () => void go(`#/r/${ID}/run/${RUN}/reads`));
    expect(await paths()).toEqual(before);
    expect(lists()).toEqual([`${api.base}/files`]);
    await act(async () => again.release(ok(list)));
    expect(await paths()).toEqual(before);
  });

  const busy = loadFrame('coverage-503-busy').error!;
  const busyHeading = () => screen.queryByRole('heading', { name: (busy.body as { message: string }).message });

  it.each([
    ['the plan', `#/r/${ID}/run/${RUN}/reads/next`, 'Next run'],
    ['a file', `#/r/${ID}/run/${RUN}/reads/file?v=${encodeURIComponent('7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44:1')}`, 'File']
  ])('%s stays when the list behind it meets a 503, which is shown on the way back', async (_, hash, name) => {
    const list = deferred();
    const { file } = loadFrame('file-read').responses;
    const { next } = loadFrame('next-available').responses;
    open('reads-complete', {
      answer: (url) => {
        if (url.includes('/files')) return list.reply;
        if (url.includes('/file?')) return ok(file);
        return url.includes('/next') ? ok(next) : undefined;
      }
    });
    await region('Summary');
    await act(async () => void go(hash));
    expect(await region(name)).toBeInTheDocument();
    await act(async () => list.release(busy));
    expect(busyHeading()).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name })).toBeInTheDocument();
    await act(async () => void go(`#/r/${ID}/run/${RUN}/reads`));
    expect(busyHeading()).toBeInTheDocument();
  });

  it('the plan stays when a new audit asks for the list behind it and that meets a 503', async () => {
    let refused = false;
    const { next } = loadFrame('next-available').responses;
    const api = open('reads-complete', { answer: (url) => (refused && url.includes('/files') ? busy : url.includes('/next') ? ok(next) : undefined) });
    await loadedRows();
    await act(async () => void go(`#/r/${ID}/run/${RUN}/reads/next`));
    await region('Next run');
    refused = true;
    const lists = () => api.coverage().filter((url) => url.includes('/files')).length;
    const before = lists();
    await act(async () => api.newAudit());
    await waitFor(() => expect(lists()).toBe(before + 1));
    await act(async () => {});
    expect(busyHeading()).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Next run' })).toBeInTheDocument();
  });
});
