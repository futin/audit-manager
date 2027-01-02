import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageCurrent, CoverageFile, CoverageFiles } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { AGGREGATOR, type Aggregator } from '../../server/src/coverage/aggregator';
import { DEFAULT_LIMITS, type ReadLimits } from '../../server/src/coverage/gate';
import { IngestService } from '../../server/src/coverage/ingest';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { type Batch, batch, COMMIT, loadStage, previewed, removeEvidence, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';

/** `GET rows/:id/coverage/current` and its files: the window, how its evidence states and the row limit show, and what each route answers and refuses. */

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
  jest.restoreAllMocks();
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

  it('says how many files the next audit reads, counting one two dimensions pick once', async () => {
    upTo(1);
    const facts = previewed(uuid(1), runId(1));
    facts.dimensions.push({ phase: 'next', dim: 'security', mode: 'full', census_only: false });
    facts.decisions.push(
      { phase: 'next', dim: 'security', file_id: 1, bucket: 'changed', budget_units: 4 },
      { phase: 'next', dim: 'security', file_id: 2, bucket: 'stale', budget_units: 5 },
    );
    stageRun(1, facts);
    await boot();
    const totals = { changed: 1, unread: 1, stale: 1, sample: 1 };
    expect((await current()).preview).toMatchObject({ files: 2, totals });
    const next = await request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/${runId(1)}/next`);
    expect(next.body).toMatchObject({ files: 2, newFiles: 2, totals, transitions: { total: 4 } });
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

  it('names a removed audit of three, and says removed once every one is', async () => {
    const removedAt = '2026-12-28T10:00:00.000Z';
    upTo(3);
    for (const n of [1, 2, 3]) stageRun(n);
    await boot();
    await removeEvidence(sql, uuid(1), removedAt);
    expect(await current()).toMatchObject({
      status: 'partial', code: null, newestRunId: runId(3), totals: { lowerBound: true },
      runs: { included: [runId(3), runId(2)], missing: [{ runId: runId(1), state: 'removed', removedAt }] }
    });
    for (const n of [2, 3]) await removeEvidence(sql, uuid(n), removedAt);
    expect(await current()).toMatchObject({ status: 'removed', code: null, removedAt, newestRunId: null, totals: null, dimensions: [], preview: null });
    expect((await get('/files')).body).toMatchObject({ status: 'removed', items: [], total: 0 });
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

  it('fits none when newer audits without evidence stand before the one over the limit', async () => {
    upTo(3);
    stageRun(1);
    await boot({ rows: R - 1 });
    expect(await current()).toMatchObject({
      status: 'range-too-large', tooLarge: { rows: R, runs: 3, fit: 0 }, runs: { included: [], missing: [{ runId: runId(3) }, { runId: runId(2) }] }
    });
  });

  it('refuses the list and one file of a range too large, loading nothing, and still 404s an unknown key', async () => {
    upTo(1);
    stageRun(1);
    await boot({ rows: R - 1 });
    const refusal = { status: 'range-too-large', code: 'range-too-large', tooLarge: { rows: R, limit: R - 1, runs: 1, fit: 0 } };
    expect((await get('/files').expect(200)).body).toMatchObject({ ...refusal, items: [], total: 0 });
    expect((await get(`/file?file=${uuid(1)}:1`).expect(200)).body).toMatchObject({ ...refusal, path: 'src/a.js', bands: [] });
    expect((await get(`/file?file=${uuid(1)}:9`)).status).toBe(404);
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

describe('lists and one file', () => {
  const key = (n: number, fileId = 1) => `${uuid(n)}:${fileId}`;

  it('lists the files least read first, filtered and paged', async () => {
    upTo(2);
    stageRun(1);
    stageRun(2);
    await boot();
    const all = (await get('/files').expect(200)).body as CoverageFiles;
    expect(all).toMatchObject({ status: 'ok', sort: 'coverage', total: 2 });
    expect(all.items.map((i) => [i.path, i.fileKey, i.coverage, i.runs])).toEqual([['src/b.js', key(2, 2), 0, 0], ['src/a.js', key(2), 1, 2]]);
    expect(JSON.stringify(all)).not.toContain(home);
    const one = (await get('/files?dim=bugs&signal=stuck&q=A.JS&sort=path&offset=0&limit=1').expect(200)).body as CoverageFiles;
    expect(one).toMatchObject({ total: 1, limit: 1, items: [{ path: 'src/a.js', signalReason: 'unread_twice' }] });
  });

  it('names the evidence a page was computed from, and another one once a second audit is ingested', async () => {
    upTo(2);
    stageRun(1);
    await boot();
    const snapshot = async (query = '') => ((await get(`/files${query}`).expect(200)).body as CoverageFiles).snapshot;
    const before = await snapshot('?limit=1');
    expect(before).toMatch(/^[0-9a-f]{16}$/);
    expect(await snapshot('?limit=1&offset=1')).toBe(before);
    stageRun(2);
    await app!.get(IngestService).tick();
    const after = await snapshot('?limit=1&offset=1');
    expect(after).toMatch(/^[0-9a-f]{16}$/);
    expect(after).not.toBe(before);
  });

  it.each<[string, (of: string) => string]>([['every audit', () => 'current'], ['one run', (id) => id]])(
    'names other evidence for %s once a stored run is of another revision',
    async (_, route) => {
      upTo(1);
      stageRun(1);
      await boot();
      const snapshot = async () =>
        ((await request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/${route(runId(1))}/files`).expect(200)).body as CoverageFiles).snapshot;
      const before = await snapshot();
      expect(await snapshot()).toBe(before);
      await db.exec('UPDATE evidence.runs SET revision = revision + 1');
      expect(await snapshot()).not.toBe(before);
    }
  );

  it('gives one version read in two audits both of their reads', async () => {
    upTo(2);
    stageRun(1);
    stageRun(2);
    await boot();
    const found = (await get(`/file?file=${key(2)}&lo=1&hi=10`).expect(200)).body as CoverageFile;
    expect(found).toMatchObject({ status: 'ok', path: 'src/a.js', bands: [{ lo: 1, hi: 10, occurrences: 2, runs: 2 }] });
    expect(found.events.items.map((ev) => ev.runId)).toEqual([runId(1), runId(2)]);
    expect(found.commit).toBe(COMMIT);
    expect(JSON.stringify(found)).not.toContain(home);
  });

  it('answers 404 for an unknown key, an unknown row and the key of a report outside the window', async () => {
    reports(...Array.from({ length: 11 }, (_, i) => deep(i + 1)));
    stageRun(1);
    stageRun(11);
    await boot();
    for (const suffix of ['/file', '/file/source']) {
      for (const file of [key(11, 9), key(1), key(12)]) {
        const res = await get(`${suffix}?file=${file}`);
        expect([suffix, file, res.status, res.body.code]).toEqual([suffix, file, 404, 'no-such-file']);
      }
    }
    for (const suffix of ['/files', `/file?file=${key(11)}`, `/file/source?file=${key(11)}`]) {
      const res = await request(app!.getHttpServer()).get(`/api/rows/nope/coverage/current${suffix}`);
      expect([suffix, res.status, res.body.code]).toEqual([suffix, 404, 'no-such-repo']);
    }
  });

  it('serves the bytes of a version only an older audit holds, from that audit’s commit', async () => {
    reports(deep(1), deep(2));
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const texts = ['const one = 1;\n', 'const two = 2;\n'];
    const commits = texts.map((text) => {
      writeFileSync(join(repo, 'src/a.js'), text);
      git('add', 'src/a.js');
      git('commit', '-qm', 'a');
      return git('rev-parse', 'HEAD');
    });
    reports(deep(1, { commit: commits[0] }), deep(2, { commit: commits[1] }));
    [1, 2].forEach((n) => {
      const facts = batch(uuid(n), runId(n), { commit_sha: commits[n - 1] });
      Object.assign(facts.files[0], { lines: 1, byte_sha256: createHash('sha256').update(texts[n - 1]).digest('hex') });
      stageRun(n, facts);
    });
    await boot();
    for (const n of [1, 2]) {
      const res = await get(`/file/source?file=${key(n)}`).expect(200);
      expect([res.text, res.headers['content-type'], res.headers['cache-control']]).toEqual([texts[n - 1], 'text/plain; charset=utf-8', 'no-store']);
    }
    // The version whose bytes are not those of the digest.
    expect((await get(`/file/source?file=${key(2, 2)}`).expect(200)).body).toEqual({ state: 'mismatch' });
  });
});

