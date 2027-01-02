import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LaunchRec, LoopRec } from '../../shared/run-box';
import { buildRunView, collectRuns, launchForLoop } from '../../server/src/launches/run-view';
import { loadSkill, type Skill } from '../../server/src/skill/skill';

const T = new Date('2026-12-04T12:00:00Z');
const ago = (min: number) => new Date(T.getTime() - min * 60_000).toISOString();
const REPO = '/r';
const DIMS = ['tests', 'docs'];

let skill: Skill;
beforeAll(async () => {
  skill = await loadSkill();
});

const rec = (extra: Partial<LaunchRec> = {}): LaunchRec => ({ launchId: 'L1', kind: 'improve', surface: 'dashboard', status: 'starting', dim: 'tests', startedAt: ago(20), updatedAt: ago(20), ...extra });
const loop = (extra: Partial<LoopRec> = {}): LoopRec => ({ loopId: 'lp', kind: 'improve', dimension: 'tests', maxRounds: 3, rounds: [], startedAt: ago(19), beat: ago(1), launch: 'L1', ...extra });

const view = (launches: LaunchRec[], loops: LoopRec[]) =>
  buildRunView({
    launches: launches.map((record) => ({ file: `/h/launches/${record.launchId}.json`, record })),
    loops,
    applicable: DIMS,
    now: T,
    liveness: (a) => skill.launch.liveness(a),
    pair: (r, l) => skill.launch.pairLoop(r, l),
    claim: (r, l) => skill.launch.boxClaim(r, l),
    agentsPublicUrl: 'http://localhost:4173'
  });

/** Whether the run view's runs hold a live one: what the gate's `busy` must agree with. */
const anyLive = (launches: LaunchRec[], loops: LoopRec[]) =>
  collectRuns({
    launches: launches.map((record) => ({ file: `/h/launches/${record.launchId}.json`, record })),
    loops,
    now: T,
    liveness: (a) => skill.launch.liveness(a),
    pair: (r, l) => skill.launch.pairLoop(r, l)
  }).some((e) => e.liveness.state === 'live');

describe('launchForLoop', () => {
  it("carries a Measure loop's dims, and has no dims key for a loop without them", () => {
    expect(launchForLoop(loop({ kind: 'measure', dimension: undefined, dims: ['docs', 'tests'] }))).toMatchObject({ kind: 'measure', dims: ['docs', 'tests'] });
    expect(launchForLoop(loop())).not.toHaveProperty('dims');
  });
});

describe('collectRuns', () => {
  it('pairs a loop by its launch when the record has no loopId, and claims it', () => {
    const runs = collectRuns({
      launches: [{ file: '/h/launches/L1.json', record: rec() }],
      loops: [loop()],
      now: T,
      liveness: (a) => skill.launch.liveness(a),
      pair: (r, l) => skill.launch.pairLoop(r, l)
    });
    expect(runs).toHaveLength(1);
    expect(runs[0].loop?.loopId).toBe('lp');
    expect(runs[0].liveness).toEqual({ state: 'live', noWord: false });
  });

  it('draws a starting record with a loop as the loop, not "Starting…"', () => {
    const v = view([rec()], [loop()]);
    expect(anyLive([rec()], [loop()])).toBe(true);
    expect(v.dims.tests).toMatchObject({ state: 'improving' });
  });
});

describe('buildRunView', () => {
  it('dismissing the newer of two runs on one dimension draws nothing: the older ended run does not come back', () => {
    const older = rec({ launchId: 'L-old', status: 'started', loopId: 'lp-old', startedAt: ago(90), updatedAt: ago(70) });
    const olderLoop = loop({ loopId: 'lp-old', launch: 'L-old', outcome: 'reached', startedAt: ago(90), endedAt: ago(70), beat: ago(70), rounds: [{ n: 1, score: 95 }] });
    const newer = rec({ launchId: 'L-new', status: 'started', loopId: 'lp-new', startedAt: ago(30), updatedAt: ago(10) });
    const newerLoop = loop({ loopId: 'lp-new', launch: 'L-new', outcome: 'stopped', startedAt: ago(30), endedAt: ago(10), beat: ago(10) });

    expect(view([older, newer], [olderLoop, newerLoop]).dims.tests).toMatchObject({ state: 'stopped', launchId: 'L-new' });
    const v = view([older, { ...newer, dismissedAt: ago(5) }], [olderLoop, newerLoop]);
    expect(v.dims).toEqual({});
    expect(v.repo).toBeNull();
  });
});

