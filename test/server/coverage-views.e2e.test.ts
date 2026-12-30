import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageFile, CoverageFiles, CoverageNext, CoverageSummary } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { IngestService } from '../../server/src/coverage/ingest';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, later, loadStage, previewed, removeEvidence, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';
import { dependencyPlans, realPlans } from '../coverage-plans';

const runId = (n: number) => `2026120${n}T090000-abc1234`;
const deep = (n: number, over: Partial<Run> = {}): Run => runAt(runId(n), { tier: 'deep', scope: '.', commit: COMMIT, evidenceId: uuid(n), ...over });
const ODD = 'src/my dir/ñ#1.js';

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let app: NestExpressApplication | undefined;
let home: string;
let repo: string;
/** Every statement text and its parameters, of the coverage reads. */
let statements: [string, unknown[]][] = [];
let failure: unknown;

const watched = (): Sql => ({
  query: (text, params) => sql.query(text, params),
  tx: (fn) =>
    sql.tx((t) =>
      fn({
        tx: t.tx,
        query: (text, params) => {
          statements.push([text, params ?? []]);
          if (failure && text.startsWith('SET TRANSACTION')) return Promise.reject(failure);
          return t.query(text, params);
        }
      })
    )
});

beforeAll(async () => {
  stage = await loadStage();
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await resetDb(db);
  home = makeHome();
  statements = [];
  failure = undefined;
  repo = makeRepo(home, 'repo', [1, 2, 3].map((n) => ({ file: `2026-12-0${n}-audit.json`, run: deep(n) })));
  writeRegistry(home, [{ path: repo, scope: '.', name: 'repo', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(home, { recursive: true, force: true });
});

afterAll(async () => {
  await db.close();
});

const stageRun = (n: number, facts: Batch = batch(uuid(n), runId(n))) =>
  stage.stagePackage(home, { kind: 'run', name: `run-${uuid(n)}`, projectKey: stage.projectKey(repo, '.'), scope: '.', facts });

async function boot(): Promise<void> {
  app = await bootApp({ AM_HOME: home, db: watched() });
  await app.get(IngestService).tick();
  await app.get(IngestService).tick();
}

const url = (n: number, suffix: string) => `/api/rows/${rowId(repo)}/coverage/${runId(n)}${suffix}`;
const get = (path: string) => request(app!.getHttpServer()).get(path);

/** A 200 whose body leaks no absolute path, SQL or table name. */
async function answer<T>(n: number, suffix: string): Promise<T> {
  const res = await get(url(n, suffix));
  expect([suffix, res.status, res.body.message]).toEqual([suffix, 200, undefined]);
  const text = JSON.stringify(res.body);
  expect(text).not.toContain(home);
  expect(text).not.toMatch(/SELECT|evidence\./);
  return res.body as T;
}
const files = (n: number, query = '') => answer<CoverageFiles>(n, `/files${query}`);
const file = (n: number, key: string, query = '') => answer<CoverageFile>(n, `/file?file=${encodeURIComponent(key)}${query}`);
const next = (n: number, query = '') => answer<CoverageNext>(n, `/next${query}`);
const key = (n: number, id: number) => `${uuid(n)}:${id}`;

const oddFacts = () => {
  const facts = batch(uuid(1), runId(1));
  facts.files[0].path = ODD;
  return facts;
};

describe('GET …/files', () => {
  it('lists the files with numbers that agree with the summary', async () => {
    stageRun(1);
    stageRun(2);
    await boot();
    const [list, summary] = [await files(2, '?last=2'), await answer<CoverageSummary>(2, '?last=2')];
    expect(list.total).toBe(summary.totals!.filesInScope);
    const sum = (of: (i: CoverageFiles['items'][number]) => number) => list.items.reduce((n, i) => n + of(i), 0);
    expect([sum((i) => i.uniqueLines), sum((i) => i.repeated), sum((i) => i.lines!)]).toEqual([10, 10, 30]);
    expect(list.items[0]).toMatchObject({ fileKey: key(2, 1), strip: Array(10).fill('2-3'), runs: 2, calls: 2 });
    expect((await files(2, '?last=2&signal=assigned_no_read')).items.map((i) => i.path)).toEqual(['src/b.js']);
  });

  it('finds a path with spaces, Unicode and #, as text only', async () => {
    stageRun(1, oddFacts());
    await boot();
    const list = await files(1, `?q=${encodeURIComponent('dir/ñ#')}`);
    expect(list.items.map((i) => i.path)).toEqual([ODD]);
    expect((await file(1, list.items[0].fileKey)).path).toBe(ODD);
    for (const q of ["' OR 1=1 --", '../..', '/etc/passwd', '%', '_']) expect((await files(1, `?q=${encodeURIComponent(q)}`)).total).toBe(0);
  });

  it('pages at the edges', async () => {
    stageRun(1);
    await boot();
    expect(await files(1)).toMatchObject({ offset: 0, limit: 100, total: 2 });
    expect(await files(1, '?limit=250&offset=1')).toMatchObject({ limit: 250, items: [{ path: 'src/b.js' }] });
    expect(await files(1, '?offset=99')).toMatchObject({ total: 2, items: [] });
  });

  it.each(['limit=0', 'limit=251', 'offset=-1', 'sort=nope', 'signal=nope', 'path=src/a.js', 'file=x', 'q=a&q=b', `q=${'a'.repeat(501)}`])(
    'rejects ?%s with 400 before the database is read', async (query) => {
      await boot();
      statements = [];
      await get(url(1, `/files?${query}`)).expect(400);
      expect(statements).toEqual([]);
    });
});

describe('GET …/file', () => {
  it('returns the bands, the readers, the events and the commit', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    await boot();
    expect(await file(1, key(1, 1))).toMatchObject({
      status: 'ok', fileKey: key(1, 1), path: 'src/a.js', commit: COMMIT, version: '1'.repeat(64), lines: 10,
      bands: [{ lo: 1, hi: 10, occurrences: 1, runs: 1, readers: [{ reader: 'bugs · 1', occurrences: 1 }] }],
      events: { total: 1, items: [{ toolKind: 'Read', timestamp: '2026-12-01T09:31:00.000Z', reason: 'first_review' }] }
    });
  });

  it('names the commit of the audit the version key names, not of the anchor', async () => {
    makeRepo(home, 'repo', [{ file: '2026-12-01-audit.json', run: deep(1, { commit: 'def456' }) }]);
    stageRun(1, batch(uuid(1), runId(1), { commit_sha: 'def456' }));
    stageRun(2);
    await boot();
    expect((await file(2, key(1, 1), '&last=2')).commit).toBe('def456');
    expect((await file(2, key(2, 1), '&last=2')).commit).toBe(COMMIT);
  });

  it('reads only the one file across the selection', async () => {
    stageRun(1);
    stageRun(2);
    await boot();
    statements = [];
    const detail = await file(2, key(1, 1), '&last=2');
    expect(detail.bands).toMatchObject([{ occurrences: 2, runs: 2 }]);
    // The evidence ids and the version key: the key is what narrows the rows to the one path.
    const spans = statements.filter(([text]) => /^SELECT [^(]*FROM evidence\.spans/.test(text));
    expect(spans.map(([, params]) => params.slice(1))).toEqual([[uuid(1), 1]]);
  });

  it('agrees with the summary about a shard that left no trace', async () => {
    const facts = batch(uuid(1), runId(1));
    facts.agents[0].status = 'missing';
    stageRun(1, facts);
    await boot();
    const summary = await answer<CoverageSummary>(1, '');
    const detail = await file(1, key(1, 2));
    expect([summary.status, detail.status]).toEqual(['partial', 'partial']);
    expect(detail.evidence).toMatchObject({ state: 'partial', missingShards: [{ runId: runId(1), dim: 'bugs', shard: 1 }] });
    expect(detail.bands).toMatchObject([{ lo: 1, hi: 20, occurrences: null }]);
  });

  it('is complete for a file a dimension with a missing dispatch never decided on, as the list is', async () => {
    const facts = batch(uuid(1), runId(1));
    facts.dimensions.push({ phase: 'actual', dim: 'security', mode: 'full', dispatch_state: 'missing' });
    facts.decisions.push({ phase: 'actual', dim: 'security', file_id: 2, bucket: 'unread', budget_units: 20 });
    stageRun(1, facts);
    await boot();
    expect((await files(1, '?sort=path')).items.map((i) => i.evidence)).toEqual(['complete', 'partial']);
    expect((await file(1, key(1, 1))).evidence.state).toBe('complete');
    expect((await file(1, key(1, 2))).evidence.state).toBe('partial');
  });

  it.each(['', 'file=', 'file=src/a.js', 'file=../x', `file=${uuid(1)}`, `file=${uuid(1)}:0`, `file=${uuid(1)}:x`, `file=${uuid(1)}:1&path=src/a.js`,
    `file=${uuid(1)}:1&lo=0`, `file=${uuid(1)}:1&lo=5&hi=4`, `file=${uuid(1)}:1&sort=path`, `file=${uuid(1)}:1&limit=251`
  ])('rejects ?%s with 400 before the database is read', async (query) => {
    await boot();
    statements = [];
    await get(url(1, `/file?${query}`)).expect(400);
    expect(statements).toEqual([]);
  });

  it('is 404 for a well-formed key that resolves to nothing', async () => {
    stageRun(1);
    stageRun(2);
    await boot();
    // No such file; a run outside the selection; a later run; no such evidence.
    for (const [n, k] of [[1, key(1, 9)], [2, key(1, 1)], [1, key(2, 1)], [1, key(9, 1)]] as const) {
      await get(url(n, `/file?file=${k}`)).expect(404);
    }
    expect((await file(2, key(1, 1), '&last=2')).path).toBe('src/a.js');
  });

  it('is 404 for a key of another scope or another project', async () => {
    rmSync(repo, { recursive: true });
    const reports = [deep(1), deep(2, { scope: 'pkg' }), deep(3)].map((run, i) => ({ file: `2026-12-0${i + 1}-audit.json`, run }));
    repo = makeRepo(home, 'repo', reports);
    stageRun(1);
    const stageAt = (n: number, scope: string, root: string) =>
      stage.stagePackage(home, {
        kind: 'run', name: `run-${uuid(n)}`, projectKey: stage.projectKey(root, scope), scope, facts: batch(uuid(n), runId(n), { scope })
      });
    stageAt(2, 'pkg', repo);
    // This row's own third report names evidence that another repository stored: it is not this project's run.
    stageAt(3, '.', home);
    await boot();
    for (const k of [key(2, 1), key(3, 1)]) await get(url(1, `/file?file=${k}&last=50&versions=all`)).expect(404);
    await get(url(3, `/file?file=${key(1, 1)}&last=50&versions=all`)).expect(200);
    await get(url(3, `/file?file=${key(2, 1)}&last=50&versions=all`)).expect(404);
  });

  it('answers the anchor’s own key typed while the run has no evidence', async () => {
    await boot();
    expect(await file(1, key(1, 1))).toMatchObject({ status: 'missing', path: '', bands: [], events: { total: 0 } });
  });
});

describe('GET …/next', () => {
  it('answers the saved plan with its command', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    await boot();
    const [body, summary] = [await next(1), await answer<CoverageSummary>(1, '')];
    expect(body).toMatchObject({ status: 'ok', charge: 20, newFiles: 1, comparison: null, verificationCommand: summary.verificationCommand });
    expect(body.totals).toEqual(summary.preview!.totals);
    expect((await next(1, '?dim=bugs&shard=1&bucket=unread&limit=1')).transitions).toMatchObject({ total: 1, items: [{ path: 'src/b.js' }] });
  });

  it('keeps the command and no zeros for a stale preview', async () => {
    stageRun(1, batch(uuid(1), runId(1), { preview_status: 'stale' }));
    await boot();
    expect(await next(1)).toMatchObject({
      status: 'ok', assumptions: { previewStatus: 'stale' }, totals: null, overlap: null, verificationCommand: expect.stringContaining(uuid(1))
    });
  });

  it('compares nothing without a later run of the same inputs', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    await boot();
    expect((await next(1)).comparison).toBeNull();
    await app!.close();
    stageRun(2, later(uuid(2), runId(2), 'b'.repeat(64)));
    await boot();
    expect((await next(1)).comparison).toBeNull();
  });

  it('matches a later run planned from the same inputs, and the earlier of two', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    stageRun(2, later(uuid(2), runId(2)));
    stageRun(3, later(uuid(3), runId(3), undefined, (plan) => (plan.decisions[0].bucket = 'stale')));
    await boot();
    statements = [];
    expect((await next(1)).comparison).toEqual({ runId: runId(2), result: 'match', differingFiles: 0 });
    // Of the later run only its plan is read.
    expect(statements.filter(([text]) => /^SELECT [^(]*FROM evidence\.spans/.test(text)).map(([text]) => / AND false /.test(text))).toEqual([false, true]);
    // Only later runs count: from run 2 there is no preview to compare.
    expect((await next(2)).comparison).toBeNull();
  });

  it('compares with no removed run, whose plan is gone, but with the next one planned from the same inputs', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    stageRun(2, later(uuid(2), runId(2)));
    stageRun(3, later(uuid(3), runId(3)));
    await boot();
    await removeEvidence(sql, uuid(2), '2026-12-28T10:00:00.000Z');
    expect((await next(1)).comparison).toEqual({ runId: runId(3), result: 'match', differingFiles: 0 });
    await removeEvidence(sql, uuid(3), '2026-12-28T10:00:00.000Z');
    expect((await next(1)).comparison).toBeNull();
  });

  it('counts the files whose plan differs', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    stageRun(3, later(uuid(3), runId(3), undefined, (plan) => {
      plan.decisions[0].bucket = 'stale';
      plan.decisions[1].budget_units = 3;
    }));
    await boot();
    expect((await next(1)).comparison).toEqual({ runId: runId(3), result: 'differ', differingFiles: 2 });
  });

  it.each(['last=2', 'loop=x', 'confidence=both', 'attempts=1', 'verification=1', 'versions=all', 'agent=a', 'shard=1', 'dim=nope', 'bucket=nope',
    'limit=251', 'path=a', 'file=x', 'q=a'
  ])('rejects ?%s with 400 before the database is read', async (query) => {
    await boot();
    statements = [];
    await get(url(1, `/next?${query}`)).expect(400);
    expect(statements).toEqual([]);
  });
});

