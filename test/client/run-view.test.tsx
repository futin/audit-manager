/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { COVERAGE_REASK_MS } from '../../client/src/hooks/useCoverage';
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
import { loadFrame } from './fixtures/coverage-frames';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const meta: Meta = { projectsRoot: '/p', registryCount: 3, dimensions: DIMS, scriptDimensions: ['dependencies'], bands: BANDS };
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
  return { run, runDay: '2026-11-30', file: '2026-11-30-audit.json', prior: null, open: { C: 0, I: 1, M: 5 }, mode: modeOf(run, DIMS), regraded: null, hasReport: true, stateAfter: null, inCoverage: true, ...over };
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
    imported: false,
    inCoverage: true,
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

function renderRun(row: RowSummary, route: { runId?: string; findingId?: string } = {}, firmReadPct = 80) {
  return render(<RunView firmReadPct={firmReadPct} rows={[row]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} today={TODAY} />);
}
/** Gives each named dimension of the run a recorded read share (null: no coverage ledger), on the buckets the report card reads. */
function withShares(run: Run, shares: Record<string, number | null>): Run {
  for (const [d, readShare] of Object.entries(shares)) {
    run.dimensions[d] = { ...run.dimensions[d], buckets: { ...run.dimensions[d]?.buckets, inScope: 100, readShare } as NonNullable<Run['dimensions'][string]['buckets']> };
  }
  return run;
}
const loaded = () => screen.findByRole('region', { name: 'Run summary' });

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

