/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { REQUEST_TIMEOUT_MS } from '../../client/src/lib/api';
import { tabRows } from '../../client/src/lib/findings';
import { useRoute } from '../../client/src/lib/route';
import { RunView } from '../../client/src/views/Run/RunView';
import { modeOf } from '../../shared/derive';
import { BANDS } from '../bands';
import type { Finding, Meta, RowSummary, Run, RunDetail, RunListItem } from '../../shared/types';
import { baseRun, strippedRun } from '../fixtures';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, bands: BANDS };
const TODAY = '2026-11-30';
const ID = 'cad';

function okRow(runId: string): RowSummary {
  return {
    id: ID,
    name: 'claude-agents-dashboard',
    path: '/p/claude-agents-dashboard',
    scope: '',
    state: 'ok',
    latest: { runId, runDay: '2026-11-30', mode: { tier: 'deep', label: 'incremental', fullDims: [] }, overall: { grade: 'B', score: null, heldBy: null, regraded: null }, grades: {}, open: { C: 0, I: 1, M: 5 } },
    hasPrior: true,
    repoState: null,
    runCount: 3,
    mdOnly: 0,
    unreadable: []
  };
}
const bareRow = (state: 'no-run-record' | 'folder-not-found', extra: Partial<RowSummary> = {}): RowSummary => ({
  id: ID, name: 'guide-manager', path: '/x/gone', scope: '', state, latest: null, hasPrior: false, repoState: null, runCount: 0, mdOnly: 0, unreadable: [], ...extra
});

function detailOf(run: Run, over: Partial<RunDetail> = {}): RunDetail {
  return { run, runDay: '2026-11-30', file: '2026-11-30-audit.json', prior: null, open: { C: 0, I: 1, M: 5 }, mode: modeOf(run, DIMS), regraded: null, hasReport: true, stateAfter: null, ...over };
}
const runsList = (...days: [string, string][]): RunListItem[] => days.map(([runId, runDay]) => ({ runId, runDay, tier: 'deep', overall: { grade: 'B', score: null, heldBy: null, regraded: null }, open: { C: 0, I: 0, M: 0 } }));

const json = (body: unknown, status = 200) =>
  Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });

/** `detail` answers any `/runs/<id>` request; `byRun` overrides per run id. */
function mockApi(o: { detail?: RunDetail; runs?: RunListItem[]; runStatus?: number; runMessage?: string; runCode?: string; down?: boolean; stall?: boolean }) {
  const fetchMock = jest.fn((url: string) => {
    if (o.down) return Promise.reject(new TypeError('Failed to fetch'));
    if (o.stall) return new Promise<never>(() => undefined);
    if (url === `/api/rows/${ID}/runs`) return json(o.runs ?? runsList(['r1', '2026-11-30']));
    if (url.startsWith(`/api/rows/${ID}/runs/`)) return o.runStatus ? json({ message: o.runMessage ?? 'No such run.', ...(o.runCode ? { code: o.runCode } : {}) }, o.runStatus) : json(o.detail);
    return json({ message: 'nope' }, 404);
  });
  (global as unknown as { fetch: unknown }).fetch = fetchMock;
  return fetchMock;
}

function renderRun(row: RowSummary, route: { runId?: string; findingId?: string } = {}) {
  return render(<RunView rows={[row]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} today={TODAY} />);
}
const loaded = () => screen.findByRole('region', { name: 'Run summary' });
const fact = (container: HTMLElement, key: string) => container.querySelector(`[data-fact="${key}"]`) as HTMLElement;
const card = (name: string) => screen.getByRole('heading', { name, level: 3 }).closest('.rv-card') as HTMLElement;

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('RunView header', () => {
  it('writes the run day, tier and short commit, taking the day from runDay and not the record date', async () => {
    const run = baseRun();
    expect(run.date).toBe('2026-11-29');
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByText('30 Nov · deep · f791402')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Overview / claude-agents-dashboard');
    expect(screen.getByRole('link', { name: 'Trends' })).toHaveAttribute('href', '#/r/cad/trends');
    expect(screen.getByRole('link', { name: 'Run' })).toHaveAttribute('href', `#/r/cad/run/${run.runId}`);
    expect(screen.getByRole('link', { name: 'State' })).toHaveAttribute('href', '#/r/cad');
  });

  it('opens the latest run when the route names none', async () => {
    const run = baseRun();
    const fetchMock = mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(fetchMock.mock.calls.map((c) => c[0])).toContain(`/api/rows/${ID}/runs/${run.runId}`);
  });

  it('renders a record with only the required fields', async () => {
    const run = strippedRun();
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId), { runId: run.runId });
    await loaded();
    expect(container.querySelector('.rv-line')).toHaveTextContent(/^30 Nov$/);
    expect(fact(container, 'overall')).toHaveTextContent('Overall –');
    expect(fact(container, 'loc').querySelector('b')).toHaveTextContent('–');
    expect(fact(container, 'agents').querySelector('b')).toHaveTextContent('–');
    const fe = card('fe-be');
    expect(within(fe).getByText('no coverage ledger')).toBeInTheDocument();
    expect(fe.querySelector('.gr')).toHaveTextContent('–');
  });
});

