import { rmSync } from 'node:fs';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageFile, CoverageFiles, CoverageNext, CoverageSummary } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { DEFAULT_LIMITS } from '../../server/src/coverage/gate';
import { IngestService } from '../../server/src/coverage/ingest';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, later, loadStage, previewed, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';

/** The row limit of the coverage reads: a read whose evidence is larger is refused before any of it is loaded. */

const runId = (n: number) => `2026120${n}T090000-abc1234`;
const deep = (n: number, over: Partial<Run> = {}): Run => runAt(runId(n), { tier: 'deep', scope: '.', commit: COMMIT, evidenceId: uuid(n), ...over });
const TABLES = ['files', 'dimensions', 'decisions', 'shards', 'assignments', 'agents', 'events', 'event_files', 'spans', 'issues'];
/** The evidence rows of one `batch` run; `rowsOf` checks it against the database. */
const R = 12;

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let app: NestExpressApplication | undefined;
let home: string;
let repo: string;
/** Every statement of the coverage reads. */
let statements: string[] = [];

const watched = (): Sql => ({
  query: (text, params) => sql.query(text, params),
  tx: (fn) =>
    sql.tx((t) =>
      fn({
        tx: t.tx,
        query: (text, params) => {
          statements.push(text);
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

/** Boots with the row limit `rows`, one read slot and no queue, so that a slot a refusal kept would fail the next request. */
async function boot(rows: number): Promise<void> {
  await app?.close();
  app = await bootApp({ AM_HOME: home, db: watched(), limits: { ...DEFAULT_LIMITS, active: 1, waiting: 0, rows } });
  await app.get(IngestService).tick();
  await app.get(IngestService).tick();
}

async function answer<T = CoverageSummary>(n: number, suffix = ''): Promise<T> {
  const res = await request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/${runId(n)}${suffix}`);
  expect([suffix, res.status, res.body.message]).toEqual([suffix, 200, undefined]);
  const text = JSON.stringify(res.body);
  expect(text).not.toContain(home);
  expect(text).not.toMatch(/SELECT|evidence\./);
  return res.body as T;
}

/** The statements that read evidence rows; the count and the run records are not among them. */
const loaded = () => statements.filter((text) => /^SELECT e, (?!run_id)/.test(text));

async function rowsOf(n: number): Promise<number> {
  let total = 0;
  for (const table of TABLES) total += Number((await db.query<{ n: string }>(`SELECT count(*) n FROM evidence.${table} WHERE e = $1`, [uuid(n)])).rows[0].n);
  return total;
}

const command = (n: number) => `node "$AUDIT/verify-preview.mjs" . --evidence ${uuid(n)}`;

describe('the row limit', () => {
  it.each([R + 1, R])('answers a run of 12 rows with its numbers at a limit of %i', async (limit) => {
    stageRun(1);
    await boot(limit);
    expect(await rowsOf(1)).toBe(R);
    const body = await answer(1);
    expect(body).toMatchObject({ status: 'ok', totals: { lines: 30, uniqueLines: 10 } });
    expect(body.tooLarge).toBeUndefined();
  });

  it('refuses one row over, loading nothing and keeping the header and the command', async () => {
    stageRun(1);
    await boot(R - 1);
    expect(await answer(1)).toMatchObject({
      status: 'range-too-large', code: 'range-too-large', tooLarge: { rows: R, limit: R - 1, runs: 1, fit: 0 }, update: null, anchorRunId: runId(1),
      runs: { included: [], missing: [] }, totals: null, preview: null, parentSession: 'parent-1', usage: { partial: true },
      allAttemptUsage: { partial: true }, verificationCommand: command(1)
    });
    expect(loaded()).toEqual([]);
  });

  it('says how many of the newest selected runs fit, and answers that range', async () => {
    for (const n of [1, 2, 3]) stageRun(n);
    for (const [limit, fit] of [[2 * R + 1, 2], [2 * R - 1, 1], [R, 1], [R - 1, 0]]) {
      await boot(limit);
      expect([limit, (await answer(3, '?last=3')).tooLarge]).toEqual([limit, expect.objectContaining({ limit, runs: 3, fit })]);
      if (fit) expect((await answer(3, `?last=${fit}`)).runs.included).toHaveLength(fit);
    }
  });

  it('counts no row for a selected run that is missing', async () => {
    stageRun(1);
    stageRun(3);
    await boot(2 * R);
    expect(await answer(3, '?last=3')).toMatchObject({ status: 'partial', runs: { included: [runId(1), runId(3)] } });
    await boot(2 * R - 1);
    expect(await answer(3, '?last=3')).toMatchObject({
      status: 'range-too-large', tooLarge: { runs: 3, fit: 2 },
      runs: { included: [], missing: [{ runId: runId(2), round: null, file: null, state: 'missing', code: null }] }
    });
  });

  it('counts no row for a waiting run, and keeps the waiting update of a refused one', async () => {
    stageRun(1);
    await boot(1);
    // No scan runs after this: what is staged stays in the queue.
    await app!.get(IngestService).onModuleDestroy();
    stageRun(2);
    expect(await answer(2)).toMatchObject({ status: 'pending', totals: null });
    stageRun(1);
    expect(await answer(1)).toMatchObject({ status: 'range-too-large', update: { state: 'pending' } });
  });

  it('is not lifted by filters or by asking for every version', async () => {
    stageRun(1);
    await boot(R - 1);
    for (const query of ['?versions=all', '?dim=bugs', '?dim=bugs&shard=1', '?agent=agent-1', '?confidence=both&attempts=1&verification=1']) {
      expect([query, (await answer(1, query)).status]).toEqual([query, 'range-too-large']);
    }
    expect(loaded()).toEqual([]);
  });

  it('does not memoize a refusal, and frees the read slot', async () => {
    stageRun(1);
    await boot(R - 1);
    for (let i = 0; i < 3; i++) expect((await answer(1)).status).toBe('range-too-large');
    expect(statements.filter((text) => text.startsWith('SET TRANSACTION'))).toHaveLength(3);
  });

  it('refuses the files list and one file with empty pages', async () => {
    stageRun(1);
    await boot(R - 1);
    const tooLarge = { rows: R, limit: R - 1, runs: 1, fit: 0 };
    expect(await answer<CoverageFiles>(1, '/files?limit=5')).toMatchObject({ status: 'range-too-large', tooLarge, items: [], total: 0, limit: 5 });
    expect(await answer<CoverageFile>(1, `/file?file=${uuid(1)}:1`)).toMatchObject({
      status: 'range-too-large', tooLarge, fileKey: `${uuid(1)}:1`, path: '', lines: null, bands: [], events: { items: [], total: 0 },
      history: { items: [], total: 0 }
    });
    expect(loaded()).toEqual([]);
  });

  it('serves the source route whatever the limit: it loads no evidence rows', async () => {
    stageRun(1);
    await boot(1);
    const res = await request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/${runId(1)}/file/source?file=${uuid(1)}:1`);
    // The fixture repo has no such commit: what matters is that the route got as far as looking.
    expect([res.status, res.body.state]).toEqual([200, expect.stringMatching(/^(not-mounted|commit-missing|mismatch)$/)]);
    // It reads the run records and one file record; every evidence table is asked for no row, so there is nothing to count.
    expect(loaded().filter((text) => !text.includes(' AND false '))).toEqual([]);
    expect(statements.filter((text) => text.startsWith('SELECT count'))).toEqual([]);
  });

  it('counts the later plan that /next loads beside the anchor, and keeps the command', async () => {
    stageRun(1, previewed(uuid(1), runId(1)));
    stageRun(2, later(uuid(2), runId(2)));
    await boot(1_000);
    // The anchor whole and, of the later run, its two files and its plan: one dimension, two decisions, one shard, two assignments.
    const both = (await rowsOf(1)) + 8;
    await boot(both);
    expect(await answer<CoverageNext>(1, '/next')).toMatchObject({ status: 'ok', comparison: { result: 'match' } });
    await boot(both - 1);
    statements = [];
    expect(await answer<CoverageNext>(1, '/next')).toMatchObject({
      status: 'range-too-large', tooLarge: { rows: both, limit: both - 1, runs: 1, fit: 0 }, totals: null, comparison: null,
      transitions: { items: [], total: 0 }, verificationCommand: command(1)
    });
    expect(loaded()).toEqual([]);
  });
});
