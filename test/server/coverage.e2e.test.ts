import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageSummary } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { AGGREGATOR, type Aggregator, inProcess } from '../../server/src/coverage/aggregator';
import { ReadGate } from '../../server/src/coverage/gate';
import { IngestService } from '../../server/src/coverage/ingest';
import { KEEP_RUNS } from '../../server/src/coverage/retention';
import { DbService } from '../../server/src/db/db.service';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, loadStage, removeEvidence, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';

const runId = (n: number) => `2026120${n}T090000-abc1234`;
const day = (n: number) => `2026-12-0${n}`;
const REMOVED_AT = '2026-12-28T10:00:00.000Z';
const deep = (n: number, over: Partial<Run> = {}): Run => runAt(runId(n), { tier: 'deep', scope: '.', commit: COMMIT, evidenceId: uuid(n), ...over });

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let app: NestExpressApplication | undefined;
let home: string;
let repo: string;
/** Counts the coverage reads: transactions opened through the adapter that set the read-only mode. */
let reads = 0;
let failure: unknown;
/** Makes every read answer a shape the server does not expect: a bug, not a database failure. */
let broken = false;
/** Makes the next transaction that removes a run commit and then throw, as when the connection drops before COMMIT is answered. */
let loseRemovalAnswer = false;

/** PGlite, counting coverage transactions and able to fail them: PGlite enforces no statement timeout. */
function watched(): Sql {
  return {
    query: (text, params) => sql.query(text, params),
    tx: async (fn) => {
      let removal = false;
      const out = await sql.tx((t) =>
        fn({
          tx: t.tx,
          query: (text, params) => {
            if (text.startsWith('SET TRANSACTION')) {
              reads += 1;
              if (failure) return Promise.reject(failure);
            }
            if (text.startsWith('DELETE FROM evidence.')) removal = true;
            if (broken && text.startsWith('SELECT')) return Promise.resolve({ rows: null as never });
            return t.query(text, params);
          }
        })
      );
      if (removal && loseRemovalAnswer) {
        loseRemovalAnswer = false;
        throw new Error('connection lost');
      }
      return out;
    }
  };
}