describe('RunView facts', () => {
  it('shows the overall grade, mode note, LOC, dimensions, agents, first record and the report link', async () => {
    const run = baseRun();
    run.overall = { grade: 'B', bump: false, score: 78 };
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(fact(container, 'overall')).toHaveTextContent('Overall B 78');
    expect(fact(container, 'mode')).toHaveTextContent('deep · incremental');
    expect(fact(container, 'mode')).toHaveTextContent('security ran full — census unavailable for security');
    expect(screen.getByText('66,683 source · 189,949 total')).toBeInTheDocument();
    expect(screen.getByText('4 run · 1 skipped')).toBeInTheDocument();
    expect(screen.getByText('9 agents')).toBeInTheDocument();
    expect(screen.getByText('first record')).toBeInTheDocument();
    const report = screen.getByRole('link', { name: 'Markdown report' });
    expect(report).toHaveAttribute('href', `/api/rows/${ID}/runs/${run.runId}/report`);
    expect(report).toHaveAttribute('target', '_blank');
    expect(report).toHaveAttribute('rel', 'noopener');
  });

  it('draws no Markdown report link for a run without a report', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run, { hasReport: false }) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.queryByRole('link', { name: 'Markdown report' })).not.toBeInTheDocument();
    expect(screen.queryByText('Markdown report')).not.toBeInTheDocument();
  });

  it('a run that left part of the state to earlier runs adds the state after it under the overall, linking to State', async () => {
    const run = baseRun();
    run.overall = { grade: 'C', bump: false, score: 70 };
    mockApi({ detail: detailOf(run, { stateAfter: { grade: 'B', score: 86 } }) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    const link = within(fact(container, 'overall')).getByRole('link', { name: 'state after this run: B 86' });
    expect(link).toHaveAttribute('href', `#/r/${ID}`);
  });

  it('a state after with no score reads a dash', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run, { stateAfter: { grade: null, score: null } }) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(within(fact(container, 'overall')).getByRole('link', { name: 'state after this run: –' })).toBeInTheDocument();
  });

  it('a run that measured every dimension of its state draws no state-after line', async () => {
    const run = baseRun();
    run.overall = { grade: 'B', bump: false, score: 78 };
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(fact(container, 'overall')).not.toHaveTextContent(/state after/);
  });

  describe('overall score and the line under it', () => {
    const withOverall = (overall: Run['overall'], scores: Record<string, number | null> = {}) => {
      const run = baseRun();
      run.overall = overall;
      for (const [d, score] of Object.entries(scores)) if (run.dimensions[d]) run.dimensions[d].score = score;
      return run;
    };
    const show = async (run: Run, over: Partial<RunDetail> = {}) => {
      mockApi({ detail: detailOf(run, over) });
      const { container } = renderRun(okRow(run.runId));
      await loaded();
      return fact(container, 'overall');
    };

    it('plain: letter and score, no second line', async () => {
      const f = await show(withOverall({ grade: 'B', bump: false, score: 78 }));
      expect(f.querySelector('b')).toHaveTextContent('Overall B 78');
      expect(f.querySelector('.rv-fact span')).toBeNull();
      expect(f.querySelector('.gr.big')).not.toHaveAttribute('title');
    });

    it('capped: held by the dimension with its own score', async () => {
      const f = await show(withOverall({ grade: 'D', bump: false, score: 52, heldBy: 'runtime' }, { runtime: 37 }));
      expect(f.querySelector('b')).toHaveTextContent('Overall D 52');
      expect(f.querySelector('.rv-fact span')).toHaveTextContent('held by runtime (37)');
    });

    it('regraded: the printed letter replaces the line', async () => {
      const f = await show(withOverall({ grade: 'B', bump: false, score: 78 }), { regraded: { printed: 'F' } });
      expect(f.querySelector('.rv-fact span')).toHaveTextContent('regraded — report printed F');
    });

    it('regraded and capped: regraded line, held-by text on the big chip', async () => {
      const f = await show(withOverall({ grade: 'C', bump: false, score: 70, heldBy: 'fe-be' }, { 'fe-be': 63 }), { regraded: { printed: 'F' } });
      expect(f).toHaveTextContent('regraded — report printed F');
      expect(f).not.toHaveTextContent('held by');
      expect(f.querySelector('.gr.big')).toHaveAttribute('title', 'held by fe-be (63)');
    });

    it('regraded with no printed grade and capped: shows the held-by line', async () => {
      const f = await show(withOverall({ grade: 'C', bump: false, score: 70, heldBy: 'fe-be' }, { 'fe-be': 63 }), { regraded: { printed: null } });
      expect(f.querySelector('.rv-fact span')).toHaveTextContent('held by fe-be (63)');
      expect(f).not.toHaveTextContent('regraded');
    });

    it('a grade without a score reads Overall –', async () => {
      const f = await show(withOverall({ grade: 'B', bump: false, score: null }));
      expect(f.querySelector('b')).toHaveTextContent(/^Overall –$/);
    });

    it('held by a dimension without a score drops the parenthesis', async () => {
      const f = await show(withOverall({ grade: 'D', bump: false, score: 52, heldBy: 'runtime' }, { runtime: null }));
      expect(f.querySelector('.rv-fact span')).toHaveTextContent(/^held by runtime$/);
    });

    it('never says a bump was applied', async () => {
      await show(withOverall({ grade: 'B', bump: true, score: 78 }));
      expect(screen.queryByText(/one-letter bump applied/)).toBeNull();
    });
  });

  it('a dimension card shows chip, bold score, then the name; a skipped one shows a dash and no score', async () => {
    const run = baseRun();
    run.dimensions['fe-be'].score = 77;
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const top = card('fe-be').querySelector('.rv-card-top') as HTMLElement;
    const kids = Array.from(top.children);
    expect(kids[0]).toHaveClass('gr');
    expect(kids[1]).toHaveClass('rv-card-score');
    expect(kids[1]).toHaveTextContent('77');
    expect(kids[2]).toHaveTextContent('fe-be');
    const skipped = card(run.dims.skipped[0].dim);
    expect(skipped.querySelector('.gr')).toHaveTextContent('–');
    expect(skipped.querySelector('.rv-card-score')).toBeNull();
  });

  it('links the prior run with its date', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run, { prior: { runId: 'rp', runDay: '2026-11-27' } }) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByRole('link', { name: '27 Nov' })).toHaveAttribute('href', '#/r/cad/run/rp');
  });

  it('leaves out the total-only source and shows the total alone', async () => {
    const run = baseRun();
    run.census!.loc = { total: 1200, source: null as unknown as number, docs: 0 };
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByText('1,200 total')).toBeInTheDocument();
  });
});