describe('statuses of the three routes', () => {
  const suffixes = ['/files', `/file?file=${uuid(1)}:1`, '/next'];

  it('a waiting or rejected run is 200 typed', async () => {
    await boot();
    await app!.get(IngestService).onModuleDestroy();
    stageRun(1);
    for (const suffix of suffixes) expect(await answer(1, suffix)).toMatchObject({ status: 'pending' });
    expect((await files(1)).total).toBe(0);
    expect(await next(1)).toMatchObject({ totals: null, comparison: null, verificationCommand: null });
  });

  it('a rejected run is 200 typed with its code', async () => {
    await boot();
    const folder = join(home, 'coverage', 'rejected', `run-${uuid(1)}`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'reason.json'), '{"code":"invalid-facts"}');
    for (const suffix of suffixes) expect(await answer(1, suffix)).toMatchObject({ status: 'rejected', code: 'invalid-facts' });
    expect((await files(1)).total).toBe(0);
    expect(await next(1)).toMatchObject({ totals: null, comparison: null });
  });

  it('a removed run is 200 typed on every route, its source included, and the plan says when', async () => {
    const removedAt = '2026-12-28T10:00:00.000Z';
    stageRun(1, previewed(uuid(1), runId(1)));
    await boot();
    await removeEvidence(sql, uuid(1), removedAt);
    for (const suffix of suffixes) expect(await answer(1, suffix)).toMatchObject({ status: 'removed', code: null });
    expect((await files(1)).total).toBe(0);
    expect(await answer(1, `/file/source?file=${uuid(1)}:1`)).toEqual({ state: 'removed' });
    expect(await next(1)).toMatchObject({ removedAt, totals: null, comparison: null, verificationCommand: null });
  });

  it('a schema this server does not read is 200 typed', async () => {
    await boot();
    await app!.close();
    await db.exec('UPDATE evidence.schema_version SET version = 99');
    app = await bootApp({ AM_HOME: home, db: watched() });
    for (const suffix of suffixes) expect(await answer(1, suffix)).toMatchObject({ status: 'unsupported-schema', code: 'unsupported-schema' });
  });

  it('a database that cannot answer is a 503 over every other state, and an unknown run a 404', async () => {
    stageRun(1);
    await boot();
    failure = Object.assign(new Error('canceling statement'), { code: '57014' });
    for (const suffix of suffixes) expect((await get(url(1, suffix)).expect(503)).body).toEqual({ message: expect.any(String), code: 'busy' });
    failure = undefined;
    for (const suffix of suffixes) await get(`/api/rows/${rowId(repo)}/coverage/nope${suffix}`).expect(404);
  });
});

