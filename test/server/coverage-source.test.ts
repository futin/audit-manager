import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';

import type { Run } from '../../shared/types';
import { AGGREGATOR, inProcess } from '../../server/src/coverage/aggregator';
import { BusyError, Cancelled } from '../../server/src/coverage/gate';
import { IngestService } from '../../server/src/coverage/ingest';
import { readSource, SOURCE_DEADLINE_MS } from '../../server/src/coverage/source';
import { pgliteSql, type Sql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { loadSkill } from '../../server/src/skill/skill';
import { resetDb } from '../db';
import { batch, type Batch, loadStage, type StageModule, uuid } from '../coverage-seed';
import { bootApp, makeHome, runAt, writeRegistry } from '../fixtures';

const runId = (n: number) => `2026120${n}T090000-abc1234`;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const TWO_MIB = 2 * 1024 * 1024;

let db: PGlite;
let sql: Sql;
let stage: StageModule;
let app: NestExpressApplication | undefined;
let home: string;
let repo: string;
/** Makes every coverage read fail as a database that is gone. */
let down = false;
/** When set, every statement of a coverage read is reported to it and waits for what it returns. */
let stall: ((text: string) => Promise<void>) | undefined;

const watched = (): Sql => ({
  query: (text, params) => sql.query(text, params),
  tx: (fn) =>
    down
      ? Promise.reject(new Error('gone'))
      : sql.tx((t) =>
          fn({
            tx: t.tx,
            query: async (text, params) => {
              await stall?.(text);
              return t.query(text, params);
            }
          })
        )
});

const git = (root: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { encoding: 'utf8' }
  ).trim();

const write = (root: string, path: string, bytes: Buffer | string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), bytes);
};

/** The files of one commit of a new repository at `root`. */
function commit(root: string, files: Record<string, Buffer | string>): string {
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q');
  for (const [path, bytes] of Object.entries(files)) write(root, path, bytes);
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'seed');
  return git(root, 'rev-parse', 'HEAD');
}

type Seeded = { path: string; bytes: Buffer | string; confirmed?: boolean };

/** A deep run of `root` at `commitSha` whose evidence holds `files` as ids 1…n; the report and the stored package. */
function seed(n: number, root: string, commitSha: string, files: Seeded[], scope = '.'): void {
  const run: Run = runAt(runId(n), { tier: 'deep', scope, commit: commitSha, evidenceId: uuid(n) });
  write(root, `audits/2026-12-0${n}-audit.json`, JSON.stringify(run));
  const facts: Batch = batch(uuid(n), runId(n), { commit_sha: commitSha, scope });
  facts.files = files.map((f, i) => ({
    file_id: i + 1, path: f.path, lines: 10, version: `v${i + 1}`, byte_sha256: f.confirmed === false ? null : sha(Buffer.from(f.bytes)),
    inventory_state: 'scoped', version_state: f.confirmed === false ? 'uncertain' : 'confirmed'
  }));
  for (const table of ['decisions', 'assignments'] as const) facts[table] = facts[table].slice(0, files.length);
  stage.stagePackage(home, { kind: 'run', name: `run-${uuid(n)}`, projectKey: stage.projectKey(root, scope), scope, facts });
}