const A = '20261127T090000-a0a0a0a';
const C1 = '20261130T080000-c0ffee1';
const C2 = '20261130T101500-c0ffee2';
/** An imported record's runId; the API's `imported` flag, never the id, is what hides its time of day. */
const I = '20261130T000001-nogit';
const IMPORTED_BLOCK = { from: 'x.md', at: '2026-12-01' };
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
    const run = { ...strippedRun(), runId: I, imported: IMPORTED_BLOCK };
    mockApi({ detail: detailOf(run), runs: runsList([I, '2026-11-30', { imported: true }]) });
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

  // Two offered runs on each side, so the nearest one differs from the first and the last of the list.
  it('on a run that is not in the list, ‹ and › link to the nearest run on each side', async () => {
    const [oldest, open] = ['20261120T090000-0ld0ld0', '20261129T090000-0ff0ff0'];
    await loadAt(open, [...runsList([oldest, '2026-11-20']), ...three()], {}, '2026-11-29');
    expect(screen.getByRole('link', { name: 'Older run' })).toHaveAttribute('href', `#/r/cad/run/${A}`);
    expect(screen.getByRole('link', { name: 'Newer run' })).toHaveAttribute('href', `#/r/cad/run/${C1}`);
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
    const run = withShares(measuredRun(C1, { 'fe-be': 62, runtime: 88, docs: 90, security: 95 }), { 'fe-be': 0.9, runtime: 0.9, docs: 0.9, security: 0.9 });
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
      const run = withShares(measuredRun(C1, { docs: 80 }), { docs: 0.9 });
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

    describe('provisional', () => {
      const prov = (t: HTMLElement) => value(t).querySelector('.sv-provw');
      const withShare = async (shares: Record<string, number | null>, overall: Run['overall'], firm = 80) => {
        const run = withShares(measuredRun(C1, { 'fe-be': 62, runtime: 88, docs: 90, db: 70, bugs: 80, security: 95 }), { runtime: 0.9, security: 0.9, ...shares });
        run.dims.run = run.dims.run.filter((d) => ['fe-be', 'runtime', 'docs', 'db', 'bugs', 'security'].includes(d));
        run.overall = overall;
        mockApi({ detail: detailOf(run), runs: runsList([run.runId, '2026-11-30']) });
        renderRun(okRow(run.runId), { runId: run.runId }, firm);
        await loaded();
        return tile('overall · this run');
      };
      const FIRM = { 'fe-be': 0.9, docs: 0.9, db: 0.9, bugs: 0.9 };

      it('two dimensions under the threshold: the marker after the number, the sentence appended to a cap tip', async () => {
        const t = await withShare({ ...FIRM, 'fe-be': 0.35, docs: 0.5 }, { grade: 'B', bump: false, score: 78, heldBy: 'fe-be' });
        expect(value(t)).toHaveTextContent(/^78\s*provisional$/);
        expect(prov(t)).toHaveTextContent('provisional');
        expect(t.querySelector('.sv-provw')).toBeInTheDocument();
        expect(t).toHaveAccessibleDescription(/^Capped by fe-be: 62 \+ 16\. The average of the 6 measured dimensions is 81\. Provisional: fe-be and docs are under 80% read\.$/);
      });

      it('uncapped: the sentence follows the average line', async () => {
        const t = await withShare({ ...FIRM, docs: 0.5 }, { grade: 'B', bump: false, score: 80 });
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions. Provisional: docs is under 80% read.');
      });

      it('one under, one with no ledger: two clauses joined by a semicolon', async () => {
        const t = await withShare({ ...FIRM, docs: 0.5, db: null }, { grade: 'B', bump: false, score: 80 });
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions. Provisional: docs is under 80% read; db has no coverage ledger.');
      });

      it('two with no ledger: have, joined with and', async () => {
        const t = await withShare({ ...FIRM, db: null, bugs: null }, { grade: 'B', bump: false, score: 80 });
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions. Provisional: db and bugs have no coverage ledger.');
      });

      it('three under: a, b and c are', async () => {
        const t = await withShare({ ...FIRM, 'fe-be': 0.1, docs: 0.2, db: 0.3 }, { grade: 'B', bump: false, score: 80 });
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions. Provisional: fe-be, docs and db are under 80% read.');
      });

      it('the sentence is the whole hover when the tile has no other tip', async () => {
        const run = withShares(measuredRun(C1, { docs: 80 }), { docs: 0.5 });
        run.overall = { grade: 'B', bump: false, score: 80 };
        mockApi({ detail: detailOf(run, { regraded: null }), runs: runsList([run.runId, '2026-11-30']) });
        renderRun(okRow(run.runId), { runId: run.runId });
        await loaded();
        expect(tile('overall · this run')).toHaveAccessibleDescription('Average of 1 dimension. Provisional: docs is under 80% read.');
      });

      it('all firm: no marker', async () => {
        const t = await withShare(FIRM, { grade: 'B', bump: false, score: 80 });
        expect(prov(t)).toBeNull();
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions.');
      });

      it('a dimension that ran but has no score never marks the overall provisional nor gets named', async () => {
        const run = withShares(measuredRun(C1, { docs: 80, db: 70 }), { docs: 0.9, db: 0.9 });
        delete run.dimensions.tests;
        run.dims.run = [...run.dims.run.filter((d) => d !== 'tests'), 'tests'];
        run.overall = { grade: 'B', bump: false, score: 75 };
        mockApi({ detail: detailOf(run), runs: runsList([run.runId, '2026-11-30']) });
        renderRun(okRow(run.runId), { runId: run.runId });
        await loaded();
        const t = tile('overall · this run');
        expect(prov(t)).toBeNull();
        expect(t).not.toHaveAccessibleDescription(/tests|Provisional/);
      });

      it('a dimension the run did not measure never counts', async () => {
        const run = withShares(measuredRun(C1, { docs: 80 }), { docs: 0.9, bugs: 0.1, db: null });
        run.overall = { grade: 'B', bump: false, score: 80 };
        mockApi({ detail: detailOf(run), runs: runsList([run.runId, '2026-11-30']) });
        renderRun(okRow(run.runId), { runId: run.runId });
        await loaded();
        expect(prov(tile('overall · this run'))).toBeNull();
      });

      it('names and the threshold follow Settings: at 60 only the dimension under 60 is named', async () => {
        const t = await withShare({ ...FIRM, 'fe-be': 0.7, docs: 0.35 }, { grade: 'B', bump: false, score: 80 }, 60);
        expect(t).toHaveAccessibleDescription('Average of 6 dimensions. Provisional: docs is under 60% read.');
      });

      it('no score: no marker', async () => {
        const t = await withShare({ ...FIRM, docs: 0.5 }, { grade: 'B', bump: false, score: null });
        expect(prov(t)).toBeNull();
      });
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
      expect(tile('full')).toHaveAccessibleDescription('Tier deep. Full: ignores prior coverage within the read budget.');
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
    await show(baseRun(), { prior: { runId: A, runDay: '2026-11-27', imported: false } });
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
    await show({ ...strippedRun(), runId: I, imported: IMPORTED_BLOCK });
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

  it('a measured dimension shows its own grade, score, score bar and summary line', async () => {
    const run = measuredRun(C1, { 'fe-be': 62, runtime: 88, docs: 35 });
    for (const d of run.dims.run) run.dimensions[d].summary = `what ${d} found`;
    await show(run);
    const shown = (d: string) => {
      const [name, score] = cells(d);
      const chip = score.querySelector('.gr') as HTMLElement;
      const fill = score.querySelector('.rl-bar > i') as HTMLElement;
      return [name.querySelector('.rl-line')?.textContent, chip.textContent, chip.className, score.querySelector('.rl-s')?.textContent, fill.className, fill.style.width];
    };
    expect(shown('fe-be')).toEqual(['what fe-be found', 'C', 'gr gC', '62', 'bC', '62%']);
    expect(shown('runtime')).toEqual(['what runtime found', 'B', 'gr gG', '88', 'bG', '88%']);
    expect(shown('docs')).toEqual(['what docs found', 'E', 'gr gE', '35', 'bE', '35%']);
  });

  it('a measured dimension whose record has no score shows the grade alone', async () => {
    await show(baseRun());
    const c = cells('fe-be')[1];
    expect(c).toHaveTextContent(/^C$/);
    expect(c.querySelector('.bar')).toBeNull();
  });

  it('counts unread and stale in Changed while preserving old records', async () => {
    const run = baseRun();
    Object.assign(run.dimensions['fe-be'].buckets!, { changed: 4, unread: 10, stale: 3 });
    run.dimensions.docs.buckets!.changed = 4;
    await show(run);
    expect(cells('fe-be')[3].textContent).toBe('17');
    expect(cells('docs')[3].textContent).toBe('4');
  });

  it.each([[48, '120 of 168'], [0, 'all']] as const)('shows a full run with %i deferred', async (deferred, expected) => {
    const run = baseRun();
    run.mode = { ...run.mode, docs: { mode: 'full', reason: 'requested' } };
    Object.assign(run.dimensions.docs.buckets!, { deferred, dispatched: 168 - deferred, inScope: 168 });
    await show(run);
    expect(cells('docs')[3].textContent).toBe(expected);
    expect(screen.getByRole('region', { name: 'Report card' })).toHaveTextContent('ignores prior coverage within budget');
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

  describe('provisional Ledger cell', () => {
    const SUFFIX = (n: number) => `. Under ${n}% (Settings), the score counts findings in read files only: provisional`;
    const showWith = async (shares: Record<string, number | null>, firm = 80) => {
      const run = withShares(measuredRun(C1, { 'fe-be': 80, docs: 80 }), shares);
      mockApi({ detail: detailOf(run) });
      renderRun(okRow(run.runId), {}, firm);
      await loaded();
    };
    const led = (d: string) => cells(d)[6];

    it('under the threshold: amber provisional · before the percent, the tick at the threshold, the suffix on the hover', async () => {
      await showWith({ 'fe-be': 0.35, docs: 0.86 });
      expect(led('fe-be').querySelector('.sv-provw')).toHaveTextContent('provisional ·');
      expect(led('fe-be')).toHaveTextContent(/provisional ·\s*35%/);
      expect((led('fe-be').querySelector('.led-tick') as HTMLElement).style.left).toBe('80%');
      expect(within(led('fe-be')).getByRole('tooltip')).toHaveTextContent(
        `The auditors have read 35 of the 100 files in this dimension's scope so far (35%), counting every run${SUFFIX(80)}`
      );
    });

    it('firm: no provisional text, tick present, today\'s hover', async () => {
      await showWith({ 'fe-be': 0.35, docs: 0.86 });
      expect(led('docs').querySelector('.sv-provw')).toBeNull();
      expect((led('docs').querySelector('.led-tick') as HTMLElement).style.left).toBe('80%');
      expect(within(led('docs')).getByRole('tooltip').textContent).toBe(
        "The auditors have read 86 of the 100 files in this dimension's scope so far (86%), counting every run"
      );
    });

    it('a null share: provisional · no coverage ledger', async () => {
      await showWith({ 'fe-be': null, docs: 0.9 });
      expect(led('fe-be')).toHaveTextContent('provisional · no coverage ledger');
      expect(led('fe-be').querySelector('.sv-provw')).toHaveTextContent('provisional ·');
    });

    it('follows the Settings threshold: 0.7 is firm at 60 and provisional at 80', async () => {
      await showWith({ 'fe-be': 0.7, docs: 0.35 }, 60);
      expect(led('fe-be').querySelector('.sv-provw')).toBeNull();
      expect((led('fe-be').querySelector('.led-tick') as HTMLElement).style.left).toBe('60%');
      expect(led('docs').querySelector('.sv-provw')).not.toBeNull();
      expect(within(led('docs')).getByRole('tooltip').textContent?.endsWith(SUFFIX(60))).toBe(true);
      cleanup();
      await showWith({ 'fe-be': 0.7, docs: 0.35 }, 80);
      expect(led('fe-be').querySelector('.sv-provw')).not.toBeNull();
    });

    it('prints the floored percent: 0.797 reads 79%', async () => {
      await showWith({ 'fe-be': 0.797, docs: 0.9 });
      expect(led('fe-be')).toHaveTextContent(/provisional ·\s*79%/);
    });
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
    // The bar is an empty track, as the mock's bN: this run did not measure the score it shows.
    const fill = c[1].querySelector('.bar > i') as HTMLElement;
    expect(fill).toHaveClass('bN');
    expect(fill.style.width).toBe('0%');
    const link = within(c[0]).getByRole('link', { name: 'on State' });
    expect(link).toHaveAttribute('href', '#/r/cad');
    expect(c[0]).toHaveTextContent('on State · measured 12 Nov');
    expect(within(c[2]).getByText('not in run')).toBeInTheDocument();
    expect(c[7]).toBeEmptyDOMElement();
    // Not measured on State: nothing under the name, no chip.
    const t = cells('tests');
    expect(t[0]).toHaveTextContent(/^tests$/);
    expect(t[1].querySelector('.gr')).toBeNull();
    expect(t[1]).toBeEmptyDOMElement();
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
    expect(h('Changed')).toHaveAttribute('title', 'Files read in this run because they changed, were never read, or were read under an older rubric');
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
    render(<ReportCard firmReadPct={80} run={run} repoState={null} meta={meta} rowId={ID} today={TODAY} onFound={onFound} />);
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
  const list = () => screen.getByRole('region', { name: 'Findings' });
  const group = (name: 'Dimension' | 'Status') => within(list()).getByRole('group', { name });
  /** Each button of a Segmented group as "<label> <count>" (the count only where it has one). */
  const labels = (name: 'Dimension' | 'Status') =>
    [...group(name).querySelectorAll('button')].map((b) => [b.firstChild?.textContent, b.querySelector('.n')?.textContent].filter((x) => x != null).join(' '));
  const pressed = (name: 'Dimension' | 'Status') => labels(name)[[...group(name).querySelectorAll('button')].findIndex((b) => b.getAttribute('aria-pressed') === 'true')];
  const dimButton = (label: string) => within(group('Dimension')).getByRole('button', { name: label });
  const tabButton = (label: string) => [...group('Status').querySelectorAll('button')].find((b) => b.firstChild?.textContent === label) as HTMLElement;
  const rowButtons = () => within(list()).queryAllByTitle('Open the finding');
  const dialog = () => screen.queryByRole('dialog');
  const count = () => dialog()?.querySelector('.fm-count')?.textContent;
  const ids = (run: Run, tab: 'new' | 'open' | 'resolved' | 'refuted') => tabRows(run, tab).map((r) => (r.kind === 'finding' ? r.finding.id : null));
  const show = async (run: Run, route: { runId?: string; findingId?: string } = {}) => {
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId), route);
    await loaded();
  };

  it('starts on All dimensions and the first non-empty tab, counts on the tabs, no dialog', async () => {
    await show(baseRun());
    expect(pressed('Dimension')).toBe('All dimensions');
    expect(labels('Status')).toEqual(['New 3', 'Still open 3', 'Resolved 2', 'Refuted 2']);
    expect(pressed('Status')).toBe('New 3');
    expect(rowButtons()).toHaveLength(3);
    expect(dialog()).toBeNull();
  });

  it('offers All, then each dimension with a finding in skill order; a filter narrows the counts and keeps the tab', async () => {
    await show(baseRun());
    expect(labels('Dimension')).toEqual(['All dimensions', 'fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security']);
    fireEvent.click(dimButton('fe-be'));
    expect(pressed('Dimension')).toBe('fe-be');
    expect(labels('Status')).toEqual(['New 1', 'Still open 1', 'Resolved 1', 'Refuted 0']);
    expect(pressed('Status')).toBe('New 1');
    expect(rowButtons()).toHaveLength(1);
  });

  it('an empty tab reads per filter; a run with nothing to list reads No findings in this run. and has no tabs', async () => {
    await show(baseRun());
    fireEvent.click(dimButton('fe-be'));
    fireEvent.click(tabButton('Refuted'));
    expect(within(list()).getByText('No findings for fe-be in this tab.')).toBeInTheDocument();
    cleanup();
    const run = baseRun();
    run.findings = run.findings.filter((f) => f.status !== 'resolved');
    await show(run);
    fireEvent.click(tabButton('Resolved'));
    expect(within(list()).getByText('No findings in this tab.')).toBeInTheDocument();
    cleanup();
    const none = baseRun();
    none.findings = [];
    none.unparsed = [];
    await show(none);
    expect(within(list()).getByText('No findings in this run.')).toBeInTheDocument();
    expect(within(list()).queryByRole('group', { name: 'Status' })).toBeNull();
  });

  it('unparsed only: the tabs show, Refuted 1 selected, the unparsed row listed', async () => {
    const run = baseRun();
    run.findings = [];
    run.unparsed = ['bugs | server/lib/usage.ts | no line number in this auditor line'];
    await show(run);
    expect(within(list()).queryByText('No findings in this run.')).toBeNull();
    expect(labels('Status')).toEqual(['New 0', 'Still open 0', 'Resolved 0', 'Refuted 1']);
    expect(pressed('Status')).toBe('Refuted 1');
    expect(rowButtons()).toHaveLength(1);
    expect(rowButtons()[0]).toHaveTextContent('unparsed');
    expect(rowButtons()[0]).toHaveTextContent('no line number in this auditor line');
  });

  it("the report card's Found sets the filter, moves off a tab empty under it, and scrolls the list into view", async () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      await show(baseRun());
      fireEvent.click(tabButton('Resolved'));
      const card = screen.getByRole('table', { name: 'Dimensions of this run' });
      const docs = within(card).getAllByRole('row').find((r) => r.querySelector('[role="cell"] b')?.textContent === 'docs') as HTMLElement;
      fireEvent.click(within(docs).getByTitle("Show this dimension's findings below"));
      expect(pressed('Dimension')).toBe('docs');
      expect(pressed('Status')).toBe('New 1');
      expect(scroll).toHaveBeenCalledTimes(1);
      // The receiver is the wrapper around the Findings list, so the scroll lands on the list and not on some other element.
      const receiver = scroll.mock.contexts[0] as Element;
      expect(receiver.contains(list())).toBe(true);
      expect(receiver.contains(card)).toBe(false);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("the report card's Found keeps a tab that still has rows under the filter", async () => {
    await show(baseRun());
    fireEvent.click(tabButton('Still open'));
    const card = screen.getByRole('table', { name: 'Dimensions of this run' });
    const feBe = within(card).getAllByRole('row').find((r) => r.querySelector('[role="cell"] b')?.textContent === 'fe-be') as HTMLElement;
    fireEvent.click(within(feBe).getByTitle("Show this dimension's findings below"));
    expect(pressed('Dimension')).toBe('fe-be');
    // New has a row for fe-be too, and comes first: only the "tab is empty" rule keeps the reader here.
    expect(labels('Status')).toEqual(['New 1', 'Still open 1', 'Resolved 1', 'Refuted 0']);
    expect(pressed('Status')).toBe('Still open 1');
  });

  it('a filter button moves off a tab empty under it, and keeps one that still has rows', async () => {
    await show(baseRun());
    // tests has one finding, a resolved one: New is empty under it.
    fireEvent.click(dimButton('tests'));
    expect(labels('Status')).toEqual(['New 0', 'Still open 0', 'Resolved 1', 'Refuted 0']);
    expect(pressed('Status')).toBe('Resolved 1');
    expect(rowButtons()).toHaveLength(1);
    fireEvent.click(dimButton('docs'));
    expect(pressed('Status')).toBe('New 1');
    // fe-be has a row in New too, and New comes first: only the "tab is empty" rule keeps the reader here.
    fireEvent.click(tabButton('Still open'));
    fireEvent.click(dimButton('fe-be'));
    expect(pressed('Status')).toBe('Still open 1');
  });

  it('another run opens on All dimensions, and so does the first run again', async () => {
    function Routed() {
      const route = useRoute();
      return route.view === 'run' ? <RunView firmReadPct={80} rows={[okRow(C2)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} dim={route.dim} tab={route.tab} today={TODAY} /> : null;
    }
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
      url === `/api/rows/${ID}/runs` ? json(three()) : json(detailOf(runAt(decodeURIComponent(url.split('/').pop()!))))
    );
    window.location.hash = `#/r/${ID}/run/${C1}`;
    render(<Routed />);
    await loaded();
    fireEvent.click(dimButton('fe-be'));
    expect(pressed('Dimension')).toBe('fe-be');
    act(() => {
      window.location.hash = screen.getByRole('link', { name: 'Older run' }).getAttribute('href')!;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Newer run' })).toHaveAttribute('href', `#/r/${ID}/run/${C1}`));
    await waitFor(() => expect(pressed('Dimension')).toBe('All dimensions'));
    act(() => {
      window.location.hash = screen.getByRole('link', { name: 'Newer run' }).getAttribute('href')!;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Older run' })).toHaveAttribute('href', `#/r/${ID}/run/${A}`));
    expect(pressed('Dimension')).toBe('All dimensions');
    expect(pressed('Status')).toBe('New 3');
    // Its own address can name a dimension, and then it opens on that one.
    act(() => {
      window.location.hash = `${screen.getByRole('link', { name: 'Older run' }).getAttribute('href')!}?dim=docs&tab=open`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Newer run' })).toHaveAttribute('href', `#/r/${ID}/run/${C1}`));
    await waitFor(() => expect(pressed('Dimension')).toBe('docs'));
    expect(pressed('Status')).toMatch(/^Still open/);
  });

  it('a run left before the next one loaded opens on All dimensions again', async () => {
    function Routed() {
      const route = useRoute();
      return route.view === 'run' ? <RunView firmReadPct={80} rows={[okRow(C2)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} dim={route.dim} tab={route.tab} today={TODAY} /> : null;
    }
    // Only the first run ever answers.
    (global as unknown as { fetch: unknown }).fetch = jest.fn((url: string) =>
      url === `/api/rows/${ID}/runs` ? json(three()) : url.endsWith(`/${C1}`) ? json(detailOf(runAt(C1))) : new Promise(() => undefined)
    );
    const go = (hash: string) =>
      act(() => {
        window.location.hash = hash;
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
    window.location.hash = `#/r/${ID}/run/${C1}`;
    render(<Routed />);
    await loaded();
    fireEvent.click(dimButton('fe-be'));
    go(`#/r/${ID}/run/${A}`);
    expect(screen.queryByRole('region', { name: 'Findings' })).toBeNull();
    go(`#/r/${ID}/run/${C1}`);
    await loaded();
    expect(pressed('Dimension')).toBe('All dimensions');
  });

  it('a row opens the modal on it and writes its id with replaceState; stepping rewrites it; Escape closes and writes the bare run', async () => {
    const run = baseRun();
    const [, second, third] = ids(run, 'new') as string[];
    window.location.hash = `#/r/${ID}/run/${run.runId}`;
    const before = window.history.length;
    await show(run, { runId: run.runId });
    fireEvent.click(rowButtons()[1]);
    expect(dialog()).toBeInTheDocument();
    expect(count()).toBe('2 of 3');
    expect(dialog()).toHaveAccessibleName(run.findings.find((f) => f.id === second)!.claim!.replace(/`/g, ''));
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${second}`);
    fireEvent.keyDown(dialog()!, { key: 'ArrowRight' });
    expect(count()).toBe('3 of 3');
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${third}`);
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}`);
    expect(window.history.length).toBe(before);
  });

  it('pins the loaded run id when the route names no run', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run`;
    await show(run);
    fireEvent.click(rowButtons()[1]);
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${ids(run, 'new')[1]}`);
  });

  it('rendering alone leaves the hash as it was', async () => {
    window.location.hash = `#/r/${ID}/run`;
    await show(baseRun());
    expect(window.location.hash).toBe(`#/r/${ID}/run`);
  });

  it('the modal walks the list as filtered', async () => {
    await show(baseRun());
    fireEvent.click(dimButton('fe-be'));
    fireEvent.click(tabButton('Still open'));
    fireEvent.click(rowButtons()[0]);
    expect(count()).toBe('1 of 1');
    expect(within(dialog()!).getByRole('button', { name: 'Next finding' })).toBeDisabled();
  });

  it('a route finding in the run opens on All dimensions, its tab and the modal; an unknown id opens nothing', async () => {
    const run = baseRun();
    const refuted = ids(run, 'refuted')[0]!;
    await show(run, { runId: run.runId, findingId: refuted });
    expect(pressed('Dimension')).toBe('All dimensions');
    expect(pressed('Status')).toBe('Refuted 2');
    expect(count()).toBe('1 of 2');
    expect(dialog()).toHaveTextContent(refuted);
    cleanup();
    await show(baseRun(), { runId: run.runId, findingId: 'F-nope' });
    expect(pressed('Dimension')).toBe('All dimensions');
    expect(pressed('Status')).toBe('New 3');
    expect(dialog()).toBeNull();
  });

  it('under All, the unparsed row opens the modal in its plain form and is part of the walk', async () => {
    const run = baseRun();
    await show(run, { runId: run.runId });
    fireEvent.click(tabButton('Refuted'));
    fireEvent.click(rowButtons()[1]);
    expect(count()).toBe('2 of 2');
    expect(dialog()).toHaveTextContent('An auditor line the skill could not read as a finding.');
    expect(dialog()).toHaveTextContent('bugs | server/lib/usage.ts | no line number in this auditor line');
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}?tab=refuted`);
    fireEvent.keyDown(dialog()!, { key: 'ArrowLeft' });
    expect(count()).toBe('1 of 2');
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${ids(run, 'refuted')[0]}`);
  });

  it('claims render as text, not HTML', async () => {
    const run = baseRun();
    run.findings = [{ ...run.findings[0], claim: '<img src=x onerror=alert(1)>', evidence: '<b>x</b>' }];
    await show(run);
    expect(rowButtons()[0]).toHaveTextContent('<img src=x onerror=alert(1)>');
    fireEvent.click(rowButtons()[0]);
    expect(dialog()).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(dialog()).toHaveTextContent('<b>x</b>');
    expect(document.querySelector('img')).toBeNull();
    const evidence = within(dialog()!).getByRole('heading', { name: 'Evidence', level: 4 }).parentElement as HTMLElement;
    expect(evidence.querySelector('b')).toBeNull();
  });
});

describe('RunView findings across shell re-renders', () => {
  const ids = (run: Run, tab: 'new' | 'open' | 'resolved' | 'refuted') => tabRows(run, tab).map((r) => (r.kind === 'finding' ? r.finding.id : null));
  const list = () => screen.getByRole('region', { name: 'Findings' });
  const pressedIn = (name: string) => (within(list()).getByRole('group', { name }).querySelector('[aria-pressed="true"]') as HTMLElement).firstChild?.textContent;
  const dialog = () => screen.queryByRole('dialog');
  // Wired like App: the route comes from the hash through useRoute, and `tick` stands in for the shell re-rendering on a background row refresh.
  let rerenderShell: () => void = () => undefined;
  function Routed({ run }: { run: Run }) {
    const route = useRoute();
    const [, setTick] = React.useState(0);
    rerenderShell = () => setTick((n) => n + 1);
    return route.view === 'run' ? <RunView firmReadPct={80} rows={[okRow(run.runId)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} dim={route.dim} tab={route.tab} today={TODAY} /> : null;
  }
  const navigate = (hash: string) =>
    act(() => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

  it('our own write echoed back keeps the modal, the tab and the filter', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    fireEvent.click(within(list()).getByRole('button', { name: 'fe-be' }));
    fireEvent.click(within(list()).getByRole('button', { name: /^Resolved/ }));
    fireEvent.click(within(list()).getAllByTitle('Open the finding')[0]);
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}/f/${ids(run, 'resolved')[1]}?dim=fe-be`);
    act(() => rerenderShell());
    expect(pressedIn('Dimension')).toBe('fe-be');
    expect(pressedIn('Status')).toBe('Resolved');
    expect(dialog()?.querySelector('.fm-count')).toHaveTextContent('1 of 1');
  });

  it('a hashchange to another finding of the run opens it', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    const target = ids(run, 'resolved')[0]!;
    navigate(`#/r/${ID}/run/${run.runId}/f/${target}`);
    await waitFor(() => expect(pressedIn('Status')).toBe('Resolved'));
    expect(dialog()).toHaveTextContent(target);
  });

  it('a hashchange to the bare run closes the modal', async () => {
    const run = baseRun();
    const target = ids(run, 'new')[1]!;
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${target}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    expect(dialog()).toHaveTextContent(target);
    navigate(`#/r/${ID}/run/${run.runId}`);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(pressedIn('Status')).toBe('New');
  });

  it('a hashchange to a finding the run does not have changes nothing: the modal, the tab and the filter stay', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    fireEvent.click(within(list()).getByRole('button', { name: 'fe-be' }));
    fireEvent.click(within(list()).getByRole('button', { name: /^Resolved/ }));
    fireEvent.click(within(list()).getAllByTitle('Open the finding')[0]);
    const target = ids(run, 'resolved')[1]!;
    expect(dialog()).toHaveTextContent(target);
    navigate(`#/r/${ID}/run/${run.runId}/f/F-nope`);
    expect(dialog()).toHaveTextContent(target);
    expect(pressedIn('Dimension')).toBe('fe-be');
    expect(pressedIn('Status')).toBe('Resolved');
  });

  it('the same finding URL again after closing the modal opens it again', async () => {
    const run = baseRun();
    const target = ids(run, 'resolved')[0]!;
    window.location.hash = `#/r/${ID}/run/${run.runId}/f/${target}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    expect(dialog()).toHaveTextContent(target);
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe(`#/r/${ID}/run/${run.runId}?tab=resolved`);
    navigate(`#/r/${ID}/run/${run.runId}/f/${target}`);
    await waitFor(() => expect(dialog()).toHaveTextContent(target));
    expect(pressedIn('Status')).toBe('Resolved');
  });

  it('route finding resets the filter: a finding in a tab the filter hides opens on All dimensions, its tab and the modal', async () => {
    const run = baseRun();
    window.location.hash = `#/r/${ID}/run/${run.runId}`;
    mockApi({ detail: detailOf(run) });
    render(<Routed run={run} />);
    await loaded();
    fireEvent.click(within(list()).getByRole('button', { name: 'docs' }));
    expect(pressedIn('Dimension')).toBe('docs');
    const refuted = ids(run, 'refuted')[0]!;
    navigate(`#/r/${ID}/run/${run.runId}/f/${refuted}`);
    await waitFor(() => expect(dialog()).toHaveTextContent(refuted));
    expect(pressedIn('Dimension')).toBe('All dimensions');
    expect(pressedIn('Status')).toBe('Refuted');
    expect(dialog()?.querySelector('.fm-count')).toHaveTextContent('1 of 2');
  });
});

describe('RunView findings filter in the address', () => {
  const list = () => screen.getByRole('region', { name: 'Findings' });
  const pressedIn = (name: string) => (within(list()).getByRole('group', { name }).querySelector('[aria-pressed="true"]') as HTMLElement).firstChild?.textContent;
  const dialog = () => screen.queryByRole('dialog');
  const idsOf = (run: Run, tab: 'new' | 'open' | 'resolved' | 'refuted') => tabRows(run, tab).map((r) => (r.kind === 'finding' ? r.finding.id : null));
  const pickDim = (label: string) => fireEvent.click(within(list()).getByRole('button', { name: label }));
  const pickTab = (label: string) => fireEvent.click(within(list()).getByRole('button', { name: new RegExp(`^${label}`) }));
  const run = baseRun();
  const base = `#/r/${ID}/run/${run.runId}`;
  function Routed() {
    const route = useRoute();
    return route.view === 'run' ? <RunView firmReadPct={80} rows={[okRow(run.runId)]} meta={meta} rowId={ID} runId={route.runId} findingId={route.findingId} dim={route.dim} tab={route.tab} today={TODAY} /> : null;
  }
  const mount = async (hash: string) => {
    window.location.hash = hash;
    mockApi({ detail: detailOf(run) });
    render(<Routed />);
    await loaded();
  };
  const reload = async () => {
    cleanup();
    await mount(window.location.hash);
  };
  const navigate = (hash: string) =>
    act(() => {
      window.location.hash = hash;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

  it('keeps the dimension and the tab through a reload, replacing the address in place', async () => {
    await mount(base);
    const before = window.history.length;
    pickDim('fe-be');
    expect(window.location.hash).toBe(`${base}?dim=fe-be`);
    pickTab('Resolved');
    expect(window.location.hash).toBe(`${base}?dim=fe-be&tab=resolved`);
    expect(window.history.length).toBe(before);
    await reload();
    expect(pressedIn('Dimension')).toBe('fe-be');
    expect(pressedIn('Status')).toBe('Resolved');
    expect(within(list()).getAllByTitle('Open the finding')).toHaveLength(1);
    pickTab('New');
    pickDim('All dimensions');
    // Both back to what the page opens on, so neither is written.
    expect(window.location.hash).toBe(base);
  });

  it('keeps them with a finding open, and closing it keeps both', async () => {
    await mount(base);
    pickDim('fe-be');
    pickTab('Resolved');
    fireEvent.click(within(list()).getAllByTitle('Open the finding')[0]);
    // The tab is the finding's own, so it goes unsaid while the finding is named.
    expect(window.location.hash).toBe(`${base}/f/${idsOf(run, 'resolved')[1]}?dim=fe-be`);
    await reload();
    expect(pressedIn('Dimension')).toBe('fe-be');
    expect(pressedIn('Status')).toBe('Resolved');
    expect(dialog()?.querySelector('.fm-count')).toHaveTextContent('1 of 1');
    fireEvent.keyDown(dialog()!, { key: 'Escape' });
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe(`${base}?dim=fe-be&tab=resolved`);
    expect(pressedIn('Dimension')).toBe('fe-be');
    expect(pressedIn('Status')).toBe('Resolved');
  });

  it('opens a finding outside the named dimension on All dimensions, and a dimension without findings on All too', async () => {
    const refuted = idsOf(run, 'refuted')[0]!;
    await mount(`${base}/f/${refuted}?dim=docs&tab=new`);
    expect(dialog()).toHaveTextContent(refuted);
    expect(pressedIn('Dimension')).toBe('All dimensions');
    expect(pressedIn('Status')).toBe('Refuted');
    // Nothing is written before the reader acts.
    expect(window.location.hash).toBe(`${base}/f/${refuted}?dim=docs&tab=new`);
    cleanup();
    await mount(`${base}?dim=architecture`);
    expect(pressedIn('Dimension')).toBe('All dimensions');
    expect(window.location.hash).toBe(`${base}?dim=architecture`);
  });

  it('follows a navigation inside the run: its dimension and tab, or All and the opening tab where it names none', async () => {
    await mount(base);
    navigate(`${base}?dim=fe-be&tab=resolved`);
    await waitFor(() => expect(pressedIn('Dimension')).toBe('fe-be'));
    expect(pressedIn('Status')).toBe('Resolved');
    navigate(`${base}/f/${idsOf(run, 'resolved')[1]}?dim=fe-be`);
    await waitFor(() => expect(dialog()?.querySelector('.fm-count')).toHaveTextContent('1 of 1'));
    expect(pressedIn('Dimension')).toBe('fe-be');
    navigate(base);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(pressedIn('Dimension')).toBe('All dimensions');
    expect(pressedIn('Status')).toBe('New');
  });

  it('a dimension named without a tab opens on the first tab with its rows, and that tab goes unsaid', async () => {
    await mount(`${base}?dim=tests`);
    expect(pressedIn('Dimension')).toBe('tests');
    expect(pressedIn('Status')).toBe('Resolved');
    expect(within(list()).getAllByTitle('Open the finding')).toHaveLength(1);
    pickDim('All dimensions');
    expect(window.location.hash).toBe(`${base}?tab=resolved`);
    pickDim('tests');
    expect(window.location.hash).toBe(`${base}?dim=tests`);
    // An empty tab picked by hand is kept and written: it is not the one the page opens on.
    pickTab('New');
    expect(window.location.hash).toBe(`${base}?dim=tests&tab=new`);
    await reload();
    expect(pressedIn('Status')).toBe('New');
    navigate(base);
    await waitFor(() => expect(pressedIn('Dimension')).toBe('All dimensions'));
    navigate(`${base}?dim=tests`);
    await waitFor(() => expect(pressedIn('Status')).toBe('Resolved'));
  });

  it('an address that names a dimension lands on the findings list, once; any other opens at the top', async () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      await mount(`${base}?dim=docs`);
      expect(scroll).toHaveBeenCalledTimes(1);
      // At once: the page is opening, there is no position to glide from.
      expect(scroll).toHaveBeenCalledWith({ block: 'start' });
      const receiver = scroll.mock.contexts[0] as Element;
      expect(receiver.contains(list())).toBe(true);
      expect(receiver.contains(screen.getByRole('table', { name: 'Dimensions of this run' }))).toBe(false);
      // A pick by hand is made at the list already.
      pickDim('fe-be');
      expect(scroll).toHaveBeenCalledTimes(1);
      cleanup();
      scroll.mockClear();
      await mount(base);
      pickDim('fe-be');
      cleanup();
      // No finding of this run has the dimension, so the page opens on All, at the top.
      await mount(`${base}?dim=architecture`);
      expect(scroll).not.toHaveBeenCalled();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it('opens on its findings from a page scrolled elsewhere, stays there under a filter, and leaves the next page at the top', async () => {
    const page = document.documentElement;
    // jsdom lays nothing out: 500 stands for where the findings list is.
    Element.prototype.scrollIntoView = () => void (page.scrollTop = 500);
    // The browser's own `hashchange`, which names the address left.
    const follow = (hash: string) =>
      act(async () => {
        window.location.hash = hash;
        await new Promise((r) => setTimeout(r, 20));
      });
    try {
      mockApi({ detail: detailOf(run) });
      window.location.hash = `#/r/${ID}`;
      render(<Routed />);
      page.scrollTop = 1014;
      await follow(`${base}?dim=docs`);
      await loaded();
      expect(page.scrollTop).toBe(500);
      pickDim('fe-be');
      expect(page.scrollTop).toBe(500);
      await follow(`#/r/${ID}`);
      expect(screen.queryByRole('region', { name: 'Findings' })).toBeNull();
      expect(page.scrollTop).toBe(0);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
      page.scrollTop = 0;
    }
  });

  it('a filter pick that moves the tab writes the filter alone', async () => {
    await mount(base);
    pickDim('tests');
    expect(pressedIn('Status')).toBe('Resolved');
    expect(window.location.hash).toBe(`${base}?dim=tests`);
    await reload();
    expect(pressedIn('Status')).toBe('Resolved');
  });

  it("writes the report card's Found with the tab it lands on", async () => {
    await mount(base);
    pickTab('Refuted');
    const card = screen.getByRole('table', { name: 'Dimensions of this run' });
    const docs = within(card).getAllByRole('row').find((r) => r.querySelector('[role="cell"] b')?.textContent === 'docs') as HTMLElement;
    fireEvent.click(within(docs).getByTitle("Show this dimension's findings below"));
    expect(pressedIn('Status')).toBe('New');
    expect(window.location.hash).toBe(`${base}?dim=docs`);
  });
});

describe('RunView not covered', () => {
  it('a collapsed section after the list, each bullet through CodeText', async () => {
    const run = baseRun();
    run.notCovered = ['the `scripts/` folder', '**generated** code'];
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
    const section = screen.getByText('Not covered (2)').closest('details') as HTMLDetailsElement;
    expect(section.open).toBe(false);
    expect(section.querySelectorAll('li')).toHaveLength(2);
    expect(section.querySelector('code')).toHaveTextContent('scripts/');
    expect(section.querySelector('code')).toHaveClass('k');
    expect(section.querySelector('strong')).toHaveTextContent('generated');
    const findings = screen.getByRole('region', { name: 'Findings' });
    expect(findings.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
    const X3 = '20261130T140000-c0ffee5';
    const X4 = '20261130T150000-c0ffee6';
    const overall = { grade: 'B', score: 77, heldBy: null, regraded: null };
    const runs = runsList(
      [A, '2026-11-27'],
      [C1, '2026-11-30', { measured: { dims: DIMS, all: true }, overall }],
      [C2, '2026-11-30', { measured: { dims: ['docs'], all: false } }],
      [X1, '2026-11-30', { measured: { dims: ['docs', 'tests'], all: false } }],
      [X2, '2026-11-30', { measured: { dims: ['tests', 'docs', 'security'], all: false } }],
      // Everything that applies to a repo where one dimension, or all but one, does not.
      [X3, '2026-11-30', { measured: { dims: DIMS.filter((d) => d !== 'fe-be'), all: true } }],
      [X4, '2026-11-30', { measured: { dims: ['docs'], all: true } }]
    );
    await loadAt(C1, runs);
    open();
    expect(rows().map((r) => r.querySelector('.rv-pk-wh')?.textContent)).toEqual([
      'all 1 dim', 'all 7 dims', '3 of 8 dims', 'docs · tests', 'docs', 'all 8 dims'
    ]);
    const c1 = rows()[5];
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
    const runs = runsList([A, '2026-11-27'], [I, '2026-11-30', { imported: true }], [C1, '2026-11-30'], [C2, '2026-11-30']);
    await loadAt(C1, runs, { prior: { runId: I, runDay: '2026-11-30', imported: true } });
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
});

describe('RunView row refresh', () => {
  it('at an explicit run id, refetches the run list when a re-audit adds a run, and the picker offers it', async () => {
    const run = baseRun();
    const f = mockApi({ detail: detailOf(run), runs: runsList(['a', '2026-11-27'], [run.runId, '2026-11-29']) });
    const view = (row: RowSummary) => <RunView firmReadPct={80} rows={[row]} meta={meta} rowId={ID} runId={run.runId} today={TODAY} />;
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
    const view = (row: RowSummary) => <RunView firmReadPct={80} rows={[row]} meta={meta} rowId={ID} runId={run.runId} today={TODAY} />;
    const { rerender } = render(view(okRow(run.runId)));
    await loaded();
    rerender(view({ ...okRow(run.runId), name: 'renamed' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(f).toHaveBeenCalledTimes(2);
  });
});

describe('RunView while the run records cannot be read', () => {
  const message = "This repo's run records could not be read (audits/: could not read the folder — EMFILE).";
  const unreadable = { runStatus: 500, runMessage: message, runCode: 'records-unreadable' };
  const view = (runCount: number) => <RunView firmReadPct={80} rows={[{ ...okRow('r1'), runCount }]} meta={meta} rowId={ID} runId="r1" today={TODAY} />;

  it('keeps the loaded run, with the error and a Retry that clears it', async () => {
    mockApi({ detail: detailOf(runAt('r1')) });
    const { rerender } = render(view(3));
    await loaded();
    mockApi(unreadable);
    rerender(view(4));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(summary()).toBeInTheDocument();
    mockApi({ detail: detailOf(runAt('r1')) });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(summary()).toBeInTheDocument();
  });

  it('a first load shows the error with Retry, and no way out to another run', async () => {
    mockApi(unreadable);
    render(view(3));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Latest run' })).not.toBeInTheDocument();
  });
});

describe('RunView states', () => {
  it('says No such run. with a link to the latest', async () => {
    mockApi({ runStatus: 404, runMessage: 'No such run.', runCode: 'no-such-run' });
    renderRun(okRow('r1'), { runId: 'bogus' });
    expect(await screen.findByText('No such run.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Latest run' })).toHaveAttribute('href', '#/r/cad/run');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('a run that came back after a 404 is drawn when the tab becomes visible, since that error has no Retry', async () => {
    mockApi({ runStatus: 404, runMessage: 'No such run.', runCode: 'no-such-run' });
    renderRun(okRow('r1'), { runId: 'r1' });
    expect(await screen.findByText('No such run.')).toBeInTheDocument();
    mockApi({ detail: detailOf(runAt('r1')) });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    fireEvent(document, new Event('visibilitychange'));
    expect(await loaded()).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a pinned run removed while its page is open says so once the rows refresh', async () => {
    mockApi({ detail: detailOf(runAt('r1')) });
    const { rerender } = renderRun(okRow('r2'), { runId: 'r1' });
    await loaded();
    mockApi({ runStatus: 404, runMessage: 'No such run.', runCode: 'no-such-run' });
    const row = okRow('r2');
    rerender(<RunView firmReadPct={80} rows={[{ ...row, runCount: row.runCount - 1 }]} meta={meta} rowId={ID} runId="r1" today={TODAY} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('No such run.');
    expect(screen.getByRole('link', { name: 'Latest run' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Run summary' })).not.toBeInTheDocument();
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

  it('says the API did not answer when the run fetch times out', async () => {
    jest.useFakeTimers();
    try {
      mockApi({ stall: true });
      renderRun(okRow('r1'), { runId: 'r1' });
      await act(() => jest.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS));
      expect(screen.getByRole('alert')).toHaveTextContent('The board API did not answer in 15 s.');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('Retry draws the page after a failed run fetch', async () => {
    mockApi({ down: true });
    renderRun(okRow('r1'), { runId: 'r1' });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    mockApi({ detail: detailOf(runAt('r1')) });
    fireEvent.click(retry);
    expect(await loaded()).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says No such repo. for an unknown row id', async () => {
    mockApi({});
    render(<RunView firmReadPct={80} rows={[]} meta={meta} rowId="zzz" today={TODAY} />);
    expect(await screen.findByText('No such repo.')).toBeInTheDocument();
  });
});

describe('the reads tile', () => {
  const EVIDENCE = '7c1e9b2a-41f0-4d55-9a1e-0d3c6f2b8e44';
  const READ_SHARE = 'This is not State’s read share, which is ledger credit. Opens this run’s reads.';

  /** The Run page of a run, with the frame's answer on its coverage summary; `reply` overrides it. */
  function openTile(id: string, reply?: () => Promise<unknown>, over: Partial<RunDetail> = {}) {
    const frame = loadFrame(id);
    const run = runAt('r1', { ...(frame.frame === 'run-reads-none' ? {} : { evidenceId: EVIDENCE }) });
    const fetchMock = mockApi({ detail: detailOf(run, over) });
    const serveRuns = fetchMock.getMockImplementation()!;
    const answer = () => reply?.() ?? (frame.request === 'unanswered' ? new Promise(() => undefined) : json(frame.responses.summary));
    fetchMock.mockImplementation((url: string) =>
      url.includes('/coverage/') ? (answer() as ReturnType<typeof json>) : serveRuns(url)
    );
    renderRun(okRow('r1'));
    return { coverage: () => fetchMock.mock.calls.map((c) => c[0]).filter((u) => u.includes('/coverage/')) };
  }
  const tile = async () => within(await loaded()).getByRole('link', { name: /reads ›$/ });
  const tipOf = (el: HTMLElement) => {
    const id = el.getAttribute('aria-describedby');
    return id ? document.getElementById(id)!.textContent : undefined;
  };

  it('is not drawn and asks nothing for a run without evidence', async () => {
    const api = openTile('run-reads-none');
    expect(within(await loaded()).queryByText(/^reads/)).not.toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
  });

  it('is not drawn and asks nothing for a run of another scope, whatever evidence it kept', async () => {
    const api = openTile('run-reads-complete', undefined, { inCoverage: false });
    expect(within(await loaded()).queryByText(/^reads/)).not.toBeInTheDocument();
    expect(api.coverage()).toEqual([]);
  });

  it('reads “–” for a run whose evidence was removed, and says so', async () => {
    const { responses } = loadFrame('run-reads-missing');
    openTile('run-reads-missing', () => json({ ...responses.summary, status: 'removed', removedAt: '2026-12-28T10:00:00.000Z' }));
    await waitFor(async () => expect(tipOf(await tile())).toBe('Evidence removed to save space'));
    expect((await tile()).textContent).toBe('–reads ›');
  });

  it('lets the page draw first and reads “–” until the summary answers', async () => {
    const api = openTile('run-reads-loading');
    expect((await tile()).textContent).toBe('–reads ›');
    expect(tipOf(await tile())).toBeUndefined();
    await waitFor(() => expect(api.coverage()).toEqual([`/api/rows/${ID}/coverage/r1`]));
  });

  it('stays the same link when its answer arrives, so the focus is not lost', async () => {
    let release!: () => void;
    const { summary } = loadFrame('run-reads-complete').responses;
    openTile('run-reads-complete', () => new Promise((resolve) => (release = () => resolve(json(summary)))));
    const link = await tile();
    await waitFor(() => expect(release).toBeDefined());
    link.focus();
    await act(async () => release());
    await waitFor(async () => expect((await tile()).textContent).toBe('61% of linesreads ›'));
    expect(await tile()).toBe(link);
    expect(document.activeElement).toBe(link);
    expect(tipOf(link)).toContain(READ_SHARE);
  });

  it('shows the share of lines, the repeat share in its tooltip, and links to Reads on this run', async () => {
    openTile('run-reads-complete');
    await waitFor(async () => expect((await tile()).textContent).toBe('61% of linesreads ›'));
    expect(await tile()).toHaveAttribute('href', `#/r/${ID}/run/r1/reads`);
    const seen = 'Observed lines: of every line in scope, 61% reached an auditor at least once.';
    expect(tipOf(await tile())).toBe(`${seen} 19% of all reads were repeats. ${READ_SHARE}`);
  });

  it('shows a lower bound and no repeat share with incomplete evidence', async () => {
    openTile('run-reads-incomplete');
    await waitFor(async () => expect((await tile()).textContent).toBe('≥ 53% of linesreads ›'));
    const seen = 'Observed lines: of every line in scope, at least 53% reached an auditor; 2 shards left no transcript.';
    expect(tipOf(await tile())).toBe(`${seen} ${READ_SHARE}`);
  });

  const withTotals = (id: string, over: object) => () => {
    const summary = loadFrame(id).responses.summary!;
    return json({ ...summary, totals: { ...summary.totals!, ...over } });
  };

  it('words a lower bound too small to round to 1% as more than none', async () => {
    openTile('run-reads-incomplete', withTotals('run-reads-incomplete', { coverage: 0.001 }));
    await waitFor(async () => expect((await tile()).textContent).toBe('> 0% of linesreads ›'));
    expect(tipOf(await tile())).toContain('every line in scope, more than 0% reached an auditor;');
  });

  it('says there were no lines to read where the run has none', async () => {
    openTile('run-reads-complete', withTotals('run-reads-complete', { coverage: null, repeatShare: null, lines: 0 }));
    await waitFor(async () => expect((await tile()).textContent).toBe('– no lines to readreads ›'));
    expect(tipOf(await tile())).toBe(`Observed lines: this run had no lines to read. ${READ_SHARE}`);
  });

  it.each([
    ['run-reads-missing', 'No local read history on this machine'],
    ['run-reads-pending', 'Evidence waiting to be ingested'],
    ['run-reads-rejected', 'Evidence rejected']
  ])('%s reads “–” and says why', async (id, why) => {
    openTile(id);
    await waitFor(async () => expect(tipOf(await tile())).toBe(why));
    expect((await tile()).textContent).toBe('–reads ›');
  });

  it('goes from pending to the share by itself, on the same link', async () => {
    const pending = loadFrame('run-reads-pending').responses.summary;
    const complete = loadFrame('run-reads-complete').responses.summary;
    jest.useFakeTimers();
    try {
      let asked = 0;
      openTile('run-reads-pending', () => json(asked++ === 0 ? pending : complete));
      await act(() => jest.advanceTimersByTimeAsync(50));
      const link = screen.getByRole('link', { name: /reads ›$/ });
      expect(link.textContent).toBe('–reads ›');
      expect(tipOf(link)).toBe('Evidence waiting to be ingested');
      await act(() => jest.advanceTimersByTimeAsync(COVERAGE_REASK_MS));
      expect(link.textContent).toBe('61% of linesreads ›');
      expect(screen.getByRole('link', { name: /reads ›$/ })).toBe(link);
    } finally {
      jest.useRealTimers();
    }
  });

  // No Run frame draws these two, so they are the missing frame's answer under another status.
  it.each([
    ['unsupported-schema', 'The evidence database has an unsupported schema'],
    ['range-too-large', 'Too much evidence to read at once']
  ] as const)('the status %s reads “–” and says why', async (status, why) => {
    openTile('run-reads-missing', () => json({ ...loadFrame('run-reads-missing').responses.summary!, status }));
    await waitFor(async () => expect(tipOf(await tile())).toBe(why));
    expect((await tile()).textContent).toBe('–reads ›');
  });

  it('reads “–” with the server’s message when the request is refused', async () => {
    openTile('run-reads-complete', () => json({ message: 'The database is busy.', code: 'busy' }, 503));
    await waitFor(async () => expect(tipOf(await tile())).toBe('The database is busy.'));
    expect((await tile()).textContent).toBe('–reads ›');
  });
});

describe('RunView new versus older code', () => {
  const list = () => screen.getByRole('region', { name: 'Findings' });
  const line = () => list().querySelector('.rv-split');
  const press = (group: 'Dimension' | 'Status', label: string) => {
    const b = [...within(list()).getByRole('group', { name: group }).querySelectorAll('button')].find((x) => x.firstChild?.textContent === label);
    fireEvent.click(b as HTMLElement);
  };
  const show = async (run: Run) => {
    mockApi({ detail: detailOf(run) });
    renderRun(okRow(run.runId));
    await loaded();
  };
  let n = 0;
  const f = (dimensions: string[], extra: Partial<Finding> = {}): Finding => ({ id: `F-s-${++n}`, status: 'new', severity: 'Minor', dimensions, claim: `claim ${n}`, ...extra });
  const times = (count: number, dims: string[], extra: Partial<Finding> = {}) => Array.from({ length: count }, () => f(dims, extra));
  const withFindings = (findings: Finding[]): Run => ({ ...baseRun(), findings, unparsed: [] });
  const mixed = () =>
    withFindings([
      f(['db', 'bugs'], { origin: 'introduced' }),
      f(['db'], { origin: 'introduced' }),
      ...times(3, ['bugs'], { origin: 'older' }),
      ...times(4, ['tests'], { key: 'tests-sync:x' }),
      ...times(5, ['bugs']),
      f(['docs'], { status: 'still-open', origin: undefined })
    ]);

  it('counts the parts of New under the dimension filter, naming introduced even when it is zero', async () => {
    await show(mixed());
    expect(line()?.textContent).toBe('2 introduced since the last audit · 3 in older code · 4 filed by a script · 5 not dated');
    press('Dimension', 'db');
    expect(line()?.textContent).toBe('2 introduced since the last audit');
    press('Dimension', 'bugs');
    expect(line()?.textContent).toBe('1 introduced since the last audit · 3 in older code · 5 not dated');
    press('Dimension', 'tests');
    expect(line()?.textContent).toBe('0 introduced since the last audit · 4 filed by a script');
  });

  it('shows on the New tab only, and not on an empty one', async () => {
    await show(mixed());
    press('Status', 'Still open');
    expect(line()).toBeNull();
    press('Status', 'New');
    expect(line()).not.toBeNull();
    press('Dimension', 'docs');
    press('Status', 'New');
    expect(line()).toBeNull();
  });

  it('is absent for a run without any origin', async () => {
    await show(withFindings([...times(2, ['bugs']), ...times(1, ['tests'], { key: 'tests-stamp', standsFor: 3 })]));
    expect(line()).toBeNull();
  });
});

describe('RunView report card weighed Minors', () => {
  it.each([
    [1, 212, '1 Minor finding, weighed as 212'],
    [73, 284, '73 Minor findings, weighed as 284']
  ])('titles %i Minor weighed as %i', (M, minorsWeighed, title) => {
    const run = baseRun();
    Object.assign(run.dimensions['fe-be'], { M, minorsWeighed });
    render(<ReportCard firmReadPct={80} run={run} repoState={null} meta={meta} rowId={ID} today={TODAY} onFound={() => {}} />);
    expect(screen.getByTitle(title)).toHaveClass('found');
  });
});
