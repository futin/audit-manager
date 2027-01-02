import { PGlite } from '@electric-sql/pglite';

import { evidenceSubsystem } from '../../server/src/coverage/evidence-db';
import { MAX_REMOVED_PER_PASS, retain, UNREGISTERED_GRACE_MS } from '../../server/src/coverage/retention';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { bringUp } from '../../server/src/db/subsystem';
import { type EvidenceSchemaModule, loadSkill } from '../../server/src/skill/skill';
import { KEEP_RUNS } from '../../shared/coverage';
import { resetDb } from '../db';

/** The retention pass against PGlite: which runs lose their detail rows, when, and what stays of them. */
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const DAY = 24 * 60 * 60_000;
const NOW = new Date('2026-12-30T12:00:00.000Z');
const later = (days: number) => new Date(NOW.getTime() + days * DAY);
const uuid = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

let db: PGlite;
let sql: Sql;
let contract: EvidenceSchemaModule;

beforeAll(async () => {
  contract = (await loadSkill()).evidence;
  db = new PGlite();
  sql = pgliteSql(db);
});
beforeEach(async () => {
  await resetDb(db);
  await bringUp(sql, evidenceSubsystem(contract));
});
afterAll(() => db.close());

const childTables = () => contract.BATCH_TABLES.filter((t) => t !== 'runs');

/** One row in every table of a run's Batch. */
const CHILD_ROWS = [
  "files (e, file_id, path) VALUES ($1, 1, 'src/a.js')",
  "dimensions (e, phase, dim) VALUES ($1, 'actual', 'bugs')",
  "decisions (e, phase, dim, file_id) VALUES ($1, 'actual', 'bugs', 1)",
  "shards (e, phase, dim, k) VALUES ($1, 'actual', 'bugs', 1)",
  "assignments (e, phase, dim, k, file_id, position) VALUES ($1, 'actual', 'bugs', 1, 1, 1)",
  "agents (e, agent_id) VALUES ($1, 'agent-1')",
  "events (e, agent_id, tool_id, ordinal) VALUES ($1, 'agent-1', 't1', 1)",
  "event_files (e, agent_id, tool_id, file_id, kind) VALUES ($1, 'agent-1', 't1', 1, 'read')",
  "spans (e, agent_id, tool_id, fragment, file_id, lo, hi) VALUES ($1, 'agent-1', 't1', 1, 1, 1, 10)",
  "issues (e, ordinal, code, file_id, agent_id) VALUES ($1, 1, 'transcript-gap', 1, 'agent-1')"
];

/** Run `n`, captured `n` minutes after `from` unless told otherwise, and ingested then too. */
async function store(n: number, { key = KEY_A, from = new Date('2026-12-01T00:00:00.000Z'), capturedAt, observedAt }: {
  key?: string; from?: Date; capturedAt?: Date | null; observedAt?: Date;
} = {}): Promise<string> {
  const e = uuid(n);
  const at = new Date(from.getTime() + n * 60_000);
  await sql.query(
    'INSERT INTO evidence.runs (e, project_key, revision, run_id, scope, captured_at, observed_at, facts_digest) VALUES ($1, $2, 1, $3, $4, $5, $6, $7)',
    [e, key, `run-${n}`, '.', capturedAt === undefined ? at.toISOString() : (capturedAt?.toISOString() ?? null), (observedAt ?? at).toISOString(), 'f'.repeat(64)]
  );
  for (const row of CHILD_ROWS) await sql.query(`INSERT INTO evidence.${row}`, [e]);
  return e;
}
async function storeMany(first: number, count: number, opts: Parameters<typeof store>[1] = {}): Promise<void> {
  for (let n = first; n < first + count; n += 1) await store(n, opts);
}