const stamps = { registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' };
const register = (...entries: [path: string, scope: string][]) =>
  writeRegistry(home, entries.map(([path, scope]) => ({ path, scope, name: path, ...stamps })));

async function boot(aggregator?: object): Promise<void> {
  app = await bootApp({ AM_HOME: home, db: watched() });
  // Twice: the first call may join a scan that started before the last package was staged.
  await app.get(IngestService).tick();
  await app.get(IngestService).tick();
  if (aggregator) Object.assign(app.get(AGGREGATOR) as object, aggregator);
}

const url = (root: string, n: number, query: string) => `/api/rows/${rowId(root)}/coverage/${runId(n)}/file/source${query}`;
const key = (n: number, fileId = 1) => `?file=${uuid(n)}:${fileId}`;
const get = (path: string) => request(app!.getHttpServer()).get(path);

const headers = (res: request.Response) => [res.status, res.headers['cache-control'], res.headers['x-content-type-options']];
const SAFE = [200, 'no-store', 'nosniff'];

async function state(root: string, n: number, query: string): Promise<unknown> {
  const res = await get(url(root, n, query));
  expect(headers(res)).toEqual(SAFE);
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  return res.body;
}

async function bytes(root: string, n: number, query: string): Promise<string> {
  const res = await get(url(root, n, query));
  expect(headers(res)).toEqual(SAFE);
  expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
  return res.text;
}

beforeAll(async () => {
  stage = await loadStage();
  db = new PGlite();
  sql = pgliteSql(db);
});

beforeEach(async () => {
  await resetDb(db);
  home = makeHome();
  repo = join(home, 'repo');
  down = false;
  stall = undefined;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  jest.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

afterAll(async () => {
  await db.close();
});

const ODD = 'src/a b/ünï #1.js';

describe('GET rows/:id/coverage/:runId/file/source', () => {
  it('returns the committed bytes, a path with spaces, Unicode and # included', async () => {
    const text = 'const ü = 1;\r\nlast line without newline';
    const c = commit(repo, { [ODD]: text });
    seed(1, repo, c, [{ path: ODD, bytes: text }]);
    register([repo, '.']);
    await boot();
    expect(await bytes(repo, 1, key(1))).toBe(text);
  });

  it('never reads the working tree', async () => {
    const c = commit(repo, { 'src/a.js': 'committed\n', 'src/b.js': 'committed too\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'committed\n' }, { path: 'src/b.js', bytes: 'committed too\n' }]);
    write(repo, 'src/a.js', 'edited since\n');
    rmSync(join(repo, 'src/b.js'));
    register([repo, '.']);
    await boot();
    expect(await bytes(repo, 1, key(1))).toBe('committed\n');
    expect(await bytes(repo, 1, key(1, 2))).toBe('committed too\n');
  });

  it('resolves a path against a scoped row, not the repository top', async () => {
    const root = join(repo, 'pkg');
    const c = commit(repo, { 'src/a.js': 'the other one\n', 'pkg/src/a.js': 'scoped\n' });
    seed(1, root, c, [{ path: 'src/a.js', bytes: 'scoped\n' }], 'pkg');
    register([root, 'pkg']);
    await boot();
    expect(await bytes(root, 1, key(1))).toBe('scoped\n');
  });

  it('answers mismatch for other bytes, a path the commit lacks and a version never confirmed', async () => {
    const c = commit(repo, { 'src/a.js': 'edited before the commit\n', 'src/dir/x.js': 'x\n' });
    seed(1, repo, c, [
      { path: 'src/a.js', bytes: 'what was read\n' }, { path: 'src/gone.js', bytes: 'gone\n' }, { path: 'src/dir', bytes: 'x\n' },
      { path: 'src/dir/x.js', bytes: 'x\n', confirmed: false }
    ]);
    register([repo, '.']);
    await boot();
    for (const fileId of [1, 2, 3, 4]) expect(await state(repo, 1, key(1, fileId))).toEqual({ state: 'mismatch' });
  });

  it('answers commit-missing for a commit git does not have', async () => {
    commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, 'f'.repeat(40), [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    expect(await state(repo, 1, key(1))).toEqual({ state: 'commit-missing' });
  });

  it('answers not-mounted for a row with no repository this server can see', async () => {
    seed(1, repo, 'f'.repeat(40), [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    expect(await state(repo, 1, key(1))).toEqual({ state: 'not-mounted' });
  });

  it('answers too-large over 2 MiB and serves exactly 2 MiB', async () => {
    const over = Buffer.alloc(TWO_MIB + 1, 'a');
    const exact = Buffer.alloc(TWO_MIB, 'b');
    const c = commit(repo, { over, exact });
    seed(1, repo, c, [{ path: 'over', bytes: over }, { path: 'exact', bytes: exact }]);
    register([repo, '.']);
    await boot();
    expect(await state(repo, 1, key(1))).toEqual({ state: 'too-large' });
    expect(await bytes(repo, 1, key(1, 2))).toHaveLength(TWO_MIB);
  });

  it('answers binary for a NUL byte and for invalid UTF-8', async () => {
    const nul = Buffer.from('a\0b\n');
    const latin = Buffer.from([0x61, 0xff, 0x0a]);
    const c = commit(repo, { nul, latin });
    seed(1, repo, c, [{ path: 'nul', bytes: nul }, { path: 'latin', bytes: latin }]);
    register([repo, '.']);
    await boot();
    for (const fileId of [1, 2]) expect(await state(repo, 1, key(1, fileId))).toEqual({ state: 'binary' });
  });

  it('takes a version key and a range only, and reaches git for nothing else', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    // The newer run is at a later commit with other bytes at the same path.
    write(repo, 'src/a.js', 'later\n');
    git(repo, 'add', 'src/a.js');
    git(repo, 'commit', '-qm', 'later');
    seed(2, repo, git(repo, 'rev-parse', 'HEAD'), [{ path: 'src/a.js', bytes: 'later\n' }]);
    register([repo, '.']);
    const source = jest.fn(inProcess.source);
    await boot();
    const spied = app!.get<typeof inProcess>(AGGREGATOR);
    const original = spied.source;
    spied.source = source;
    try {
      const bad = [
        '', '?path=src/a.js', `${key(1)}&path=src/a.js`, '?file=../a.js', '?file=/etc/passwd', `${key(1)}&file=x`, `${key(1)}&dim=bugs`,
        `${key(1)}&offset=0`, `${key(1)}&commit=HEAD`, `${key(1)}&last=1&loop=x`
      ];
      for (const query of bad) {
        const res = await get(url(repo, 2, query));
        expect([query, ...headers(res)]).toEqual([query, 400, 'no-store', 'nosniff']);
      }
      // Run 1 is outside run 2's default selection; an id the run does not hold, and another row's evidence id.
      for (const query of [key(1), key(2, 9), key(7)]) {
        const res = await get(url(repo, 2, query));
        expect([query, ...headers(res), res.body.code]).toEqual([query, 404, 'no-store', 'nosniff', 'no-such-file']);
      }
      expect(source).not.toHaveBeenCalled();
      expect(source).not.toHaveBeenCalled();
      spied.source = original;
      // Each run's key reads at its own report's commit, not the anchor's.
      expect(await bytes(repo, 2, `${key(1)}&last=2`)).toBe('a\n');
      expect(await bytes(repo, 2, key(2))).toBe('later\n');
    } finally {
      spied.source = original;
    }
  });

  it('answers a pending run and a database that is down as the other routes do', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    seed(2, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    expect(await state(repo, 2, key(2))).toEqual({ state: 'pending' });
    down = true;
    const res = await get(url(repo, 1, key(1)));
    expect([...headers(res), res.body.code]).toEqual([503, 'no-store', 'nosniff', 'unavailable']);
  });

  it('answers a rejected run with its code', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    register([repo, '.']);
    await boot();
    seed(2, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    const rejected = join(home, 'coverage', 'rejected', `run-${uuid(2)}`);
    mkdirSync(dirname(rejected), { recursive: true });
    renameSync(join(home, 'coverage', 'pending', `run-${uuid(2)}`), rejected);
    writeFileSync(join(rejected, 'reason.json'), '{"code":"invalid-facts"}');
    expect(await state(repo, 2, key(2))).toEqual({ state: 'rejected', code: 'invalid-facts' });
  });

  it('answers a schema this server does not read as unsupported-schema', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    await app!.close();
    await db.exec('UPDATE evidence.schema_version SET version = 99');
    app = await bootApp({ AM_HOME: home, db: watched() });
    expect(await state(repo, 1, key(1))).toEqual({ state: 'unsupported-schema', code: 'unsupported-schema' });
  });

  it('answers 503 busy when the worker pool has no room', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    const spied = app!.get<typeof inProcess>(AGGREGATOR);
    const original = spied.source;
    spied.source = () => Promise.reject(new BusyError('the aggregation queue is full'));
    try {
      const res = await get(url(repo, 1, key(1)));
      expect([...headers(res), res.body.code]).toEqual([503, 'no-store', 'nosniff', 'busy']);
      expect(res.body.message).toBe('The evidence database did not answer in time. Retry shortly.');
    } finally {
      spied.source = original;
    }
  });

  it('answers 503 busy when git does not answer in time', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    const skill = await loadSkill();
    const real = skill.git;
    // What execFileSync throws past its timeout.
    skill.git = {
      gitSafe: () => {
        throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }
    };
    try {
      const res = await get(url(repo, 1, key(1)));
      expect([...headers(res), res.body.code, res.body.message]).toEqual([
        503, 'no-store', 'nosniff', 'busy', 'Reading the source took too long. Retry shortly.'
      ]);
    } finally {
      skill.git = real;
    }
  });

  it('sends no further statement for a client that leaves mid-read, and logs no failure', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    // The ingester shares the database; stopped, only the request's statements are seen.
    await app!.get(IngestService).onModuleDestroy();
    const logged = [jest.spyOn(Logger.prototype, 'error'), jest.spyOn(Logger.prototype, 'warn')];
    const sent: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    stall = (text) => {
      sent.push(text);
      return held;
    };
    const { port } = app!.getHttpServer().address() as AddressInfo;
    const client = httpRequest({ port, host: '127.0.0.1', path: url(repo, 1, key(1)) });
    client.on('error', () => undefined);
    client.end();
    const until = async (what: () => boolean) => {
      for (let i = 0; i < 200 && !what(); i += 1) await new Promise((r) => setTimeout(r, 5));
    };
    await until(() => sent.length > 0);
    client.destroy();
    // Time for the server to see the connection close.
    await new Promise((r) => setTimeout(r, 100));
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toHaveLength(1);
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });

  it('runs nothing the repository config names', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n', '.gitattributes': '*.js filter=evil diff=evil\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    seed(2, repo, 'f'.repeat(40), [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    const marker = join(home, 'marker');
    const script = join(home, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(script, 0o755);
    const hooks = join(home, 'hooks');
    mkdirSync(hooks);
    for (const hook of ['post-index-change', 'post-checkout', 'reference-transaction']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    const set = (name: string, value: string) => git(repo, 'config', name, value);
    for (const name of ['core.fsmonitor', 'filter.evil.smudge', 'filter.evil.clean', 'filter.evil.process', 'diff.evil.textconv', 'core.sshCommand']) {
      set(name, script);
    }
    set('core.hooksPath', hooks);
    // A partial clone: a missing object would be fetched from the promisor remote, which is a command.
    set('core.repositoryformatversion', '1');
    set('extensions.partialclone', 'origin');
    set('remote.origin.promisor', 'true');
    set('remote.origin.url', `ext::${script}`);
    set('protocol.ext.allow', 'always');
    await boot();
    expect(await bytes(repo, 1, key(1))).toBe('a\n');
    expect(await state(repo, 2, key(2))).toEqual({ state: 'commit-missing' });
    expect(existsSync(marker)).toBe(false);
  });

  it('answers 503 busy in its own words when the source job is not done by its deadline, and stops the job', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    const spied = app!.get<typeof inProcess>(AGGREGATOR);
    const original = spied.source;
    let reached!: (signal: AbortSignal) => void;
    const seen = new Promise<AbortSignal>((r) => (reached = r));
    // As the pool: the job is over, as cancelled, once its signal aborts.
    spied.source = (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Cancelled()));
        reached(signal!);
      });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'Date', 'performance', 'hrtime'] });
    try {
      const answer = get(url(repo, 1, key(1))).then((res) => res);
      const signal = await seen;
      jest.advanceTimersByTime(SOURCE_DEADLINE_MS - 1);
      expect(signal.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      const res = await answer;
      expect([...headers(res), res.body.code, res.body.message]).toEqual([
        503, 'no-store', 'nosniff', 'busy', 'Reading the source took too long. Retry shortly.'
      ]);
      // An answered job leaves no deadline behind.
      spied.source = original;
      const set = jest.spyOn(globalThis, 'setTimeout');
      const cleared = jest.spyOn(globalThis, 'clearTimeout');
      expect(await bytes(repo, 1, key(1))).toBe('a\n');
      const deadlines = set.mock.results.filter((_, i) => set.mock.calls[i][1] === SOURCE_DEADLINE_MS).map((r) => r.value);
      expect(deadlines).toHaveLength(1);
      expect(cleared).toHaveBeenCalledWith(deadlines[0]);
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
      spied.source = original;
    }
  });

  it('cancels the work of a client that leaves', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    seed(1, repo, c, [{ path: 'src/a.js', bytes: 'a\n' }]);
    register([repo, '.']);
    await boot();
    const spied = app!.get<typeof inProcess>(AGGREGATOR);
    const original = spied.source;
    let reached!: (signal: AbortSignal) => void;
    const seen = new Promise<AbortSignal>((r) => (reached = r));
    spied.source = (_request, signal) => {
      reached(signal!);
      return new Promise(() => undefined);
    };
    try {
      const { port } = app!.getHttpServer().address() as AddressInfo;
      const client = httpRequest({ port, host: '127.0.0.1', path: url(repo, 1, key(1)) });
      client.on('error', () => undefined);
      client.end();
      const signal = await seen;
      expect(signal.aborted).toBe(false);
      client.destroy();
      for (let i = 0; i < 200 && !signal.aborted; i += 1) await new Promise((r) => setTimeout(r, 5));
      expect(signal.aborted).toBe(true);
    } finally {
      spied.source = original;
    }
  });
});

