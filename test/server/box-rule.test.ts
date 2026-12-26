import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { LaunchRec, LoopRec } from '../../shared/run-box';
import { buildRunView } from '../../server/src/launches/run-view';
import { REPO_ROOT, loadSkill, type Skill } from '../../server/src/skill/skill';

// The board draws a run's boxes and `/improve prune` keeps their winners by one rule, `boxClaim` (skills/audit/launch-record.mjs). These cases run the real
// prune over a real AM_HOME and draw the board before and after it: a prune may empty a box, never hand it to another run.

type PrunePlan = { remove: { id: string; launchFiles: string[]; loopDir: string | null }[] };
type PlanPrune = (args: { home: string; now: Date; days: number; withWorktrees: boolean }) => PrunePlan;
type Case = { name: string; launches: LaunchRec[]; loops: LoopRec[]; removed: string[] };

const NOW = new Date('2026-12-11T00:00:00Z');
const at = (day: string) => `2026-${day}T00:00:00Z`;

let skill: Skill;
let planPrune: PlanPrune;
let root: string;
beforeAll(async () => {
  skill = await loadSkill();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ planPrune: PlanPrune }>;
  ({ planPrune } = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/improve/prune.mjs')).href));
  root = mkdtempSync(join(tmpdir(), 'am-box-rule-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An ended record on `day` (MM-DD of 2026), an Improve on `dim` unless `extra` says otherwise. */
const ended = (launchId: string, day: string, dim: string | undefined, extra: Partial<LaunchRec> = {}): LaunchRec => ({
  launchId, kind: 'improve', surface: 'dashboard', status: 'refused', startedAt: at(day), updatedAt: at(day), ...(dim ? { dim } : {}), ...extra
});
const measured = (id: string, day: string, dims: string[] | null, extra: Partial<LaunchRec> = {}) => ended(id, day, undefined, { kind: 'measure', dims, ...extra });
/** The unfinished run every case holds on to: an Improve loop on docs that no record names. */
const HELD: LoopRec = { loopId: 'LA', dimension: 'docs', startedAt: at('09-01') };
const audit = (extra: Partial<LaunchRec> = {}) => ended('T', '09-20', undefined, { kind: 'audit', status: 'started', outcome: 'done', ...extra });
const S = measured('S', '09-05', ['security', 'tests']);

const CASES: Case[] = [
  {
    name: 'P1: a whole-repo Measure whose loop measured one dimension wins the repo box',
    launches: [measured('A', '09-01', ['tests', 'db'], { status: 'started', loopId: 'LA' }), measured('B', '09-10', null, { status: 'started', loopId: 'LB' }), ended('C', '09-20', 'bugs')],
    loops: [
      { loopId: 'LA', kind: 'measure', dims: ['tests', 'db'], startedAt: at('09-01') },
      { loopId: 'LB', kind: 'measure', dims: ['docs'], outcome: 'reached', startedAt: at('09-10'), endedAt: at('09-10') }
    ],
    removed: []
  },
  { name: 'P2: a newer Measure of unknown dimensions', launches: [ended('B', '09-10', 'docs'), measured('M', '09-20', null)], loops: [HELD], removed: [] },
  {
    name: 'P3: the same with an older run on docs behind the newest',
    launches: [ended('X', '09-05', 'docs'), ended('B', '09-10', 'docs'), measured('M', '09-20', null)], loops: [HELD], removed: ['X']
  },
  {
    name: 'a summary Measure between a held one and a newer Improve',
    launches: [measured('S0', '09-01', ['docs', 'tests'], { status: 'started', loopId: 'LS0' }), measured('S1', '09-05', ['security', 'runtime']), ended('X', '09-20', 'db')],
    loops: [{ loopId: 'LS0', kind: 'measure', startedAt: at('09-01') }],
    removed: []
  },
  { name: 'a newest typed audit over a summary Measure', launches: [S, audit()], loops: [HELD], removed: ['S'] },
  { name: 'a dismissed newest typed audit over a summary Measure', launches: [S, audit({ dismissedAt: at('09-21') })], loops: [HELD], removed: [] },
  {
    name: 'a dismissed summary Measure over an undismissed one',
    launches: [S, measured('S2', '09-10', ['db', 'runtime'], { dismissedAt: at('09-11') }), ended('X', '09-20', 'fe-be')], loops: [HELD], removed: ['S2']
  },
  { name: 'two summary Measures that each win a dimension', launches: [S, measured('S2', '09-10', ['db', 'runtime']), ended('X', '09-20', 'fe-be')], loops: [HELD], removed: ['S'] }
];

describe('box rule parity: /improve prune against the board', () => {
  /** The run each box names, by its launch or loop id. */
  const draw = (launches: LaunchRec[], loops: LoopRec[], applicable: readonly string[]) => {
    const view = buildRunView({
      launches: launches.map((record) => ({ file: `${record.launchId}.json`, record })),
      loops,
      applicable,
      now: NOW,
      liveness: (a) => skill.launch.liveness(a),
      pair: (r, l) => skill.launch.pairLoop(r, l),
      claim: (r, l) => skill.launch.boxClaim(r, l),
      agentsPublicUrl: 'http://localhost:4173'
    });
    const run = (box: { launchId: string; loopId: string | null }) => box.loopId ?? box.launchId;
    return { ...Object.fromEntries(Object.entries(view.dims).map(([d, box]) => [d, run(box)])), ...(view.repo ? { repo: run(view.repo) } : {}) } as Record<string, string>;
  };

  /** What the prune by hand would remove from an AM_HOME holding exactly these files. */
  const prune = (launches: LaunchRec[], loops: LoopRec[]) => {
    const home = mkdtempSync(join(root, 'home-'));
    const repo = mkdtempSync(join(root, 'repo-'));
    mkdirSync(join(home, 'launches'), { recursive: true });
    for (const l of launches) writeFileSync(join(home, 'launches', `${l.launchId}.json`), JSON.stringify({ schema: 1, repo, ...l }));
    for (const l of loops) {
      mkdirSync(join(home, 'improve', l.loopId), { recursive: true });
      writeFileSync(join(home, 'improve', l.loopId, 'loop.json'), JSON.stringify({ schema: 1, repo, ...l }));
    }
    const { remove } = planPrune({ home, now: NOW, days: 30, withWorktrees: false });
    const files = new Set(remove.flatMap((u) => [...u.launchFiles, ...(u.loopDir ? [u.loopDir] : [])]));
    return {
      ids: remove.map((u) => u.id),
      launches: launches.filter((l) => !files.has(join(home, 'launches', `${l.launchId}.json`))),
      loops: loops.filter((l) => !files.has(join(home, 'improve', l.loopId)))
    };
  };

  for (const { name, launches, loops, removed } of CASES) {
    for (const docs of [true, false]) {
      it(`${name}: no box moves to another run (docs ${docs ? 'applicable' : 'not applicable'})`, () => {
        const applicable = skill.DIMENSIONS.filter((d) => docs || d !== 'docs');
        const before = draw(launches, loops, applicable);
        expect(Object.keys(before).length).toBeGreaterThan(0);
        const left = prune(launches, loops);
        expect(left.ids).toEqual(removed);
        for (const [box, run] of Object.entries(draw(left.launches, left.loops, applicable))) expect([box, run]).toEqual([box, before[box]]);
      });
    }
  }
});

describe('boxClaim', () => {
  const claim = (launch: object, loop: object | null = null) => skill.launch.boxClaim(launch, loop as never);

  it('a typed audit claims no dimension and is no summary', () => {
    expect(claim({ kind: 'audit' })).toEqual({ dims: [], summary: false });
  });

  it("a Measure claims its loop's dims, else its launch's; unknown is null; launched for the whole repo or naming several, it is a summary", () => {
    expect(claim({ kind: 'measure', dims: null }, { kind: 'measure', dims: ['docs'] })).toEqual({ dims: ['docs'], summary: true });
    expect(claim({ kind: 'measure' })).toEqual({ dims: null, summary: true });
    expect(claim({}, { kind: 'measure' })).toEqual({ dims: null, summary: true });
    expect(claim({ kind: 'measure', dims: ['docs'] })).toEqual({ dims: ['docs'], summary: false });
    expect(claim({ kind: 'measure', dims: ['docs', 'tests'] })).toEqual({ dims: ['docs', 'tests'], summary: true });
  });

  it('a Measure claims only dimensions the skill knows', () => {
    expect(claim({ kind: 'measure', dims: ['docs', 'nope'] })).toEqual({ dims: ['docs'], summary: true });
  });

  it("an Improve claims its loop's dimension, else its launch's", () => {
    expect(claim({ kind: 'improve', dim: 'docs' }, { dimension: 'tests' })).toEqual({ dims: ['tests'], summary: false });
    expect(claim({ kind: 'improve', dim: 'docs' })).toEqual({ dims: ['docs'], summary: false });
    expect(claim({})).toEqual({ dims: [], summary: false });
  });
});
