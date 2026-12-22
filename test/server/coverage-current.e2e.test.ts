import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageCurrent } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { DEFAULT_LIMITS, type ReadLimits } from '../../server/src/coverage/gate';
import { IngestService } from '../../server/src/coverage/ingest';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, loadStage, previewed, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';

/** `GET rows/:id/coverage/current`: which audits the window holds, how their evidence states and the row limit show, and what the route refuses. */

const two = (n: number) => String(n).padStart(2, '0');
const runId = (n: number) => `202612${two(n)}T090000-abc1234`;
const deep = (n: number, over: Partial<Run> = {}): Run => runAt(runId(n), { tier: 'deep', scope: '.', commit: COMMIT, evidenceId: uuid(n), ...over });
/** The evidence rows of one `batch` run; `coverage-cap.e2e` checks it against the database. */
const R = 12;

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let app: NestExpressApplication | undefined;
let home: string;
let repo: string;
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
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(home, { recursive: true, force: true });
});

afterAll(async () => {
  await db.close();
});

/** A registered repo with these reports, oldest first. */
function reports(...runs: Run[]): void {
  repo = makeRepo(home, 'repo', runs.map((run) => ({ file: `${run.runId.slice(0, 8).replace(/(\d{4})(\d\d)/, '$1-$2-')}-audit.json`, run })));
  writeRegistry(home, [{ path: repo, scope: '.', name: 'repo', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
}
const upTo = (count: number) => reports(...Array.from({ length: count }, (_, i) => deep(i + 1)));

const stageRun = (n: number, facts: Batch = batch(uuid(n), runId(n))) =>
  stage.stagePackage(home, { kind: 'run', name: `run-${uuid(n)}`, projectKey: stage.projectKey(repo, '.'), scope: '.', facts });

const reject = (n: number, code: string) => {
  const folder = join(home, 'coverage', 'rejected', `run-${uuid(n)}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'reason.json'), JSON.stringify({ code }));
};

async function boot(limits: Partial<ReadLimits> = {}): Promise<void> {
  await app?.close();
  app = await bootApp({ AM_HOME: home, db: watched(), limits: { ...DEFAULT_LIMITS, ...limits } });
  await app.get(IngestService).tick();
  await app.get(IngestService).tick();
}

const get = (suffix = '') => request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/current${suffix}`);

async function current(): Promise<CoverageCurrent> {
  const res = await get();
  expect([res.status, res.body.message]).toEqual([200, undefined]);
  const text = JSON.stringify(res.body);
  expect(text).not.toContain(home);
  expect(text).not.toMatch(/SELECT|evidence\./);
  return res.body as CoverageCurrent;
}

/** The statements that read evidence rows; the count and the run records are not among them. */
const loaded = () => statements.filter(([text]) => /^SELECT e, (?!run_id)/.test(text));

describe('the window', () => {
  it('adds the audits up, newest first, with the newest plan', async () => {
    upTo(2);
    stageRun(1);
    stageRun(2, previewed(uuid(2), runId(2)));
    await boot();
    const found = await current();
    expect(found).toMatchObject({
      status: 'ok', code: null, newestRunId: runId(2), runs: { included: [runId(2), runId(1)], missing: [] }, leftOut: 0,
      totals: { filesInScope: 2, filesTouched: 1, lines: 30, uniqueLines: 10, coverage: 1 / 3, lowerBound: false },
      // Both audits of `batch` class their files unread, which twice in a row is stuck.
      signals: { missing_evidence: 0, stuck: 2, reassigned_unchanged: 0 }, preview: { status: 'available', files: 2, shards: 1 }
    });
    // Every dimension an auditor or a census reads for; the script-only one is measured without reading.
    expect(found.dimensions.map((d) => d.dim)).toEqual(['bugs', 'architecture', 'db', 'docs', 'fe-be', 'runtime', 'security', 'tests']);
    expect(found.dimensions[0]).toMatchObject({ runId: runId(2), lines: 30, uniqueLines: 10 });
    expect(found.tooLarge).toBeUndefined();
  });

  it('counts two reports of one evidence id as one audit', async () => {
    reports(deep(1), deep(2, { evidenceId: uuid(1) }), deep(3));
    stageRun(1);
    stageRun(3);
    await boot();
    expect(await current()).toMatchObject({ status: 'ok', runs: { included: [runId(3), runId(1)], missing: [] } });
  });

  it('reads no eleventh distinct audit', async () => {
    reports(...Array.from({ length: 11 }, (_, i) => deep(i + 1)), deep(12, { evidenceId: uuid(11) }));
    for (let n = 1; n <= 11; n += 1) stageRun(n);
    await boot();
    const found = await current();
    expect(found.runs.included).toEqual(Array.from({ length: 10 }, (_, i) => runId(11 - i)));
    expect(loaded().filter(([, params]) => (params[0] as string[]).includes(uuid(1)))).toEqual([]);
  });

  it('answers a row with no deep report as missing, with no runs', async () => {
    reports(deep(1, { tier: 'quick' }), deep(2, { imported: { from: 'x.md' } as Run['imported'] }));
    await boot();
    expect(await current()).toMatchObject({
      status: 'missing', code: null, newestRunId: null, runs: { included: [], missing: [] }, leftOut: 0, totals: null, dimensions: [], preview: null,
      signals: { missing_evidence: 0, stuck: 0, reassigned_unchanged: 0 }
    });
  });
});

describe('evidence', () => {
  it.each(['missing', 'pending', 'rejected'])('names one %s audit of three and gives lower bounds', async (state) => {
    upTo(3);
    stageRun(1);
    stageRun(3);
    if (state === 'rejected') reject(2, 'invalid-facts');
    await boot();
    if (state === 'pending') {
      // No scan runs after this: what is staged stays in the queue.
      await app!.get(IngestService).onModuleDestroy();
      stageRun(2);
    }
    const code = state === 'rejected' ? 'invalid-facts' : null;
    expect(await current()).toMatchObject({
      status: 'partial', code, newestRunId: runId(3),
      runs: { included: [runId(3), runId(1)], missing: [{ runId: runId(2), round: null, file: null, state, code }] },
      totals: { lines: 30, uniqueLines: 10, lowerBound: true }
    });
  });

  it('counts the files of a lost shard, with no audit to name', async () => {
    upTo(1);
    const facts = batch(uuid(1), runId(1));
    facts.agents[0].status = 'missing';
    stageRun(1, facts);
    await boot();
    expect(await current()).toMatchObject({
      status: 'partial', runs: { missing: [] }, totals: { lowerBound: true }, signals: { missing_evidence: 2 }
    });
  });

  it('takes the newest audit id and the plan from the newest audit that has evidence', async () => {
    upTo(2);
    stageRun(1, previewed(uuid(1), runId(1)));
    await boot();
    expect(await current()).toMatchObject({ newestRunId: runId(1), preview: { status: 'available', files: 2 } });
  });

  it('answers no numbers when no audit has evidence, by the best state any package is in', async () => {
    upTo(3);
    await boot();
    const none = { newestRunId: null, totals: null, dimensions: [], preview: null, leftOut: 0 };
    expect(await current()).toMatchObject({ status: 'missing', code: null, ...none });
    reject(1, 'old-code');
    reject(2, 'digest-mismatch');
    expect(await current()).toMatchObject({ status: 'rejected', code: 'digest-mismatch', ...none });
    await app!.get(IngestService).onModuleDestroy();
    stageRun(3);
    expect(await current()).toMatchObject({ status: 'pending', code: 'digest-mismatch', ...none });
  });
});

describe('the row limit', () => {
  it('counts the newest audits that fit and says how many were left out', async () => {
    upTo(5);
    for (let n = 1; n <= 5; n += 1) stageRun(n);
    await boot({ rows: 3 * R });
    expect(await current()).toMatchObject({ status: 'ok', leftOut: 2, runs: { included: [5, 4, 3].map(runId), missing: [] } });
    const read = loaded().flatMap(([, params]) => params[0] as string[]);
    expect([...new Set(read)].sort()).toEqual([3, 4, 5].map(uuid));
  });

  it('answers range-too-large when not even the newest audit fits, loading nothing', async () => {
    upTo(2);
    stageRun(1);
    stageRun(2);
    await boot({ rows: R - 1 });
    expect(await current()).toMatchObject({
      status: 'range-too-large', code: 'range-too-large', tooLarge: { rows: R, limit: R - 1, runs: 2, fit: 0 }, newestRunId: null, leftOut: 0,
      runs: { included: [], missing: [] }, totals: null, dimensions: [], preview: null
    });
    expect(loaded()).toEqual([]);
  });
});

describe('the route', () => {
  beforeEach(() => {
    upTo(1);
    stageRun(1);
  });

  it('refuses every parameter', async () => {
    await boot();
    for (const query of ['?dim=bugs', '?signal=nonsense', '?last=2', '?path=src/a.js']) {
      const res = await get(query);
      expect([query, res.status, res.body.code]).toEqual([query, 400, 'invalid-filter']);
    }
  });

  it('answers 404 for an unknown row', async () => {
    await boot();
    const res = await request(app!.getHttpServer()).get('/api/rows/nope/coverage/current');
    expect([res.status, res.body.code]).toEqual([404, 'no-such-repo']);
  });

  it('answers a slow or broken database with the typed 503s', async () => {
    await boot();
    failure = Object.assign(new Error('canceling statement'), { code: '57014' });
    expect((await get().expect(503)).body.code).toBe('busy');
    failure = new Error('SELECT secret');
    expect((await get().expect(503)).body).toEqual({ message: expect.any(String), code: 'unavailable' });
    await app!.close();
    app = await bootApp({ AM_HOME: home });
    expect((await get().expect(503)).body.code).toBe('not-configured');
  });

  it('passes the gate of the other coverage reads', async () => {
    await boot({ active: 0, waiting: 0 });
    expect((await get().expect(503)).body.code).toBe('busy');
  });

  it('answers a newer schema as unsupported', async () => {
    await boot();
    await app!.close();
    await db.exec('UPDATE evidence.schema_version SET version = 99');
    app = await bootApp({ AM_HOME: home, db: watched() });
    expect(await current()).toMatchObject({
      status: 'unsupported-schema', code: 'unsupported-schema', newestRunId: null, runs: { included: [], missing: [] }, totals: null, dimensions: []
    });
  });
});
