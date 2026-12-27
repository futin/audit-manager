import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as api from '../../client/src/lib/api';
import { AGENTS_TIMEOUT_MS, SPAWN_TIMEOUT_MS } from '../../server/src/agents/agents.client';
import { DEFAULT_LIMITS } from '../../server/src/coverage/gate';
import { STATEMENT_TIMEOUT_MS } from '../../server/src/coverage/reader';
import { SOURCE_DEADLINE_MS } from '../../server/src/coverage/source';

// A client budget shorter than the slowest answer the server still gives reports the board as down while the server is working, and the typed answer the
// reader should get never arrives. Every budget the client exports has a row here with the server's own sum, so a new one cannot be added without its sum.

const ROOT = join(__dirname, '../..');
const lockWait = async (): Promise<number> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ LOCK_WAIT_MS: number }>;
  return (await importEsm(pathToFileURL(join(ROOT, 'skills/audit/file-lock.mjs')).href)).LOCK_WAIT_MS;
};

/** The wait for a read slot, the read's deadline and the statement running when that passes. */
const DB_READ = DEFAULT_LIMITS.waitMs + DEFAULT_LIMITS.deadlineMs + STATEMENT_TIMEOUT_MS;

/** Per client budget: what it must outwait, and the sum in ms today. */
const SERVER: Record<string, { why: string; now: number; sum(): number | Promise<number> }> = {
  REQUEST_TIMEOUT_MS: { why: 'the wait for the registry lock', now: 2_000, sum: lockWait },
  LAUNCH_TIMEOUT_MS: { why: 'the health and project reads, then the spawn', now: 21_000, sum: () => 2 * AGENTS_TIMEOUT_MS + SPAWN_TIMEOUT_MS },
  COVERAGE_TIMEOUT_MS: { why: 'one read of the evidence database', now: 25_000, sum: () => DB_READ },
  SOURCE_TIMEOUT_MS: { why: 'that read, then the source job', now: 55_000, sum: () => DB_READ + SOURCE_DEADLINE_MS }
};

describe('the client outwaits the server', () => {
  it('every budget the client exports has its server sum here', () => {
    expect(Object.keys(api).filter((name) => name.endsWith('_TIMEOUT_MS')).sort()).toEqual(Object.keys(SERVER).sort());
  });

  it.each(Object.entries(SERVER))('%s', async (name, { now, sum }) => {
    expect(await sum()).toBe(now);
    expect((api as unknown as Record<string, number>)[name]).toBeGreaterThan(now);
  });
});
