import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import { evidenceSubsystem } from '../../server/src/coverage/evidence-db';
import { ingestOne } from '../../server/src/coverage/ingest';
import {
  type CoverageContext, packageStates, readFacts, readWindow, type ReportRef, resolveLoops, STATEMENT_TIMEOUT_MS
} from '../../server/src/coverage/reader';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { bringUp } from '../../server/src/db/subsystem';
import { loadSkill, type Skill } from '../../server/src/skill/skill';
import { CURRENT_WINDOW } from '../../shared/coverage';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, loadStage, removeEvidence, type StageModule, uuid } from '../coverage-seed';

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
  runId: `run-${n}`, file: `2026-12-${String(n).padStart(2, '0')}-audit.json`, evidenceId: uuid(n), commit: COMMIT, deep: true, ...over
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

  it.each(['unavailable', 'stale', null])('offers the verification command for an ingested run whose preview is %s', async (preview_status) => {
    await ingest(stageRun(1, batch(uuid(1), 'run-1', { preview_status })));
    expect((await read(context('run-1', [report(1)])))!.verificationCommand).toBe(`node "$AUDIT/verify-preview.mjs" . --evidence ${uuid(1)}`);
  });

  it('reads every table from one repeatable-read, read-only snapshot', async () => {
    const texts: string[] = [];
    const logged: Sql = { query: sql.query, tx: (fn) => sql.tx((t) => fn({ tx: t.tx, query: (text, params) => (texts.push(text), t.query(text, params)) })) };
    await readFacts(logged, context('run-1', [report(1)]), {}, packageStates(home, skill.evidence), []);
    expect(texts[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  });

  it('runs its statements under the coverage timeout, and leaves the connection its own', async () => {
    const setting = "SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'";
    const timeout = async (t: Pick<Sql, 'query'>) => (await t.query<{ ms: number }>(setting)).rows[0].ms;
    const before = await timeout(sql);
    expect(before).not.toBe(STATEMENT_TIMEOUT_MS);
    const during: number[] = [];
    await readFacts(sql, context('run-1', [report(1)]), {}, packageStates(home, skill.evidence), [], async (t) => {
      during.push(await timeout(t));
      return new Map();
    });
    expect(during).toEqual([STATEMENT_TIMEOUT_MS]);
    expect(await timeout(sql)).toBe(before);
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

  it('last N counts distinct audits: reports sharing one evidence id take one slot, that of the report it was stored for', async () => {
    const reports = Array.from({ length: 11 }, (_, i) => report(i + 1));
    // Run 10 lists the evidence of run 9 again, so the eleven reports are ten audits.
    reports[9] = report(10, { evidenceId: uuid(9) });
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]) await ingest(stageRun(n));
    const facts = (await read(context('run-11', reports), { last: CURRENT_WINDOW }))!;
    expect(facts.runs.map((r) => `${r.runId}:${r.state}`)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 11].map((n) => `run-${n}:ingested`));
    const oldest = facts.runs[0];
    expect(oldest.state === 'ingested' && oldest.evidence.files.map((f) => f.path)).toEqual(['src/a.js', 'src/b.js']);
  });

  it('the slot of a shared evidence id stands for the report it was stored for, whichever is listed first', async () => {
    const reports = [report(1), report(2, { evidenceId: uuid(3) }), report(3), report(4)];
    await ingest(stageRun(3));
    expect(await states(context('run-4', reports), { last: 2 })).toEqual(['run-3:ingested', 'run-4:missing']);
  });

  it('the anchor is last and its own report, also when its evidence was stored for an older one', async () => {
    const reports = [report(1), report(2), report(3, { evidenceId: uuid(1) })];
    await ingest(stageRun(1));
    await ingest(stageRun(2));
    expect(await states(context('run-3', reports), { last: 10 })).toEqual(['run-2:ingested', 'run-3:missing']);
    expect(await states(context('run-3', reports))).toEqual(['run-3:missing']);
  });

  it('counts audits in what it refuses, so that last=<fit> selects exactly those', async () => {
    const reports = [report(1), report(2), report(3, { evidenceId: uuid(2) }), report(4)];
    for (const n of [1, 2, 4]) await ingest(stageRun(n));
    const bounded = (last: number, rows: number) =>
      readFacts(sql, context('run-4', reports), { last }, packageStates(home, skill.evidence), [], undefined, { rows, size: async () => 10 });
    expect((await bounded(10, 20))!.refused!.tooLarge).toEqual({ rows: 30, limit: 20, runs: 3, fit: 2 });
    const fits = (await bounded(2, 20))!;
    expect(fits.refused).toBeNull();
    expect(fits.runs.map((r) => r.runId)).toEqual(['run-2', 'run-4']);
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
    resolveLoops(reports, local(rounds), links, skill.parseReportName).get(LOOP)!.map((r) => [r.n, r.report?.runId ?? null, r.file]);

  it('matches a round by evidence id first, so a renamed report resolves, and a legacy one by file name', () => {
    expect(resolved([{ n: 1, run: 'gone.json', evidenceId: uuid(1) }, { n: 2, run: reports[2].file }])).toEqual([
      [1, 'run-1', null], [2, 'run-3', null]
    ]);
  });

  it('skips a loop.json entry that is no round', () => {
    expect(resolved([null as unknown as object, { n: 1, run: reports[0].file }])).toEqual([[1, 'run-1', null]]);
  });

  it('reports an unmatched or conflicting association as a gap', () => {
    expect(resolved([{ n: 1, run: '2026-12-09-audit.json' }])).toEqual([[1, null, '2026-12-09-audit.json']]);
    // The file the round names carries another evidence id.
    expect(resolved([{ n: 1, run: reports[1].file, evidenceId: uuid(9) }])).toEqual([[1, null, reports[1].file]]);
    // The file the round names carries another evidence id than the stored link.
    expect(resolved([{ n: 1, run: reports[0].file }], [{ loop_id: LOOP, n: 1, e: uuid(2) }])).toEqual([[1, null, reports[0].file]]);
    // loop.json and the stored link name two evidence ids, each of a visible report: with no file, and with the file of the first.
    expect(resolved([{ n: 1, evidenceId: uuid(1) }], [{ loop_id: LOOP, n: 1, e: uuid(2) }])).toEqual([[1, null, null]]);
    expect(resolved([{ n: 1, run: reports[0].file, evidenceId: uuid(1) }], [{ loop_id: LOOP, n: 1, e: uuid(2) }])).toEqual([[1, null, reports[0].file]]);
    expect(resolved([], [{ loop_id: LOOP, n: 2, e: uuid(9) }])).toEqual([[2, null, null]]);
  });

  it('names a gap by its round, and by a file only when that is a report name', async () => {
    const rounds = [
      { n: 1 }, { n: 2, run: '/Users/x/repo/audits/2026-12-01-audit.json' }, { n: 3, run: '../2026-12-01-audit.json' },
      { n: 4, run: '2026-12-09-audit.json' }, { n: 5, run: reports[0].file }
    ];
    const facts = (await read(context('run-1', reports), { loop: LOOP }, local(rounds)))!;
    const gap = (round: number, file: string | null) => ({ runId: null, round, file, state: 'missing' });
    expect(facts.runs.map((r) => (r.state === 'ingested' ? r.runId : r))).toEqual([
      gap(1, null), gap(2, null), gap(3, null), gap(4, '2026-12-09-audit.json'), { runId: 'run-1', round: 5, file: null, state: 'missing' }
    ]);
  });
});

describe('removed evidence', () => {
  const AT = '2026-12-28T10:00:00.000Z';

  it('a removed run says so and when, with no evidence and no command to verify it', async () => {
    await ingest(stageRun(1));
    await removeEvidence(sql, uuid(1), AT);
    const facts = (await read(context('run-1', [report(1)])))!;
    expect(facts.runs).toEqual([{ runId: 'run-1', round: null, file: null, state: 'removed', removedAt: AT }]);
    expect(facts).toMatchObject({ verificationCommand: null, held: null, refused: null });
  });

  it('removed wins over whatever the queue still holds for the run', async () => {
    await ingest(stageRun(1));
    await removeEvidence(sql, uuid(1), AT);
    mkdirSync(join(home, 'coverage', 'rejected', `run-${uuid(1)}`), { recursive: true });
    writeFileSync(join(home, 'coverage', 'rejected', `run-${uuid(1)}`, 'reason.json'), '{"code":"conflict"}');
    expect(await states(context('run-1', [report(1)]))).toEqual(['run-1:removed']);
    stageRun(1);
    expect(await states(context('run-1', [report(1)]))).toEqual(['run-1:removed']);
  });

  it('a removed run in a range keeps its slot beside the others, and its round in a loop', async () => {
    const reports = [report(1), report(2), report(3)];
    for (const n of [1, 2, 3]) await ingest(stageRun(n));
    for (const n of [1, 2]) await ingest(stageRound(n, uuid(n)));
    await removeEvidence(sql, uuid(1), AT);
    expect(await states(context('run-3', reports), { last: 3 })).toEqual(['run-1:removed', 'run-2:ingested', 'run-3:ingested']);
    expect((await read(context('run-2', reports), { loop: LOOP }))!.runs[0]).toEqual({ runId: 'run-1', round: 1, file: null, state: 'removed', removedAt: AT });
    const window = await readWindow(sql, { home, repo: REPO, scope: '.', reports }, packageStates(home, skill.evidence));
    expect(window.runs[0]).toEqual({ runId: 'run-1', state: 'removed', removedAt: AT });
    expect(window.runs.slice(1).map((r) => r.state)).toEqual(['ingested', 'ingested']);
  });

  it('a removed run costs nothing against the row limit', async () => {
    const reports = [report(1), report(2)];
    for (const n of [1, 2]) await ingest(stageRun(n));
    await removeEvidence(sql, uuid(1), AT);
    const cap = { rows: 10, size: async () => 10 };
    const states_ = packageStates(home, skill.evidence);
    expect((await readFacts(sql, context('run-2', reports), { last: 2 }, states_, [], undefined, cap))!.refused).toBeNull();
    expect((await readWindow(sql, { home, repo: REPO, scope: '.', reports }, states_, undefined, cap)).leftOut).toBe(0);
  });

  it('the slot of a shared evidence id still stands for the report the removed run was stored for', async () => {
    const reports = [report(1, { evidenceId: uuid(2) }), report(2), report(3)];
    await ingest(stageRun(2));
    await removeEvidence(sql, uuid(2), AT);
    expect(await states(context('run-3', reports), { last: 2 })).toEqual(['run-2:removed', 'run-3:missing']);
  });
});

describe('package states', () => {
  const reports = [report(1)];
  const rejected = (name: string, code: string, rejectedAt = '2099-01-01T00:00:00.000Z') => {
    mkdirSync(join(home, 'coverage', 'rejected', name), { recursive: true });
    writeFileSync(join(home, 'coverage', 'rejected', name, 'reason.json'), JSON.stringify({ code, rejectedAt }));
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

  const failedRun = () => stageRun(1, batch(uuid(1), 'run-1', { ledger_status: 'failed', attempt_digest: 'a'.repeat(64) }));

  it('drops a rejected upgrade once another attempt wrote the ledger', async () => {
    await ingest(failedRun());
    rejected(`upgrade-${uuid(1)}-1`, 'attempt-mismatch');
    const facts = { e: uuid(1), attempt: 2, attempt_digest: 'a'.repeat(64), ledger_status: 'written', ledger_digest: 'b'.repeat(64) };
    expect(await ingestOne(sql, home, stagePackage('upgrade', `upgrade-${uuid(1)}-2`, facts))).toBe('upgraded');
    expect(await only()).toMatchObject({ update: null });
  });

  it('shows the newest of two rejections, by when it was rejected and not by name', async () => {
    await ingest(failedRun());
    rejected(`upgrade-${uuid(1)}-2`, 'bad-facts', '2099-01-01T00:00:00.000Z');
    rejected(`upgrade-${uuid(1)}-10`, 'attempt-mismatch', '2099-01-02T00:00:00.000Z');
    expect(await only()).toMatchObject({ update: { state: 'rejected', code: 'attempt-mismatch' } });
  });

  it('drops a rejection older than the stored run', async () => {
    await ingest(failedRun());
    rejected(`run-${uuid(1)}`, 'conflict', '2000-01-01T00:00:00.000Z');
    expect(await only()).toMatchObject({ update: null });
  });

  it.each<[string, string | null, string]>([
    ['a reason with no time', JSON.stringify({ code: 'conflict' }), 'conflict'],
    ['no reason file', null, 'unknown'],
    ['a reason file too large to read', JSON.stringify({ code: 'conflict', rejectedAt: '2000-01-01T00:00:00.000Z', pad: 'x'.repeat(64 * 1024) }), 'unknown']
  ])('keeps a rejection of a stored run that cannot be dated: %s', async (_name, reason, code) => {
    await ingest(failedRun());
    const dir = join(home, 'coverage', 'rejected', `upgrade-${uuid(1)}-1`);
    mkdirSync(dir, { recursive: true });
    if (reason !== null) writeFileSync(join(dir, 'reason.json'), reason);
    expect(await only()).toMatchObject({ state: 'ingested', update: { state: 'rejected', code } });
  });

  it('never repeats a reason that is not a code', async () => {
    rejected(`run-${uuid(1)}`, '/Users/someone/secret');
    expect(await only()).toMatchObject({ state: 'rejected', code: 'unknown' });
  });
});
