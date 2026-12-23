import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { CoverageFile, CoverageFiles, CoverageNext, CoverageSummary } from '../../shared/coverage';
import type { Run } from '../../shared/types';
import { IngestService } from '../../server/src/coverage/ingest';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { REPO_ROOT } from '../../server/src/skill/skill';
import { resetDb } from '../db';
import { batch, type Batch, COMMIT, loadStage, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, makeRepo, runAt, writeRegistry } from '../fixtures';

/**
 * The release proof of the read-only coverage API: hand-computed numbers, the skill's own missing-shard run and verification command, and the failure
 * states no other suite asks every route about. Evidence reaches the database only as a staged package through the real ingester.
 */

const runId = (n: number) => `2026120${n}T090000-abc1234`;
const deep = (n: number, over: Partial<Run> = {}): Run => runAt(runId(n), { tier: 'deep', scope: '.', commit: COMMIT, evidenceId: uuid(n), ...over });

type Scenario = {
  buildMissingShardScenario(home: string): Promise<{ runId: string; evidenceId: string }>;
  runObservedScenario(opts: { root: string; amHome: string }): Promise<{
    runId: string; evidenceId: string; repo: string; node(script: string, args: string[], opts?: object): string;
  }>;
};

/** The skill scenarios run its real scripts as child processes: a few seconds on an idle machine, over the default 30 s on a loaded one. */
const SCENARIO_TIMEOUT_MS = 120_000;

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let scenario: Scenario;
let app: NestExpressApplication | undefined;
let home: string;

beforeAll(async () => {
  stage = await loadStage();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<Scenario>;
  scenario = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/test/fixture-observability/scenario.mjs')).href);
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await resetDb(db);
  home = makeHome();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(home, { recursive: true, force: true });
});

afterAll(async () => {
  await db.close();
});