describe('RunView report cards', () => {
  it('lists the run dimensions in the skill order with coverage and bucket lines', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(names).toEqual(['fe-be', 'runtime', 'docs', 'security', 'db']);
    const fe = card('fe-be');
    expect(within(fe).getByText('read 40% of 300')).toBeInTheDocument();
    expect(within(fe).getByText('10 changed · 5 importers · 15 re-checked')).toBeInTheDocument();
    expect(within(fe).getByText('0 · 1 · 0')).toBeInTheDocument();
    const sec = card('security');
    expect(within(sec).getByText('no coverage ledger')).toBeInTheDocument();
    expect(within(sec).getByText('full run — census unavailable for security')).toBeInTheDocument();
  });

  it('prints a missing or malformed card count as –, never "undefined"', async () => {
    const run = baseRun();
    const { C: _c, I: _i, M: _m, ...bare } = run.dimensions['fe-be'];
    run.dimensions['fe-be'] = bare;
    run.dimensions.runtime = { ...run.dimensions.runtime, C: 2, I: undefined, M: 5 };
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(card('fe-be').querySelector('.rv-cim')).toHaveTextContent(/^– · – · –$/);
    expect(card('runtime').querySelector('.rv-cim')).toHaveTextContent(/^2 · – · 5$/);
    expect(container).not.toHaveTextContent('undefined');
  });

  it('shows a muted card for a skipped dimension and the not-in-this-run line without a reason', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const db = card('db');
    expect(db).toHaveClass('muted-card');
    expect(within(db).getByText('no datastore in scope')).toBeInTheDocument();
    expect(screen.getByText('Not in this run: architecture, tests, bugs')).toBeInTheDocument();
  });

  it('has no not-in-this-run line when every dimension ran or was skipped', async () => {
    const run = baseRun();
    run.dims = { run: ['architecture', 'fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security'], skipped: [{ dim: 'db', reason: 'no datastore in scope' }] };
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.queryByText(/Not in this run/)).toBeNull();
  });
});