describe('agreement with the summary under each filter', () => {
  const loopId = '20261204T090000-bugs-abc1234';

  /** `batch` with a second shard, a failed first attempt and a skeptic, so that every read filter changes what is counted. */
  const busy = (n: number) => {
    const facts = batch(uuid(n), runId(n));
    facts.shards.push({ phase: 'actual', dim: 'bugs', k: 2 });
    facts.assignments.push({ phase: 'actual', dim: 'bugs', k: 2, file_id: 1, position: 1 });
    facts.agents.push(
      { agent_id: 'agent-2', role: 'auditor', dim: 'bugs', k: 2, attempt: 1, accepted: true, status: 'captured' },
      { agent_id: 'retry', role: 'auditor', dim: 'bugs', k: 1, attempt: 1, accepted: false, status: 'captured' },
      { agent_id: 'skeptic', role: 'skeptic', dim: 'bugs', k: null, attempt: 1, status: 'captured' }
    );
    for (const [agent_id, file_id, lo, hi] of [['agent-2', 1, 1, 5], ['retry', 2, 1, 3], ['skeptic', 2, 2, 4]] as const) {
      facts.events.push({ agent_id, tool_id: agent_id, ordinal: 1, tool_kind: 'Read', outcome: 'ok' });
      facts.event_files.push({ agent_id, tool_id: agent_id, file_id, kind: 'read' });
      facts.spans.push({ agent_id, tool_id: agent_id, fragment: 1, file_id, lo, hi, confidence: 'observed' });
    }
    return facts;
  };

  it.each([
    ['dim=bugs&shard=2', 5], ['attempts=1', 13], ['verification=1', 13], ['agent=agent-2', 5], [`loop=${loopId}`, 10]
  ])('under ?%s', async (query, unique) => {
    mkdirSync(join(home, 'improve', loopId), { recursive: true });
    const rounds = [1, 2].map((n) => ({ n, run: `2026-12-0${n}-audit.json` }));
    writeFileSync(join(home, 'improve', loopId, 'loop.json'), JSON.stringify({ schema: 1, repo, rounds }));
    stageRun(1, busy(1));
    stageRun(2, busy(2));
    await boot();
    const [list, summary] = [await files(2, `?${query}`), await answer<CoverageSummary>(2, `?${query}`)];
    const totals = summary.totals!;
    const sum = (of: (i: CoverageFiles['items'][number]) => number) => list.items.reduce((n, i) => n + of(i), 0);
    expect([list.status, list.total, sum((i) => i.uniqueLines), sum((i) => i.repeated), sum((i) => i.lines!)]).toEqual(
      [summary.status, totals.filesInScope, totals.uniqueLines, totals.repeated, totals.lines]
    );
    expect(totals.uniqueLines).toBe(unique);
    for (const row of list.items) {
      const detail = await file(2, row.fileKey, `&${query}`);
      const lines = (of: (occurrences: number) => number) => detail.bands.reduce((n, b) => n + (b.hi - b.lo + 1) * of(b.occurrences!), 0);
      expect([detail.status, lines((o) => (o > 0 ? 1 : 0)), lines((o) => Math.max(0, o - 1))]).toEqual([summary.status, row.uniqueLines, row.repeated]);
    }
  });
});

