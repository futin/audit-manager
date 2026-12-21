import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';

import { INCOMPLETE_GRACE_MS, IngestService, ingestOne, scan } from '../../server/src/coverage/ingest';
import { SchemaError, ensureSchema } from '../../server/src/coverage/schema';
import { pgSql, pgliteSql, type Sql } from '../../server/src/coverage/sql';
import { REPO_ROOT, loadSkill } from '../../server/src/skill/skill';

/**
 * The evidence ingester against PGlite (never the Compose `db` service) and a temporary AM_HOME: packages are staged with the host's real
 * `stagePackage`, then damaged by hand where a case needs it.
 */
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'am-ingest-')));
process.env.AM_HOME = join(ROOT, 'default-home');
delete process.env.AM_PG_URL;

type StageModule = {
  projectKey(repo: string, scope: string): string;
  stagePackage(home: string, pkg: { kind: string; name: string; projectKey: string; scope: string; facts: unknown }, opts?: { now?: Date }): 'staged' | 'unchanged';
};

const NOW = new Date('2026-12-21T12:00:00.000Z');
const now = () => NOW;
const E1 = '11111111-1111-4111-8111-111111111111';
const E2 = '22222222-2222-4222-8222-222222222222';
const CHILD_TABLES = ['files', 'dimensions', 'decisions', 'shards', 'assignments', 'agents', 'events', 'event_files', 'spans', 'issues'];
const EXPECTED_ROWS = { runs: 1, files: 2, dimensions: 1, decisions: 1, shards: 1, assignments: 2, agents: 1, events: 1, event_files: 1, spans: 1, issues: 1 };
const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };

/** A run with rows in every Batch table. */
function batchFor(e: string, extra: Record<string, unknown> = {}): Record<string, Record<string, unknown>[]> {
  return {
    runs: [{ e, run_id: '2026-12-01-1', scope: '.', commit_sha: 'abc123', dirty: false, git_mode: 'git', captured_at: '2026-12-01T09:30:00.000Z', ...extra }],
    files: [{ file_id: 1, path: 'src/a.js', lines: 10 }, { file_id: 2, path: 'src/b.js', lines: 20 }],
    dimensions: [{ phase: 'actual', dim: 'bugs', mode: 'full', sample_fraction: 0.5, tests_override: null }],
    decisions: [{ phase: 'actual', dim: 'bugs', file_id: 1, bucket: 'read', expected_disposition: 'read', ledger_lines: 10 }],
    shards: [{ phase: 'actual', dim: 'bugs', k: 1, dispatch_bytes: 100 }],
    assignments: [{ phase: 'actual', dim: 'bugs', k: 1, file_id: 1, position: 1 }, { phase: 'actual', dim: 'bugs', k: 1, file_id: 2, position: 2 }],
    agents: [{ agent_id: 'agent-1', role: 'auditor', dim: 'bugs', k: 1, attempt: 1, accepted: true, input_tokens: 3_000_000_000 }],
    events: [{ agent_id: 'agent-1', tool_id: 't1', ordinal: 1, tool_kind: 'Read', outcome: 'ok', timestamp: '2026-12-01T09:31:00.000Z' }],
    event_files: [{ agent_id: 'agent-1', tool_id: 't1', file_id: 1, kind: 'read' }],
    spans: [{ agent_id: 'agent-1', tool_id: 't1', fragment: 1, file_id: 1, lo: 1, hi: 10, confidence: 'observed' }],
    issues: [{ ordinal: 1, code: 'transcript-gap', phase: 'actual', dim: 'bugs', k: 1, agent_id: 'agent-1', count: 1 }]
  };
}

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let digestInput: (kind: string, projectKey: string, facts: unknown) => string;
let home: string;
let homes = 0;

const coverage = () => join(home, 'coverage');
const pendingDir = (name = '') => join(coverage(), 'pending', name);
const rejectedDir = (name = '') => join(coverage(), 'rejected', name);
const KEY = () => stage.projectKey('/repos/demo', '.');

function stageRun(e: string, extra: Record<string, unknown> = {}, at: Date = NOW): string {
  const name = `run-${e}`;
  stage.stagePackage(home, { kind: 'run', name, projectKey: KEY(), scope: '.', facts: batchFor(e, extra) }, { now: at });
  return name;
}