describe('RunView findings', () => {
  it('opens on New with the first row selected, counts on the tabs', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    for (const label of ['New 3', 'Still open 3', 'Resolved 2', 'Refuted 2']) expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New 3' })).toHaveAttribute('aria-pressed', 'true');
    const detail = screen.getByRole('complementary', { name: 'Finding detail' });
    expect(detail).toHaveTextContent(run.findings[0].claim!.slice(0, 30));
    expect(screen.getByRole('button', { name: new RegExp('server/lib/management.ts:1099') })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: new RegExp('server/lib/compact-window.ts:52') })).toHaveAttribute('aria-pressed', 'false');
  });

  it('tags carried rows and shows an unparsed line in Refuted', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Still open 3' }));
    expect(screen.getByRole('button', { name: /server\/lib\/transcript.ts:345.*carried — auditor at line cap/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /usage-3-inspector.html:230.*carried — file unchanged/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /server\/lib\/scan-snapshot.ts:91.*re-checked/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refuted 2' }));
    const unparsed = screen.getByRole('button', { name: /no line number in this auditor line/ });
    expect(unparsed).toHaveTextContent('unparsed');
    fireEvent.click(unparsed);
    expect(screen.getByRole('complementary', { name: 'Finding detail' })).toHaveTextContent('bugs | server/lib/usage.ts | no line number in this auditor line');
  });

  it('reads None. for an empty tab', async () => {
    const run = baseRun();
    run.findings = run.findings.filter((f) => f.status !== 'resolved');
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Resolved 0' }));
    expect(screen.getByText('None.')).toBeInTheDocument();
  });

  it('reads No findings in this run. in place of tabs and detail', async () => {
    const run = baseRun();
    run.findings = [];
    run.unparsed = [];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByText('No findings in this run.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^New/ })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Finding detail' })).toBeNull();
  });

  it('detail renders text, not HTML', async () => {
    const run = baseRun();
    const f: Finding = { ...run.findings[0], claim: '<img src=x onerror=alert(1)>', evidence: '<b>x</b>' };
    run.findings = [f];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const detail = screen.getByRole('complementary', { name: 'Finding detail' });
    expect(detail).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(detail).toHaveTextContent('<b>x</b>');
    expect(document.querySelector('img')).toBeNull();
    expect(detail.querySelector('b')).toBeNull();
  });

  it('an empty verification shows the fallback, not an empty section', async () => {
    const run = baseRun();
    run.findings = [{ ...run.findings[0], severity: 'Minor', status: 'new', verification: '' }];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByRole('complementary', { name: 'Finding detail' })).toHaveTextContent('Not verified — skeptics check Critical and Important only.');
  });

  it('an Important with an empty verification shows a dash, not the Minor fallback', async () => {
    const run = baseRun();
    run.findings = [{ ...run.findings[0], severity: 'Important', status: 'new', verification: '' }];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const detail = screen.getByRole('complementary', { name: 'Finding detail' });
    const section = within(detail).getByRole('heading', { name: 'Verification', level: 4 }).parentElement as HTMLElement;
    expect(section.querySelector('p')).toHaveTextContent(/^—$/);
    expect(detail).not.toHaveTextContent('Not verified');
  });

  it('lists the cited files, with the @ version only where one is recorded', async () => {
    const run = baseRun();
    run.findings = [{ ...run.findings[0], status: 'new', cited: [{ path: 'a.ts', v: 'abc' }, { path: 'b.ts' }] }];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const detail = screen.getByRole('complementary', { name: 'Finding detail' });
    expect(within(detail).getByRole('heading', { name: 'Cited files', level: 4 })).toBeInTheDocument();
    expect([...detail.querySelectorAll('.rv-cited li')].map((li) => li.textContent)).toEqual(['a.ts @ abc', 'b.ts']);
  });

  it('selects the finding named in the route, with its tab', async () => {
    const run = baseRun();
    const resolved = run.findings.find((f) => f.status === 'resolved')!;
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), { runId: run.runId, findingId: resolved.id });
    await loaded();
    expect(screen.getByRole('button', { name: 'Resolved 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('complementary', { name: 'Finding detail' })).toHaveTextContent(resolved.claim!.slice(0, 30));
  });

  it('falls back to the initial tab for an unknown finding id', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), { runId: run.runId, findingId: 'F-nope' });
    await loaded();
    expect(screen.getByRole('button', { name: 'New 3' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('RunView findings in the URL', () => {
  const ids = (run: Run, tab: 'new' | 'open' | 'resolved' | 'refuted') => tabRows(run, tab).map((r) => (r.kind === 'finding' ? r.finding.id : null));
  const rowButton = (id: string, run: Run) => {
    const f = run.findings.find((x) => x.id === id)!;
    return screen.getAllByRole('button', { name: new RegExp(f.claim!.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).find((b) => b.classList.contains('rv-frow'))!;
  };

  it('clicking a second row of New writes its finding id into the hash', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), { runId: run.runId });
    await loaded();
    const second = ids(run, 'new')[1]!;
    fireEvent.click(rowButton(second, run));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${second}`);
    expect(rowButton(second, run)).toHaveAttribute('aria-pressed', 'true');
  });

  it('replaces the route finding without adding a history entry', async () => {
    const run = baseRun();
    const [f1, f2] = ids(run, 'new') as string[];
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${f1}`;
    const before = window.history.length;
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), { runId: run.runId, findingId: f1 });
    await loaded();
    fireEvent.click(rowButton(f2, run));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${f2}`);
    expect(window.history.length).toBe(before);
  });

  it('pins the loaded run id when the route names no run', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const second = ids(run, 'new')[1]!;
    fireEvent.click(rowButton(second, run));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${second}`);
  });

  it('a tab click writes its first row; an empty tab or an unparsed row writes the bare run', async () => {
    const run = baseRun();
    run.findings = run.findings.filter((f) => f.status !== 'resolved');
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), { runId: run.runId });
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: /^Still open/ }));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${ids(run, 'open')[0]}`);
    fireEvent.click(screen.getByRole('button', { name: 'Resolved 0' }));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}`);
    fireEvent.click(screen.getByRole('button', { name: /^Refuted/ }));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${ids(run, 'refuted')[0]}`);
    fireEvent.click(screen.getByRole('button', { name: /no line number in this auditor line/ }));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}`);
  });

  it('rendering alone leaves the hash as it was', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run`;
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(window.location.hash).toBe(`#/r/${ID}/run`);
  });

  it('keeps the clicked tab when the view reads its route from the hash', async () => {
    // Wired like App: the tab's own hash write comes back as the route's finding id, and must not move the view back to that finding's tab.
    function Routed() {
      const route = useRoute();
      return route.view === 'run' ? <RunView rows={[okRow(run.runId)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} today={TODAY} /> : null;
    }
    const run = baseRun();
    run.findings = run.findings.filter((f) => f.status !== 'resolved');
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${ids(run, 'new')[0]}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed />);
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: 'Resolved 0' }));
    await new Promise((r) => setTimeout(r, 20));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resolved 0' })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByText('None.')).toBeInTheDocument();
  });
});