describe('a window cut by the row limit', () => {
  it('resolves no key of an audit left out, on the file or its source', async () => {
    upTo(2);
    stageRun(1);
    stageRun(2);
    await boot({ rows: R });
    for (const suffix of ['/file', '/file/source']) {
      const answered = await Promise.all([1, 2].map(async (n) => (await get(`${suffix}?file=${uuid(n)}:1`)).status));
      expect([suffix, ...answered]).toEqual([suffix, 404, 200]);
    }
  });

  it('serves no source when not even the newest audit fits', async () => {
    upTo(1);
    stageRun(1);
    await boot({ rows: R - 1 });
    const res = await get(`/file/source?file=${uuid(1)}:1`);
    expect([res.status, res.body.code]).toEqual([404, 'no-such-file']);
  });
});

describe('the file routes', () => {
  const key = `${uuid(1)}:1`;
  const routes = ['/files', `/file?file=${key}`, `/file/source?file=${key}`];

  beforeEach(() => {
    upTo(1);
    stageRun(1);
  });

  it('refuses unknown parameters and signals', async () => {
    await boot();
    const bad = [
      '/files?signal=nonsense', '/files?signal=overlap', '/files?last=2', '/files?dim=nope', '/files?limit=251', `/file?file=${key}&dim=bugs`,
      '/file', '/file?path=src/a.js', `/file/source?file=${key}&path=src/a.js`, '/file/source?file=src/a.js',
    ];
    for (const query of bad) {
      const res = await get(query);
      expect([query, res.status, res.body.code]).toEqual([query, 400, 'invalid-filter']);
    }
  });

  it('answers a broken database, a missing one and a full gate with the typed 503s', async () => {
    await boot();
    const codes = async () => Promise.all(routes.map(async (r) => [(await get(r)).status, (await get(r)).body.code]));
    failure = new Error('SELECT secret');
    expect(await codes()).toEqual(routes.map(() => [503, 'unavailable']));
    failure = undefined;
    await boot({ active: 0, waiting: 0 });
    expect(await codes()).toEqual(routes.map(() => [503, 'busy']));
    await app!.close();
    app = await bootApp({ AM_HOME: home });
    expect(await codes()).toEqual(routes.map(() => [503, 'not-configured']));
  });

  it('answers a newer schema as unsupported', async () => {
    await boot();
    await app!.close();
    await db.exec('UPDATE evidence.schema_version SET version = 99');
    app = await bootApp({ AM_HOME: home, db: watched() });
    const answered = await Promise.all(routes.map(async (r) => (await get(r).expect(200)).body));
    expect(answered[0]).toMatchObject({ status: 'unsupported-schema', items: [] });
    expect(answered[1]).toMatchObject({ status: 'unsupported-schema', fileKey: key, bands: [] });
    expect(answered[2]).toEqual({ state: 'unsupported-schema', code: 'unsupported-schema' });
  });

  it('answers a row with no deep report as missing', async () => {
    reports(deep(1, { tier: 'quick' }));
    await boot();
    expect((await get('/files').expect(200)).body).toMatchObject({ status: 'missing', items: [], total: 0 });
    expect((await get(`/file?file=${key}`)).status).toBe(404);
  });
});