describe('comparison of real plans', () => {
  it('is a match when nothing in the tree changed between the preview and the later run', async () => {
    const { anchor, after } = await realPlans(home);
    const asRun = (n: number, facts: Batch) => {
      Object.assign(facts.runs[0], { e: uuid(n), run_id: runId(n), commit_sha: COMMIT, scope: '.' });
      return facts;
    };
    stageRun(1, asRun(1, anchor));
    stageRun(2, asRun(2, after));
    await boot();
    const body = await next(1);
    expect(body.transitions.total).toBeGreaterThan(0);
    expect(body.comparison).toEqual({ runId: runId(2), result: 'match', differingFiles: 0 });
  });
});

describe('a script dimension in the plan', () => {
  /** `plan` as run n, with the accepted auditor's read of the whole of `a.ts` when `bugs` was planned. */
  const asRun = (n: number, plan: Batch) => {
    Object.assign(plan.runs[0], { e: uuid(n), run_id: runId(n), commit_sha: COMMIT, scope: '.' });
    if (!plan.dimensions.some((d) => d.dim === 'bugs')) return plan;
    const file_id = plan.files.find((f) => f.path === 'a.ts')!.file_id;
    plan.agents.push({ agent_id: 'agent-1', role: 'auditor', dim: 'bugs', k: 1, attempt: 1, accepted: true, status: 'captured' });
    plan.events.push({ agent_id: 'agent-1', tool_id: 't1', ordinal: 1, tool_kind: 'Read', outcome: 'ok' });
    plan.event_files.push({ agent_id: 'agent-1', tool_id: 't1', file_id, kind: 'read' });
    plan.spans.push({ agent_id: 'agent-1', tool_id: 't1', fragment: 1, file_id, lo: 1, hi: 100, confidence: 'observed' });
    return plan;
  };
  const measured = async (n: number, query = '') => {
    const { filesInScope, lines, uniqueLines, coverage } = (await answer<CoverageSummary>(n, query)).totals!;
    const paths = (await files(n, `${query}${query ? '&' : '?'}sort=path`)).items.map((i) => i.path);
    return { filesInScope, lines, uniqueLines, coverage, paths };
  };
  const nothing = { filesInScope: 0, lines: 0, uniqueLines: 0, coverage: null, paths: [] };

  it('adds no file to the denominator, which no auditor could read', async () => {
    const plans = await dependencyPlans(home, [['bugs'], ['bugs', 'dependencies'], ['dependencies']]);
    // The planner does measure both package.json for the script dimension, so they reach the board as scoped files.
    expect(plans[1].files.filter((f) => f.inventory_state === 'scoped').map((f) => f.path)).toEqual(['a.ts', 'package.json', 'packages/x/package.json']);
    plans.forEach((plan, i) => stageRun(i + 1, asRun(i + 1, plan)));
    await boot();
    const without = { filesInScope: 1, lines: 100, uniqueLines: 100, coverage: 1, paths: ['a.ts'] };
    expect(await measured(1)).toEqual(without);
    expect(await measured(2)).toEqual(without);
    expect(await measured(2, '?dim=dependencies')).toEqual(nothing);
    expect(await measured(3)).toEqual(nothing);
  });
});