describe('RunView findings across shell re-renders', () => {
  const ids = (run: Run, tab: 'new' | 'open' | 'resolved' | 'refuted') => tabRows(run, tab).map((r) => (r.kind === 'finding' ? r.finding.id : null));
  // Wired like App: the route comes from the hash through useRoute, and `tick` stands in for the shell re-rendering on a background row refresh.
  let rerenderShell: () => void = () => undefined;
  function Routed({ run }: { run: Run }) {
    const route = useRoute();
    const [, setTick] = React.useState(0);
    rerenderShell = () => setTick((n) => n + 1);
    return route.view === 'run' ? <RunView rows={[okRow(run.runId)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} today={TODAY} /> : null;
  }

  it('keeps the Refuted tab and the unparsed row through a re-render without a hashchange', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${ids(run, 'new')[0]}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: /^Refuted/ }));
    const unparsed = screen.getByRole('button', { name: /no line number in this auditor line/ });
    fireEvent.click(unparsed);
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}`);
    act(() => rerenderShell());
    expect(screen.getByRole('button', { name: /^Refuted/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /no line number in this auditor line/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('a hashchange to another finding selects it and its tab', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${ids(run, 'new')[0]}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    expect(screen.getByRole('button', { name: /^New/ })).toHaveAttribute('aria-pressed', 'true');
    const target = ids(run, 'resolved')[0]!;
    act(() => {
      window.location.hash = `#/r/${ID}/run/${run.runId}/f/${target}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Resolved/ })).toHaveAttribute('aria-pressed', 'true'));
    const f = run.findings.find((x) => x.id === target)!;
    expect(screen.getByRole('complementary', { name: 'Finding detail' })).toHaveTextContent(f.claim!.slice(0, 30));
  });
});

