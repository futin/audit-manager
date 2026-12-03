/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { REQUEST_TIMEOUT_MS } from '../../client/src/lib/api';
import { tabRows } from '../../client/src/lib/findings';
import { gradeClass } from '../../client/src/lib/grades';
import { useRoute } from '../../client/src/lib/route';
import { ReportCard } from '../../client/src/views/Run/ReportCard';
import { RunView } from '../../client/src/views/Run/RunView';
import { modeOf } from '../../shared/derive';
import { BANDS } from '../bands';
import type { Finding, Meta, RowSummary, Run, RunDetail, RunListItem } from '../../shared/types';
import { baseRun, measuredRun, runAt, strippedRun } from '../fixtures';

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
    latest: { runId, open: { C: 0, I: 1, M: 5 } },
    repoState: null,
    runCount: 3,
    mdOnly: 0,
    unreadable: []
  };
}
const bareRow = (state: 'no-run-record' | 'folder-not-found', extra: Partial<RowSummary> = {}): RowSummary => ({
  id: ID, name: 'guide-manager', path: '/x/gone', scope: '', state, latest: null, repoState: null, runCount: 0, mdOnly: 0, unreadable: [], ...extra
});

function detailOf(run: Run, over: Partial<RunDetail> = {}): RunDetail {
  return { run, runDay: '2026-11-30', file: '2026-11-30-audit.json', prior: null, open: { C: 0, I: 1, M: 5 }, mode: modeOf(run, DIMS), regraded: null, hasReport: true, stateAfter: null, ...over };
}
/** `[runId, runDay, overrides?]` per run, oldest first as `GET …/runs` serves them. */
const runsList = (...days: [string, string, Partial<RunListItem>?][]): RunListItem[] =>
  days.map(([runId, runDay, over]) => ({
    runId,
    runDay,
    tier: 'deep',
    overall: { grade: 'B', score: null, heldBy: null, regraded: null },
    open: { C: 0, I: 0, M: 0 },
    measured: { dims: [], all: false },
    ...over
  }));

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

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

const A = '20261127T090000-a0a0a0a';
const C1 = '20261130T080000-c0ffee1';
const C2 = '20261130T101500-c0ffee2';
/** An imported record's runId: no time of day. */
const I = '20261130T000001-nogit';
const three = () => runsList([A, '2026-11-27'], [C1, '2026-11-30'], [C2, '2026-11-30']);

const summary = () => screen.getByRole('region', { name: 'Run summary' });
/** The summary tile whose label reads `label` exactly (a link tile's label ends in ` ›`). */
const tile = (label: string) => within(summary()).getByText(label, { selector: '.st > span' }).closest('.st') as HTMLElement;
const value = (t: HTMLElement) => t.querySelector('b') as HTMLElement;

/** Opens `runId` (on `runDay`) with `runs` as the row's run list, the hash already on that run. */
async function loadAt(runId: string, runs: RunListItem[], over: Partial<RunDetail> = {}, runDay = '2026-11-30') {
  const f = mockApi({ detail: detailOf(runAt(runId), { runDay, ...over }), runs });
  window.location.hash = `#/r/cad/run/${runId}`;
  renderRun(okRow(runId), { runId });
  await loaded();
  return f;
}