describe('buildRunView: applicable dimensions and the auto-merge flag', () => {
  const viewWith = (launches: LaunchRec[], loops: LoopRec[], applicable: readonly string[]) =>
    buildRunView({
      launches: launches.map((record) => ({ file: `/h/launches/${record.launchId}.json`, record })),
      loops,
      applicable,
      now: T,
      liveness: (a) => skill.launch.liveness(a),
      pair: (r, l) => skill.launch.pairLoop(r, l),
      claim: (r, l) => skill.launch.boxClaim(r, l),
      agentsPublicUrl: 'http://localhost:4173'
    });

  it('a whole-repo Measure counts and claims only the applicable dimensions: a not-applicable one keeps its older run and stays out of the summary', () => {
    const older = rec({ launchId: 'L-old', status: 'started', loopId: 'lp-old', dim: 'docs', startedAt: ago(90), updatedAt: ago(70) });
    const olderLoop = loop({ loopId: 'lp-old', launch: 'L-old', dimension: 'docs', outcome: 'reached', startedAt: ago(90), endedAt: ago(70), beat: ago(70), rounds: [{ n: 1, score: 95 }] });
    const measure = rec({ launchId: 'L-m', kind: 'measure', dim: undefined, dims: null, loopId: 'lp-m', startedAt: ago(30), updatedAt: ago(10) });
    const measureLoop = loop({ loopId: 'lp-m', launch: 'L-m', kind: 'measure', dimension: undefined, startedAt: ago(30), beat: ago(1) });
    const v = viewWith([older, measure], [olderLoop, measureLoop], ['tests']);
    expect(v.repo).toMatchObject({ head: expect.stringContaining('whole repo'), sub: '1 dimension \u00b7 one PR' });
    expect(v.dims.docs).toMatchObject({ launchId: 'L-old' });
    expect(v.dims.tests).toBeUndefined();
    const full = viewWith([older, measure], [olderLoop, measureLoop], ['tests', 'docs']);
    expect(full.repo).toMatchObject({ sub: '2 dimensions \u00b7 one PR' });
    expect(full.dims).toEqual({});
  });

  it('the newest run\'s allowAutoMerge wins when two runs carry opposite flags; an older flag shows when the newest names none', () => {
    const a = rec({ launchId: 'L-a', dim: 'tests', allowAutoMerge: true, startedAt: ago(90), updatedAt: ago(80) });
    const b = rec({ launchId: 'L-b', dim: 'docs', allowAutoMerge: false, startedAt: ago(30), updatedAt: ago(20) });
    expect(view([a, b], []).allowAutoMerge).toBe(false);
    expect(view([{ ...a, startedAt: ago(10) }, b], []).allowAutoMerge).toBe(true);
    const none = rec({ launchId: 'L-c', dim: 'docs', startedAt: ago(5), updatedAt: ago(5) });
    expect(view([a, none], []).allowAutoMerge).toBe(true);
  });
});

/** The pairing cases: the one-run gate (isRepoBusy, reading files) and the run view's runs (collectRuns) must agree on each. */
const CASES: [string, Record<string, unknown>[], Record<string, unknown>[], boolean][] = [
  ['starting, no loopId, a fresh loop names it', [{ status: 'starting' }], [{}], true],
  ['starting, no loopId, the loop it names is done', [{ status: 'starting' }], [{ outcome: 'done' }], false],
  ['started, no loopId, the loop it names has an outcome', [{ status: 'started', updatedAt: ago(1) }], [{ outcome: 'reached' }], false],
  ['started with loopId, its loop is live', [{ status: 'started', loopId: 'lp' }], [{}], true],
  ['started with loopId, no loop.json, an hour quiet', [{ status: 'started', loopId: 'lp', updatedAt: ago(60), startedAt: ago(60) }], [], false],
  ['a loop typed by hand, live', [], [{ launch: undefined }], true]
];

describe('the gate and the view agree', () => {
  it.each(CASES)('%s', (_name, recs, loops, live) => {
    const home = mkdtempSync(join(tmpdir(), 'run-view-'));
    const records = recs.map((r) => ({ schema: 1, repo: REPO, ...rec(), ...r }));
    const loopFiles = loops.map((l) => ({ schema: 1, repo: REPO, ...loop(), ...l }));
    mkdirSync(join(home, 'launches'), { recursive: true });
    for (const r of records) writeFileSync(join(home, 'launches', `${r.launchId}.json`), JSON.stringify(r));
    for (const l of loopFiles) {
      mkdirSync(join(home, 'improve', l.loopId), { recursive: true });
      writeFileSync(join(home, 'improve', l.loopId, 'loop.json'), JSON.stringify(l));
    }
    const busy = skill.launch.isRepoBusy(home, REPO, T).busy;
    const viewLive = anyLive(
      skill.launch.listLaunches(home, REPO).launches.map((l) => l.record),
      skill.launch.listLoops(home, REPO).map((l) => l.loop)
    );
    expect(busy).toBe(live);
    expect(viewLive).toBe(live);
  });
});