describe('RunView not covered', () => {
  it('renders each bullet through inline markdown', async () => {
    const run = baseRun();
    run.notCovered = ['the `scripts/` folder', '**generated** code'];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const section = screen.getByText('Not covered (2)').closest('details') as HTMLDetailsElement;
    // Collapsed until opened, as the mock's <details>.
    expect(section.open).toBe(false);
    expect(section.querySelectorAll('li')).toHaveLength(2);
    expect(section.querySelectorAll('code')).toHaveLength(1);
    expect(section.querySelector('code')).toHaveTextContent('scripts/');
    expect(section.querySelectorAll('strong')).toHaveLength(1);
    expect(section.querySelector('strong')).toHaveTextContent('generated');
  });

  it('has no section when notCovered is missing or empty', async () => {
    const run = baseRun();
    delete run.notCovered;
    mockApi({ detail: detailOf(run) });
    const first = renderRun(okRow(run.runId));
    await loaded();
    expect(screen.queryByText(/^Not covered/)).toBeNull();
    first.unmount();
    run.notCovered = [];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    expect(screen.queryByText(/^Not covered/)).toBeNull();
  });
});

describe('RunView run picker', () => {
  const picker = async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run), runs: runsList(['a', '2026-11-27'], ['b', '2026-11-29'], ['c1', '2026-11-30'], ['c2', '2026-11-30']) });
    renderRun(okRow(run.runId));
    await loaded();
    await waitFor(() => expect(screen.getByRole('button', { name: /30 Nov/ })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /30 Nov/ }));
  };

  it('labels the chip with the day, tier and short commit', async () => {
    const run = baseRun();
    mockApi({ detail: detailOf(run), runs: runsList(['a', '2026-11-27']) });
    renderRun(okRow(run.runId));
    await loaded();
    const chip = screen.getByRole('button', { name: /2026 · / });
    expect(chip.textContent).toMatch(/^\d{1,2} \w{3} 2026 · deep · [0-9a-f]{7}$/);
  });

  it('enables the days that have a run and disables the others', async () => {
    await picker();
    const cell = (d: string) => document.querySelector(`button[data-day="2026-11-${d}"]`) as HTMLButtonElement;
    expect(cell('27')).not.toHaveAttribute('aria-disabled');
    expect(cell('29')).not.toHaveAttribute('aria-disabled');
    expect(cell('28')).toHaveAttribute('aria-disabled', 'true');
  });

  it('opens the newest run of a picked day', async () => {
    await picker();
    fireEvent.click(document.querySelector('button[data-day="2026-11-30"]') as HTMLButtonElement);
    expect(window.location.hash).toBe('#/r/cad/run/c2');
  });

  it('offers Latest, Previous and First with their days as hints', async () => {
    await picker();
    expect(screen.getByRole('button', { name: /Latest run/ })).toHaveTextContent('30 Nov');
    expect(screen.getByRole('button', { name: /Previous run/ })).toHaveTextContent('30 Nov');
    fireEvent.click(screen.getByRole('button', { name: /First run/ }));
    expect(window.location.hash).toBe('#/r/cad/run/a');
  });
});