describe('RunView header', () => {
  it('labels the chip with the run day, local time, tier and short commit, and draws no line under the path', async () => {
    const run = baseRun();
    expect(run.date).toBe('2026-11-29');
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(screen.getByRole('button', { name: '30 Nov 2026 · 11:15 · deep · f791402' })).toBeInTheDocument();
    expect(container.querySelector('.rv-line')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Overview / claude-agents-dashboard');
    expect(screen.getByRole('link', { name: 'Trends' })).toHaveAttribute('href', '#/r/cad/trends');
    expect(screen.getByRole('link', { name: 'Run' })).toHaveAttribute('href', `#/r/cad/run/${run.runId}`);
    expect(screen.getByRole('link', { name: 'State' })).toHaveAttribute('href', '#/r/cad');
  });

  it("an imported record's chip reads the day alone", async () => {
    const run = { ...strippedRun(), runId: I };
    mockApi({ detail: detailOf(run), runs: runsList([I, '2026-11-30']) });
    renderRun(okRow(I), { runId: I });
    await loaded();
    expect(screen.getByRole('button', { name: '30 Nov 2026' })).toBeInTheDocument();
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
    renderRun(okRow(run.runId), { runId: run.runId });
    await loaded();
    expect(screen.getByRole('button', { name: '30 Nov 2026 · 10:00' })).toBeInTheDocument();
    expect(value(tile('overall · this run'))).toHaveTextContent(/^–$/);
    expect(value(tile('mode'))).toHaveTextContent(/^–$/);
    expect(value(tile('source LOC'))).toHaveTextContent(/^–$/);
    expect(value(tile('input tokens'))).toHaveTextContent(/^–$/);
  });
});

describe('RunView older and newer', () => {
  it('on a middle run, ‹ links to the older run and › to the newer, each with a Tip naming it', async () => {
    await loadAt(C1, three());
    const older = screen.getByRole('link', { name: 'Older run' });
    expect(older).toHaveAttribute('href', `#/r/cad/run/${A}`);
    expect(older).toHaveAccessibleDescription('Older run · 27 Nov 10:00');
    const newer = screen.getByRole('link', { name: 'Newer run' });
    expect(newer).toHaveAttribute('href', `#/r/cad/run/${C2}`);
    expect(newer).toHaveAccessibleDescription('Newer run · 30 Nov 11:15');
  });

  it('on the first run, ‹ is disabled and says so', async () => {
    await loadAt(A, three(), {}, '2026-11-27');
    const older = screen.getByRole('button', { name: 'Older run' });
    expect(older).toHaveAttribute('aria-disabled', 'true');
    expect(older).toHaveAccessibleDescription('This is the first run');
    expect(screen.getByRole('link', { name: 'Newer run' })).toHaveAttribute('href', `#/r/cad/run/${C1}`);
  });

  it('on the latest run, › is disabled and says so', async () => {
    await loadAt(C2, three());
    const newer = screen.getByRole('button', { name: 'Newer run' });
    expect(newer).toHaveAttribute('aria-disabled', 'true');
    expect(newer).toHaveAccessibleDescription('This is the latest run');
    expect(screen.getByRole('link', { name: 'Older run' })).toHaveAttribute('href', `#/r/cad/run/${C1}`);
  });
});

describe('RunView summary tiles', () => {
  const show = async (run: Run, over: Partial<RunDetail> = {}) => {
    mockApi({ detail: detailOf(run, over), runs: runsList([run.runId, '2026-11-30']) });
    renderRun(okRow(run.runId), { runId: run.runId });
    await loaded();
  };
  const noTip = (t: HTMLElement) => expect(t).not.toHaveAttribute('aria-describedby');
  /** fe-be 62, runtime 88, docs 90, security 95: a mean of 84. */
  const scored = (overall: Run['overall']) => {
    const run = measuredRun(C1, { 'fe-be': 62, runtime: 88, docs: 90, security: 95 });
    run.overall = overall;
    return run;
  };
  const CAPPED = 'Capped by fe-be: 62 + 15. The average of the 4 measured dimensions is 84.';
  const REGRADED_C = 'The report printed C; this older run is shown under the current rule.';

  it('a big grade chip of the run overall, then the tiles in order', async () => {
    const run = baseRun();
    await show(run);
    const big = summary().querySelector('.gr.big');
    expect(big).toHaveTextContent(/^B$/);
    expect(big).toHaveClass(gradeClass('B'));
    const labels = Array.from(summary().querySelectorAll('.st > span')).map((s) => s.textContent);
    expect(labels).toEqual(['overall · this run', 'incremental', 'source LOC', 'dimensions', 'input tokens', 'prior run', 'markdown ›']);
  });

  describe('Overall', () => {
    it('capped: the score, and the cap and the mean on hover', async () => {
      await show(scored({ grade: 'B', bump: false, score: 77, heldBy: 'fe-be' }));
      const t = tile('overall · this run');
      expect(value(t)).toHaveTextContent(/^77$/);
      expect(t).toHaveAccessibleDescription(CAPPED);
    });

    it('not capped: the average of the measured dimensions', async () => {
      await show(scored({ grade: 'B', bump: false, score: 84 }));
      expect(tile('overall · this run')).toHaveAccessibleDescription('Average of 4 dimensions.');
    });

    it('one scored dimension is singular', async () => {
      const run = measuredRun(C1, { docs: 80 });
      run.overall = { grade: 'B', bump: false, score: 80 };
      await show(run);
      expect(tile('overall · this run')).toHaveAccessibleDescription('Average of 1 dimension.');
    });

    it('regraded and capped: the printed letter first, then the cap', async () => {
      await show(scored({ grade: 'B', bump: false, score: 77, heldBy: 'fe-be' }), { regraded: { printed: 'C' } });
      expect(tile('overall · this run')).toHaveAccessibleDescription(`${REGRADED_C} ${CAPPED}`);
    });

    it('regraded with no printed letter', async () => {
      await show(scored({ grade: 'B', bump: false, score: 84 }), { regraded: { printed: null } });
      expect(tile('overall · this run')).toHaveAccessibleDescription('The report printed no letter; this older run is shown under the current rule.');
    });

    it('no score: a dash and no Tip', async () => {
      await show(scored({ grade: 'B', bump: false, score: null }));
      const t = tile('overall · this run');
      expect(value(t)).toHaveTextContent(/^–$/);
      noTip(t);
    });
  });

  it("state after run reads the state's grade and score, links to State and explains itself", async () => {
    await show(scored({ grade: 'B', bump: false, score: 84 }), { stateAfter: { grade: 'A', score: 91 } });
    const t = tile('state after run ›');
    expect(t).toHaveAttribute('href', '#/r/cad');
    const chip = value(t).querySelector('.gr');
    expect(chip).toHaveTextContent(/^A$/);
    expect(chip).toHaveClass('sm', gradeClass('A'));
    expect(value(t)).toHaveTextContent(/^A\s*91$/);
    expect(t).toHaveAccessibleDescription("The repo's state once this run was applied: every dimension's latest measurement, whichever run made it.");
  });

  it('no state after run when the run measured the whole state', async () => {
    await show(baseRun());
    expect(within(summary()).queryByText('state after run ›')).toBeNull();
  });

  describe('Mode', () => {
    const withMode = (mode: Run['mode'], tier: Run['tier'] | null = 'deep') => {
      const run = baseRun();
      run.mode = mode;
      if (tier === null) delete run.tier;
      else run.tier = tier;
      return run;
    };
    const INC = 'Incremental: changed files, their importers and a ~15% re-check.';

    it('incremental: tier, the mode, and each full dimension with its reason', async () => {
      await show(withMode({ 'fe-be': { mode: 'delta' }, docs: { mode: 'full', reason: 'no ledger' } }));
      const t = tile('incremental');
      expect(value(t)).toHaveTextContent(/^deep$/);
      expect(t).toHaveAccessibleDescription(`Tier deep. ${INC} docs ran full — no ledger.`);
    });

    it('a full dimension without a reason', async () => {
      await show(withMode({ 'fe-be': { mode: 'delta' }, docs: { mode: 'full' } }));
      expect(tile('incremental')).toHaveAccessibleDescription(`Tier deep. ${INC} docs ran full.`);
    });

    it('every dimension full', async () => {
      await show(withMode({ 'fe-be': { mode: 'full' }, docs: { mode: 'full' } }));
      expect(tile('full')).toHaveAccessibleDescription('Tier deep. Full: every file in scope.');
    });

    it('quick tier: no mode label', async () => {
      await show(withMode({ 'fe-be': { mode: 'full', reason: 'quick tier' } }, 'quick'));
      const t = tile('mode');
      expect(value(t)).toHaveTextContent(/^quick$/);
      expect(t).toHaveAccessibleDescription('Tier quick.');
    });

    it('no tier but a mode label: the Tip without the tier sentence', async () => {
      await show(withMode({ 'fe-be': { mode: 'delta' } }, null));
      const t = tile('incremental');
      expect(value(t)).toHaveTextContent(/^–$/);
      expect(t).toHaveAccessibleDescription(INC);
    });
  });

  it('source LOC compact, both counts on hover', async () => {
    await show(baseRun());
    const t = tile('source LOC');
    expect(value(t)).toHaveTextContent(/^66\.7K$/);
    expect(t).toHaveAccessibleDescription('66,683 lines of source · 189,949 lines in total');
  });

  it('no source count: the total, labelled total LOC, no Tip', async () => {
    const run = baseRun();
    run.census!.loc = { total: 189949, source: null as unknown as number, docs: 0 };
    await show(run);
    const t = tile('total LOC');
    expect(value(t)).toHaveTextContent(/^189\.9K$/);
    noTip(t);
  });

  it('dimensions: the run count out of the skill dimensions', async () => {
    await show(baseRun());
    const v = value(tile('dimensions'));
    expect(v).toHaveTextContent(/^4 of 8$/);
    expect(v.querySelector('i')?.textContent).toBe(' of 8');
  });

  it('input tokens compact, the agents on hover', async () => {
    await show(baseRun());
    const t = tile('input tokens');
    expect(value(t)).toHaveTextContent(/^1\.2K$/);
    expect(t).toHaveAccessibleDescription('9 agents: auditors + skeptics');
  });

  it('prior run: day and time, linking to that run', async () => {
    await show(baseRun(), { prior: { runId: A, runDay: '2026-11-27' } });
    const v = value(tile('prior run'));
    expect(v).toHaveTextContent(/^27 Nov 10:00$/);
    expect(v.querySelector('i')?.textContent).toBe(' 10:00');
    expect(within(v).getByRole('link')).toHaveAttribute('href', `#/r/cad/run/${A}`);
  });

  it("no prior run: a dash, and the repo's first run record on hover", async () => {
    await show(baseRun());
    const t = tile('prior run');
    expect(value(t)).toHaveTextContent(/^–$/);
    expect(t).toHaveAccessibleDescription("This is the repo's first run record.");
  });

  it('the report tile opens the markdown report in a new tab', async () => {
    const run = baseRun();
    await show(run);
    const t = tile('markdown ›');
    expect(t).toHaveAttribute('href', `/api/rows/${ID}/runs/${run.runId}/report`);
    expect(t).toHaveAttribute('target', '_blank');
    expect(value(t)).toHaveTextContent(/^Report$/);
    expect(t).toHaveAccessibleDescription("Opens the run's markdown report in a new tab");
  });

  it('no report tile for a run without a report', async () => {
    await show(baseRun(), { hasReport: false });
    expect(within(summary()).queryByText('markdown ›')).toBeNull();
  });

  it('an imported record: dashes, no time, and no null, NaN or dangling separator anywhere', async () => {
    await show({ ...strippedRun(), runId: I });
    for (const label of ['overall · this run', 'mode', 'source LOC', 'input tokens', 'prior run']) expect(value(tile(label))).toHaveTextContent(/^–$/);
    for (const label of ['overall · this run', 'mode', 'source LOC', 'input tokens']) noTip(tile(label));
    const text = summary().textContent ?? '';
    expect(text).not.toMatch(/null|NaN|undefined/);
    expect(text).not.toMatch(/·\s*(·|$)/);
    for (const t of Array.from(summary().querySelectorAll('.st'))) expect(t.textContent).not.toMatch(/(^\s*·|·\s*$)/);
  });
});

describe('RunView report card', () => {
  const table = () => screen.getByRole('table', { name: 'Dimensions of this run' });
  /** The data rows (the header row has column headers, not cells). */
  const rows = () => within(table()).getAllByRole('row').filter((r) => within(r).queryAllByRole('columnheader').length === 0);
  const row = (dim: string) => rows().find((r) => within(r).getAllByRole('cell')[0].querySelector('b')?.textContent === dim) as HTMLElement;
  const cells = (dim: string) => within(row(dim)).getAllByRole('cell');
  const show = async (run: Run, repoState: RowSummary['repoState'] = null) => {
    mockApi({ detail: detailOf(run) });
    renderRun({ ...okRow(run.runId), repoState });
    await loaded();
  };
  const stateEntry = (grade: string, score: number, runDay: string) => ({
    overall: { grade, score, heldBy: null },
    dims: { architecture: { status: 'measured' as const, grade, score, runDay, depth: 'audit' as const, changedSince: null }, tests: null },
    lastMeasured: { runDay, modeLabel: 'full', dims: null },
    prior: null,
    delta: null
  });

  it('draws eight rows in the skill order inside a table', async () => {
    await show(baseRun());
    expect(rows().map((r) => within(r).getAllByRole('cell')[0].querySelector('b')?.textContent)).toEqual(DIMS);
    expect(screen.getByRole('region', { name: 'Report card' })).toHaveTextContent('what this run measured');
  });

  it('an incremental dimension: pill, bucket counts, ledger with its tip, found chips', async () => {
    await show(baseRun());
    const c = cells('fe-be');
    expect(c[0]).toHaveTextContent('fe-be');
    expect(within(c[2]).getByText('incremental')).toHaveClass('pill');
    expect([c[3], c[4], c[5]].map((x) => x.textContent)).toEqual(['10', '5', '15']);
    expect(c[6]).toHaveTextContent('120 of 300 files');
    expect(c[6]).toHaveTextContent('40%');
    expect(within(c[6]).getByRole('tooltip')).toHaveTextContent(
      "The auditors have read 120 of the 300 files in this dimension's scope so far (40%), counting every run"
    );
    expect(c[7].querySelector('.sev')?.textContent).toBe('0 C1 I0 M');
  });

  it('a full dimension: ink pill, all and dashes; a census-unavailable fallback is full too', async () => {
    await show(baseRun());
    const c = cells('security');
    expect(within(c[2]).getByText('full')).toHaveClass('k');
    expect([c[3], c[4], c[5]].map((x) => x.textContent)).toEqual(['all', '–', '–']);
    expect(c[6]).toHaveTextContent('no coverage ledger');
  });

  it('a quick run: quick pill and dashes, not full and all', async () => {
    const run = baseRun();
    run.tier = 'quick';
    run.mode = { 'fe-be': { mode: 'full', reason: 'quick tier' } };
    run.dimensions['fe-be'].buckets = { ...run.dimensions['fe-be'].buckets!, changed: 0, dependents: 0, sample: 0, dispatched: null };
    await show(run);
    const c = cells('fe-be');
    expect(within(c[2]).getByText('quick')).not.toHaveClass('k');
    expect(within(c[2]).queryByText('full')).toBeNull();
    expect([c[3], c[4], c[5]].map((x) => x.textContent)).toEqual(['–', '–', '–']);
  });

  it('a deep run with a census fallback reads full', async () => {
    const run = baseRun();
    run.mode = { ...run.mode, 'fe-be': { mode: 'full', reason: 'census unavailable for fe-be' } };
    await show(run);
    expect(within(cells('fe-be')[2]).getByText('full')).toBeInTheDocument();
    expect(cells('fe-be')[3]).toHaveTextContent('all');
  });

  it('a null readShare or missing buckets reads no coverage ledger', async () => {
    const run = baseRun();
    run.dimensions.docs.buckets = { ...run.dimensions.docs.buckets!, readShare: null };
    delete run.dimensions.runtime.buckets;
    await show(run);
    expect(cells('docs')[6]).toHaveTextContent('no coverage ledger');
    expect(cells('runtime')[6]).toHaveTextContent('no coverage ledger');
    expect([3, 4, 5].map((i) => cells('runtime')[i].textContent)).toEqual(['–', '–', '–']);
  });

  it('prints a missing or malformed found count as –, never "undefined"', async () => {
    const run = baseRun();
    const { C: _c, I: _i, M: _m, ...bare } = run.dimensions['fe-be'];
    run.dimensions['fe-be'] = bare;
    run.dimensions.runtime = { ...run.dimensions.runtime, C: 2, I: undefined, M: 5 };
    mockApi({ detail: detailOf(run) });
    const { container } = renderRun(okRow(run.runId));
    await loaded();
    expect(cells('fe-be')[7].querySelector('.sev')?.textContent).toBe('– C– I– M');
    expect(cells('runtime')[7].querySelector('.sev')?.textContent).toBe('2 C– I5 M');
    expect(container).not.toHaveTextContent('undefined');
  });

  it('a skipped dimension is dimmed with its reason and no score, ledger or found', async () => {
    await show(baseRun());
    expect(row('db')).toHaveClass('dim');
    const c = cells('db');
    expect(c[0]).toHaveTextContent('no datastore in scope');
    expect(c[1]).toHaveTextContent(/^–$/);
    expect(within(c[2]).getByText('skipped')).toBeInTheDocument();
    expect(c[6]).toBeEmptyDOMElement();
    expect(c[7]).toBeEmptyDOMElement();
  });

  it('a dimension not in the run shows its State entry, dimmed, linking to State', async () => {
    await show(baseRun(), stateEntry('B', 80, '2026-11-12') as RowSummary['repoState']);
    const a = row('architecture');
    expect(a).toHaveClass('dim');
    const c = cells('architecture');
    expect(c[1]).toHaveTextContent('B80');
    const link = within(c[0]).getByRole('link', { name: 'on State' });
    expect(link).toHaveAttribute('href', '#/r/cad');
    expect(c[0]).toHaveTextContent('on State · measured 12 Nov');
    expect(within(c[2]).getByText('not in run')).toBeInTheDocument();
    expect(c[7]).toBeEmptyDOMElement();
    // Not measured on State: nothing under the name, no chip.
    const t = cells('tests');
    expect(t[0]).toHaveTextContent(/^tests$/);
    expect(t[1].querySelector('.gr')).toHaveTextContent('–');
    expect(t[1]).not.toHaveTextContent(/\d/);
  });

  it('a dimension skipped as "not requested" is not in the run, not skipped', async () => {
    const run = baseRun();
    run.dims = { run: run.dims.run, skipped: [...run.dims.skipped, { dim: 'bugs', reason: 'not requested' }] };
    await show(run);
    expect(within(cells('bugs')[2]).getByText('not in run')).toBeInTheDocument();
    expect(row('bugs')).not.toHaveTextContent('not requested');
    expect(within(cells('db')[2]).getByText('skipped')).toBeInTheDocument();
  });

  it('a dimension with no finding in the run has zero chips and no Found button', async () => {
    const run = baseRun();
    run.findings = run.findings.filter((f) => !f.dimensions.includes('runtime'));
    await show(run);
    const c = cells('runtime')[7];
    expect(c.querySelector('.sev')).not.toBeNull();
    expect(within(c).queryByRole('button')).toBeNull();
  });

  it('the column headers carry the four spec titles', async () => {
    await show(baseRun());
    const h = (name: string) => within(table()).getByRole('columnheader', { name });
    expect(h('Changed')).toHaveAttribute('title', 'Files read in this run because they changed');
    expect(h('Importers')).toHaveAttribute('title', 'Files read in this run because they import a changed file');
    expect(h('Re-check')).toHaveAttribute('title', 'Unchanged files read again in this run (~15%)');
    expect(h('Ledger · files read so far')).toHaveAttribute(
      'title',
      "Coverage ledger: how many of the dimension's files the auditors have read so far, over all runs, at their current version"
    );
  });

  it('Found sets the findings dimension: onFound gets the dimension', async () => {
    const onFound = jest.fn();
    const run = baseRun();
    render(<ReportCard run={run} repoState={null} meta={meta} rowId={ID} today={TODAY} onFound={onFound} />);
    fireEvent.click(within(cells('fe-be')[7]).getByRole('button', { name: /C.*I.*M/ }));
    expect(onFound).toHaveBeenCalledWith('fe-be');
    expect(within(cells('fe-be')[7]).getByRole('button')).toHaveAttribute('title', "Show this dimension's findings below");
  });

  it('a record with only the required fields: dashes, no ledger, an empty grade chip', async () => {
    await show(strippedRun());
    const c = cells('fe-be');
    expect(c[1].querySelector('.gr')).toHaveTextContent('–');
    expect(c[6]).toHaveTextContent('no coverage ledger');
    expect(c[2]).toHaveTextContent(/^–$/);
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
    expect(screen.queryByRole('button', { name: /^New \d/ })).toBeNull();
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
    expect(screen.getByRole('button', { name: /^New \d/ })).toHaveAttribute('aria-pressed', 'true');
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
  const cell = (day: string) => document.querySelector(`button[data-day="${day}"]`) as HTMLButtonElement;
  const dots = (day: string) => cell(day).querySelectorAll('.dp-dot').length;
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('.dp-list .dp-it'));
  const times = () => rows().map((r) => r.querySelector('.rv-pk-tm')?.textContent ?? null);
  const open = () => fireEvent.click(screen.getByRole('button', { name: /^30 Nov 2026 · / }));
  const hint = (name: RegExp) => screen.getByRole('button', { name }).querySelector('.dp-hint');

  it("opens on the open run's day: its runs newest first, the open one checked, over the footer note", async () => {
    await loadAt(C1, three());
    open();
    expect(screen.getByText('Runs on 30 Nov · 2 runs')).toBeInTheDocument();
    expect(times()).toEqual(['11:15', '09:00']);
    expect(rows()[1]).toHaveAttribute('aria-current', 'true');
    expect(rows()[0]).not.toHaveAttribute('aria-current');
    expect(screen.getByText('one dot per run that day · a day with one run opens on click · outlined day = the run that is open')).toBeInTheDocument();
    fireEvent.click(cell('2026-11-30'));
    expect(screen.getByText('Runs on 30 Nov · 2 runs')).toBeInTheDocument();
  });

  it('draws a dot per run, disables a day without one, and opens the run of a one-run day', async () => {
    await loadAt(C1, three());
    open();
    expect(dots('2026-11-30')).toBe(2);
    expect(dots('2026-11-27')).toBe(1);
    expect(dots('2026-11-28')).toBe(0);
    expect(cell('2026-11-28')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(cell('2026-11-27'));
    expect(window.location.hash).toBe(`#/r/cad/run/${A}`);
  });

  it('picking another run of the day opens it', async () => {
    await loadAt(C1, three());
    open();
    fireEvent.click(rows()[0]);
    expect(window.location.hash).toBe(`#/r/cad/run/${C2}`);
  });

  it('picking the open run closes the list without navigating', async () => {
    const f = await loadAt(C1, three());
    const calls = f.mock.calls.length;
    open();
    fireEvent.click(rows()[1]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe(`#/r/cad/run/${C1}`);
    await new Promise((r) => setTimeout(r, 20));
    expect(f).toHaveBeenCalledTimes(calls);
  });

  it('each row says what the run measured, then its grade and score', async () => {
    const X1 = '20261130T120000-c0ffee3';
    const X2 = '20261130T130000-c0ffee4';
    const overall = { grade: 'B', score: 77, heldBy: null, regraded: null };
    const runs = runsList(
      [A, '2026-11-27'],
      [C1, '2026-11-30', { measured: { dims: DIMS, all: true }, overall }],
      [C2, '2026-11-30', { measured: { dims: ['docs'], all: false } }],
      [X1, '2026-11-30', { measured: { dims: ['docs', 'tests'], all: false } }],
      [X2, '2026-11-30', { measured: { dims: ['tests', 'docs', 'security'], all: false } }]
    );
    await loadAt(C1, runs);
    open();
    expect(rows().map((r) => r.querySelector('.rv-pk-wh')?.textContent)).toEqual(['3 of 8 dims', 'docs · tests', 'docs', 'all 8 dims']);
    const c1 = rows()[3];
    expect(c1.querySelector('.gr')).toHaveTextContent(/^B$/);
    expect(c1.querySelector('.gr')).toHaveClass(gradeClass('B'));
    expect(c1.querySelector('.rv-pk-sc')).toHaveTextContent(/^77$/);
    expect(rows()[0].querySelector('.rv-pk-sc')).toHaveTextContent(/^–$/);
  });

  it('offers exactly Latest run and First run, each with its day and time', async () => {
    await loadAt(C1, three());
    open();
    const presets = Array.from(document.querySelectorAll('.dp-opt .dp-opt-label')).map((e) => e.textContent);
    expect(presets).toEqual(['Latest run', 'First run']);
    expect(hint(/^Latest run/)).toHaveTextContent(/^30 Nov 11:15$/);
    expect(hint(/^First run/)).toHaveTextContent(/^27 Nov 10:00$/);
    expect(screen.queryByRole('button', { name: /Previous run/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^First run/ }));
    expect(window.location.hash).toBe(`#/r/cad/run/${A}`);
  });

  it('an imported record in the list shows its day without a time everywhere', async () => {
    const runs = runsList([A, '2026-11-27'], [I, '2026-11-30'], [C1, '2026-11-30'], [C2, '2026-11-30']);
    await loadAt(C1, runs, { prior: { runId: I, runDay: '2026-11-30' } });
    const older = screen.getByRole('link', { name: 'Older run' });
    expect(older).toHaveAttribute('href', `#/r/cad/run/${I}`);
    expect(older).toHaveAccessibleDescription('Older run · 30 Nov');
    expect(value(tile('prior run'))).toHaveTextContent(/^30 Nov$/);
    open();
    expect(dots('2026-11-30')).toBe(3);
    expect(screen.getByText('Runs on 30 Nov · 3 runs')).toBeInTheDocument();
    expect(times()).toEqual(['11:15', '09:00', '']);
    expect(hint(/^First run/)).toHaveTextContent(/^27 Nov 10:00$/);
  });

  it('a run id listed twice counts once', async () => {
    await loadAt(C1, runsList([A, '2026-11-27'], [C1, '2026-11-30'], [C1, '2026-11-30'], [C2, '2026-11-30']));
    expect(screen.getByRole('link', { name: 'Older run' })).toHaveAttribute('href', `#/r/cad/run/${A}`);
    expect(screen.getByRole('link', { name: 'Newer run' })).toHaveAttribute('href', `#/r/cad/run/${C2}`);
    open();
    expect(dots('2026-11-30')).toBe(2);
    expect(rows()).toHaveLength(2);
    expect(hint(/^Latest run/)).toHaveTextContent(/^30 Nov 11:15$/);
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
    rerender(view({ ...okRow(run.runId), name: 'renamed' }));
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
