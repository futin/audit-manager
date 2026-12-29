import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { NestExpressApplication } from '@nestjs/platform-express';

import * as api from '../../client/src/lib/api';
import { AGENTS_TIMEOUT_MS, SPAWN_TIMEOUT_MS } from '../../server/src/agents/agents.client';
import { DEFAULT_LIMITS } from '../../server/src/coverage/gate';
import { STATEMENT_TIMEOUT_MS } from '../../server/src/coverage/reader';
import { SOURCE_DEADLINE_MS } from '../../server/src/coverage/source';
import { SAVE_LIMIT_MS } from '../../server/src/settings/settings.service';
import { bootApp, makeHome } from '../fixtures';
import { apiRoutes } from './api-routes';

// A client time limit shorter than the slowest answer the server still gives reports the board as down while the server is working, and the typed answer
// the reader should get never arrives. Every route the app serves has a row here with the server's own sum, so none can be added without it. A route that
// gains a wait needs its sum corrected by hand: nothing here can see that.

const ROOT = join(__dirname, '../..');
const lockWait = async (): Promise<number> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ LOCK_WAIT_MS: number }>;
  return (await importEsm(pathToFileURL(join(ROOT, 'skills/audit/file-lock.mjs')).href)).LOCK_WAIT_MS;
};

type LimitName = Extract<keyof typeof api, `${string}_TIMEOUT_MS`>;
/** `limit`: the client's, by name. `why`: what the server may wait for before it answers; `now`: that sum in ms today; `sum`: the same from its constants. */
type Limited = { limit: LimitName; why: string; now: number; sum(): number | Promise<number> };
type Unlimited = { noLimit: string };

/** The wait for a read slot, the read's deadline and the statement running when that passes. */
const DB_READ = DEFAULT_LIMITS.waitMs + DEFAULT_LIMITS.deadlineMs + STATEMENT_TIMEOUT_MS;

const untimed = (why: string): Limited => ({ limit: 'REQUEST_TIMEOUT_MS', why, now: 0, sum: () => 0 });
const FILES = untimed('no timed wait: files are read in one go');
// The wait for a free coverage worker has no limit of its own, so a read behind two slow source reads can still pass this sum.
const COVERAGE: Limited = { limit: 'COVERAGE_TIMEOUT_MS', why: 'one read of the evidence database', now: 25_000, sum: () => DB_READ };
const SOURCE: Limited = { limit: 'SOURCE_TIMEOUT_MS', why: 'that read, then the source job', now: 55_000, sum: () => DB_READ + SOURCE_DEADLINE_MS };

const ROUTES: Record<string, Limited | Unlimited> = {
  'PUT /api/settings': { limit: 'REQUEST_TIMEOUT_MS', why: "the save's own limit, its wait in the queue included", now: 10_000, sum: () => SAVE_LIMIT_MS },
  'GET /api/settings': untimed('no timed wait: answered from memory'),
  'GET /api/agents/health': { limit: 'REQUEST_TIMEOUT_MS', why: 'one health read', now: 3_000, sum: () => AGENTS_TIMEOUT_MS },
  'DELETE /api/registry/:id': { limit: 'REQUEST_TIMEOUT_MS', why: 'the wait for the registry lock', now: 2_000, sum: lockWait },
  'POST /api/rows/:id/live/dismiss': { limit: 'REQUEST_TIMEOUT_MS', why: "the wait for the launch record's lock", now: 2_000, sum: lockWait },
  // For two launches of one repo at the same moment. Each further one that waits adds its two checks, 6 s, so three can still pass the client's 30 s.
  'POST /api/rows/:id/launches': {
    limit: 'LAUNCH_TIMEOUT_MS',
    why: "one earlier launch's health and project reads under the repo's lock, its own two, the spawn, and the lock wait of the write after it",
    now: 29_000,
    sum: async () => 4 * AGENTS_TIMEOUT_MS + SPAWN_TIMEOUT_MS + (await lockWait())
  },
  'GET /api/rows/:id/coverage/current': COVERAGE,
  'GET /api/rows/:id/coverage/current/files': COVERAGE,
  'GET /api/rows/:id/coverage/current/file': COVERAGE,
  'GET /api/rows/:id/coverage/:runId': COVERAGE,
  'GET /api/rows/:id/coverage/:runId/files': COVERAGE,
  'GET /api/rows/:id/coverage/:runId/file': COVERAGE,
  'GET /api/rows/:id/coverage/:runId/next': COVERAGE,
  'GET /api/rows/:id/coverage/current/file/source': SOURCE,
  'GET /api/rows/:id/coverage/:runId/file/source': SOURCE,
  'GET /api/registry': FILES,
  'GET /api/rows': FILES,
  'GET /api/meta': FILES,
  'GET /api/rows/:id/state': FILES,
  'GET /api/rows/:id/runs': FILES,
  'GET /api/rows/:id/runs/:runId': FILES,
  'GET /api/rows/:id/trends': FILES,
  'GET /api/rows/:id/live': FILES,
  'GET /api/rows/:id/runs/:runId/report': { noLimit: 'a link the browser opens itself' },
  'GET /api/releases': { noLimit: "ui-kit's own request, which has no time limit" }
};

const LIMITED = Object.entries(ROUTES).filter((entry): entry is [string, Limited] => 'limit' in entry[1]);

describe('the client outwaits the server', () => {
  it('every API route the app serves has a row here, and every row a route', async () => {
    const app: NestExpressApplication = await bootApp({ AM_HOME: makeHome(), AM_PROJECTS_ROOT: makeHome() });
    try {
      expect(Object.keys(ROUTES).sort()).toEqual(apiRoutes(app).sort());
    } finally {
      await app.close();
    }
  });

  it.each(LIMITED)('%s', async (route, { limit, now, sum }) => {
    const [method, path] = route.split(' ');
    const given = api.timeLimit(method, path.replace(':id', 'a1').replace(':runId', 'r1'));
    expect(await sum()).toBe(now);
    expect(given).toBe(api[limit]);
    expect(given).toBeGreaterThan(now);
  });

  it('only the two requests the client does not send itself have no limit', () => {
    expect(Object.keys(ROUTES).filter((route) => 'noLimit' in ROUTES[route])).toEqual(['GET /api/rows/:id/runs/:runId/report', 'GET /api/releases']);
  });

  it('every limit the client exports is the limit of a route', () => {
    const exported = Object.keys(api).filter((name) => name.endsWith('_TIMEOUT_MS'));
    expect([...new Set(LIMITED.map(([, { limit }]) => limit))].sort()).toEqual(exported.sort());
  });

  it('the client sends every request through lib/api.ts, where its limit is set', () => {
    const src = join(ROOT, 'client/src');
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => /\.[jt]sx?$/.test(file));
    expect(files.filter((file) => /\bfetch\(/.test(readFileSync(join(src, file), 'utf8')))).toEqual([join('lib', 'api.ts')]);
  });
});
