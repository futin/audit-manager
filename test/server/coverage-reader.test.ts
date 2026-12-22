import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import { evidenceSubsystem } from '../../server/src/coverage/evidence-db';
import { ingestOne } from '../../server/src/coverage/ingest';
import { type CoverageContext, packageStates, readFacts, type ReportRef, resolveLoops } from '../../server/src/coverage/reader';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { bringUp } from '../../server/src/db/subsystem';
import { loadSkill, type Skill } from '../../server/src/skill/skill';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, loadStage, type StageModule, uuid } from '../coverage-seed';

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'am-reader-')));
const REPO = '/repos/demo';
const LOOP = '20261204T090000-bugs-abc1234';

let db: PGlite;
let sql: Sql;
let skill: Skill;
let stage: StageModule;
let home: string;
let homes = 0;

beforeAll(async () => {
  skill = await loadSkill();
  stage = await loadStage();
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await resetDb(db);
  await bringUp(sql, evidenceSubsystem(skill.evidence));
  home = join(ROOT, `home-${++homes}`);
  mkdirSync(home);
});

afterAll(async () => {
  await db.close();
  rmSync(ROOT, { recursive: true, force: true });
});

const report = (n: number, over: Partial<ReportRef> = {}): ReportRef => ({
  runId: `run-${n}`, file: `2026-12-0${n}-audit.json`, evidenceId: uuid(n), commit: COMMIT, deep: true, ...over
});
const context = (runId: string, reports: ReportRef[]): CoverageContext => ({ home, repo: REPO, scope: '.', runId, reports });

function stagePackage(kind: string, name: string, facts: unknown, repo = REPO): string {
  stage.stagePackage(home, { kind, name, projectKey: stage.projectKey(repo, '.'), scope: '.', facts });
  return name;
}
const stageRun = (n: number, facts: Batch = batch(uuid(n), `run-${n}`), repo = REPO) => stagePackage('run', `run-${uuid(n)}`, facts, repo);
const stageRound = (n: number, e: string, loopId = LOOP) =>
  stagePackage('round', `round-${loopId}-${n}`, { loop_id: loopId, n, e, reused: false, final: false, session_id: null });
const ingest = async (name: string) => expect(await ingestOne(sql, home, name)).toBe('inserted');
const read = (ctx: CoverageContext, range: { last?: number; loop?: string } = {}, loops: Parameters<typeof readFacts>[4] = []) =>
  readFacts(sql, ctx, range, packageStates(home, skill.evidence), loops);
const states = async (ctx: CoverageContext, range: { last?: number; loop?: string } = {}, loops: Parameters<typeof readFacts>[4] = []) =>
  (await read(ctx, range, loops))!.runs.map((r) => `${r.runId}:${r.state}`);
const local = (rounds: object[], loopId = LOOP) => [{ id: loopId, loop: { loopId, rounds } }] as Parameters<typeof readFacts>[4];

describe('evidence rows', () => {
  it('reads every table of a matched run in the aggregation shapes, token counts as numbers and times as strings', async () => {
    await ingest(stageRun(1));
    const facts = (await read(context('run-1', [report(1)])))!;
    const run = facts.runs[0];
    if (run.state !== 'ingested') throw new Error(run.state);
    expect(run.evidence.run).toMatchObject({ e: uuid(1), run_id: 'run-1', parent_session: 'parent-1', preview_status: 'available' });
    expect(run.evidence.agents[0]).toMatchObject({ input_tokens: 3_000_000_000, cache_read: 1, cache_creation: 2, output_tokens: 3, accepted: true });
    expect(run.evidence.events[0].timestamp).toBe('2026-12-01T09:31:00.000Z');
    expect(run.evidence.files.map((f) => f.path)).toEqual(['src/a.js', 'src/b.js']);
    for (const table of ['dimensions', 'decisions', 'shards', 'assignments', 'event_files', 'spans'] as const) {
      expect(run.evidence[table].length).toBeGreaterThan(0);
    }
    expect(facts.verificationCommand).toBe(`node "$AUDIT/verify-preview.mjs" . --evidence ${uuid(1)}`);
    expect(structuredClone(facts)).toEqual(facts);
  });

  it('offers no verification command without a usable preview', async () => {
    await ingest(stageRun(1, batch(uuid(1), 'run-1', { preview_status: 'stale' })));
    expect((await read(context('run-1', [report(1)])))!.verificationCommand).toBeNull();
  });

  it('joins evidence only on the same project, scope, run id and commit', async () => {
    await ingest(stageRun(1));
    await ingest(stageRun(2, batch(uuid(2), 'run-2'), '/repos/elsewhere'));
    expect(await states(context('run-1', [report(1)]))).toEqual(['run-1:ingested']);
    expect(await states(context('run-1', [report(1, { commit: 'def456' })]))).toEqual(['run-1:missing']);
    expect(await states(context('other', [report(1, { runId: 'other' })]))).toEqual(['other:missing']);
    expect(await states(context('run-1', [report(1, { evidenceId: null })]))).toEqual(['run-1:missing']);
    // Another machine's or clone's evidence.
    expect(await states(context('run-2', [report(2)]))).toEqual(['run-2:missing']);
    expect(await states({ ...context('run-1', [report(1)]), scope: 'pkg' })).toEqual(['run-1:missing']);
  });
});