describe('readSource', () => {
  it('reads a name with a backslash, which is an ordinary character in a file name here', async () => {
    const c = commit(repo, { 'src/a\\b.js': 'odd\n' });
    expect(await readSource(repo, c, 'src/a\\b.js', { sha256: sha(Buffer.from('odd\n')) })).toEqual({ bytes: Buffer.from('odd\n') });
  });

  it('asks git nothing for a root that is not there, a short commit or a path that is not a clean relative one', async () => {
    const c = commit(repo, { 'src/a.js': 'a\n' });
    const expected = { sha256: sha(Buffer.from('a\n')) };
    expect(await readSource(join(home, 'nowhere'), c, 'src/a.js', expected)).toEqual({ state: 'not-mounted' });
    for (const commitSha of ['HEAD', c.slice(0, 7), `${c}~0`, '--batch']) {
      expect(await readSource(repo, commitSha, 'src/a.js', expected)).toEqual({ state: 'commit-missing' });
    }
    for (const path of ['', '/etc/passwd', '../a.js', 'src/../src/a.js', './src/a.js', 'src//a.js', 'src/a.js\0']) {
      expect(await readSource(repo, c, path, expected)).toEqual({ state: 'mismatch' });
    }
    expect(await readSource(repo, c, 'src/a.js', expected)).toEqual({ bytes: Buffer.from('a\n') });
    expect(await readSource(repo, c, 'src/a.js', { ...expected, length: 3 })).toEqual({ state: 'mismatch' });
  });
});