describe('answers of an unchanged window', () => {
  const listed = async (suffix: string) => (await get(suffix).expect(200)).body as CoverageFiles;
  /** What `read` answers, and how many statements that read evidence rows it took. */
  const costing = async <T>(read: () => Promise<T>): Promise<[T, number]> => {
    const before = loaded().length;
    return [await read(), loaded().length - before];
  };

  beforeEach(() => {
    upTo(2);
    stageRun(1);
  });

  it.each([['the summary', ''], ['a files list', '/files?sort=path']])('gives %s again from the kept answer, loading nothing', async (_, suffix) => {
    await boot();
    const [first, cost] = await costing(() => listed(suffix));
    expect(cost).toBeGreaterThan(0);
    expect(await costing(() => listed(suffix))).toEqual([first, 0]);
  });

  it('keeps an answer for its own query only', async () => {
    await boot();
    const first = await listed('/files?sort=path');
    const [next, cost] = await costing(() => listed('/files?sort=path&offset=1'));
    expect(cost).toBeGreaterThan(0);
    expect(next.items).toEqual(first.items.slice(1));
    // The two routes do not answer for each other either.
    expect((await costing(current))[1]).toBeGreaterThan(0);
  });

  it('keeps a refusal for size too, and gives it again as it was', async () => {
    await boot({ rows: R - 1 });
    const first = await listed('/files');
    expect(first).toMatchObject({ status: 'range-too-large', tooLarge: { rows: R } });
    expect(await listed('/files')).toEqual(first);
    expect(statements.filter(([text]) => text.startsWith('SELECT count'))).toHaveLength(1);
  });

  it('names an audit rejected since, without an ingest', async () => {
    await boot();
    expect((await current()).runs.missing).toMatchObject([{ runId: runId(2), state: 'missing' }]);
    reject(2, 'invalid-facts');
    expect((await current()).runs.missing).toMatchObject([{ runId: runId(2), state: 'rejected', code: 'invalid-facts' }]);
  });

  it('answers anew once an audit is ingested, a revision raised or the evidence removed', async () => {
    await boot();
    expect((await current()).runs.included).toEqual([runId(1)]);
    stageRun(2);
    await app!.get(IngestService).tick();
    const both = await current();
    expect(both.runs.included).toEqual([runId(2), runId(1)]);
    await db.exec('UPDATE evidence.runs SET revision = revision + 1');
    const raised = await current();
    expect(raised.snapshot).toMatch(/^[0-9a-f]{16}$/);
    expect(raised.snapshot).not.toBe(both.snapshot);
    for (const n of [1, 2]) await removeEvidence(sql, uuid(n), '2026-12-28T10:00:00.000Z');
    expect(await current()).toMatchObject({ status: 'removed', totals: null });
  });

  it('still answers the typed 503s of a broken database and of a full gate after a kept answer', async () => {
    const limits: ReadLimits = { ...DEFAULT_LIMITS };
    app = await bootApp({ AM_HOME: home, db: watched(), limits });
    await app.get(IngestService).tick();
    await current();
    failure = new Error('SELECT secret');
    expect((await get().expect(503)).body.code).toBe('unavailable');
    failure = undefined;
    Object.assign(limits, { active: 0, waiting: 0 });
    expect((await get().expect(503)).body.code).toBe('busy');
  });
});

