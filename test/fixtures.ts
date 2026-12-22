import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';

import type { Grade, Run } from '../shared/types';
import { AppModule } from '../server/src/app.module';
import { APP_OPTIONS, configureApp } from '../server/src/app.setup';
import { ReadGate, type ReadLimits } from '../server/src/coverage/gate';
import { DB_DEPS, DbService, type DbDeps } from '../server/src/db/db.service';
import type { Sql } from '../server/src/db/sql';
import { REPO_ROOT } from '../server/src/skill/skill';
import { BANDS } from './bands';
import { listenLoopback } from './listen-loopback';

/** A fresh temp `AM_HOME`, realpath'd (macOS tmpdir is a symlink). */
export function makeHome(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'am-home-')));
}

/** Writes `<home>/registry.json`: the entries wrapped as a schema-1 registry, or a raw string verbatim. */
export function writeRegistry(home: string, entries: object[] | string): void {
  mkdirSync(home, { recursive: true });
  const body = typeof entries === 'string' ? entries : JSON.stringify({ schema: 1, repos: entries }, null, 2) + '\n';
  writeFileSync(join(home, 'registry.json'), body);
}

/** Creates `<root>/<name>/audits/` holding one file per record (a run object, or `raw` text) plus empty `mdFiles`; returns the folder's realpath. */
export function makeRepo(root: string, name: string, records: { file: string; run?: object; raw?: string }[], mdFiles: string[] = []): string {
  const audits = join(root, name, 'audits');
  mkdirSync(audits, { recursive: true });
  for (const r of records) writeFileSync(join(audits, r.file), r.raw ?? JSON.stringify(r.run, null, 2) + '\n');
  for (const f of mdFiles) writeFileSync(join(audits, f), '');
  return realpathSync(join(root, name));
}

/** A deep clone of the skill's fixture run record. */
export function baseRun(): Run {
  return JSON.parse(readFileSync(join(REPO_ROOT, 'skills/audit/test/fixture-report/run.json'), 'utf8')) as Run;
}

/** The base run under another `runId`, with every finding re-ided to `F-<runId>-<n>`. */
export function runAt(runId: string, overrides: Partial<Run> = {}): Run {
  const run = baseRun();
  run.runId = runId;
  run.findings.forEach((f, i) => {
    f.id = `F-${runId}-${i + 1}`;
  });
  return { ...run, ...overrides };
}

/** The band's letter for a score, from `test/bands.ts` (pinned to `grade.mjs` `BANDS` by the meta e2e suite), not cut-offs of its own. */
const letter = (score: number): Grade => (BANDS.find((b) => score >= b.min) as { letter: Grade }).letter;

/**
 * The base run under `runId`, measuring exactly the dimensions `scores` names (each stored with its score, its band's letter and zero counts) and skipping
 * those `skipped` names. The record carries a score key on `overall`, so the board reads it as stored and does not regrade it.
 */
export function measuredRun(runId: string, scores: Record<string, number>, skipped: { dim: string; reason: string }[] = [], overrides: Partial<Run> = {}): Run {
  const run = runAt(runId);
  run.dims = { run: Object.keys(scores), skipped };
  run.dimensions = Object.fromEntries(Object.entries(scores).map(([d, score]) => [d, { grade: letter(score), score, C: 0, I: 0, M: 0 }]));
  run.overall = { grade: null, bump: false, score: null };
  return { ...run, ...overrides };
}

/** Only what `validateRun` checks. */
export function strippedRun(): Run {
  return {
    schema: 1,
    runId: '20261130T090000-abc1234',
    date: '2026-11-30',
    dims: { run: ['fe-be'], skipped: [] },
    dimensions: {},
    findings: [{ id: 'F-1', status: 'new', severity: 'Minor', dimensions: ['fe-be'] }]
  };
}

/**
 * Boots the app on 127.0.0.1 with `AM_HOME` / `AM_PROJECTS_ROOT` set. Services read both per request, so the values stay in `process.env` until the app is
 * closed; `app.close()` restores the previous values. `AM_PG_URL` is cleared for that long, so a developer's database never reaches a test: the app has
 * one only when `db` is given, and then boot waits for every registered subsystem's first check unless `waitForDb` is false.
 */
export async function bootApp(
  env: { AM_HOME: string; AM_PROJECTS_ROOT?: string; db?: Sql; waitForDb?: boolean; limits?: ReadLimits }
): Promise<NestExpressApplication> {
  const keys = ['AM_HOME', 'AM_PROJECTS_ROOT', 'AM_PG_URL'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const restore = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  delete process.env.AM_PG_URL;
  process.env.AM_HOME = env.AM_HOME;
  if (env.AM_PROJECTS_ROOT !== undefined) process.env.AM_PROJECTS_ROOT = env.AM_PROJECTS_ROOT;
  const db = env.db;
  const deps: DbDeps = db ? { env: { AM_PG_URL: 'postgres://unused' }, makeSql: () => db } : { env: {} };
  let app: NestExpressApplication | undefined;
  try {
    const builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(DB_DEPS).useValue(deps);
    if (env.limits) builder.overrideProvider(ReadGate).useValue(new ReadGate(env.limits));
    const moduleRef = await builder.compile();
    app = moduleRef.createNestApplication<NestExpressApplication>(APP_OPTIONS);
    configureApp(app);
    await app.init();
    if (db && env.waitForDb !== false) {
      const service = app.get(DbService);
      await Promise.all(service.names().map((name) => service.check(name)));
    }
    await listenLoopback(app);
  } catch (err) {
    // A failed boot never returns an app to close, so release whatever was started and restore the env here.
    try {
      await app?.close().catch(() => undefined);
    } finally {
      restore();
    }
    throw err;
  }
  const close = app.close.bind(app);
  // Closed first: background work in flight reads `amHome()` when it runs, and must not find the developer's.
  app.close = async () => {
    try {
      await close();
    } finally {
      restore();
    }
  };
  return app;
}