/** Registers one repo as the only row. */
function register(repo: string): void {
  writeRegistry(home, [{ path: repo, scope: '.', name: 'repo', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
}

/** A registered repo with the two reports `runId(1)` and `runId(2)`. */
function twoRuns(): string {
  const repo = makeRepo(home, 'repo', [1, 2].map((n) => ({ file: `2026-12-0${n}-audit.json`, run: deep(n) })));
  register(repo);
  return repo;
}

const stageRun = (repo: string, n: number, facts: Batch) =>
  stage.stagePackage(home, { kind: 'run', name: `run-${uuid(n)}`, projectKey: stage.projectKey(repo, '.'), scope: '.', facts });

/** Boots over the database and applies whatever is staged; twice, as the first tick may join a scan that began before the last package. */
async function boot(): Promise<void> {
  app = await bootApp({ AM_HOME: home, db: sql });
  await app.get(IngestService).tick();
  await app.get(IngestService).tick();
}

const get = (path: string) => request(app!.getHttpServer()).get(path);
const route = (repo: string, run: string, suffix: string) => `/api/rows/${rowId(repo)}/coverage/${run}${suffix}`;

async function answer<T>(repo: string, run: string, suffix = ''): Promise<T> {
  const res = await get(route(repo, run, suffix));
  expect([suffix, res.status, res.body.message]).toEqual([suffix, 200, undefined]);
  return res.body as T;
}

const fileSuffix = (key: string, query = '') => `/file?file=${encodeURIComponent(key)}${query}`;

/**
 * The spec's golden example as evidence: one 200-line file, assigned to two shards of `bugs`; shard 1 reads 1–100 and 50–150, shard 2 reads 1–100.
 * `calls` replaces those reads as `[agent, lo, hi]`.
 */
function golden(n: number, calls: [number, number, number][] = [[1, 1, 100], [1, 50, 150], [2, 1, 100]], sha = '1'.repeat(64)): Batch {
  const facts = batch(uuid(n), runId(n));
  facts.files = [{ file_id: 1, path: 'src/a.js', lines: 200, version: `v-${sha[0]}`, byte_sha256: sha, inventory_state: 'scoped', version_state: 'confirmed' }];
  facts.decisions = [{ phase: 'actual', dim: 'bugs', file_id: 1, bucket: 'unread', budget_units: 200 }];
  facts.shards = [1, 2].map((k) => ({ phase: 'actual', dim: 'bugs', k, dispatch_bytes: 100 }));
  facts.assignments = [1, 2].map((k) => ({ phase: 'actual', dim: 'bugs', k, file_id: 1, position: 1 }));
  facts.agents = [1, 2].map((k) => ({ agent_id: `agent-${k}`, role: 'auditor', dim: 'bugs', k, attempt: 1, accepted: true, status: 'captured' }));
  const of = (i: number) => ({ agent_id: `agent-${calls[i][0]}`, tool_id: `t${i}` });
  facts.events = calls.map((_, i) => ({ ...of(i), ordinal: i + 1, tool_kind: 'Read', outcome: 'ok' }));
  facts.event_files = calls.map((_, i) => ({ ...of(i), file_id: 1, kind: 'read' }));
  facts.spans = calls.map(([, lo, hi], i) => ({ ...of(i), fragment: 1, file_id: 1, lo, hi, confidence: 'observed' }));
  return facts;
}

/** A band as `[lo, hi, occurrences, runs, readers]`, readers as `label×count`. */
const bands = (file: CoverageFile) =>
  file.bands.map((b) => [b.lo, b.hi, b.occurrences, b.runs, b.readers.map((r) => `${r.reader}×${r.occurrences}`)]);

describe('the golden example', () => {
  it('one run: T=301, U=150, R=151, banded with each reader', async () => {
    const repo = twoRuns();
    stageRun(repo, 1, golden(1));
    await boot();
    const summary = await answer<CoverageSummary>(repo, runId(1));
    expect(summary).toMatchObject({
      status: 'ok', totals: { lines: 200, occurrences: 301, uniqueLines: 150, repeated: 151, coverage: 0.75, repeatShare: 151 / 301, lowerBound: false }
    });
    expect(bands(await answer<CoverageFile>(repo, runId(1), fileSuffix(`${uuid(1)}:1`)))).toEqual([
      [1, 49, 2, 1, ['bugs · 1×1', 'bugs · 2×1']],
      [50, 100, 3, 1, ['bugs · 1×2', 'bugs · 2×1']],
      [101, 150, 1, 1, ['bugs · 1×1']],
      [151, 200, 0, 0, []]
    ]);
  });

  it('a second run reading 1–10 of the same version: T=311, R=161, and only 1–10 have two runs', async () => {
    const repo = twoRuns();
    stageRun(repo, 1, golden(1));
    stageRun(repo, 2, golden(2, [[1, 1, 10]]));
    await boot();
    expect((await answer<CoverageSummary>(repo, runId(2), '?last=2')).totals).toMatchObject({
      lines: 200, occurrences: 311, uniqueLines: 150, repeated: 161, runs: 2
    });
    expect(bands(await answer<CoverageFile>(repo, runId(2), fileSuffix(`${uuid(2)}:1`, '&last=2')))).toEqual([
      [1, 10, 3, 2, ['bugs · 1×2', 'bugs · 2×1']],
      [11, 49, 2, 1, ['bugs · 1×1', 'bugs · 2×1']],
      [50, 100, 3, 1, ['bugs · 1×2', 'bugs · 2×1']],
      [101, 150, 1, 1, ['bugs · 1×1']],
      [151, 200, 0, 0, []]
    ]);
  });

  it('a changed byte makes the second run a separate version', async () => {
    const repo = twoRuns();
    stageRun(repo, 1, golden(1));
    stageRun(repo, 2, golden(2, [[1, 1, 10]], '2'.repeat(64)));
    await boot();
    const anchor = await answer<CoverageSummary>(repo, runId(2), '?last=2');
    expect(anchor).toMatchObject({
      versions: { listed: 1, paths: 1 }, totals: { lines: 200, occurrences: 10, uniqueLines: 10, repeated: 0 },
      otherVersions: { occurrences: 301, uniqueLines: 150 }
    });
    const all = await answer<CoverageSummary>(repo, runId(2), '?last=2&versions=all');
    expect(all).toMatchObject({ versions: { listed: 2, paths: 1, changedPaths: 1 }, totals: { lines: 400, occurrences: 311, uniqueLines: 160 } });
    const rows = (await answer<CoverageFiles>(repo, runId(2), '/files?last=2&versions=all&sort=repeats')).items;
    expect(rows.map((i) => [i.fileKey, i.repeated, i.runs, i.versionTag === null])).toEqual([
      [`${uuid(1)}:1`, 151, 1, false],
      [`${uuid(2)}:1`, 0, 1, false]
    ]);
  });
});

/** `batch` as a finished run that sampled `src/a.js` (read before, read again) and left `src/b.js` assigned and unread, with its ledger outcome. */
function sampled(): Batch {
  const facts = batch(uuid(1), runId(1));
  facts.decisions = [
    {
      phase: 'actual', dim: 'bugs', file_id: 1, bucket: 'sample', initial_reason: 'sample', prior_kind: 'read', prior_version: 'v1',
      budget_units: 10,
      expected_disposition: 'read', resulting_kind: 'read', ledger_lines: 10
    },
    {
      phase: 'actual', dim: 'bugs', file_id: 2, bucket: 'unread', initial_reason: 'unread', budget_units: 20, expected_disposition: 'absent',
      resulting_kind: null, ledger_lines: 0
    }
  ];
  return facts;
}

describe('a missed assignment beside a correctly classified sample', () => {
  it('names the missed file and only it, and reports the sample as planned, read and credited', async () => {
    const repo = twoRuns();
    stageRun(repo, 1, sampled());
    await boot();
    const summary = await answer<CoverageSummary>(repo, runId(1));
    expect(summary).toMatchObject({
      status: 'ok', totals: { assignedWithoutRead: { count: 1, targetsWithTrace: 2, targets: 2 } },
      signals: { assigned_no_read: 1, reassigned_unchanged: 1, ledger_discrepancy: 0, missing_evidence: 0 }
    });
    expect(summary.dimensions[0].shards[0]).toMatchObject({ trace: 'complete', missedTargets: 1 });
    const missed = (await answer<CoverageFiles>(repo, runId(1), '/files?signal=assigned_no_read')).items;
    expect(missed.map((i) => [i.path, i.signalReason, i.calls, i.uniqueLines])).toEqual([['src/b.js', 'no_observed_read', 0, 0]]);
    expect(bands(await answer<CoverageFile>(repo, runId(1), fileSuffix(`${uuid(1)}:2`)))).toEqual([[1, 20, 0, 0, []]]);

    // The sample is of the version read before, so it also counts as reassigned unchanged, with the sample as its cause.
    const again = (await answer<CoverageFiles>(repo, runId(1), '/files?signal=reassigned_unchanged')).items;
    expect(again.map((i) => [i.path, i.signalReason, i.signalCause, i.signalUnits])).toEqual([['src/a.js', 'sample', null, expect.any(Number)]]);

    const [sample] = (await answer<CoverageFiles>(repo, runId(1), '/files?q=a.js')).items;
    expect(sample).toMatchObject({
      uniqueLines: 10, coverage: 1, plan: [{ dim: 'bugs', shard: 1, bucket: 'sample', reason: 'sample' }],
      credit: [{ dim: 'bugs', disposition: 'read', ledgerLines: 10 }]
    });
    expect((await answer<CoverageFile>(repo, runId(1), fileSuffix(sample.fileKey))).history.items).toMatchObject([
      { bucket: 'sample', priorKind: 'read', resultingKind: 'read', expectedDisposition: 'read', ledgerLines: 10 }
    ]);
  });
});

describe('a matching verification', () => {
  it('the command the API answers, run from the audited project, agrees with the saved preview', async () => {
    const root = join(home, 'fixture');
    mkdirSync(root);
    const run = await scenario.runObservedScenario({ root: realpathSync(root), amHome: home });
    register(run.repo);
    await boot();
    const summary = await answer<CoverageSummary>(run.repo, run.runId);
    expect(summary).toMatchObject({ status: 'ok', preview: { status: 'available' }, signals: { missing_evidence: 0 } });
    expect(summary.verificationCommand).toBe(`node "$AUDIT/verify-preview.mjs" . --evidence ${run.evidenceId}`);
    expect((await answer<CoverageNext>(run.repo, run.runId, '/next')).verificationCommand).toBe(summary.verificationCommand);
    const [, script, ...args] = summary.verificationCommand!.split(' ');
    // Throws on any exit code but 0; the scenario's frozen clock keeps the census the same on any day.
    expect(run.node(script.replace(/^"\$AUDIT\/|"$/g, ''), args, { cwd: run.repo })).toMatch(/agrees with the saved preview/);
  }, SCENARIO_TIMEOUT_MS);
});

describe('the missing-shard run of the skill', () => {
  it('answers with the missing-evidence signal on every route, and never as complete', async () => {
    const { runId: run, evidenceId } = await scenario.buildMissingShardScenario(home);
    const repo = realpathSync(join(home, 'fixture-missing-shard', 'repo'));
    register(repo);
    await boot();

    // By hand: the three files of `src/` are 4 + 9 + 9 lines. Architecture and bugs make three reads each, 15 lines apiece, over the same 22 lines.
    const summary = await answer<CoverageSummary>(repo, run);
    expect(summary).toMatchObject({
      status: 'partial', runs: { included: [run], missing: [] }, signals: { missing_evidence: 3, assigned_no_read: 0 },
      totals: {
        lines: 22, uniqueLines: 22, occurrences: 30, repeated: 8, coverage: 1, repeatShare: null, lowerBound: true, calls: 6,
        assignedWithoutRead: { count: 0, targetsWithTrace: 6, targets: 7 }, shards: { expected: 3, complete: 2 }
      }
    });
    const shards = summary.dimensions.flatMap((d) => d.shards.map((s) => [s.dim, s.trace, s.missedTargets]));
    expect(shards).toEqual([['architecture', 'complete', 0], ['bugs', 'complete', 0], ['security', 'missing', null]]);

    // Every line was read by another dimension, and still no file is complete: the security auditor's reads of them are unknown.
    const paths = ['src/parse.js', 'src/server.js', 'src/util.js'];
    const all = await answer<CoverageFiles>(repo, run, '/files?sort=path');
    expect([all.status, all.items.map((i) => [i.path, i.evidence])]).toEqual(['partial', paths.map((p) => [p, 'partial'])]);
    const lost = await answer<CoverageFiles>(repo, run, '/files?signal=missing_evidence&sort=path');
    expect(lost.items.map((i) => [i.path, i.signalReason])).toEqual(paths.map((p) => [p, 'no_accepted_attempt']));
    for (const row of all.items) {
      const detail = await answer<CoverageFile>(repo, run, fileSuffix(row.fileKey));
      expect([row.path, detail.status, detail.evidence.state]).toEqual([row.path, 'partial', 'partial']);
      expect(detail.evidence.missingShards).toEqual([{ runId: run, dim: 'security', shard: 1 }]);
    }
    expect((await answer<CoverageNext>(repo, run, '/next')).status).toBe('partial');

    // The bytes are still the committed ones: a lost transcript says nothing about the source.
    const server = all.items.find((i) => i.path === 'src/server.js')!;
    const source = await get(route(repo, run, `/file/source?file=${encodeURIComponent(server.fileKey)}`));
    expect([source.status, source.text]).toEqual([200, readFileSync(join(repo, 'src/server.js'), 'utf8')]);
    expect(server.fileKey.startsWith(`${evidenceId}:`)).toBe(true);
  }, SCENARIO_TIMEOUT_MS);
});

/** The other routes' cells of the failure states are in coverage.e2e, coverage-views.e2e and coverage-source. */
describe('failure states no other suite asks of these routes', () => {
  const key = `${uuid(1)}:1`;
  const routes = ['', '/files', `/file?file=${key}`, `/file/source?file=${key}`, '/next'];

  async function refused(repo: string, suffix: string, code: string): Promise<void> {
    const res = await get(route(repo, runId(1), suffix));
    expect([suffix, res.status, res.body]).toEqual([suffix, 503, { message: expect.any(String), code }]);
    expect(JSON.stringify(res.body)).not.toMatch(/SELECT|evidence\.|ECONNREFUSED/);
  }

  it.each(['/files', `/file?file=${key}`, '/next'])('database down: GET …%s is 503 unavailable', async (suffix) => {
    const repo = twoRuns();
    const refuse = () => Promise.reject(new Error('connect ECONNREFUSED'));
    app = await bootApp({ AM_HOME: home, db: { query: refuse, tx: refuse } });
    await refused(repo, suffix, 'unavailable');
  });

  it.each(routes.slice(1))('no database set up: GET …%s is 503 not-configured', async (suffix) => {
    const repo = twoRuns();
    app = await bootApp({ AM_HOME: home });
    await refused(repo, suffix, 'not-configured');
  });

  it.each([
    ['a dropped column', 'ALTER TABLE evidence.files DROP COLUMN version_state'],
    ['an empty version table', 'DELETE FROM evidence.schema_version']
  ])('damaged schema (%s): every route answers 200 unsupported-schema, with no numbers', async (_what, damage) => {
    const repo = twoRuns();
    stageRun(repo, 1, batch(uuid(1), runId(1)));
    await boot();
    await app!.close();
    await db.exec(damage);
    app = await bootApp({ AM_HOME: home, db: sql });
    for (const suffix of routes) {
      const body = await answer<{ state?: string; status?: string; code: string; totals?: unknown; items?: unknown[]; bands?: unknown[] }>(
        repo, runId(1), suffix
      );
      const source = suffix.startsWith('/file/source');
      expect([suffix, source ? body.state : body.status, body.code]).toEqual([suffix, 'unsupported-schema', 'unsupported-schema']);
      expect([suffix, body.totals ?? null, body.items ?? [], body.bands ?? []]).toEqual([suffix, null, [], []]);
    }
  });
});