describe('the read slot is held while the answer is added up', () => {
  /** The next call of `kind` starts, says so, and waits to be let go. */
  function heldUp(kind: keyof Aggregator) {
    const aggregator = app!.get<Aggregator>(AGGREGATOR);
    const real = aggregator[kind] as (...args: unknown[]) => Promise<unknown>;
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const gone = new Promise<void>((resolve) => (release = resolve));
    jest.spyOn(aggregator, kind).mockImplementationOnce((async (...args: unknown[]) => {
      started();
      await gone;
      return real(...args);
    }) as never);
    return { begun, release };
  }
  beforeEach(async () => {
    upTo(1);
    stageRun(1);
    await boot({ active: 1, waiting: 0 });
  });

  it.each<[string, keyof Aggregator, string, string]>([
    ['the current summary', 'current', 'current', 'current/files'],
    ['the current files list', 'currentFiles', 'current/files', 'current'],
    ['one run’s summary', 'summarize', runId(1), `${runId(1)}/files`],
    ['one run’s files list', 'files', `${runId(1)}/files`, runId(1)]
  ])('by %s: another read is busy until it ended', async (_, kind, path, other) => {
    const ask = (of: string) => request(app!.getHttpServer()).get(`/api/rows/${rowId(repo)}/coverage/${of}`);
    const { begun, release } = heldUp(kind);
    const first = ask(path).then((res) => res.status);
    await begun;
    const second = await ask(other);
    release();
    expect([second.status, second.body.code]).toEqual([503, 'busy']);
    expect(await first).toBe(200);
    expect((await ask(other)).status).toBe(200);
  });

  it.each<[keyof Aggregator, string]>([['current', ''], ['currentFiles', '/files']])('a failing %s gives it back, and keeps no answer', async (kind, suffix) => {
    jest.spyOn(app!.get<Aggregator>(AGGREGATOR), kind).mockRejectedValueOnce(new Error('a bug') as never);
    expect((await get(suffix)).status).toBe(500);
    expect((await get(suffix)).status).toBe(200);
  });
});