describe('ranges', () => {
  it('last N takes deep reports up to and including the anchor, in report order', async () => {
    const reports = [report(1), report(2, { deep: false }), report(3), report(4), report(5)];
    expect(await states(context('run-4', reports), { last: 2 })).toEqual(['run-3:missing', 'run-4:missing']);
    expect(await states(context('run-4', reports), { last: 50 })).toEqual(['run-1:missing', 'run-3:missing', 'run-4:missing']);
    expect(await states(context('run-2', reports), { last: 5 })).toEqual(['run-1:missing', 'run-2:missing']);
  });

  it('a loop is its measured rounds through the anchor, from loop.json and the stored links, a reused report once', async () => {
    const reports = [report(1), report(2), report(3)];
    await ingest(stageRound(3, uuid(3)));
    const loops = local([{ n: 1, run: reports[0].file }, { n: 2, run: reports[0].file }]);
    const ctx = context('run-3', reports);
    expect(await states(ctx, { loop: LOOP }, loops)).toEqual(['run-1:missing', 'run-3:missing']);
    expect((await read(ctx, {}, loops))!.loops).toEqual([{ loopId: LOOP, rounds: 3 }]);
    // Pruned: the links alone.
    expect(await states(ctx, { loop: LOOP })).toEqual(['run-3:missing']);
    // Not one of the loop's reports, and no such loop.
    expect(await read(context('run-2', reports), { loop: LOOP }, loops)).toBeNull();
    expect(await read(ctx, { loop: '20261204T090000-bugs-0000000' }, loops)).toBeNull();
    expect((await read(context('run-2', reports), {}, loops))!.loops).toEqual([]);
  });

  it('two loops over unrelated reports: each anchor offers only its own', async () => {
    const other = '20261205T090000-docs-abc1234';
    const reports = [report(1), report(2)];
    await ingest(stageRound(1, uuid(1)));
    await ingest(stageRound(1, uuid(2), other));
    expect((await read(context('run-1', reports)))!.loops).toEqual([{ loopId: LOOP, rounds: 1 }]);
    expect((await read(context('run-2', reports)))!.loops).toEqual([{ loopId: other, rounds: 1 }]);
  });
});

describe('resolveLoops', () => {
  const reports = [report(1), report(2), report(3, { evidenceId: null })];
  const resolved = (rounds: object[], links: { loop_id: string; n: number; e: string }[] = []) =>
    resolveLoops(reports, local(rounds), links).get(LOOP)!.map((r) => [r.n, r.report?.runId ?? null, r.label]);

  it('matches a round by evidence id first, so a renamed report resolves, and a legacy one by file name', () => {
    expect(resolved([{ n: 1, run: 'gone.json', evidenceId: uuid(1) }, { n: 2, run: reports[2].file }])).toEqual([
      [1, 'run-1', 'run-1'], [2, 'run-3', 'run-3']
    ]);
  });

  it('skips a loop.json entry that is no round', () => {
    expect(resolved([null as unknown as object, { n: 1, run: reports[0].file }])).toEqual([[1, 'run-1', 'run-1']]);
  });

  it('reports an unmatched or conflicting association as a gap', () => {
    expect(resolved([{ n: 1, run: 'gone.json' }])).toEqual([[1, null, 'gone.json']]);
    // The file the round names carries another evidence id.
    expect(resolved([{ n: 1, run: reports[1].file, evidenceId: uuid(9) }])).toEqual([[1, null, reports[1].file]]);
    // loop.json and the stored link disagree.
    expect(resolved([{ n: 1, run: reports[0].file }], [{ loop_id: LOOP, n: 1, e: uuid(2) }])).toEqual([[1, null, reports[0].file]]);
    expect(resolved([], [{ loop_id: LOOP, n: 2, e: uuid(9) }])).toEqual([[2, null, uuid(9)]]);
  });
});

describe('package states', () => {
  const reports = [report(1)];
  const rejected = (name: string, code: string) => {
    mkdirSync(join(home, 'coverage', 'rejected'), { recursive: true });
    mkdirSync(join(home, 'coverage', 'rejected', name));
    writeFileSync(join(home, 'coverage', 'rejected', name, 'reason.json'), JSON.stringify({ code }));
  };
  const only = async () => (await read(context('run-1', reports)))!.runs[0];

  it('a run not stored is pending or rejected by its own package, a re-rejected name included', async () => {
    expect(await only()).toMatchObject({ state: 'missing' });
    rejected(`run-${uuid(1)}-2`, 'conflict');
    expect(await only()).toMatchObject({ state: 'rejected', code: 'conflict' });
    stageRun(1);
    expect(await only()).toMatchObject({ state: 'pending' });
  });

  it('a later package naming a stored run is its update: upgrade, run or round, waiting before rejected', async () => {
    await ingest(stageRun(1));
    expect(await only()).toMatchObject({ state: 'ingested', update: null });
    rejected(`upgrade-${uuid(1)}-1`, 'attempt-mismatch');
    expect(await only()).toMatchObject({ update: { state: 'rejected', code: 'attempt-mismatch' } });
    stageRound(1, uuid(1));
    expect(await only()).toMatchObject({ update: { state: 'pending' } });
  });

  it('never repeats a reason that is not a code', async () => {
    rejected(`run-${uuid(1)}`, '/Users/someone/secret');
    expect(await only()).toMatchObject({ state: 'rejected', code: 'unknown' });
  });
});