describe('file signals while the anchor has no evidence', () => {
  const loopId = '20261204T090000-bugs-abc1234';

  it.each(['last=2', `loop=${loopId}`])('are earlier history, shown only with every version, under ?%s', async (range) => {
    mkdirSync(join(home, 'improve', loopId), { recursive: true });
    const rounds = [1, 2].map((n) => ({ n, run: `2026-12-0${n}-audit.json` }));
    writeFileSync(join(home, 'improve', loopId, 'loop.json'), JSON.stringify({ schema: 1, repo, rounds }));
    // Run 1 leaves `src/b.js` assigned and unread; run 2, the anchor, has no evidence.
    stageRun(1);
    await boot();
    const signal = async (query: string, code: 'assigned_no_read' | 'missing_evidence') => {
      const summary = await answer<CoverageSummary>(2, `?${query}`);
      const list = await files(2, `?${query}&signal=${code}`);
      return [summary.signals[code], list.total];
    };
    expect(await signal(range, 'assigned_no_read')).toEqual([0, 0]);
    // The missing run itself still counts; it names no file.
    expect(await signal(range, 'missing_evidence')).toEqual([1, 0]);
    expect((await files(2, `?${range}`)).total).toBe(0);
    expect(await signal(`${range}&versions=all`, 'assigned_no_read')).toEqual([1, 1]);
    expect(await signal(`${range}&versions=all`, 'missing_evidence')).toEqual([1, 0]);
  });
});