type RunState = { removed_at: Date | null; unregistered_since: Date | null };
const runOf = async (e: string) => (await sql.query<RunState>('SELECT removed_at, unregistered_since FROM evidence.runs WHERE e = $1', [e])).rows[0];
/** How many rows each child table holds of a run. */
async function rowsOf(e: string): Promise<number[]> {
  const out: number[] = [];
  for (const t of childTables()) out.push((await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM evidence.${t} WHERE e = $1`, [e])).rows[0].n);
  return out;
}
const WHOLE = Array(10).fill(1);
const GONE = Array(10).fill(0);
const pass = (registered: string[] | null = [KEY_A, KEY_B], now = NOW, over: Sql = sql) => retain(over, contract, registered, now);

it('keeps 50 runs per project, removes 20 per pass at most, and waits 30 days for a repo to come back', () => {
  expect([KEEP_RUNS, MAX_REMOVED_PER_PASS, UNREGISTERED_GRACE_MS]).toEqual([50, 20, 30 * DAY]);
});

describe('the newest 50 runs of a project', () => {
  it('50 runs of one key: nothing is removed', async () => {
    await storeMany(1, 50);
    expect(await pass()).toEqual({ removed: [] });
    expect(await rowsOf(uuid(1))).toEqual(WHOLE);
  });

  it('51 runs of one key: only the oldest by captured_at goes, even when it was ingested last', async () => {
    await storeMany(2, 50);
    const oldest = await store(60, { capturedAt: new Date('2026-11-01T00:00:00.000Z'), observedAt: new Date('2026-12-30T11:00:00.000Z') });
    expect(await pass()).toEqual({ removed: [oldest] });
    expect(await rowsOf(oldest)).toEqual(GONE);
    expect(await rowsOf(uuid(2))).toEqual(WHOLE);
  });

  it('a run with no captured_at counts from when it was ingested', async () => {
    await storeMany(2, 50);
    const undated = await store(60, { capturedAt: null, observedAt: new Date('2026-12-30T11:00:00.000Z') });
    expect(await pass()).toEqual({ removed: [uuid(2)] });
    expect(await rowsOf(undated)).toEqual(WHOLE);
  });

  it('a removed run loses its rows in all ten child tables and keeps its runs row with removed_at; another run of the key is untouched', async () => {
    expect(childTables()).toHaveLength(10);
    await storeMany(1, 51);
    const kept = async () => {
      const out: unknown[] = [];
      for (const t of contract.BATCH_TABLES) out.push((await sql.query(`SELECT * FROM evidence.${t} WHERE e = $1`, [uuid(2)])).rows);
      return out;
    };
    const before = await kept();
    expect(await rowsOf(uuid(1))).toEqual(WHOLE);
    expect(await pass()).toEqual({ removed: [uuid(1)] });
    expect(await rowsOf(uuid(1))).toEqual(GONE);
    expect(await runOf(uuid(1))).toEqual({ removed_at: NOW, unregistered_since: null });
    expect(await kept()).toEqual(before);
  });

  it('counts each key on its own: with 51 and 3 runs one is removed, from the first', async () => {
    await storeMany(1, 51);
    await storeMany(101, 3, { key: KEY_B, from: new Date('2025-01-01T00:00:00.000Z') });
    expect(await pass()).toEqual({ removed: [uuid(1)] });
  });

  it('75 runs: the oldest 20 go in the first pass, 5 in the second and none in the third', async () => {
    await storeMany(1, 75);
    const uuids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => uuid(from + i));
    expect(await pass()).toEqual({ removed: uuids(1, 20) });
    expect(await pass()).toEqual({ removed: uuids(21, 25) });
    expect(await pass()).toEqual({ removed: [] });
  });
});

describe('a repo that is no longer registered', () => {
  const longAgo = { from: new Date('2025-12-01T00:00:00.000Z') };

  it('is counted from the first pass that misses it, however old its runs are: nothing goes at 29 days, every run at 30 days', async () => {
    await storeMany(1, 3, longAgo);
    const other = await store(10, { key: KEY_B, ...longAgo });
    expect(await pass([KEY_B])).toEqual({ removed: [] });
    expect(await runOf(uuid(1))).toEqual({ removed_at: null, unregistered_since: NOW });
    expect(await pass([KEY_B], later(29))).toEqual({ removed: [] });
    expect((await runOf(uuid(1))).unregistered_since).toEqual(NOW);
    expect(await pass([KEY_B], later(30))).toEqual({ removed: [uuid(1), uuid(2), uuid(3)] });
    expect(await rowsOf(uuid(1))).toEqual(GONE);
    expect(await rowsOf(other)).toEqual(WHOLE);
    expect(await runOf(other)).toEqual({ removed_at: null, unregistered_since: null });
  });

  it('registered again at 29 days starts over: unregistered_since is null and nothing is removed on day 30', async () => {
    const e = await store(1, longAgo);
    await pass([KEY_B]);
    await pass([KEY_A], later(29));
    expect(await runOf(e)).toEqual({ removed_at: null, unregistered_since: null });
    expect(await pass([KEY_A], later(30))).toEqual({ removed: [] });
    expect(await rowsOf(e)).toEqual(WHOLE);
  });

  it('with no trusted registry nothing is marked, cleared or removed for it, and the limit of 50 still applies', async () => {
    await storeMany(1, 51);
    const marked = await store(100, { key: KEY_B });
    const since = later(-40);
    await sql.query('UPDATE evidence.runs SET unregistered_since = $2 WHERE e = $1', [marked, since.toISOString()]);
    expect(await pass(null)).toEqual({ removed: [uuid(1)] });
    expect(await runOf(marked)).toEqual({ removed_at: null, unregistered_since: since });
    expect((await runOf(uuid(2))).unregistered_since).toBeNull();
    expect(await rowsOf(marked)).toEqual(WHOLE);
  });
});

it('a delete that fails part way leaves that run whole, and the runs removed before it stay removed', async () => {
  await storeMany(1, 53);
  // The second run's files, deleted last but one, fail inside its transaction.
  const failing: Sql = {
    query: sql.query,
    tx: (fn) =>
      sql.tx((t) =>
        fn({
          tx: t.tx,
          query: async (text, params) => {
            if (text.startsWith('DELETE FROM evidence.files ') && params?.[0] === uuid(2)) throw new Error('connection lost');
            return t.query(text, params);
          }
        })
      )
  };
  const tried: [string, boolean][] = [];
  await expect(retain(failing, contract, null, NOW, (e, removed) => tried.push([e, removed]))).rejects.toThrow('connection lost');
  expect(tried).toEqual([[uuid(1), true], [uuid(2), false]]);
  expect(await rowsOf(uuid(1))).toEqual(GONE);
  expect((await runOf(uuid(1))).removed_at).toEqual(NOW);
  expect(await rowsOf(uuid(2))).toEqual(WHOLE);
  expect((await runOf(uuid(2))).removed_at).toBeNull();
  expect(await pass()).toEqual({ removed: [uuid(2), uuid(3)] });
});

it('a removal that is committed and then throws, its answer lost, is reported as tried and not as removed, and the next pass has nothing to do', async () => {
  await storeMany(1, 51);
  const unanswered: Sql = {
    query: sql.query,
    tx: async (fn) => {
      await sql.tx(fn);
      throw new Error('connection lost');
    }
  };
  const tried: [string, boolean][] = [];
  await expect(retain(unanswered, contract, null, NOW, (e, removed) => tried.push([e, removed]))).rejects.toThrow('connection lost');
  expect(tried).toEqual([[uuid(1), false]]);
  expect((await runOf(uuid(1))).removed_at).toEqual(NOW);
  expect(await rowsOf(uuid(1))).toEqual(GONE);
  expect(await pass()).toEqual({ removed: [] });
});

it('the round links of a removed run stay', async () => {
  await storeMany(1, 51);
  await sql.query("INSERT INTO evidence.rounds (loop_id, n, e) VALUES ('20261201T000000-bugs-abcdef0', 1, $1)", [uuid(1)]);
  expect(await pass()).toEqual({ removed: [uuid(1)] });
  expect((await sql.query('SELECT loop_id, n, e FROM evidence.rounds')).rows).toEqual([{ loop_id: '20261201T000000-bugs-abcdef0', n: 1, e: uuid(1) }]);
});