beforeAll(async () => {
  stage = await loadStage();
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await resetDb(db);
  home = makeHome();
  reads = 0;
  failure = undefined;
  broken = false;
  loseRemovalAnswer = false;
  repo = makeRepo(home, 'repo', [1, 2, 3].map((n) => ({ file: `${day(n)}-audit.json`, run: deep(n) })));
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

function stagePackage(kind: string, name: string, facts: unknown): void {
  stage.stagePackage(home, { kind, name, projectKey: stage.projectKey(repo, '.'), scope: '.', facts });
}
const stageRun = (n: number, facts: Batch = batch(uuid(n), runId(n))) => stagePackage('run', `run-${uuid(n)}`, facts);

/** Boots over the database and applies whatever is staged. */
async function boot(): Promise<void> {
  app = await bootApp({ AM_HOME: home, db: watched() });
  await ingest();
}
/** Twice: the first call may join a scan that started before the last package was staged. */
async function ingest(): Promise<void> {
  await app!.get(IngestService).tick();
  await app!.get(IngestService).tick();
}

const url = (n: number, query = '') => `/api/rows/${rowId(repo)}/coverage/${runId(n)}${query}`;
const get = (path: string) => request(app!.getHttpServer()).get(path);
async function summary(n: number, query = ''): Promise<CoverageSummary> {
  const res = await get(url(n, query));
  expect([res.status, res.body.message]).toEqual([200, undefined]);
  return res.body as CoverageSummary;
}

describe('GET rows/:id/coverage/:runId', () => {
  it('summarizes an ingested run', async () => {
    stageRun(1);
    await boot();
    const body = await summary(1);
    expect(body).toMatchObject({
      status: 'ok', code: null, update: null, anchorRunId: runId(1), runs: { included: [runId(1)], missing: [] }, parentSession: 'parent-1',
      totals: { filesInScope: 2, filesTouched: 1, lines: 30, uniqueLines: 10, assignedWithoutRead: { count: 1 } },
      verificationCommand: `node "$AUDIT/verify-preview.mjs" . --evidence ${uuid(1)}`
    });
    expect(JSON.stringify(body)).not.toContain(repo);
  });

  it('counts a range, naming the runs without evidence, and offers no anchor comparison when the anchor has none', async () => {
    stageRun(1);
    stageRun(3);
    await boot();
    expect(await summary(3, '?last=3')).toMatchObject({
      status: 'partial', comparison: 'available',
      runs: { included: [runId(1), runId(3)], missing: [{ runId: runId(2), round: null, file: null, state: 'missing', code: null }] }
    });
    expect(await summary(2, '?last=2')).toMatchObject({
      status: 'missing', comparison: 'anchor-unavailable', totals: null, preview: null, verificationCommand: null,
      runs: { included: [runId(1)], missing: [{ runId: runId(2), round: null, file: null, state: 'missing', code: null }] }
    });
    expect((await summary(2, '?last=2&versions=all')).totals).not.toBeNull();
  });

  it('says of a removed anchor that its evidence was removed and when, with no totals', async () => {
    stageRun(1);
    await boot();
    await removeEvidence(sql, uuid(1), REMOVED_AT);
    expect(await summary(1)).toMatchObject({
      status: 'removed', code: null, removedAt: REMOVED_AT, update: null, comparison: 'anchor-unavailable', totals: null, preview: null, dimensions: [],
      verificationCommand: null, runs: { included: [], missing: [{ runId: runId(1), round: null, file: null, state: 'removed', code: null, removedAt: REMOVED_AT }] }
    });
  });

  it('counts a range whose oldest run was removed as partial, naming that run', async () => {
    for (const n of [1, 2, 3]) stageRun(n);
    await boot();
    await removeEvidence(sql, uuid(1), REMOVED_AT);
    const found = await summary(3, '?last=3');
    expect(found).toMatchObject({
      status: 'partial', comparison: 'available', totals: { lowerBound: true },
      runs: { included: [runId(2), runId(3)], missing: [{ runId: runId(1), state: 'removed', removedAt: REMOVED_AT }] }
    });
    expect(found.removedAt).toBeUndefined();
  });

  it('selects a loop through the anchor from loop.json, and refuses one that does not hold it', async () => {
    const loopId = '20261204T090000-bugs-abc1234';
    mkdirSync(join(home, 'improve', loopId), { recursive: true });
    writeFileSync(
      join(home, 'improve', loopId, 'loop.json'),
      JSON.stringify({ schema: 1, repo, rounds: [{ n: 1, run: `${day(1)}-audit.json` }, { n: 2, run: `${day(2)}-audit.json` }] })
    );
    stageRun(1);
    await boot();
    expect((await summary(2)).loops).toEqual([{ loopId, rounds: 2 }]);
    expect((await summary(2, `?loop=${loopId}`)).runs).toMatchObject({ included: [runId(1)], missing: [{ runId: runId(2) }] });
    await get(url(3, `?loop=${loopId}`)).expect(400);
    await get(url(2, '?loop=nope')).expect(400);
  });

  it('answers a waiting or rejected package 200 typed, and a later one beside a stored run', async () => {
    stageRun(1);
    await boot();
    mkdirSync(join(home, 'coverage', 'rejected', `run-${uuid(2)}`), { recursive: true });
    writeFileSync(join(home, 'coverage', 'rejected', `run-${uuid(2)}`, 'reason.json'), '{"code":"invalid-facts"}');
    expect(await summary(2)).toMatchObject({ status: 'rejected', code: 'invalid-facts', totals: null });
    // No scan runs before these are read: the timer is 5 s and the ingester is stopped.
    await app!.get(IngestService).onModuleDestroy();
    stageRun(3);
    expect(await summary(3)).toMatchObject({ status: 'pending', code: null, totals: null });
    expect((await summary(1)).update).toBeNull();
    stageRun(1);
    expect(await summary(1)).toMatchObject({ status: 'ok', update: { state: 'pending' } });
  });

  it('keeps to the newer of two records with one run id', async () => {
    writeFileSync(join(repo, 'audits', `${day(1)}-audit-2.json`), JSON.stringify(deep(1, { evidenceId: uuid(9) })));
    stageRun(1);
    stageRun(9, batch(uuid(9), runId(1)));
    await boot();
    expect(await summary(1)).toMatchObject({ runs: { included: [runId(1)], missing: [] }, verificationCommand: expect.stringContaining(uuid(9)) });
    expect((await summary(2, '?last=50')).runs).toMatchObject({ included: [runId(1)], missing: [{ runId: runId(2) }] });
  });

  it('leaves quick runs, imported runs and other scopes out of a range', async () => {
    const records = [deep(1), deep(2, { tier: 'quick' }), deep(3, { imported: { from: 'x', at: '2026-11-01' } }), deep(4, { scope: 'pkg' }), deep(5)];
    rmSync(repo, { recursive: true });
    repo = makeRepo(home, 'repo', records.map((run, i) => ({ file: `${day(i + 1)}-audit.json`, run })));
    stageRun(1);
    stageRun(5);
    await boot();
    expect((await summary(5, '?last=50')).runs).toEqual({ included: [runId(1), runId(5)], missing: [] });
    expect(await summary(2)).toMatchObject({ status: 'missing', verificationCommand: null });
  });

  it('counts a loop whose anchor has no evidence only when every version is asked for', async () => {
    const loopId = '20261204T090000-bugs-abc1234';
    mkdirSync(join(home, 'improve', loopId), { recursive: true });
    const rounds = [{ n: 1, run: `${day(1)}-audit.json` }, { n: 2, run: `${day(2)}-audit.json` }];
    writeFileSync(join(home, 'improve', loopId, 'loop.json'), JSON.stringify({ schema: 1, repo, rounds }));
    stageRun(1);
    await boot();
    expect(await summary(2, `?loop=${loopId}`)).toMatchObject({
      status: 'missing', comparison: 'anchor-unavailable', totals: null, preview: null,
      runs: { included: [runId(1)], missing: [{ runId: runId(2), round: 2, file: null, state: 'missing' }] }
    });
    expect(await summary(2, `?loop=${loopId}&versions=all`)).toMatchObject({ comparison: 'anchor-unavailable', totals: { uniqueLines: 10 } });
  });

  it('adds retries and skeptics only when asked', async () => {
    const facts = batch(uuid(1), runId(1));
    const agent = { dim: 'bugs', k: 1, status: 'captured' };
    facts.agents.push(
      { ...agent, agent_id: 'agent-0', role: 'auditor', attempt: 2, accepted: false },
      { ...agent, agent_id: 'agent-2', role: 'skeptic', attempt: 1, accepted: true }
    );
    stageRun(1, facts);
    await boot();
    for (const [attempts, verification] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
      const body = await summary(1, `?attempts=${attempts}&verification=${verification}`);
      expect([attempts, verification, body.excluded]).toEqual([
        attempts, verification, { retryAgents: 1 - attempts, skepticAgents: 1 - verification, inferredFragments: 0 }
      ]);
    }
  });

  it('lists a verification agent that names no dimension and no shard', async () => {
    const facts = batch(uuid(1), runId(1));
    facts.agents.push({ agent_id: 'agent-2', role: 'skeptic', dim: null, k: null, attempt: 1, accepted: null, status: 'captured', session_id: 's-2' });
    stageRun(1, facts);
    await boot();
    for (const query of ['', '?dim=bugs&shard=1', '?agent=agent-1', '?verification=1']) {
      const body = await summary(1, query);
      expect(body.verificationAgents).toMatchObject([{ agentId: 'agent-2', role: 'skeptic', sessionId: 's-2' }]);
      expect(body.dimensions[0].shards[0]).toMatchObject({ agent: { agentId: 'agent-1' }, otherAttempts: [] });
    }
  });

  it('answers a stale preview ok, with its status, no forecast and the command', async () => {
    stageRun(1, batch(uuid(1), runId(1), { preview_status: 'stale' }));
    await boot();
    expect(await summary(1)).toMatchObject({
      status: 'ok', preview: { status: 'stale', totals: null, files: null, shards: null },
      verificationCommand: `node "$AUDIT/verify-preview.mjs" . --evidence ${uuid(1)}`
    });
  });

  it('applies the shared filters', async () => {
    const facts = batch(uuid(1), runId(1));
    facts.agents.push({ agent_id: 'agent-2', role: 'skeptic', dim: 'bugs', k: 1, attempt: 1, accepted: true, status: 'captured' });
    stageRun(1, facts);
    await boot();
    expect((await summary(1)).excluded).toMatchObject({ skepticAgents: 1 });
    expect((await summary(1, '?verification=1&attempts=1&confidence=both&versions=all&dim=bugs&shard=1')).excluded).toMatchObject({ skepticAgents: 0 });
    expect((await summary(1, '?agent=agent-1')).totals).toMatchObject({ uniqueLines: 10 });
  });

  it.each([
    'last=0', 'last=51', 'last=2.5', 'last=2&loop=x', 'loop=', 'dim=nope', 'shard=1', 'dim=bugs&shard=0', 'dim=bugs&shard=1&agent=a', 'agent=a&last=2',
    'agent=a&loop=x', 'agent=', 'confidence=inferred', 'attempts=2', 'verification=yes', 'versions=latest', 'path=src/a.js', 'dim=bugs&dim=bugs',
    'sort=path'
  ])('rejects ?%s with 400 before the database is read', async (query) => {
    await boot();
    reads = 0;
    await get(url(1, `?${query}`)).expect(400);
    expect(reads).toBe(0);
  });

  it('is 404 for an unknown repo or run', async () => {
    await boot();
    await get(`/api/rows/nope/coverage/${runId(1)}`).expect(404);
    await get(`/api/rows/${rowId(repo)}/coverage/nope`).expect(404);
  });
});

describe('summary memo', () => {
  /** Fifty newer runs of the repo put every staged one past the limit, and the next retention pass is due. */
  async function pastTheLimit(): Promise<void> {
    await sql.query(
      'INSERT INTO evidence.runs (e, project_key, revision, run_id, scope, captured_at, observed_at, facts_digest) ' +
        "SELECT '00000000-0000-4000-9000-' || lpad(i::text, 12, '0'), $1, 1, 'newer-' || i, '.', '2099-01-01', now(), $2 FROM generate_series(1, $3::int) AS i",
      [stage.projectKey(repo, '.'), 'f'.repeat(64), KEEP_RUNS]
    );
    Object.assign(app!.get(IngestService), { retainedAt: Number.NEGATIVE_INFINITY });
  }

  it('serves a second default single-run request without a query, until the ingester applies a package naming the run', async () => {
    stageRun(1, batch(uuid(1), runId(1), { ledger_status: 'failed', attempt_digest: 'a'.repeat(64) }));
    await boot();
    const gate = jest.spyOn(app!.get(ReadGate), 'read');
    const first = await summary(1);
    expect(reads).toBe(1);
    expect(await summary(1)).toEqual(first);
    // The memo hit never queued for a read.
    expect(gate).toHaveBeenCalledTimes(1);
    expect(await summary(1, '?confidence=observed&attempts=0')).toEqual(first);
    expect(reads).toBe(1);

    const upgrade = { e: uuid(1), attempt: 1, attempt_digest: 'a'.repeat(64), ledger_status: 'written', ledger_digest: 'b'.repeat(64) };
    stagePackage('upgrade', `upgrade-${uuid(1)}-1`, upgrade);
    await ingest();
    await summary(1);
    await summary(1);
    expect(reads).toBe(2);

    const loopId = '20261204T090000-bugs-abc1234';
    stagePackage('round', `round-${loopId}-1`, { loop_id: loopId, n: 1, e: uuid(1), reused: false, final: false, session_id: null });
    await ingest();
    expect((await summary(1)).loops).toEqual([{ loopId, rounds: 1 }]);
    expect(reads).toBe(3);
  });

  it('does not serve a summary kept from before the retention pass removed the run', async () => {
    stageRun(1);
    await boot();
    expect((await summary(1)).status).toBe('ok');
    await pastTheLimit();
    await ingest();
    expect(await summary(1)).toMatchObject({ status: 'removed', totals: null });
  });

  it('does not serve a summary kept from before a removal that committed and lost its answer', async () => {
    stageRun(1);
    await boot();
    expect((await summary(1)).status).toBe('ok');
    await pastTheLimit();
    loseRemovalAnswer = true;
    await ingest();
    expect(loseRemovalAnswer).toBe(false);
    expect(await summary(1)).toMatchObject({ status: 'removed', totals: null });
  });

  it('never keeps a filtered, ranged, missing or failed answer', async () => {
    stageRun(1);
    await boot();
    for (const [n, query] of [[1, '?attempts=1'], [1, '?dim=bugs'], [1, '?last=2'], [2, '']] as const) {
      reads = 0;
      await summary(n, query);
      await summary(n, query);
      expect([query, reads]).toEqual([query, 2]);
    }
    failure = Object.assign(new Error('canceling statement'), { code: '57014' });
    await get(url(1)).expect(503);
    failure = undefined;
    reads = 0;
    await summary(1);
    expect(reads).toBe(1);
  });

  it('keeps 32 runs, dropping the least recently used', async () => {
    const files = Array.from({ length: 33 }, (_, i) => ({
      file: `2026-11-01-audit-${i + 2}.json`,
      run: runAt(`20261101T0900${String(i).padStart(2, '0')}-abc1234`, { tier: 'deep', commit: COMMIT, evidenceId: uuid(100 + i) })
    }));
    rmSync(repo, { recursive: true });
    repo = makeRepo(home, 'repo', files);
    files.forEach((f, i) => stagePackage('run', `run-${uuid(100 + i)}`, batch(uuid(100 + i), f.run.runId)));
    await boot();
    const one = (i: number) => get(`/api/rows/${rowId(repo)}/coverage/${files[i].run.runId}`).expect(200);
    for (let i = 0; i < 32; i += 1) await one(i);
    await one(0); // now the most recently used
    await one(32); // drops run 1
    reads = 0;
    await one(0);
    expect(reads).toBe(0);
    await one(1);
    expect(reads).toBe(1);
  });

  it('does not store a summary whose read began before the ingester applied the run again', async () => {
    stageRun(1);
    await boot();
    const aggregator = app!.get<Aggregator>(AGGREGATOR);
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const aggregating = new Promise<void>((resolve) => (reached = resolve));
    const spy = jest.spyOn(aggregator, 'summarize').mockImplementationOnce(async (facts, filters) => {
      reached();
      await held;
      return inProcess.summarize(facts, filters);
    });
    const first = summary(1);
    await aggregating;
    stageRun(1); // identical facts: applied again, as "unchanged"
    await ingest();
    release();
    await first;
    reads = 0;
    await summary(1);
    expect(reads).toBe(1);
    spy.mockRestore();
  });
});

describe('the database', () => {
  const fails = async (code: string) => {
    const res = await get(url(1)).expect(503);
    expect(res.body).toEqual({ message: expect.any(String), code });
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|evidence\.|secret|canceling/);
  };

  it.each([
    ['a statement timeout', Object.assign(new Error('canceling statement'), { code: '57014' }), 'busy'],
    ['a read timeout', new Error('Query read timeout'), 'busy'],
    ['a saturated pool', new Error('timeout exceeded when trying to connect'), 'busy'],
    ['any other failure', new Error('SELECT secret FROM evidence.runs at /var/lib'), 'unavailable']
  ])('answers %s with a typed 503 and no driver text', async (_what, error, code) => {
    await boot();
    failure = error;
    await fails(code);
  });

  const internal = async () => {
    const res = await get(url(1)).expect(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
  };

  it('answers a bug as a bug, not as an outage', async () => {
    await boot();
    broken = true;
    await internal();
  });

  it('answers a queue it cannot read with an error, not as a run with no history', async () => {
    await boot();
    await app!.get(IngestService).onModuleDestroy();
    rmSync(join(home, 'coverage', 'pending'), { recursive: true, force: true });
    mkdirSync(join(home, 'coverage'), { recursive: true });
    writeFileSync(join(home, 'coverage', 'pending'), 'not a folder');
    await internal();
  });

  it('not configured: 503, and the app serves everything else', async () => {
    app = await bootApp({ AM_HOME: home });
    await fails('not-configured');
    await get('/api/rows').expect(200);
    await get(`/api/rows/${rowId(repo)}/runs/${runId(1)}`).expect(200);
  });

  it('down: 503 unavailable, and the app serves everything else', async () => {
    const refuse = () => Promise.reject(new Error('connect ECONNREFUSED'));
    app = await bootApp({ AM_HOME: home, db: { query: refuse, tx: refuse } });
    await fails('unavailable');
    await get('/api/rows').expect(200);
  });

  it('newer schema: 200 typed unsupported-schema', async () => {
    await boot();
    await app!.close();
    await db.exec('UPDATE evidence.schema_version SET version = 99');
    app = await bootApp({ AM_HOME: home, db: watched() });
    expect(await summary(1)).toMatchObject({
      status: 'unsupported-schema', code: 'unsupported-schema', anchorRunId: runId(1), totals: null, preview: null, runs: { included: [], missing: [] },
      signals: { missing_evidence: 0 }
    });
  });

  it('the row, state, run, report and trends endpoints never reach it', async () => {
    await boot();
    await app!.get(IngestService).onModuleDestroy();
    const used: string[] = [];
    const forbidden: Sql = {
      query: (text) => (used.push(text), Promise.reject(new Error('queried'))),
      tx: () => (used.push('tx'), Promise.reject(new Error('queried')))
    };
    const spy = jest.spyOn(app!.get(DbService), 'sql').mockReturnValue(forbidden);
    const base = `/api/rows/${rowId(repo)}`;
    for (const path of ['/api/rows', `${base}/state`, `${base}/runs`, `${base}/runs/${runId(1)}`, `${base}/trends?last=all`]) await get(path).expect(200);
    await get(`${base}/runs/${runId(1)}/report`).expect(404);
    expect(used).toEqual([]);
    // The control: the coverage route does.
    await get(url(1)).expect(503);
    expect(used.length).toBeGreaterThan(0);
    spy.mockRestore();
  });
});