describe('RunView row refresh', () => {
  it('at an explicit run id, refetches the run list when a re-audit adds a run, and the picker offers it', async () => {
    const run = baseRun();
    const f = mockApi({ detail: detailOf(run), runs: runsList(['a', '2026-11-27'], [run.runId, '2026-11-29']) });
    const view = (row: RowSummary) => <RunView rows={[row]} meta={meta} rowId={ID} runId={run.runId} today={TODAY} />;
    const { rerender } = render(view(okRow(run.runId)));
    await loaded();
    mockApi({ detail: detailOf(run), runs: runsList(['a', '2026-11-27'], [run.runId, '2026-11-29'], ['fresh', '2026-11-30']) });
    rerender(view({ ...okRow('fresh'), runCount: 4 }));
    await waitFor(() => expect(screen.getByRole('button', { name: /2026 · / })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /2026 · / }));
    await waitFor(() => expect(document.querySelector('button[data-day="2026-11-30"]')).not.toHaveAttribute('aria-disabled'));
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('refetches nothing when the rows list refreshes with the same run set', async () => {
    const run = baseRun();
    const f = mockApi({ detail: detailOf(run) });
    const view = (row: RowSummary) => <RunView rows={[row]} meta={meta} rowId={ID} runId={run.runId} today={TODAY} />;
    const { rerender } = render(view(okRow(run.runId)));
    await loaded();
    rerender(view({ ...okRow(run.runId), hasPrior: false }));
    await new Promise((r) => setTimeout(r, 20));
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe('RunView states', () => {
  it('says No such run. with a link to the latest', async () => {
    mockApi({ runStatus: 404, runMessage: 'No such run.', runCode: 'no-such-run' });
    renderRun(okRow('r1'), { runId: 'bogus' });
    expect(await screen.findByText('No such run.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Latest run' })).toHaveAttribute('href', '#/r/cad/run');
  });

  it('links to the latest run by the no-such-run code, whatever the message says', async () => {
    mockApi({ runStatus: 404, runMessage: 'Run gone.', runCode: 'no-such-run' });
    renderRun(okRow('r1'), { runId: 'bogus' });
    expect(await screen.findByText('Run gone.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Latest run' })).toHaveAttribute('href', '#/r/cad/run');
  });

  it('shows no latest-run link for a 404 with another code, even when the message reads No such run.', async () => {
    mockApi({ runStatus: 404, runMessage: 'No such run.', runCode: 'no-such-repo' });
    renderRun(okRow('r1'), { runId: 'bogus' });
    expect(await screen.findByText('No such run.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Latest run' })).not.toBeInTheDocument();
  });

  it('shows the registered text for a row without a run record', async () => {
    mockApi({});
    renderRun(bareRow('no-run-record', { mdOnly: 2 }));
    expect(await screen.findByText('registered · 2 markdown-only reports, no run record — shows here after its next /audit')).toBeInTheDocument();
  });

  it('shows folder not found with the path', async () => {
    mockApi({});
    renderRun(bareRow('folder-not-found'));
    expect(await screen.findByText('folder not found — /x/gone')).toBeInTheDocument();
  });

  it('says the board API is not reachable when the run fetch fails', async () => {
    mockApi({ down: true });
    renderRun(okRow('r1'), { runId: 'r1' });
    expect(await screen.findByText('The board API is not reachable.')).toBeInTheDocument();
  });

  // A timeout is the one ApiDownError whose own message differs ('did not answer in 15 s'), so only this case pins RunView's not-reachable wording.
  it('says the board API is not reachable, not the timeout message, when the run fetch times out', async () => {
    jest.useFakeTimers();
    try {
      mockApi({ stall: true });
      renderRun(okRow('r1'), { runId: 'r1' });
      await act(() => jest.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
      expect(screen.getByText('The board API is not reachable.')).toBeInTheDocument();
      expect(screen.queryByText(/did not answer/)).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('says No such repo. for an unknown row id', async () => {
    mockApi({});
    render(<RunView rows={[]} meta={meta} rowId="zzz" today={TODAY} />);
    expect(await screen.findByText('No such repo.')).toBeInTheDocument();
  });
});
