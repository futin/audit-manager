import fs, { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { composeCommand } from '../../shared/launch';
import { pgliteSql } from '../../server/src/db/sql';
import { loadSkill, SKILL, type Skill } from '../../server/src/skill/skill';
import { rowId } from '../../server/src/registry/row-id';
import { AgentsClient } from '../../server/src/agents/agents.client';
import { bootApp, makeHome, makeRepo, measuredRun, writeRegistry } from '../fixtures';
import { startStub, type Reply } from './agents-stub';

const MIN = 60_000;
const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security', 'dependencies'];
const iso = (agoMin: number) => new Date(Date.now() - agoMin * MIN).toISOString();

/** How old a lock must be before a writer takes it for a crashed one's. */
const lockStaleMs = async (): Promise<number> => {
  const root = join(__dirname, '../..');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const importEsm = require(join(root, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ LOCK_STALE_MS: number }>;
  return (await importEsm(pathToFileURL(join(root, 'skills/audit/file-lock.mjs')).href)).LOCK_STALE_MS;
};

/** Every path under `dir` with its type, size and mtime, so any create, write or touch shows as a difference. */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      out.push(`${p} ${st.isDirectory() ? 'dir' : 'file'} ${st.size} ${st.mtimeMs}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

describe('launch routes', () => {
  let app: NestExpressApplication;
  let home: string;
  let root: string;
  let repo: string;
  let id: string;
  let routes: Record<string, Reply>;
  let stub: Awaited<ReturnType<typeof startStub>>;

  beforeEach(async () => {
    home = makeHome();
    root = makeHome();
    repo = makeRepo(root, 'app', [{ file: '2026-11-30-audit.json', run: measuredRun('20261130T090000-aaaaaaa', { tests: 60, docs: 70 }) }]);
    id = rowId(repo);
    writeRegistry(home, [{ path: repo, scope: '.', name: 'app', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
    routes = {
      'GET /api/health': { body: { spawnAvailable: true, desktopAvailable: true, spawnMaxPermission: 'auto' } },
      'GET /api/configs': { body: { projects: [{ dirName: 'app-proj', path: repo }] } },
      'POST /api/spawn': { body: { sessionId: 'sess-1' } }
    };
    stub = await startStub(routes);
    process.env.AM_AGENTS_URL = stub.url;
    app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: root });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.AM_AGENTS_URL;
    await app.close();
    await stub.close();
  });

  const http = () => request(app.getHttpServer());
  const measure = { kind: 'measure', surface: 'dashboard', model: 'sonnet', effort: 'high', dims: ['docs'], depth: 'quick', serial: false, full: false };
  const launches = () => readdirSync(join(home, 'launches')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(home, 'launches', f), 'utf8')));
  const writeRecord = (launchId: string, extra: object) => {
    mkdirSync(join(home, 'launches'), { recursive: true });
    const at = iso(1);
    writeFileSync(
      join(home, 'launches', `${launchId}.json`),
      JSON.stringify({ schema: 1, launchId, row: id, repo, kind: 'measure', surface: 'dashboard', status: 'started', startedAt: at, updatedAt: at, beat: at, ...extra })
    );
  };
  const writeLoop = (loopId: string, extra: object) => {
    mkdirSync(join(home, 'improve', loopId), { recursive: true });
    writeFileSync(join(home, 'improve', loopId, 'loop.json'), JSON.stringify({ schema: 1, loopId, repo, kind: 'improve', dimension: 'tests', maxRounds: 3, target: { score: 100 }, status: 'round', rounds: [], startedAt: iso(30), beat: iso(1), ...extra }));
  };

  /** Runs `fn` while the repo's `audits/` cannot be listed. */
  const withAuditsUnlistable = async (fn: () => Promise<void>) => {
    const real = fs.readdirSync as (...args: unknown[]) => unknown;
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(((...args: unknown[]) => {
      if (args[0] === join(repo, 'audits')) throw Object.assign(new Error('EMFILE: planted'), { code: 'EMFILE' });
      return real.apply(fs, args);
    }) as never);
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
  };

  /** Runs `fn` while the run record `file` cannot be read. */
  const withRecordUnreadable = async (file: string, fn: () => Promise<void>) => {
    const real = fs.readFileSync as (...args: unknown[]) => unknown;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      if (args[0] === join(repo, 'audits', file)) throw Object.assign(new Error('EMFILE: planted'), { code: 'EMFILE' });
      return real.apply(fs, args);
    }) as never);
    try {
      await fn();
    } finally {
      spy.mockRestore();
    }
  };

  describe('POST launches', () => {
    it('a Measure: writes the record, spawns on the dashboard with auto and one-shot, records the session', async () => {
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      const [record] = launches();
      expect(res.body).toEqual({ launchId: record.launchId });
      expect(record.launchId).toMatch(/^\d{8}T\d{6}-[0-9a-f]{6}$/);
      expect(record).toMatchObject({ schema: 1, row: id, repo, kind: 'measure', dims: ['docs'], status: 'starting', sessionId: 'sess-1', model: 'sonnet' });
      expect(record.command).toBe(composeCommand(measure as never, 80, record.launchId));
      expect(record.command).toBe(`/improve measure docs --launch ${record.launchId}`);
      const spawn = stub.seen.find((s) => s.url === '/api/spawn');
      expect(spawn?.body).toEqual({ project: 'app-proj', prompt: record.command, model: 'sonnet', effort: 'high', surface: 'dashboard', permissionMode: 'auto', oneShot: true });
    });

    it('a Desktop launch: spawns on the desktop, not one-shot, and leaves out the model and effort the body does not name', async () => {
      const body = { kind: 'measure', surface: 'desktop', dims: ['docs'], depth: 'quick', serial: false, full: false };
      await http().post(`/api/rows/${id}/launches`).send(body).expect(200);
      const [record] = launches();
      expect(record).toMatchObject({ surface: 'desktop', status: 'starting', sessionId: 'sess-1' });
      const spawn = stub.seen.find((s) => s.url === '/api/spawn');
      expect(spawn?.body).toEqual({ project: 'app-proj', prompt: record.command, surface: 'desktop', permissionMode: 'auto', oneShot: false });
    });

    it('an Improve', async () => {
      const body = { kind: 'improve', surface: 'dashboard', model: 'opus', effort: 'max', dim: 'tests', target: 90, rounds: 2 };
      await http().post(`/api/rows/${id}/launches`).send(body).expect(200);
      expect(launches()[0].command).toMatch(/^\/improve tests to 90 max 2 read 80 --launch /);
    });

    it('an Improve reads firmReadPct from the saved settings at launch time, without a warning', async () => {
      const db = new PGlite();
      await app.close();
      app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: root, db: pgliteSql(db) });
      const warn = jest.spyOn(Logger.prototype, 'warn');
      try {
        await http().put('/api/settings').send({ firmReadPct: 90 }).expect(200);
        const body = { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 90, rounds: 2 };
        await http().post(`/api/rows/${id}/launches`).send(body).expect(200);
        const [record] = launches();
        expect(record.command).toBe(`/improve tests to 90 max 2 read 90 --launch ${record.launchId}`);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        await db.close();
      }
    });

    it('a launch on default settings reads 80 and logs one warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const body = { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 90, rounds: 2 };
        await http().post(`/api/rows/${id}/launches`).send(body).expect(200);
        const [record] = launches();
        expect(record.command).toBe(`/improve tests to 90 max 2 read 80 --launch ${record.launchId}`);
        expect(warn.mock.calls).toEqual([[expect.stringContaining(record.launchId)]]);
      } finally {
        warn.mockRestore();
      }
    });

    it('a Measure launch on default settings, which carries no setting, logs no warning', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('a launch id in the body is ignored', async () => {
      const res = await http().post(`/api/rows/${id}/launches`).send({ ...measure, launchId: '../../evil' }).expect(200);
      expect(res.body.launchId).toMatch(/^\d{8}T\d{6}-[0-9a-f]{6}$/);
    });

    it('two simultaneous POSTs: one 200, one 409 run-live', async () => {
      const [a, b] = await Promise.all([http().post(`/api/rows/${id}/launches`).send(measure), http().post(`/api/rows/${id}/launches`).send(measure)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body.code).toBe('run-live');
      expect(loser.body.message).toBe('docs is running on this repo: one run per dimension (docs)');
      expect(launches()).toHaveLength(1);
    });

    it('a live whole-repo Measure refuses an Improve on any one dimension with 409 run-live', async () => {
      writeRecord('L-all', { dims: null, depth: 'deep' });
      const improve = { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 90, rounds: 2 };
      const res = await http().post(`/api/rows/${id}/launches`).send(improve).expect(409);
      expect(res.body).toEqual({ message: 'An audit of the whole repo is running on this repo: one run per dimension (tests)', code: 'run-live' });
      expect(launches()).toHaveLength(1);
    });

    it('a live typed loop on another dimension does not block a Measure', async () => {
      writeLoop('L-typed', {});
      await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
    });

    it('two typed loops live on docs and tests: the board refuses only the overlapping dimension', async () => {
      writeLoop('L-a', { dimension: 'docs' });
      writeLoop('L-b', { dimension: 'tests' });
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(409);
      expect(res.body).toEqual({ message: 'docs is running on this repo: one run per dimension (docs)', code: 'run-live' });
    });

    describe.each([
      ['a typed loop.json', () => writeLoop('L-docs', { dimension: 'docs' })],
      ['a board launch record', () => writeRecord('L-docs', { kind: 'improve', dim: 'docs' })]
    ])('a live improve on docs (%s)', (_name, setup) => {
      const improve = (dim: string) => ({ kind: 'improve', surface: 'dashboard', dim, target: 90, rounds: 2 });
      const post = (b: object) => http().post(`/api/rows/${id}/launches`).send(b);
      const docs = { message: 'docs is running on this repo: one run per dimension (docs)', code: 'run-live' };

      it('lets a tests Improve and a tests Measure through, refuses docs and a docs,tests Measure, and a whole-repo Measure waits', async () => {
        setup();
        await post(improve('tests')).expect(200);
        rmSync(join(home, 'launches', launches().find((l) => l.dim === 'tests').launchId + '.json'));
        await post({ ...measure, dims: ['tests'] }).expect(200);
        rmSync(join(home, 'launches', launches().find((l) => l.kind === 'measure' && l.dims?.[0] === 'tests').launchId + '.json'));
        expect((await post(improve('docs')).expect(409)).body).toEqual(docs);
        expect((await post({ ...measure, dims: ['docs', 'tests'] }).expect(409)).body).toEqual(docs);
        expect((await post({ ...measure, dims: null }).expect(409)).body).toEqual({
          message: 'docs is running on this repo: a whole-repo run waits until nothing runs',
          code: 'run-live'
        });
      });
    });

    it('a live Measure of fe-be,bugs: a several-dimension Measure waits, a one-dimension one does not', async () => {
      writeRecord('L-two', { dims: ['fe-be', 'bugs'] });
      const res = await http().post(`/api/rows/${id}/launches`).send({ ...measure, dims: ['tests', 'docs'] }).expect(409);
      expect(res.body).toEqual({ message: 'An audit of 2 dimensions is running on this repo: one audit of several dimensions at a time', code: 'run-live' });
      await http().post(`/api/rows/${id}/launches`).send({ ...measure, dims: ['tests'] }).expect(200);
    });

    it('a several-dimension Measure starts while only a one-dimension run it does not claim is live', async () => {
      writeRecord('L-bugs', { kind: 'improve', dim: 'bugs' });
      const res = await http().post(`/api/rows/${id}/launches`).send({ ...measure, dims: ['docs', 'tests'] }).expect(200);
      expect(launches().find((l) => l.launchId === res.body.launchId)).toMatchObject({ kind: 'measure', dims: ['docs', 'tests'], status: 'starting', sessionId: 'sess-1' });
    });

    it.each<[string, string[] | null]>([
      ['a several-dimension', ['docs', 'tests']],
      ['a whole-repo', null]
    ])('%s Measure starts when nothing is running', async (_name, dims) => {
      const res = await http().post(`/api/rows/${id}/launches`).send({ ...measure, dims }).expect(200);
      expect(launches()).toHaveLength(1);
      expect(launches()[0]).toMatchObject({ launchId: res.body.launchId, dims, status: 'starting', sessionId: 'sess-1' });
    });

    it('agents-down, desktop-unavailable, project-unknown and permission-ceiling', async () => {
      const post = (b: object = measure) => http().post(`/api/rows/${id}/launches`).send(b);
      for (const body of [{ spawnAvailable: false }, {}]) {
        routes['GET /api/health'] = { body };
        expect((await post().expect(409)).body).toEqual({
          message: 'The dashboard on this machine answered, but it cannot start sessions, so nothing can be started from here. Copy the command and type it instead.',
          code: 'agents-down'
        });
      }
      routes['GET /api/health'] = { drop: true };
      expect((await post().expect(409)).body).toEqual({
        message: 'The dashboard on this machine did not answer, so nothing can be started from here. Copy the command and type it instead.',
        code: 'agents-down'
      });
      routes['GET /api/health'] = { body: { spawnAvailable: true, desktopAvailable: false, spawnMaxPermission: 'auto' } };
      expect((await post({ kind: 'measure', surface: 'desktop', dims: null, depth: 'quick', serial: false, full: false }).expect(409)).body).toEqual({
        message: 'The desktop app is not available to the dashboard: run on Dashboard',
        code: 'desktop-unavailable'
      });
      routes['GET /api/health'] = { body: { spawnAvailable: true, spawnMaxPermission: 'acceptEdits' } };
      expect((await post().expect(409)).body).toEqual({
        message: "The dashboard's permission ceiling is below auto: raise it in the dashboard to run from the board",
        code: 'permission-ceiling'
      });
      routes['GET /api/health'] = { body: { spawnAvailable: true, spawnMaxPermission: 'auto' } };
      routes['GET /api/configs'] = { body: { projects: [] } };
      expect((await post().expect(409)).body).toEqual({ message: 'open this repo once in Claude Code, or pin it in the dashboard', code: 'project-unknown' });
      expect(() => launches()).toThrow();
    });

    it.each([
      ['answers 500', { status: 500 }],
      ['drops the connection', { drop: true }]
    ])('a dashboard that is up and %s for its project list is agents-down, not an unknown project, and leaves no launch record', async (_name, reply) => {
      routes['GET /api/configs'] = reply;
      expect((await http().post(`/api/rows/${id}/launches`).send(measure).expect(409)).body).toEqual({
        message: 'The dashboard on this machine did not list its projects, so nothing can be started from here. Retry, or copy the command and type it instead.',
        code: 'agents-down'
      });
      expect(() => launches()).toThrow();
      expect(stub.seen.filter((s) => s.url === '/api/spawn')).toEqual([]);
    });

    it('a repo whose audits/ cannot be listed: a launch is a 500 that names the cause, not "no score yet"', async () => {
      const improve = { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 90, rounds: 2 };
      await withAuditsUnlistable(async () => {
        const res = await http().post(`/api/rows/${id}/launches`).send(improve);
        expect({ status: res.status, body: res.body }).toEqual({
          status: 500,
          body: { message: "This repo's run records could not be read (audits/: could not read the folder — EMFILE).", code: 'records-unreadable' }
        });
      });
      expect(() => launches()).toThrow();
      await http().post(`/api/rows/${id}/launches`).send(improve).expect(200);
    });

    describe('with two records, the newest of them', () => {
      const NEWEST = '2026-12-01-audit.json';
      const improve = (dim: string) => http().post(`/api/rows/${id}/launches`).send({ kind: 'improve', surface: 'dashboard', dim, target: 90, rounds: 2 });
      const writeNewest = (scores: Record<string, number>) =>
        writeFileSync(join(repo, 'audits', NEWEST), JSON.stringify(measuredRun('20261201T090000-bbbbbbb', scores)));
      const UNREAD = {
        status: 500,
        body: { message: `This repo's run records could not be read (${NEWEST}: could not read the file — EMFILE).`, code: 'records-unreadable' }
      };
      const refused = async (dim: string) => {
        const res = await improve(dim);
        expect({ status: res.status, body: res.body }).toEqual(UNREAD);
        expect(() => launches()).toThrow();
        expect(stub.seen.filter((s) => s.url === '/api/spawn')).toEqual([]);
      };

      it('unreadable and alone in scoring the dimension: a launch is a 500 that names the file, not "no score yet", and GET live still answers', async () => {
        writeNewest({ security: 60 });
        await withRecordUnreadable(NEWEST, async () => {
          await refused('security');
          await http().get(`/api/rows/${id}/live`).expect(200);
        });
        await improve('security').expect(200);
      });

      it('unreadable while an older one scores the dimension too: still the 500, so the older score is not used', async () => {
        writeNewest({ tests: 90 });
        await withRecordUnreadable(NEWEST, () => refused('tests'));
      });

      it('read but not valid: the launch is checked against the older score', async () => {
        writeFileSync(join(repo, 'audits', NEWEST), '{ not json');
        await improve('tests').expect(200);
      });
    });

    it('the permission ceiling passes when the dashboard names none, and when it is above auto', async () => {
      routes['GET /api/health'] = { body: { spawnAvailable: true, desktopAvailable: true } };
      await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      expect(launches()).toHaveLength(1);
      // That launch holds docs now (one run per dimension): clear it so the second one reaches the ceiling check.
      rmSync(join(home, 'launches'), { recursive: true });
      routes['GET /api/health'] = { body: { spawnAvailable: true, desktopAvailable: true, spawnMaxPermission: 'bypassPermissions' } };
      await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      expect(launches()).toHaveLength(1);
    });

    it('a refused spawn answers 502 and marks the record failed with the reason', async () => {
      routes['POST /api/spawn'] = { status: 500, body: { error: 'no such project' } };
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(502);
      expect(res.body.message).toBe('no such project');
      expect(launches()[0]).toMatchObject({ status: 'failed', reason: 'no such project' });
      // a failed record does not hold the repo
      routes['POST /api/spawn'] = { body: { sessionId: 's2' } };
      await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
    });

    it('a refused spawn whose body stalls past the budget is a 502 too, and the record is failed, not left starting', async () => {
      routes['POST /api/spawn'] = { stall: true, status: 403 };
      app.get(AgentsClient).spawnTimeoutMs = 300;
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(502);
      expect(res.body.message).toBe('the dashboard answered 403');
      expect(launches()[0]).toMatchObject({ status: 'failed', reason: 'the dashboard answered 403' });
    });

    it('a record lock held through the spawn: the launch still answers 200, and sessionId lands once the lock is released', async () => {
      const lockOf = () => join(home, 'launches', `${launches()[0].launchId}.json.lock`);
      routes['POST /api/spawn'] = { body: { sessionId: 'sess-late' }, before: () => writeFileSync(lockOf(), '1 now other\n') };
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      expect(res.body).toEqual({ launchId: launches()[0].launchId });
      expect(launches()[0].sessionId).toBeUndefined();
      rmSync(lockOf());
      const deadline = Date.now() + 3_000;
      while (launches()[0].sessionId === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(launches()[0]).toMatchObject({ status: 'starting', sessionId: 'sess-late' });
    });

    it.each<[string, Reply, number, string, object]>([
      ['the session id', { body: { sessionId: 'sess-1' } }, 200, 'sessionId', { sessionId: 'sess-1' }],
      ['the refusal', { status: 500, body: { error: 'no such project' } }, 502, 'status failed', { status: 'failed', reason: 'no such project' }]
    ])('a post-spawn write of %s that fails twice keeps its answer and warns once, naming the launch and the field', async (_name, reply, status, field, patch) => {
      routes['POST /api/spawn'] = reply;
      const skill = app.get<Skill>(SKILL);
      const real = skill.launch;
      // The real second try waits 12 s on the lock, so the write itself is stubbed: it fails at once, with its own error for each try.
      const update = jest.fn().mockResolvedValueOnce({ error: 'locked, first' }).mockResolvedValueOnce({ error: 'locked, second' });
      skill.launch = { ...real, updateLaunchAsync: update } as Skill['launch'];
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        await http().post(`/api/rows/${id}/launches`).send(measure).expect(status);
        const [{ launchId }] = launches();
        const deadline = Date.now() + 3_000;
        while (warn.mock.calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        expect(update.mock.calls.map((c) => c[2])).toEqual([patch, patch]);
        // The request awaits the first try, so that one keeps the lock's default wait; the second must outlast a crashed writer's lock.
        const [first, second] = update.mock.calls.map((c) => (c[4] as { waitMs?: number }).waitMs);
        expect(first).toBeUndefined();
        expect(second).toBeGreaterThan(await lockStaleMs());
        expect(warn.mock.calls).toEqual([[`launch ${launchId}: ${field} not saved: locked, second`]]);
      } finally {
        warn.mockRestore();
        skill.launch = real;
      }
    });

    it('a spawn whose outcome is unknown answers 200 and leaves the record starting, so the skill can still start it', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      routes['POST /api/spawn'] = { status: 200, body: {} };
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      const [record] = launches();
      expect(res.body).toEqual({ launchId: record.launchId });
      expect(record.status).toBe('starting');
      expect(record.reason).toBeUndefined();
      expect(warn.mock.calls).toEqual([[`launch ${record.launchId}: the dashboard returned no session id; left starting`]]);
      expect(record.sessionId).toBeUndefined();
      const lib = (await loadSkill()).launch;
      lib.updateLaunch(join(home, 'launches', `${record.launchId}.json`), 'skill', { status: 'started', loopId: 'M1' }, new Date());
      expect(launches()[0]).toMatchObject({ status: 'started', loopId: 'M1' });
      writeLoop('M1', { kind: 'measure', dims: ['docs'], dimension: undefined, launch: record.launchId });
      expect(lib.isRepoBusy(home, repo, new Date())).toMatchObject({ busy: true, launchId: record.launchId, loopId: 'M1' });
    });

    it('a spawn whose 200 reply is cut off answers 200 and leaves the record starting, not failed', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      routes['POST /api/spawn'] = { status: 200, cut: true };
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      const [record] = launches();
      expect(res.body).toEqual({ launchId: record.launchId });
      expect(record.status).toBe('starting');
      expect(record.reason).toBeUndefined();
      expect(warn.mock.calls).toEqual([[`launch ${record.launchId}: the dashboard took the spawn but its reply was cut off; left starting`]]);
    });

    it('a spawn whose socket drops before any headers answers 200 and leaves the record starting, not failed', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      routes['POST /api/spawn'] = { drop: true };
      const res = await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
      const [record] = launches();
      expect(res.body).toEqual({ launchId: record.launchId });
      expect(record.status).toBe('starting');
      expect(record.reason).toBeUndefined();
      expect(warn.mock.calls).toEqual([[`launch ${record.launchId}: the connection to the dashboard dropped before it answered; left starting`]]);
    });

    it('hostile or out-of-vocabulary bodies are 400, an unknown row 404, a foreign Host 403', async () => {
      const bad = [{}, 'x', null, { ...measure, kind: '../x' }, { ...measure, model: 'gpt' }, { ...measure, dims: ['nope'] }, { ...measure, dims: [] }, { kind: 'improve', surface: 'desktop' }, { kind: 'improve', surface: 'dashboard', dim: 'tests', target: 50, rounds: 2 }, { ...measure, surface: 'desktop' }];
      for (const b of bad) await http().post(`/api/rows/${id}/launches`).send(b as never).expect(400);
      await http().post('/api/rows/nope/launches').send(measure).expect(404, { message: 'No such repo.', code: 'no-such-repo' });
      await http().post(`/api/rows/${id}/launches`).set('Host', 'evil.example:4323').send(measure).expect(403);
      expect(() => launches()).toThrow();
    });
  });

  describe('GET live', () => {
    const live = () => http().get(`/api/rows/${id}/live`);

    it('no records', async () => {
      expect((await live().expect(200)).body).toEqual({ live: false, repo: null, dims: {}, allowAutoMerge: null, busy: { repo: null, dims: {}, several: null } });
      await http().get('/api/rows/nope/live').expect(404, { message: 'No such repo.', code: 'no-such-repo' });
    });

    it('a repo whose audits/ cannot be listed still draws its runs and keeps the busy gate, with every dimension applicable', async () => {
      const next = measuredRun('20261201T090000-bbbbbbb', { tests: 60 }, [{ dim: 'db', reason: 'no database' }]);
      writeFileSync(join(repo, 'audits', '2026-12-01-audit.json'), JSON.stringify(next));
      writeRecord('L1', { kind: 'improve', dim: 'tests', loopId: 'lp' });
      writeLoop('lp', { launch: 'L1' });
      const readable = (await live().expect(200)).body;
      expect(readable).toMatchObject({ live: true, dims: { tests: { state: 'improving', launchId: 'L1' } } });
      await withAuditsUnlistable(async () => expect((await live().expect(200)).body).toEqual(readable));

      // A live whole-repo Measure claims every dimension, so `busy.dims` names exactly the applicable ones.
      rmSync(join(home, 'improve'), { recursive: true });
      writeRecord('L1', { dims: null });
      expect(Object.keys((await live().expect(200)).body.busy.dims)).toEqual(DIMS.filter((d) => d !== 'db'));
      await withAuditsUnlistable(async () => {
        const body = (await live().expect(200)).body;
        expect(body).toMatchObject({ live: true, repo: { state: 'auditing', launchId: 'L1' } });
        expect(Object.keys(body.busy.dims)).toEqual(DIMS);
      });
    });

    it('a record changed on disk between two polls shows on the second, and a deleted one draws nothing', async () => {
      const skill = app.get<Skill>(SKILL);
      writeRecord('L1', { kind: 'improve', dim: 'tests' });
      const before = (await live().expect(200)).body;
      expect(before.live).toBe(true);
      expect(Object.keys(before.dims)).toEqual(['tests']);
      const file = skill.launch.launchFile(home, 'L1');
      const read = skill.launch.readLaunch(file);
      if ('error' in read) throw new Error(read.error);
      skill.launch.writeLaunch(file, { ...read.record, status: 'refused', reason: 'no audit' });
      const refused = (await live().expect(200)).body;
      expect(refused.live).toBe(false);
      expect(refused.busy.repo).toBeNull();
      expect(refused.dims.tests).not.toEqual(before.dims.tests);
      rmSync(file);
      expect((await live().expect(200)).body).toMatchObject({ live: false, repo: null, dims: {} });
    });

    it('an unchanged second poll re-reads only registry.json: no audit record, launch record or loop.json', async () => {
      writeRecord('L1', { kind: 'improve', dim: 'tests', loopId: 'lp' });
      writeLoop('lp', { launch: 'L1' });
      const audit = join(repo, 'audits', '2026-11-30-audit.json');
      const launch = join(home, 'launches', 'L1.json');
      const loop = join(home, 'improve', 'lp', 'loop.json');
      const ours = (calls: unknown[][]) => calls.map((c) => String(c[0])).filter((p) => p.startsWith(home) || p.startsWith(root));
      const spy = jest.spyOn(fs, 'readFileSync');
      try {
        const first = (await live().expect(200)).body;
        // Each input once, and once only. Without this the second half could pass on a poll that read nothing at all.
        const read = ours(spy.mock.calls);
        for (const p of [audit, launch, loop]) expect(read.filter((r) => r === p)).toEqual([p]);
        spy.mockClear();
        expect((await live().expect(200)).body).toEqual(first);
        expect(ours(spy.mock.calls)).toEqual([join(home, 'registry.json')]);
      } finally {
        spy.mockRestore();
      }
    });

    it('an unchanged second live poll folds no state; a run record that lands in between is folded in', async () => {
      // A live whole-repo Measure claims every dimension, so `busy.dims` names exactly the applicable ones.
      writeRecord('L1', { dims: null });
      const skill = app.get<Skill>(SKILL);
      const real = skill.state;
      const folds = jest.fn(real.stateAfter);
      skill.state = { ...real, stateAfter: folds };
      try {
        const first = (await live().expect(200)).body;
        expect(Object.keys(first.busy.dims)).toEqual(DIMS);
        expect(folds).toHaveBeenCalledTimes(1);
        expect((await live().expect(200)).body).toEqual(first);
        expect(folds).toHaveBeenCalledTimes(1);
        const next = measuredRun('20261201T090000-bbbbbbb', { tests: 60 }, [{ dim: 'db', reason: 'no database' }]);
        writeFileSync(join(repo, 'audits', '2026-12-01-audit.json'), JSON.stringify(next));
        expect(Object.keys((await live().expect(200)).body.busy.dims)).toEqual(DIMS.filter((d) => d !== 'db'));
      } finally {
        skill.state = real;
      }
    });

    it('one live poll lists the launch records and the loops once each, for the view and the busy gate together', async () => {
      writeRecord('L1', { kind: 'improve', dim: 'tests', loopId: 'lp' });
      writeLoop('lp', { launch: 'L1' });
      const spy = jest.spyOn(fs, 'readdirSync');
      try {
        const body = (await live().expect(200)).body;
        expect(body.live).toBe(true);
        expect(Object.keys(body.dims)).toEqual(['tests']);
        expect(spy.mock.calls.map((c) => String(c[0])).filter((p) => p.startsWith(home)).sort()).toEqual([join(home, 'improve'), join(home, 'launches')]);
      } finally {
        spy.mockRestore();
      }
    });

    it('a Measure with no dims draws one summary box and no card box, before and after the loop names its dims', async () => {
      writeRecord('L1', { dims: null, depth: 'deep', allowAutoMerge: false });
      const before = (await live().expect(200)).body;
      expect(before.live).toBe(true);
      expect(before.dims).toEqual({});
      expect(before.repo).toMatchObject({ head: 'Auditing the whole repo · deep', sub: '9 dimensions · one PR' });
      expect(before.allowAutoMerge).toBe(false);
      expect(before.busy).toEqual({
        repo: 'An audit of the whole repo is running on this repo: a whole-repo run waits until nothing runs',
        dims: Object.fromEntries(DIMS.map((d) => [d, 'An audit of the whole repo is running on this repo: one run per dimension (' + d + ')'])),
        several: 'An audit of the whole repo is running on this repo: one audit of several dimensions at a time'
      });
      writeLoop('M1', { kind: 'measure', dims: ['docs', 'tests'], dimension: undefined, target: undefined, launch: 'L1', allowAutoMerge: true, step: { at: 'pr-audit', prs: {} } });
      writeRecord('L1', { dims: null, depth: 'deep', loopId: 'M1' });
      const after = (await live().expect(200)).body;
      expect(after.dims).toEqual({});
      expect(after.repo).toMatchObject({ head: 'Auditing 2 dimensions · deep', sub: '2 dimensions · one PR' });
      expect(after.allowAutoMerge).toBe(true);
      expect(after.busy.repo).toBe('An audit of 2 dimensions is running on this repo: a whole-repo run waits until nothing runs');
      expect(after.busy.several).toContain('An audit of 2 dimensions');
    });

    it('the busy gate decides live: a record the gate names nothing for is not live, and busy is all empty', async () => {
      writeRecord('L1', { dims: ['docs'] });
      // The launch module is an ES module namespace (read-only), so the skill object's `launch` is swapped for a copy whose gate finds nothing.
      const skill = app.get<Skill>(SKILL);
      const real = skill.launch;
      skill.launch = { ...real, isRepoBusy: () => ({ busy: false }) } as Skill['launch'];
      try {
        expect((await live().expect(200)).body).toMatchObject({ live: false, busy: { repo: null, dims: {}, several: null } });
      } finally {
        skill.launch = real;
      }
    });

    it('live while the busy gate finds a run the view draws no box for: busy names it', async () => {
      const skill = app.get<Skill>(SKILL);
      const real = skill.launch;
      skill.launch = { ...real, isRepoBusy: () => ({ busy: true, what: 'tests', launchId: 'L9', holders: [{ what: 'tests', dims: ['tests'], launchId: 'L9' }] }) } as Skill['launch'];
      try {
        expect((await live().expect(200)).body).toMatchObject({
          live: true,
          dims: {},
          busy: { repo: 'tests is running on this repo: a whole-repo run waits until nothing runs', dims: { tests: 'tests is running on this repo: one run per dimension (tests)' }, several: null }
        });
      } finally {
        skill.launch = real;
      }
    });

    it('a live record with a malformed field (rounds "3") greys Run with the 409 the launch draws, and draws no box', async () => {
      writeRecord('L1', { kind: 'improve', dim: 'docs', rounds: '3' });
      const body = (await live().expect(200)).body;
      const refused = (await http().post(`/api/rows/${id}/launches`).send({ kind: 'improve', surface: 'dashboard', dim: 'docs', target: 90, rounds: 2 }).expect(409)).body;
      expect(refused).toEqual({ message: 'docs is running on this repo: one run per dimension (docs)', code: 'run-live' });
      expect(body.live).toBe(true);
      expect(body.busy.dims).toEqual({ docs: refused.message });
      expect(body.dims).toEqual({});
      expect(body.repo).toBeNull();
    });

    it('a loop whose own loopId differs from its folder pairs with its record the same way in the view and the gate', async () => {
      writeRecord('L1', { kind: 'improve', dim: 'tests', loopId: 'folder-lp' });
      writeLoop('folder-lp', { loopId: 'inner-lp' });
      const body = (await live().expect(200)).body;
      expect(Object.keys(body.dims)).toEqual(['tests']);
      expect(body.dims.tests).toMatchObject({ launchId: 'L1', loopId: 'folder-lp' });
      expect(body.busy.repo).toBe('tests is running on this repo: a whole-repo run waits until nothing runs');
      const gate = (await loadSkill()).launch.isRepoBusy(home, repo, new Date());
      expect(gate).toMatchObject({ busy: true, launchId: 'L1', loopId: 'folder-lp' });
      expect(gate.busy && gate.holders).toHaveLength(1);
    });

    it('answers while a dismiss waits on a lock another writer holds: the wait does not block the server', async () => {
      writeRecord('L1', { outcome: 'failed', reason: 'x' });
      writeFileSync(join(home, 'launches', 'L1.json.lock'), '1 now other\n');
      const started = Date.now();
      let dismissedAt = 0;
      const dismissing = http().post(`/api/rows/${id}/live/dismiss`).send({ launchId: 'L1' }).then((r) => ((dismissedAt = Date.now()), r));
      await new Promise((r) => setTimeout(r, 200));
      await live().expect(200);
      const answeredAt = Date.now();
      expect((await dismissing).status).toBe(409);
      expect(answeredAt - started).toBeLessThan(1_500);
      expect(dismissedAt).toBeGreaterThan(answeredAt);
    });

    it("the newest run's allowAutoMerge wins over an older run's opposite flag", async () => {
      writeRecord('L-old', { kind: 'improve', dim: 'tests', allowAutoMerge: true, startedAt: iso(90) });
      writeRecord('L-new', { kind: 'improve', dim: 'docs', allowAutoMerge: false, startedAt: iso(10) });
      expect((await live().expect(200)).body.allowAutoMerge).toBe(false);
      writeRecord('L-newest', { kind: 'improve', dim: 'bugs', allowAutoMerge: true, startedAt: iso(2) });
      expect((await live().expect(200)).body.allowAutoMerge).toBe(true);
    });

    it('a typed loop draws on its dimension, and an unparsable record is skipped', async () => {
      writeLoop('T1', { rounds: [{ n: 1, score: 80 }], step: { round: 2, at: 'pr-fix', session: 's7' } });
      mkdirSync(join(home, 'launches'), { recursive: true });
      writeFileSync(join(home, 'launches', 'junk.json'), '{');
      const body = (await live().expect(200)).body;
      expect(body.live).toBe(true);
      expect(body.dims.tests).toMatchObject({ head: 'Improving · 2 of 3', stepAt: 'fix PR', trail: [80, null] });
      expect(body.dims.tests.session.url).toBe('http://localhost:4173/?session=s7');
    });

    it('a malformed record and a malformed loop.json are skipped, and the good run still draws', async () => {
      writeRecord('bad-rec', { dims: 'x', rounds: {}, beat: 12, startedAt: 5 });
      writeLoop('bad-loop', { dimension: 'docs', rounds: {}, step: 5, beat: 12, dims: 'x' });
      writeLoop('bad-loop2', { dimension: 'bugs', rounds: [null] });
      // Valid rounds, so only the step guard (`step.prs` must be an object) skips it.
      writeLoop('bad-loop3', { dimension: 'runtime', rounds: [{ n: 1, score: 70 }], step: { prs: 3 } });
      writeLoop('good', { dimension: 'tests', rounds: [{ n: 1, score: 80 }] });
      const body = (await live().expect(200)).body;
      expect(Object.keys(body.dims)).toEqual(['tests']);
      expect(body.dims.tests.state).toBe('improving');
      await http().post(`/api/rows/${id}/live/dismiss`).send({ launchId: 'bad-rec' }).expect(404, { message: 'No such run.', code: 'no-such-run' });
    });

    // Each fixture below breaks exactly one field-shape guard of wellFormedLaunch / wellFormedLoop, so removing that guard lets the record draw.
    it.each<[string, 'record' | 'loop', object]>([
      ['launch dims', 'record', { kind: 'improve', dim: 'docs', dims: 'x' }],
      ['launch rounds', 'record', { kind: 'improve', dim: 'docs', rounds: '3' }],
      ['launch allowAutoMerge', 'record', { kind: 'improve', dim: 'docs', allowAutoMerge: 'yes' }],
      ['loop allowAutoMerge', 'loop', { dimension: 'docs', allowAutoMerge: 'yes' }],
      ['loop maxRounds', 'loop', { dimension: 'docs', maxRounds: '3' }],
      ['loop dims', 'loop', { dimension: 'docs', dims: 'x' }],
      ['loop round session', 'loop', { dimension: 'docs', rounds: [{ n: 1, score: 70, session: 5 }] }],
      ['loop round prs', 'loop', { dimension: 'docs', rounds: [{ n: 1, score: 70, prs: 3 }] }],
      ['loop round score', 'loop', { dimension: 'docs', rounds: [{ n: 1, score: '70' }] }],
      ['loop step round', 'loop', { dimension: 'docs', step: { round: '2' } }],
      ['loop step repair', 'loop', { dimension: 'docs', step: { repair: 'x' } }],
      ['loop lastStep', 'loop', { dimension: 'docs', lastStep: 'x', outcome: 'failed' }],
      ['loop lastStep prs', 'loop', { dimension: 'docs', lastStep: { prs: 3 }, outcome: 'failed' }]
    ])('a record or loop.json failing only its %s guard is skipped', async (_n, which, extra) => {
      writeLoop('good', { dimension: 'tests', rounds: [{ n: 1, score: 80 }] });
      if (which === 'record') writeRecord('bad-one', extra);
      else writeLoop('bad-one', extra);
      const body = (await live().expect(200)).body;
      expect(Object.keys(body.dims)).toEqual(['tests']);
    });

    it('each skipped file is warned about once, with its reason, however many polls read it', async () => {
      writeRecord('bad-rec', { kind: 'improve', dim: 'docs', rounds: '3' });
      writeLoop('bad-loop', { dimension: 'bugs', maxRounds: '3' });
      writeFileSync(join(home, 'launches', 'junk.json'), '{');
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        for (let poll = 0; poll < 3; poll++) await live().expect(200);
        expect(warn.mock.calls.map((c) => String(c[0])).sort()).toEqual(
          [
            `run view skips ${join(home, 'improve', 'bad-loop', 'loop.json')}: loop.json fields have the wrong shape`,
            `run view skips ${join(home, 'launches', 'bad-rec.json')}: launch record fields have the wrong shape`,
            `run view skips ${join(home, 'launches', 'junk.json')}: not a readable schema-1 launch record`
          ].sort()
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('GET live with docs and tests loops live: busy.dims has exactly those, in dimension order, and repo names both', async () => {
      writeLoop('A-docs', { dimension: 'docs' });
      writeLoop('B-tests', { dimension: 'tests' });
      const { busy } = (await live().expect(200)).body;
      expect(Object.keys(busy.dims)).toEqual(['tests', 'docs']);
      expect(busy.repo).toBe('docs, tests are running on this repo: a whole-repo run waits until nothing runs');
    });

    it('which record draws a card: ended stays beside a live run elsewhere, a new run replaces, a dismissed one draws nothing', async () => {
      writeRecord('A-old', { kind: 'improve', dim: 'tests', loopId: 'E1', startedAt: iso(90), beat: iso(80) });
      writeLoop('E1', { outcome: 'reached', startedAt: iso(90), endedAt: iso(70), launch: 'A-old', rounds: [{ n: 1, score: 95, prs: { audit: null, fix: { number: 3, url: 'u' } } }] });
      writeRecord('B-docs', { kind: 'improve', dim: 'docs', loopId: 'E2', startedAt: iso(10) });
      writeLoop('E2', { dimension: 'docs', startedAt: iso(10), launch: 'B-docs' });
      let body = (await live().expect(200)).body;
      expect(body.live).toBe(true);
      expect(body.dims.tests).toMatchObject({ state: 'reached', head: 'Reached 95' });
      expect(body.dims.docs).toMatchObject({ state: 'improving' });
      // a newer run on tests replaces the ended box
      writeRecord('C-tests', { kind: 'improve', dim: 'tests', loopId: 'E3', startedAt: iso(2) });
      writeLoop('E3', { startedAt: iso(2), beat: iso(1), launch: 'C-tests' });
      writeRecord('B-docs', { kind: 'improve', dim: 'docs', loopId: 'E2', startedAt: iso(10), dismissedAt: iso(5) });
      body = (await live().expect(200)).body;
      expect(body.dims.tests.state).toBe('improving');
      expect(body.dims.docs).toBeUndefined();
    });
  });

  describe('GET live: a typed audit', () => {
    it('as the newest run it is the repo box and draws on no dimension', async () => {
      writeRecord('A-imp', { kind: 'improve', dim: 'tests', loopId: 'E1', startedAt: iso(60) });
      writeLoop('E1', { outcome: 'reached', startedAt: iso(60), endedAt: iso(40), launch: 'A-imp', rounds: [{ n: 1, score: 95 }] });
      writeRecord('T-audit', { kind: 'audit', origin: 'typed', tier: 'deep', startedAt: iso(2), beat: iso(1) });
      const body = (await http().get(`/api/rows/${id}/live`).expect(200)).body;
      expect(body.repo).toMatchObject({ state: 'auditing', head: 'Auditing · deep', sub: 'typed in a terminal', launchId: 'T-audit' });
      expect(Object.keys(body.dims)).toEqual(['tests']);
      expect(body.dims.tests).toMatchObject({ state: 'reached', launchId: 'A-imp' });
    });
  });

  describe('POST live/dismiss', () => {
    const dismiss = (b: unknown) => http().post(`/api/rows/${id}/live/dismiss`).send(b as never);

    it('an ended run: 204 and dismissedAt, then it draws nothing', async () => {
      writeRecord('L1', { outcome: 'failed', reason: 'x' });
      await dismiss({ launchId: 'L1' }).expect(204);
      expect(launches()[0].dismissedAt).toBeDefined();
      expect((await http().get(`/api/rows/${id}/live`).expect(200)).body).toMatchObject({ live: false, repo: null, dims: {} });
    });

    it('a live loop is 409 run-live', async () => {
      writeRecord('L1', { kind: 'improve', dim: 'tests', loopId: 'P1' });
      writeLoop('P1', { launch: 'L1' });
      const res = await dismiss({ launchId: 'L1' }).expect(409);
      expect(res.body).toEqual({ message: 'tests is still running: only a run that has stopped can be dismissed', code: 'run-live' });
      await dismiss({ loopId: 'P1' }).expect(409);
    });

    it('a Desktop launch at starting, and a Measure with no beat for 6 min, are dismissable; one with a 2 min beat is not', async () => {
      writeRecord('D1', { surface: 'desktop', status: 'starting' });
      await dismiss({ launchId: 'D1' }).expect(204);
      writeRecord('M6', { phase: 'audit', beat: iso(6), updatedAt: iso(6), startedAt: iso(7) });
      await dismiss({ launchId: 'M6' }).expect(204);
      writeRecord('M2', { phase: 'audit', beat: iso(2) });
      await dismiss({ launchId: 'M2' }).expect(409);
    });

    it('dismissing the second of two live loops names that loop, not the first holder', async () => {
      writeLoop('A-docs', { dimension: 'docs' });
      writeLoop('B-tests', { dimension: 'tests' });
      const res = await dismiss({ loopId: 'B-tests' }).expect(409);
      expect(res.body).toEqual({ message: 'tests is still running: only a run that has stopped can be dismissed', code: 'run-live' });
    });

    it('a hand-typed loop: ended gives 204 and a small record; a live one 409', async () => {
      writeLoop('H1', { outcome: 'budget', endedAt: iso(3), reason: 'budget', rounds: [{ n: 1, score: 71 }] });
      await dismiss({ loopId: 'H1' }).expect(204);
      const [record] = launches();
      expect(record).toMatchObject({ schema: 1, loopId: 'H1', repo, origin: 'typed', status: 'started' });
      expect(record.dismissedAt).toBeDefined();
      expect((await http().get(`/api/rows/${id}/live`).expect(200)).body.dims).toEqual({});
      writeLoop('H2', {});
      await dismiss({ loopId: 'H2' }).expect(409);
    });

    it('a hand-typed improve loop keeps its dimension, surface and auto-merge flag in the record that stands in for it', async () => {
      writeLoop('H1', { outcome: 'budget', endedAt: iso(3), allowAutoMerge: true });
      await dismiss({ loopId: 'H1' }).expect(204);
      const [record] = launches();
      expect(record).toMatchObject({ kind: 'improve', dim: 'tests', surface: 'dashboard', allowAutoMerge: true, loopId: 'H1', row: id, repo });
      expect(record.launchId).not.toMatch(/^loop-/);
      expect(record.updatedAt).toBe(record.dismissedAt);
    });

    it('a dismissed hand-typed improve loop still hides the older run on its dimension once its loop.json is gone', async () => {
      writeRecord('OLD', { kind: 'improve', dim: 'tests', startedAt: iso(90), outcome: 'failed', reason: 'x' });
      writeLoop('H1', { outcome: 'budget', endedAt: iso(3) });
      await dismiss({ loopId: 'H1' }).expect(204);
      rmSync(join(home, 'improve', 'H1'), { recursive: true });
      expect((await http().get(`/api/rows/${id}/live`).expect(200)).body.dims).toEqual({});
    });

    it('a dismissed hand-typed Measure claims only the dimensions it ran once its loop.json is gone', async () => {
      writeRecord('OLD', { kind: 'improve', dim: 'tests', startedAt: iso(90), outcome: 'failed', reason: 'x' });
      writeLoop('M1', { kind: 'measure', dimension: undefined, dims: ['docs'], outcome: 'done', endedAt: iso(3) });
      await dismiss({ loopId: 'M1' }).expect(204);
      rmSync(join(home, 'improve', 'M1'), { recursive: true });
      const { dims } = (await http().get(`/api/rows/${id}/live`).expect(200)).body;
      expect(Object.keys(dims)).toEqual(['tests']);
      expect(dims.tests).toMatchObject({ launchId: 'OLD' });
    });

    it('a record whose loop.json is missing or unparsable is dismissed by its loopId', async () => {
      const old = { kind: 'improve', dim: 'tests', startedAt: iso(60), updatedAt: iso(60), beat: iso(60) };
      writeRecord('R1', { ...old, loopId: 'gone' });
      const before = (await http().get(`/api/rows/${id}/live`).expect(200)).body;
      expect(before.dims.tests).toMatchObject({ state: 'lost', dismissable: true, loopId: 'gone' });
      await dismiss({ loopId: 'gone' }).expect(204);
      expect(launches().find((r) => r.launchId === 'R1').dismissedAt).toBeDefined();
      expect((await http().get(`/api/rows/${id}/live`).expect(200)).body.dims).toEqual({});

      writeRecord('R2', { ...old, kind: 'improve', dim: 'docs', loopId: 'broken', startedAt: iso(50) });
      mkdirSync(join(home, 'improve', 'broken'), { recursive: true });
      writeFileSync(join(home, 'improve', 'broken', 'loop.json'), '{');
      await dismiss({ loopId: 'broken' }).expect(204);
      expect((await http().get(`/api/rows/${id}/live`).expect(200)).body.dims).toEqual({});
    });

    it('a record another writer holds locked is 409, and nothing is written', async () => {
      writeRecord('L1', { outcome: 'failed', reason: 'x' });
      writeFileSync(join(home, 'launches', 'L1.json.lock'), '1 now\n');
      await dismiss({ launchId: 'L1' }).expect(409);
      expect(launches()[0].dismissedAt).toBeUndefined();
    });

    it('400, 404', async () => {
      await dismiss({}).expect(400);
      await dismiss({ launchId: 'a', loopId: 'b' }).expect(400);
      await dismiss({ launchId: '../x' }).expect(400);
      await dismiss({ launchId: 7 }).expect(400);
      await dismiss('x').expect(400);
      // The two 404s carry different codes, and the client branches on them (RunView checks no-such-run).
      await dismiss({ launchId: 'missing' }).expect(404, { message: 'No such run.', code: 'no-such-run' });
      await dismiss({ loopId: 'missing' }).expect(404, { message: 'No such run.', code: 'no-such-run' });
      await http().post('/api/rows/nope/live/dismiss').send({ launchId: 'x' }).expect(404, { message: 'No such repo.', code: 'no-such-repo' });
    });
  });

  it('writes nothing into the audited repo or its parent', async () => {
    const before = listing(root);
    expect(before.length).toBeGreaterThan(2);
    await http().post(`/api/rows/${id}/launches`).send(measure).expect(200);
    await http().get(`/api/rows/${id}/live`).expect(200);
    writeLoop('H1', { outcome: 'stopped' });
    await http().post(`/api/rows/${id}/live/dismiss`).send({ loopId: 'H1' }).expect(204);
    expect(listing(root)).toEqual(before);
  });
});