async function count(table: string, e?: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}${e ? ' WHERE e = $1' : ''}`, e ? [e] : []);
  return rows[0].n;
}

async function counts(e: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of ['runs', ...CHILD_TABLES]) out[t] = await count(t, e);
  return out;
}

const ZERO = Object.fromEntries(Object.keys(EXPECTED_ROWS).map((t) => [t, 0]));
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
const editManifest = (name: string, change: (m: Record<string, unknown>) => void) => {
  const file = join(pendingDir(name), 'manifest.json');
  const m = readJson(file);
  change(m);
  writeFileSync(file, JSON.stringify(m));
};
const ingest = (name: string, opts: Parameters<typeof ingestOne>[3] = {}) => ingestOne(sql, home, name, { now, ...opts });
const ATTEMPT = 'a'.repeat(64);
const LEDGER_DIGEST = 'b'.repeat(64);
/** A run finalized with a failed ledger write (spec §3.3 step 4), as its first package says. */
const FAILED = { attempt_digest: ATTEMPT, ledger_status: 'failed', ledger_digest: null };
const upgradeFacts = (e: string, attempt: number, extra: Record<string, unknown> = {}) => ({
  e, attempt, attempt_digest: ATTEMPT, ledger_status: 'written', ledger_digest: LEDGER_DIGEST, ...extra
});
function stageUpgrade(e: string, attempt: number, extra: Record<string, unknown> = {}): string {
  const name = `upgrade-${e}-${attempt}`;
  stage.stagePackage(home, { kind: 'upgrade', name, projectKey: KEY(), scope: '.', facts: upgradeFacts(e, attempt, extra) }, { now: NOW });
  return name;
}
const runState = async (e: string) =>
  (await sql.query<Record<string, unknown>>('SELECT ledger_status, ledger_digest, revision FROM runs WHERE e = $1', [e])).rows[0];

beforeAll(async () => {
  await loadSkill();
  // After loadSkill, so evidence-schema and register are already linked when this graph pulls them in (see loadSkill on Jest's vm-modules loader).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<StageModule>;
  stage = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/evidence-package.mjs')).href);
  ({ digestInput } = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/evidence-schema.mjs')).href) as unknown as { digestInput: typeof digestInput });
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  home = join(ROOT, `home-${++homes}`);
  mkdirSync(home);
});

afterAll(async () => {
  await db.close();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('schema', () => {
  it('schema created once: created in an empty database, then left as it is', async () => {
    expect(await ensureSchema(sql)).toBe('created');
    await ensureSchema(sql);
    stageRun(E1);
    expect(await ingest(`run-${E1}`)).toBe('inserted');
    expect(await ensureSchema(sql)).toBe('ready');
    expect((await sql.query('SELECT version FROM schema_version')).rows).toEqual([{ version: 1 }]);
    expect(await count('runs')).toBe(1);

    const runColumns = (await sql.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'runs'")).rows.map((r) => r.column_name);
    for (const c of ['project_key', 'revision', 'actual_inputs', 'next_inputs', 'attempt_digest', 'observed_at']) expect(runColumns).toContain(c);
    const pk = await sql.query<{ attname: string }>(
      "SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = 'event_files'::regclass AND i.indisprimary"
    );
    expect(pk.rows.map((r) => r.attname).sort()).toEqual(['agent_id', 'e', 'file_id', 'kind', 'tool_id']);
  });

  it('refuses tables without a version, a changed table and a damaged version table, and changes none of them', async () => {
    await db.exec('CREATE TABLE notes (body text)');
    await expect(ensureSchema(sql)).rejects.toThrow(SchemaError);
    expect(await count('notes')).toBe(0);

    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await ensureSchema(sql);
    await db.exec('ALTER TABLE spans DROP COLUMN confidence');
    await expect(ensureSchema(sql)).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('spans') });

    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await ensureSchema(sql);
    await db.exec('INSERT INTO schema_version VALUES (1)');
    await expect(ensureSchema(sql)).rejects.toMatchObject({ code: 'unsupported-schema' });
    expect(await count('schema_version')).toBe(2);
  });

  it('newer schema refuses and leaves packages: the scan stops before touching a package', async () => {
    await ensureSchema(sql);
    await db.exec('UPDATE schema_version SET version = 2');
    const name = stageRun(E1);
    const before = snapshot(pendingDir(name));
    await expect(scan(sql, home, { now })).rejects.toMatchObject({ code: 'unsupported-schema', message: expect.stringContaining('2') });
    expect(snapshot(pendingDir(name))).toEqual(before);
    expect(await count('runs')).toBe(0);
  });

  it('enforces strict column types, checks and composite foreign keys in SQL, not only in validation', async () => {
    await ensureSchema(sql);
    stageRun(E1);
    await ingest(`run-${E1}`);
    const bad = async (text: string, params: unknown[], code: string) => {
      await expect(sql.query(text, params)).rejects.toMatchObject({ code });
    };
    await bad("INSERT INTO dimensions (e, phase, dim) VALUES ($1, 'later', 'x')", [E1], '23514');
    await bad("INSERT INTO shards (e, phase, dim, k) VALUES ($1, 'actual', 'bugs', 0)", [E1], '23514');
    await bad("INSERT INTO spans (e, agent_id, tool_id, fragment, file_id, lo, hi) VALUES ($1, 'agent-1', 't1', 2, 1, 9, 3)", [E1], '23514');
    await bad("INSERT INTO assignments (e, phase, dim, k, file_id, position) VALUES ($1, 'actual', 'bugs', 1, 2, 1)", [E1], '23505');
    await bad("INSERT INTO files (e, file_id, path) VALUES ($1, 3, '/Users/someone/a.js')", [E1], '23514');
    await bad("INSERT INTO files (e, file_id, path) VALUES ($1, 3, 'a/../../b.js')", [E1], '23514');
    await bad("INSERT INTO files (e, file_id, path) VALUES ($1, 3, 'src/a.js')", [E1], '23505');
    await bad("INSERT INTO event_files (e, agent_id, tool_id, file_id, kind) VALUES ($1, 'agent-1', 'nope', 1, 'read')", [E1], '23503');
    await bad("INSERT INTO assignments (e, phase, dim, k, file_id, position) VALUES ($1, 'next', 'bugs', 1, 1, 1)", [E1], '23503');
    await bad("INSERT INTO runs (e, project_key, revision, run_id, scope, observed_at, facts_digest) VALUES ('not-a-uuid', $1, 1, 'r', '.', now(), $1)", [KEY()], '23514');
    await bad("INSERT INTO files (e, file_id, path, lines) VALUES ($1, 3, 'c.js', 'many')", [E1], '22P02');
    // A round link may name a run that has not arrived.
    await sql.query("INSERT INTO rounds (loop_id, n, e) VALUES ('loop', 1, $1)", [E2]);
  });
});

describe('ingestOne', () => {
  beforeEach(async () => {
    await ensureSchema(sql);
  });

  it('inserts a run with every child row, its project key, revision 1 and the ingest time, then removes the package', async () => {
    const name = stageRun(E1);
    expect(await ingest(name)).toBe('inserted');
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
    const run = (await sql.query<Record<string, unknown>>('SELECT project_key, revision, scope, observed_at, dirty FROM runs WHERE e = $1', [E1])).rows[0];
    expect(run).toMatchObject({ project_key: KEY(), revision: 1, scope: '.', dirty: false });
    expect(new Date(run.observed_at as string).toISOString()).toBe(NOW.toISOString());
    expect(existsSync(pendingDir(name))).toBe(false);
  });

  it('atomic ingest: a failure after the child inserts leaves zero rows and the package pending', async () => {
    const name = stageRun(E1);
    const before = snapshot(pendingDir(name));
    await expect(
      ingest(name, {
        afterInsert: async (_name, tx) => {
          // Inside the transaction every child row is already in place.
          const seen = (await tx.query<{ n: number }>('SELECT (SELECT count(*) FROM spans) + (SELECT count(*) FROM issues) AS n')).rows[0].n;
          expect(Number(seen)).toBe(2);
          throw new Error('injected failure after child inserts');
        }
      })
    ).rejects.toThrow('injected failure after child inserts');
    expect(await counts(E1)).toEqual(ZERO);
    expect(snapshot(pendingDir(name))).toEqual(before);
    expect(await ingest(name)).toBe('inserted');
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('identical package no-op: the same facts staged again are unchanged, removed, and write nothing', async () => {
    await ingest(stageRun(E1));
    const stored = (await sql.query('SELECT observed_at, revision FROM runs')).rows;
    const later = new Date('2026-12-22T12:00:00.000Z');
    const name = stageRun(E1, {}, later);
    expect(await ingestOne(sql, home, name, { now: () => later })).toBe('unchanged');
    expect(existsSync(pendingDir(name))).toBe(false);
    expect((await sql.query('SELECT observed_at, revision FROM runs')).rows).toEqual(stored);
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('conflicting package rejected: moved to rejected/ with reason.json (code and digests, no paths), nothing written', async () => {
    await ingest(stageRun(E1));
    const name = stageRun(E1, { commit_sha: 'def456' });
    expect(await ingest(name)).toBe('rejected');
    expect(existsSync(pendingDir(name))).toBe(false);
    expect(readdirSync(rejectedDir(name)).sort()).toEqual(['facts.json', 'manifest.json', 'reason.json']);
    const reasonText = readFileSync(rejectedDir(`${name}/reason.json`), 'utf8');
    const reason = JSON.parse(reasonText) as Record<string, unknown>;
    expect(reason).toMatchObject({ code: 'conflict', digests: { package: expect.stringMatching(/^[0-9a-f]{64}$/), stored: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(reasonText).not.toContain(ROOT);
    expect(reasonText).not.toMatch(/"\//);
    expect((await sql.query('SELECT commit_sha FROM runs WHERE e = $1', [E1])).rows).toEqual([{ commit_sha: 'abc123' }]);
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('rejected name taken: a second rejection of the same name goes to <name>-2', async () => {
    await ingest(stageRun(E1));
    const name = stageRun(E1, { commit_sha: 'def456' });
    await ingest(name);
    stageRun(E1, { commit_sha: '0123ab' });
    expect(await ingest(name)).toBe('rejected');
    expect(readdirSync(rejectedDir()).sort()).toEqual([name, `${name}-2`]);
    expect(readJson(join(rejectedDir(`${name}-2`), 'manifest.json'))).toMatchObject({ name });
  });

  it('incomplete-package: no manifest, or an unparseable one, is untouched for 10 minutes after the directory changed, then rejected', async () => {
    const quiet = stageRun(E1);
    rmSync(join(pendingDir(quiet), 'manifest.json'));
    const broken = stageRun(E2);
    writeFileSync(join(pendingDir(broken), 'manifest.json'), '{"package": 1, "kind": "ru');
    for (const name of [quiet, broken]) {
      const before = snapshot(pendingDir(name));
      const recent = new Date(NOW.getTime() - INCOMPLETE_GRACE_MS + 60_000);
      utimesSync(pendingDir(name), recent, recent);
      expect(await ingest(name)).toBe('incomplete');
      expect(snapshot(pendingDir(name))).toEqual(before);
      const old = new Date(NOW.getTime() - INCOMPLETE_GRACE_MS - 60_000);
      utimesSync(pendingDir(name), old, old);
      expect(await ingest(name)).toBe('rejected');
      expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'incomplete-package' });
    }
    expect(await count('runs')).toBe(0);
  });

  it('unknown kind rejected', async () => {
    const name = stageRun(E1);
    editManifest(name, (m) => (m.kind = 'mystery'));
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'unknown-kind' });
  });

  it('unknown package schema rejected', async () => {
    const name = stageRun(E1);
    editManifest(name, (m) => (m.package = 2));
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'unknown-package-schema' });
  });

  it('digest mismatch rejected: changed facts bytes, a wrong length or a manifest digest the facts do not give', async () => {
    const changed = stageRun(E1);
    const facts = join(pendingDir(changed), 'facts.json');
    writeFileSync(facts, readFileSync(facts, 'utf8').replace('abc123', 'abc124'));
    expect(await ingest(changed)).toBe('rejected');
    expect(readJson(join(rejectedDir(changed), 'reason.json'))).toMatchObject({ code: 'digest-mismatch' });

    const longer = stageRun(E2);
    editManifest(longer, (m) => ((m.facts as { length: number }).length += 1));
    expect(await ingest(longer)).toBe('rejected');
    expect(readJson(join(rejectedDir(longer), 'reason.json'))).toMatchObject({ code: 'digest-mismatch' });

    const E3 = '33333333-3333-4333-8333-333333333333';
    const forged = stageRun(E3);
    editManifest(forged, (m) => (m.digest = 'f'.repeat(64)));
    expect(await ingest(forged)).toBe('rejected');
    expect(readJson(join(rejectedDir(forged), 'reason.json'))).toMatchObject({ code: 'digest-mismatch' });
    expect(await count('runs')).toBe(0);
  });

  it('link or non-regular entry rejected; a linked package directory is never followed', async () => {
    const linked = stageRun(E1);
    const facts = join(pendingDir(linked), 'facts.json');
    const copy = join(ROOT, `facts-copy-${homes}.json`);
    cpSync(facts, copy);
    rmSync(facts);
    symlinkSync(copy, facts);
    expect(await ingest(linked)).toBe('rejected');
    expect(readJson(join(rejectedDir(linked), 'reason.json'))).toMatchObject({ code: 'link-entry' });

    const nested = stageRun(E2);
    mkdirSync(join(pendingDir(nested), 'more'));
    expect(await ingest(nested)).toBe('rejected');
    expect(readJson(join(rejectedDir(nested), 'reason.json'))).toMatchObject({ code: 'non-regular-entry' });

    const E3 = '33333333-3333-4333-8333-333333333333';
    const extra = stageRun(E3);
    writeFileSync(join(pendingDir(extra), 'notes.txt'), 'hi');
    expect(await ingest(extra)).toBe('rejected');
    expect(readJson(join(rejectedDir(extra), 'reason.json'))).toMatchObject({ code: 'unexpected-entry' });

    const target = mkdtempSync(join(ROOT, 'target-'));
    const E4 = '44444444-4444-4444-8444-444444444444';
    symlinkSync(target, pendingDir(`run-${E4}`));
    expect(await ingest(`run-${E4}`)).toBe('skipped');
    expect(readdirSync(target)).toEqual([]);
    expect(existsSync(pendingDir(`run-${E4}`))).toBe(true);
    expect(await count('runs')).toBe(0);
  });

  it('a constraint the database enforces (a foreign key validation cannot see) rejects the package and writes nothing', async () => {
    const name = `run-${E1}`;
    const facts = batchFor(E1);
    facts.assignments.push({ phase: 'actual', dim: 'bugs', k: 1, file_id: 99, position: 3 });
    stage.stagePackage(home, { kind: 'run', name, projectKey: KEY(), scope: '.', facts }, { now: NOW });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'constraint', sqlstate: '23503' });
    expect(await counts(E1)).toEqual(ZERO);
  });

  it('a POSIX file named like a drive letter (`c:x.md`) passes the host contract and the database CHECK alike', async () => {
    const name = `run-${E1}`;
    const facts = batchFor(E1);
    facts.files[0].path = 'c:x.md';
    stage.stagePackage(home, { kind: 'run', name, projectKey: KEY(), scope: '.', facts }, { now: NOW });
    expect(await ingest(name)).toBe('inserted');
    expect((await sql.query('SELECT path FROM files WHERE e = $1 AND file_id = 1', [E1])).rows).toEqual([{ path: 'c:x.md' }]);
  });

  it('crash after commit: the package left in place is unchanged on the next scan, which removes it', async () => {
    const name = stageRun(E1);
    const aside = join(ROOT, `aside-${homes}`);
    cpSync(pendingDir(name), aside, { recursive: true });
    expect(await ingest(name)).toBe('inserted');
    renameSync(aside, pendingDir(name)); // as if the server died between COMMIT and the removal
    expect(await scan(sql, home, { now })).toEqual([{ name, result: 'unchanged' }]);
    expect(existsSync(pendingDir(name))).toBe(false);
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('requeued package validated again: still broken it is rejected afresh; fixed, it is applied and its old reason.json goes with it', async () => {
    const name = stageRun(E1);
    const facts = join(pendingDir(name), 'facts.json');
    const good = readFileSync(facts);
    writeFileSync(facts, Buffer.concat([good, Buffer.from(' ')]));
    expect(await ingest(name)).toBe('rejected');

    renameSync(rejectedDir(name), pendingDir(name)); // re-queued without a fix
    expect(await ingest(name)).toBe('rejected');
    expect(readdirSync(rejectedDir())).toEqual([name]);
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'digest-mismatch' });

    writeFileSync(join(rejectedDir(name), 'facts.json'), good);
    renameSync(rejectedDir(name), pendingDir(name));
    expect(existsSync(join(pendingDir(name), 'reason.json'))).toBe(true);
    expect(await ingest(name)).toBe('inserted');
    expect(existsSync(pendingDir(name))).toBe(false);
    expect(readdirSync(rejectedDir())).toEqual([]);
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('upgrade before run: an upgrade package whose run is not ingested stays pending, untouched', async () => {
    const upgrade = `upgrade-${E1}-2`;
    stage.stagePackage(home, { kind: 'upgrade', name: upgrade, projectKey: KEY(), scope: '.', facts: upgradeFacts(E1, 2) }, { now: new Date('2026-12-01T08:00:00Z') });
    const before = snapshot(pendingDir(upgrade));
    expect(await scan(sql, home, { now })).toEqual([{ name: upgrade, result: 'skipped' }]);
    expect(snapshot(pendingDir(upgrade))).toEqual(before);
    expect(await count('runs')).toBe(0);

    stageRun(E1);
    // The upgrade is older, so it is tried first and still waits; the run arrives in the same scan.
    expect(await scan(sql, home, { now })).toEqual([{ name: upgrade, result: 'skipped' }, { name: `run-${E1}`, result: 'inserted' }]);
    expect(await count('runs', E1)).toBe(1);
    expect(snapshot(pendingDir(upgrade))).toEqual(before);
  });

  it('upgrade applied: the same attempt digest lifts a failed ledger to written and raises revision; a repeat or a downgrade changes nothing', async () => {
    await ingest(stageRun(E1, FAILED));
    expect(await ingest(stageUpgrade(E1, 1))).toBe('upgraded');
    expect(existsSync(pendingDir(`upgrade-${E1}-1`))).toBe(false);
    expect(await runState(E1)).toEqual({ ledger_status: 'written', ledger_digest: LEDGER_DIGEST, revision: 2 });
    expect(await ingest(stageUpgrade(E1, 2))).toBe('unchanged');
    expect(await ingest(stageUpgrade(E1, 3, { ledger_status: 'failed', ledger_digest: null }))).toBe('unchanged');
    expect(await runState(E1)).toEqual({ ledger_status: 'written', ledger_digest: LEDGER_DIGEST, revision: 2 });
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
  });

  it('upgrade from another attempt: an attempt digest the run does not carry is rejected with attempt-mismatch; the run is untouched', async () => {
    await ingest(stageRun(E1, FAILED));
    const name = stageUpgrade(E1, 1, { attempt_digest: 'c'.repeat(64) });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'attempt-mismatch' });
    expect(await runState(E1)).toEqual({ ledger_status: 'failed', ledger_digest: null, revision: 1 });
  });

  it('a non-written upgrade against a still-failed run changes nothing: the ledger stays failed at revision 1', async () => {
    await ingest(stageRun(E1, FAILED));
    for (const [attempt, status] of [[1, 'failed'], [2, 'skipped']] as const) {
      expect(await ingest(stageUpgrade(E1, attempt, { ledger_status: status, ledger_digest: null }))).toBe('unchanged');
    }
    expect(await runState(E1)).toEqual({ ledger_status: 'failed', ledger_digest: null, revision: 1 });
  });

  it('an upgrade staged under another project key is rejected with attempt-mismatch even with the right attempt digest', async () => {
    await ingest(stageRun(E1, FAILED));
    const name = `upgrade-${E1}-1`;
    stage.stagePackage(home, { kind: 'upgrade', name, projectKey: stage.projectKey('/repos/other', '.'), scope: '.', facts: upgradeFacts(E1, 1) }, { now: NOW });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'attempt-mismatch' });
    expect(await runState(E1)).toEqual({ ledger_status: 'failed', ledger_digest: null, revision: 1 });
  });

  it('upgrade facts outside the contract are rejected as invalid-facts', async () => {
    await ingest(stageRun(E1, FAILED));
    // Staged valid, then doctored on disk (staging itself refuses facts that disagree with the name), manifest kept consistent so only the contract refuses it.
    const name = stageUpgrade(E1, 1);
    const file = join(pendingDir(name), 'facts.json');
    const bad = { ...upgradeFacts(E1, 1), attempt: 2 };
    writeFileSync(file, JSON.stringify(bad));
    const bytes = readFileSync(file);
    editManifest(name, (m) => {
      m.facts = { sha256: createHash('sha256').update(bytes).digest('hex'), length: bytes.length };
      m.digest = createHash('sha256').update(digestInput('upgrade', KEY(), bad)).digest('hex');
    });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'invalid-facts' });
    expect(await runState(E1)).toEqual({ ledger_status: 'failed', ledger_digest: null, revision: 1 });
  });

  it('a delayed restage of the failed run after a successful recovery is an identical no-op: it never downgrades, and one run stays', async () => {
    await ingest(stageRun(E1, FAILED));
    await ingest(stageUpgrade(E1, 1));
    expect(await ingest(stageRun(E1, FAILED, new Date('2026-12-22T12:00:00Z')))).toBe('unchanged');
    expect(await count('runs')).toBe(1);
    expect(await runState(E1)).toEqual({ ledger_status: 'written', ledger_digest: LEDGER_DIGEST, revision: 2 });
  });

  it('.staging-* ignored: never listed by a scan and skipped when named', async () => {
    const name = stageRun(E1);
    const staging = pendingDir('.staging-0123456789abcdef');
    renameSync(pendingDir(name), staging);
    expect(await scan(sql, home, { now })).toEqual([]);
    expect(await ingest('.staging-0123456789abcdef')).toBe('skipped');
    expect(readdirSync(staging).sort()).toEqual(['facts.json', 'manifest.json']);
    expect(await count('runs')).toBe(0);
  });
});

describe('scan', () => {
  it('oldest first: two packages staged out of name order are applied by stagedAt, ties by name', async () => {
    const EB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const EA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const EC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    stageRun(EB, {}, new Date('2026-12-01T10:00:00Z'));
    stageRun(EC, {}, new Date('2026-12-01T11:00:00Z'));
    stageRun(EA, {}, new Date('2026-12-01T11:00:00Z'));
    expect(await scan(sql, home, { now })).toEqual([
      { name: `run-${EB}`, result: 'inserted' },
      { name: `run-${EA}`, result: 'inserted' },
      { name: `run-${EC}`, result: 'inserted' }
    ]);
    expect(await scan(sql, home, { now })).toEqual([]);
  });

  it('a missing coverage folder is an empty queue; a linked pending/ is refused', async () => {
    expect(await scan(sql, home, { now })).toEqual([]);
    mkdirSync(coverage());
    symlinkSync(mkdtempSync(join(ROOT, 'elsewhere-')), pendingDir());
    await expect(scan(sql, home, { now })).rejects.toThrow(/not a real directory/);
  });
});

describe('round links', () => {
  const LOOP = '20261204T090000-docs-abc1234';
  const roundFacts = (n: number, extra: Record<string, unknown> = {}) => ({ loop_id: LOOP, n, e: E1, reused: false, final: false, session_id: 'sess-1', ...extra });
  function stageRound(n: number, extra: Record<string, unknown> = {}, at: Date = NOW): string {
    const name = `round-${LOOP}-${n}`;
    stage.stagePackage(home, { kind: 'round', name, projectKey: KEY(), scope: '.', facts: roundFacts(n, extra) }, { now: at });
    return name;
  }
  beforeEach(async () => {
    await ensureSchema(sql);
  });
  const rounds = async () => (await sql.query<Record<string, unknown>>('SELECT loop_id, n, e, reused, final, session_id FROM rounds ORDER BY n')).rows;

  it('inserts a link whose run is not ingested yet and keeps it; the run joins it once it arrives', async () => {
    const name = stageRound(1);
    expect(await ingest(name)).toBe('inserted');
    expect(existsSync(pendingDir(name))).toBe(false);
    expect(await rounds()).toEqual([{ loop_id: LOOP, n: 1, e: E1, reused: false, final: false, session_id: 'sess-1' }]);
    expect(await count('runs')).toBe(0);
    expect(await ingest(stageRun(E1))).toBe('inserted');
    const joined = await sql.query('SELECT r.run_id, k.n FROM rounds k JOIN runs r ON r.e = k.e');
    expect(joined.rows).toEqual([{ run_id: '2026-12-01-1', n: 1 }]);
  });

  it('a link staged before its run, in one scan with the run, ingests in either order', async () => {
    const link = stageRound(1, {}, new Date('2026-12-21T11:00:00.000Z'));
    const run = stageRun(E1, {}, new Date('2026-12-21T12:30:00.000Z'));
    const results = await scan(sql, home, { now });
    expect(results).toEqual([{ name: link, result: 'inserted' }, { name: run, result: 'inserted' }]);
    expect(await count('rounds')).toBe(1);
  });

  it('one report reused in a later round: two links, one evidence id, and the run, its events and its files unchanged', async () => {
    await ingest(stageRun(E1));
    const before = await counts(E1);
    await ingest(stageRound(1));
    await ingest(stageRound(2, { reused: true, session_id: null }));
    expect((await rounds()).map((r) => [r.n, r.e, r.reused, r.session_id])).toEqual([[1, E1, false, 'sess-1'], [2, E1, true, null]]);
    expect(await counts(E1)).toEqual(before);
    expect((await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM rounds WHERE e = $1', [E1])).rows[0].n).toBe(2);
  });

  it('an identical restage after ingest is an unchanged no-op that leaves one row', async () => {
    await ingest(stageRound(1));
    const again = stageRound(1, {}, new Date('2026-12-21T13:00:00.000Z'));
    expect(await ingest(again)).toBe('unchanged');
    expect(existsSync(pendingDir(again))).toBe(false);
    expect(await count('rounds')).toBe(1);
  });

  it('a conflicting link for the same loop and round is rejected, kept in rejected/, and the stored link is not overwritten', async () => {
    await ingest(stageRound(1));
    const other = stageRound(1, { e: E2, session_id: 'sess-2' }, new Date('2026-12-21T13:00:00.000Z'));
    expect(await ingest(other)).toBe('rejected');
    expect(existsSync(rejectedDir(other))).toBe(true);
    expect(readJson(join(rejectedDir(other), 'reason.json')).code).toBe('conflict');
    expect((await rounds())[0]).toMatchObject({ e: E1, session_id: 'sess-1' });
  });

  it('a link whose project key differs from its stored run is rejected as project-mismatch; the same key is accepted', async () => {
    await ingest(stageRun(E1));
    const name = `round-${LOOP}-1`;
    stage.stagePackage(home, { kind: 'round', name, projectKey: stage.projectKey('/repos/other', '.'), scope: '.', facts: roundFacts(1) }, { now: NOW });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json')).code).toBe('project-mismatch');
    expect(await count('rounds')).toBe(0);
    expect(await ingest(stageRound(2))).toBe('inserted');
  });

  it('board stopped: links and their run wait as files with no server, then ingest in stagedAt order once one starts', async () => {
    const link = stageRound(1, {}, new Date('2026-12-21T11:00:00.000Z'));
    const link2 = stageRound(2, { reused: true }, new Date('2026-12-21T11:30:00.000Z'));
    const run = stageRun(E1, {}, new Date('2026-12-21T12:00:00.000Z'));
    for (const n of [link, link2, run]) expect(existsSync(pendingDir(n))).toBe(true);
    const service = new IngestService({ env: { AM_HOME: home }, now, log: silent });
    service.onApplicationBootstrap();
    expect(service.status).toBe('not-configured');
    for (const n of [link, link2, run]) expect(existsSync(pendingDir(n))).toBe(true);
    expect(await count('rounds')).toBe(0);
    expect((await scan(sql, home, { now })).map((r) => `${r.name}:${r.result}`)).toEqual([`${link}:inserted`, `${link2}:inserted`, `${run}:inserted`]);
    expect(await count('rounds', E1)).toBe(2);
  });

  it('a round whose facts break the contract (another loop id in the facts, an extra key) is rejected as invalid-facts', async () => {
    const name = stageRound(1);
    const facts = join(pendingDir(name), 'facts.json');
    const bad = { ...roundFacts(1), n: 2 };
    writeFileSync(facts, JSON.stringify(bad));
    const bytes = readFileSync(facts);
    // keep the manifest (facts hash, length and the digest, which a round computes over the facts themselves) consistent with the doctored bytes, so only
    // the contract check can refuse it
    editManifest(name, (m) => {
      m.facts = { sha256: createHash('sha256').update(bytes).digest('hex'), length: bytes.length };
      m.digest = createHash('sha256').update(digestInput('round', KEY(), bad)).digest('hex');
    });
    expect(await ingest(name)).toBe('rejected');
    expect(readJson(join(rejectedDir(name), 'reason.json'))).toMatchObject({ code: 'invalid-facts' });
    expect(await count('rounds')).toBe(0);
  });
});

describe('IngestService', () => {
  it('unconfigured: with AM_PG_URL unset it stays idle and touches nothing', async () => {
    const name = stageRun(E1);
    const before = snapshot(pendingDir(name));
    const makeSql = jest.fn();
    const service = new IngestService({ env: { AM_HOME: home }, makeSql, log: silent });
    service.onApplicationBootstrap();
    await service.tick();
    expect(service.status).toBe('not-configured');
    expect(makeSql).not.toHaveBeenCalled();
    expect(snapshot(pendingDir(name))).toEqual(before);
    await service.onModuleDestroy();
  });

  it('database down: boot does not wait, each scan retries, and packages stay pending', async () => {
    const port = await closedPort();
    const name = stageRun(E1);
    const before = snapshot(pendingDir(name));
    const warn = jest.fn();
    const made: Sql[] = [];
    const service = new IngestService({
      env: { AM_HOME: home, AM_PG_URL: `postgres://am:am@127.0.0.1:${port}/am` },
      makeSql: (url) => {
        const s = pgSql(new Pool({ connectionString: url, connectionTimeoutMillis: 1000 }));
        made.push(s);
        return s;
      },
      intervalMs: 60_000,
      log: { ...silent, warn }
    });
    const started = Date.now();
    service.onApplicationBootstrap();
    expect(Date.now() - started).toBeLessThan(100);
    await service.tick();
    expect(service.status).toBe('unavailable');
    await service.tick();
    expect(service.status).toBe('unavailable');
    expect(made).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1); // logged on the change of state, not on every retry
    expect(snapshot(pendingDir(name))).toEqual(before);
    await service.onModuleDestroy();
  });

  it('ingests the queue on its own scans once the database answers', async () => {
    const name = stageRun(E1);
    const service = new IngestService({ env: { AM_HOME: home, AM_PG_URL: 'postgres://unused' }, makeSql: () => sql, now, log: silent });
    service.onApplicationBootstrap();
    await service.tick();
    expect(service.status).toBe('ready');
    expect(existsSync(pendingDir(name))).toBe(false);
    expect(await counts(E1)).toEqual(EXPECTED_ROWS);
    await service.onModuleDestroy();
  });

  it('a newer schema stops ingestion with unsupported-schema and leaves the queue alone', async () => {
    await ensureSchema(sql);
    await db.exec('UPDATE schema_version SET version = 2');
    const name = stageRun(E1);
    const error = jest.fn();
    const service = new IngestService({ env: { AM_HOME: home, AM_PG_URL: 'postgres://unused' }, makeSql: () => sql, now, log: { ...silent, error } });
    service.onApplicationBootstrap();
    await service.tick();
    expect(service.status).toBe('unsupported-schema');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('unsupported-schema'));
    expect(existsSync(pendingDir(name))).toBe(true);
    await service.onModuleDestroy();
  });
});

/** A loopback port nothing listens on: bound once, then released. */
function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}
