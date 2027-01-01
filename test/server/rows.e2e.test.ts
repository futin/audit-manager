import fs, { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import type { Buckets, Finding, Grade, RepoState, Run } from '../../shared/types';
import { rowId } from '../../server/src/registry/row-id';
import { loadSkill } from '../../server/src/skill/skill';
import { baseRun, bootApp, makeHome, makeRepo, measuredRun, runAt, strippedRun, writeRegistry } from '../fixtures';

const entry = (path: string, extra: object = {}) => ({
  path,
  scope: '.',
  name: path.split('/').pop(),
  registeredAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
  ...extra
});

/** Gives a run the score keys the skill now writes, so the board serves its stored letter instead of regrading it. */
function stored(run: Run, grade: Grade): Run {
  for (const d of run.dims.run) run.dimensions[d].score = 50;
  run.overall = { grade, bump: false, score: 50 };
  return run;
}

/** A stored record capped by `bugs`: overall D 52, scores on every ran dimension. */
function capped(runId: string): Run {
  const run = runAt(runId);
  for (const d of run.dims.run) run.dimensions[d].score = 70;
  run.overall = { grade: 'D', bump: false, score: 52, heldBy: 'bugs' };
  return run;
}

describe('rows API', () => {
  let app: NestExpressApplication;
  let home: string;
  let root: string;
  beforeEach(async () => {
    home = makeHome();
    root = makeHome();
    app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: root });
  });
  afterEach(() => app.close());
  const get = (url: string) => request(app.getHttpServer()).get(url);

  it('a whole-repo and a scoped entry give two rows', async () => {
    const brick = makeRepo(root, 'brick', [{ file: '2026-11-30-audit.json', run: stored(runAt('20261130T090000-aaaaaaa'), 'B') }]);
    const web = makeRepo(brick, 'apps/web', [{ file: '2026-11-30-audit.json', run: stored(runAt('20261130T090000-bbbbbbb'), 'D') }]);
    writeRegistry(home, [entry(brick, { name: 'brick' }), entry(web, { scope: 'apps/web', name: 'brick › apps/web' })]);
    const res = await get('/api/rows').expect(200);
    expect(res.body.registry).toEqual({ readable: true });
    expect(res.body.rows.map((r: { name: string }) => r.name)).toEqual(['brick', 'brick › apps/web']);
    expect(res.body.rows[0].id).not.toBe(res.body.rows[1].id);
  });

  it('a record with a null dims.skipped entry is unreadable in its row, and every row still lists', async () => {
    const bad = runAt('20261130T090000-aaaaaaa');
    bad.dims = { run: bad.dims.run, skipped: [null as never] };
    const a = makeRepo(root, 'a', [{ file: '2026-11-30-audit.json', run: bad }]);
    const b = makeRepo(root, 'b', [{ file: '2026-11-29-audit.json', run: baseRun() }]);
    writeRegistry(home, [entry(a), entry(b)]);
    const { rows } = (await get('/api/rows').expect(200)).body;
    expect(rows.map((r: { name: string }) => r.name)).toEqual(['a', 'b']);
    expect(rows[0]).toMatchObject({ state: 'no-run-record', runCount: 0 });
    expect(rows[0].unreadable).toHaveLength(1);
    expect(rows[0].unreadable[0].file).toBe('2026-11-30-audit.json');
    expect(rows[1]).toMatchObject({ state: 'ok', runCount: 1, unreadable: [] });
  });

  it('a record whose cost lacks auditors and skeptics is unreadable, and state, trends and the run list still answer 200', async () => {
    const bad = runAt('20261130T090000-aaaaaaa');
    bad.cost = { agents: 3 } as never;
    const p = makeRepo(root, 'costly', [
      { file: '2026-11-29-audit.json', run: runAt('20261129T090000-bbbbbbb') },
      { file: '2026-11-30-audit.json', run: bad }
    ]);
    writeRegistry(home, [entry(p)]);
    const { rows } = (await get('/api/rows').expect(200)).body;
    expect(rows[0]).toMatchObject({ state: 'ok', runCount: 1 });
    expect(rows[0].unreadable).toEqual([{ file: '2026-11-30-audit.json', cause: expect.stringMatching(/^cost\.auditors /) }]);
    const s = (await get(`/api/rows/${rowId(p)}/state`).expect(200)).body;
    // The state stands on the one readable record: the unreadable 11-30 record adds no measurement and moves no basis day.
    expect(s.rowState).toBe('ok');
    expect(s.state).toMatchObject({ basis: { size: 1, first: '2026-11-29', last: '2026-11-29' }, overall: { grade: 'A', score: 92, heldBy: 'fe-be' }, open: { C: 0, I: 1, M: 5 } });
    expect(s.state.measurements).toHaveLength(1);
    const t = (await get(`/api/rows/${rowId(p)}/trends?last=all`).expect(200)).body;
    expect(t).toMatchObject({ unreadable: 1, total: 1 });
    const runs = (await get(`/api/rows/${rowId(p)}/runs`).expect(200)).body;
    expect(runs.map((r: { runId: string }) => r.runId)).toEqual(['20261129T090000-bbbbbbb']);
    await get(`/api/rows/${rowId(p)}/runs/20261130T090000-aaaaaaa`).expect(404, { message: 'No such run.', code: 'no-such-run' });
  });

  it('row summary', async () => {
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    expect(row.latest.open).toEqual({ C: 0, I: 1, M: 5 });
    expect(row).toMatchObject({ id: rowId(p), state: 'ok', runCount: 1, mdOnly: 0, unreadable: [], scope: '.', path: p });
    expect(row.repoState).toMatchObject({ overall: { grade: 'A', score: 92, heldBy: 'fe-be' }, prior: null, delta: null });
    expect(row.latest).toEqual({ runId: baseRun().runId, open: { C: 0, I: 1, M: 5 } });
  });

  it('a stored, capped record is served as written', async () => {
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: capped('20261129T090000-aaaaaaa') }]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    const id = rowId(p);
    // The row draws the repo's state, folded from the record's scores (four dimensions at 70, bugs not measured), not the record's printed D 52.
    expect(row).toMatchObject({ id, state: 'ok', runCount: 1, unreadable: [], latest: { runId: '20261129T090000-aaaaaaa', open: { C: 0, I: 1, M: 5 } } });
    expect(row.repoState).toMatchObject({ overall: { grade: 'C', score: 70, heldBy: null }, prior: null, delta: null });
    expect((await get(`/api/rows/${id}/runs`).expect(200)).body[0].overall).toEqual({ grade: 'D', score: 52, heldBy: 'bugs', regraded: null });
    expect((await get(`/api/rows/${id}/runs/20261129T090000-aaaaaaa`).expect(200)).body.regraded).toBeNull();
  });

  it('a state card carries what its Minors weigh', async () => {
    const run = measuredRun('20261129T090000-aaaaaaa', { tests: 24, docs: 90 });
    Object.assign(run.dimensions.tests, { M: 1, minorsWeighed: 212 });
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run }]);
    writeRegistry(home, [entry(p)]);
    const { dims } = (await get(`/api/rows/${rowId(p)}/state`).expect(200)).body.state;
    expect(dims.tests.minorsWeighed).toBe(212);
    expect(dims.docs).not.toHaveProperty('minorsWeighed');
  });

  it('prior score', async () => {
    const prior = capped('20261120T090000-aaaaaaa');
    prior.overall = { grade: 'C', bump: false, score: 65 };
    const p = makeRepo(root, 'a', [
      { file: '2026-11-20-audit.json', run: prior },
      { file: '2026-11-29-audit.json', run: baseRun() }
    ]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    // The prior is the state after the older record, not that record's own printed overall (C 65): its four dimensions at 70 give C 70.
    expect(row).toMatchObject({ runCount: 2 });
    expect(row.repoState.prior).toEqual({ grade: 'C', score: 70 });
  });

  it('states: missing folder, md-only, unreadable', async () => {
    const gone = join(root, 'gone');
    const mdOnly = makeRepo(root, 'md', [], ['2026-11-20-audit.md']);
    const bad = makeRepo(root, 'bad', [
      { file: '2026-11-20-audit.json', raw: '{nope' },
      { file: '2026-11-29-audit.json', run: baseRun() }
    ]);
    writeRegistry(home, [entry(gone), entry(mdOnly), entry(bad)]);
    const rows = (await get('/api/rows').expect(200)).body.rows;
    expect(rows[0]).toMatchObject({ state: 'folder-not-found', latest: null, runCount: 0 });
    expect(rows[1]).toMatchObject({ state: 'no-run-record', latest: null, mdOnly: 1 });
    expect(rows[2]).toMatchObject({ state: 'ok', unreadable: [{ file: '2026-11-20-audit.json', cause: 'invalid JSON' }] });
    expect((await get(`/api/rows/${rowId(gone)}/runs`).expect(200)).body).toEqual([]);
    await get(`/api/rows/${rowId(gone)}/runs/x`).expect(404, { message: 'No such run.', code: 'no-such-run' });
    const t = (await get(`/api/rows/${rowId(mdOnly)}/trends?last=all`).expect(200)).body;
    expect(t).toMatchObject({ columns: [], mdOnly: 1, total: 0 });
    const tb = (await get(`/api/rows/${rowId(bad)}/trends?last=all`).expect(200)).body;
    expect(tb).toMatchObject({ unreadable: 1, total: 1 });
  });

  it('a repo whose audits/ cannot be listed keeps its row: the list and the state route say unreadable', async () => {
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }]);
    writeRegistry(home, [entry(p)]);
    const real = fs.readdirSync as (...args: unknown[]) => unknown;
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(((...args: unknown[]) => {
      if (args[0] === join(p, 'audits')) throw Object.assign(new Error('EACCES: planted'), { code: 'EACCES' });
      return real.apply(fs, args);
    }) as never);
    try {
      const [row] = (await get('/api/rows').expect(200)).body.rows;
      expect(row).toMatchObject({ state: 'unreadable', latest: null, repoState: null, runCount: 0, unreadable: [{ file: 'audits/', cause: 'could not read the folder — EACCES' }] });
      expect((await get(`/api/rows/${rowId(p)}/state`).expect(200)).body).toEqual({ rowState: 'unreadable', state: null });
    } finally {
      spy.mockRestore();
    }
    expect((await get('/api/rows').expect(200)).body.rows[0]).toMatchObject({ state: 'ok', runCount: 1 });
  });

  describe('records that could not be read', () => {
    const RUN = baseRun().runId;
    const FILE = 'file=00000000-0000-4000-8000-000000000001:1';
    const failed = (what: string) => ({ message: `This repo's run records could not be read (${what}).`, code: 'records-unreadable' });

    /** Runs `fn` while one fs call fails with `code` for one path, and works for every other. */
    async function failing(method: 'readdirSync' | 'readFileSync', target: string, code: string, fn: () => Promise<void>): Promise<void> {
      const real = fs[method] as (...args: unknown[]) => unknown;
      const spy = jest.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
        if (args[0] === target) throw Object.assign(new Error(`${code}: planted`), { code });
        return real.apply(fs, args);
      }) as never);
      try {
        await fn();
      } finally {
        spy.mockRestore();
      }
    }

    it.each([
      ['the run list', '/runs'],
      ['trends', '/trends?last=all'],
      ['a run', `/runs/${RUN}`],
      ['a report', `/runs/${RUN}/report`],
      ['current coverage', '/coverage/current'],
      ['current coverage files', '/coverage/current/files'],
      ['a current coverage file', `/coverage/current/file?${FILE}`],
      ['a current coverage source', `/coverage/current/file/source?${FILE}`],
      ["a run's coverage", `/coverage/${RUN}`],
      ["a run's coverage files", `/coverage/${RUN}/files`],
      ["a run's coverage file", `/coverage/${RUN}/file?${FILE}`],
      ["a run's coverage source", `/coverage/${RUN}/file/source?${FILE}`],
      ["a run's next plan", `/coverage/${RUN}/next`]
    ])('%s of a repo whose audits/ cannot be listed is a 500 that names the cause, never an empty answer or a 404', async (_name, route) => {
      const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }]);
      writeRegistry(home, [entry(p)]);
      const url = `/api/rows/${rowId(p)}${route}`;
      await failing('readdirSync', join(p, 'audits'), 'EMFILE', async () => {
        const res = await get(url);
        expect({ status: res.status, body: res.body }).toEqual({ status: 500, body: failed('audits/: could not read the folder — EMFILE') });
      });
      // The failure passed by itself: the next request no longer meets it (the coverage routes then say that no database is configured).
      expect((await get(url)).body.code).not.toBe('records-unreadable');
    });

    it('one record that cannot be read: its run is a 500, the runs that were read still answer', async () => {
      const lost = runAt('20261130T090000-aaaaaaa');
      const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }, { file: '2026-11-30-audit.json', run: lost }]);
      writeRegistry(home, [entry(p)]);
      const base = `/api/rows/${rowId(p)}/runs`;
      await failing('readFileSync', join(p, 'audits', '2026-11-30-audit.json'), 'EIO', async () => {
        const cause = failed('2026-11-30-audit.json: could not read the file — EIO');
        await get(`${base}/${lost.runId}`).expect(500, cause);
        await get(`${base}/${lost.runId}/report`).expect(500, cause);
        await get(`${base}/${RUN}`).expect(200);
        expect((await get(base).expect(200)).body.map((r: { runId: string }) => r.runId)).toEqual([RUN]);
      });
      await get(`${base}/${lost.runId}`).expect(200);
      await get(`${base}/bogus`).expect(404, { message: 'No such run.', code: 'no-such-run' });
    });

    it('names the record that failed to be read, not an invalid one listed before it', async () => {
      const p = makeRepo(root, 'a', [{ file: '2026-11-20-audit.json', raw: '{nope' }, { file: '2026-11-29-audit.json', run: baseRun() }]);
      writeRegistry(home, [entry(p)]);
      await failing('readFileSync', join(p, 'audits', '2026-11-29-audit.json'), 'EIO', async () => {
        await get(`/api/rows/${rowId(p)}/runs`).expect(500, failed('2026-11-29-audit.json: could not read the file — EIO'));
      });
    });
  });

  describe('run routes', () => {
    let p: string;
    let id: string;
    const r1 = '20261120T090000-aaaaaaa';
    beforeEach(() => {
      p = makeRepo(root, 'a', [
        { file: '2026-11-20-audit.json', run: runAt(r1) },
        { file: '2026-11-29-audit.json', run: baseRun() }
      ]);
      writeFileSync(join(p, 'audits', '2026-11-29-audit.md'), '# the report\n');
      writeRegistry(home, [entry(p)]);
      id = rowId(p);
    });

    it('run list, oldest first', async () => {
      const list = (await get(`/api/rows/${id}/runs`).expect(200)).body;
      expect(list.map((r: { runId: string }) => r.runId)).toEqual([r1, baseRun().runId]);
      expect(list[1]).toEqual({ runId: baseRun().runId, runDay: '2026-11-29', tier: 'deep', overall: { grade: 'A', score: 92, heldBy: 'fe-be', regraded: { printed: 'B' } }, open: { C: 0, I: 1, M: 5 }, measured: { dims: ['fe-be', 'runtime', 'docs', 'security'], all: false }, imported: false, inCoverage: true });
    });

    it('run list and run detail: only the deep, not imported runs of the registered scope are in coverage, and a record without a scope is of the whole repo', async () => {
      const at = (day: number, over: Partial<Run>) => ({ file: `2026-11-0${day}-audit.json`, run: runAt(`2026110${day}T090000-aaaaaaa`, { tier: 'deep', scope: '.', ...over }) });
      const imported = { from: 'x' } as unknown as Run['imported'];
      const q = makeRepo(root, 'scoped', [
        at(1, {}), at(2, { scope: undefined }), at(3, { scope: 'apps/web' }), at(4, { tier: 'quick' }), at(5, { imported }), at(6, { scope: 'apps/web', tier: 'quick' })
      ]);
      const listed = async () => {
        const runs: { runId: string; inCoverage: boolean }[] = (await get(`/api/rows/${rowId(q)}/runs`).expect(200)).body;
        const details = [];
        for (const { runId } of runs) details.push((await get(`/api/rows/${rowId(q)}/runs/${runId}`).expect(200)).body.inCoverage);
        expect(details).toEqual(runs.map((r) => r.inCoverage));
        return details;
      };
      writeRegistry(home, [entry(q)]);
      expect(await listed()).toEqual([true, true, false, false, false, false]);
      writeRegistry(home, [entry(q, { scope: 'apps/web' })]);
      expect(await listed()).toEqual([false, false, true, false, false, false]);
    });

    it('run detail', async () => {
      const d = (await get(`/api/rows/${id}/runs/${baseRun().runId}`).expect(200)).body;
      expect(d.prior).toEqual({ runId: r1, runDay: '2026-11-20', imported: false });
      expect(d.open).toEqual({ C: 0, I: 1, M: 5 });
      expect(d.mode.label).toBe('incremental');
      expect(d).toMatchObject({ runDay: '2026-11-29', file: '2026-11-29-audit.json' });
      expect(d.run.runId).toBe(baseRun().runId);
      expect(d.regraded).toEqual({ printed: 'B' });
      const first = (await get(`/api/rows/${id}/runs/${r1}`).expect(200)).body;
      expect(first.prior).toBeNull();
    });

    it('run detail hasReport: true with the sibling md, false without it, false for a symlinked md', async () => {
      const url = `/api/rows/${id}/runs/${baseRun().runId}`;
      expect((await get(url).expect(200)).body.hasReport).toBe(true);
      expect((await get(`/api/rows/${id}/runs/${r1}`).expect(200)).body.hasReport).toBe(false);
      const outside = join(root, 'outside.md');
      writeFileSync(outside, 'OUTSIDE');
      rmSync(join(p, 'audits', '2026-11-29-audit.md'));
      expect((await get(url).expect(200)).body.hasReport).toBe(false);
      symlinkSync(outside, join(p, 'audits', '2026-11-29-audit.md'));
      expect((await get(url).expect(200)).body.hasReport).toBe(false);
    });

    it('report route serves the sibling md', async () => {
      const res = await get(`/api/rows/${id}/runs/${baseRun().runId}/report`).expect(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.text).toBe('# the report\n');
      rmSync(join(p, 'audits', '2026-11-29-audit.md'));
      await get(`/api/rows/${id}/runs/${baseRun().runId}/report`).expect(404, { message: "This run's markdown report is missing.", code: 'report-missing' });
    });

    // Root reads a file whatever its mode, so there is no failed read to see.
    (process.getuid?.() === 0 ? it.skip : it)('a report that is there and cannot be read is a 500 that says so, and the run still links it', async () => {
      const md = join(p, 'audits', '2026-11-29-audit.md');
      const url = `/api/rows/${id}/runs/${baseRun().runId}`;
      chmodSync(md, 0o000);
      expect((await get(url).expect(200)).body.hasReport).toBe(true);
      await get(`${url}/report`).expect(500, { message: "This run's markdown report could not be read — EACCES.", code: 'report-unreadable' });
      chmodSync(md, 0o644);
      expect((await get(`${url}/report`).expect(200)).text).toBe('# the report\n');
    });

    it('a report that cannot be looked at (EIO) keeps its link and answers the same 500', async () => {
      const md = join(p, 'audits', '2026-11-29-audit.md');
      const real = fs.lstatSync as (...args: unknown[]) => unknown;
      const spy = jest.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
        if (args[0] === md) throw Object.assign(new Error('EIO: planted'), { code: 'EIO' });
        return real.apply(fs, args);
      }) as never);
      const reading = jest.spyOn(fs, 'readFileSync');
      try {
        const url = `/api/rows/${id}/runs/${baseRun().runId}`;
        expect((await get(url).expect(200)).body.hasReport).toBe(true);
        await get(`${url}/report`).expect(500, { message: "This run's markdown report could not be read — EIO.", code: 'report-unreadable' });
        // What the path is was never seen, so it is not opened: it could be a link that leads outside audits/.
        expect(reading.mock.calls.filter(([f]) => f === md)).toEqual([]);
      } finally {
        spy.mockRestore();
        reading.mockRestore();
      }
    });

    it('report does not follow a symlinked md', async () => {
      const outside = join(root, 'outside.md');
      writeFileSync(outside, 'OUTSIDE');
      rmSync(join(p, 'audits', '2026-11-29-audit.md'));
      symlinkSync(outside, join(p, 'audits', '2026-11-29-audit.md'));
      await get(`/api/rows/${id}/runs/${baseRun().runId}/report`).expect(404, { message: "This run's markdown report is missing.", code: 'report-missing' });
    });

    it('report ignores reportPath', async () => {
      const other = join(root, 'secret.md');
      writeFileSync(other, 'SECRET');
      const q = makeRepo(root, 'b', [{ file: '2026-11-29-audit.json', run: runAt('20261129T090000-bbbbbbb', { reportPath: other }) }]);
      writeFileSync(join(q, 'audits', '2026-11-29-audit.md'), 'sibling');
      writeRegistry(home, [entry(q)]);
      const res = await get(`/api/rows/${rowId(q)}/runs/20261129T090000-bbbbbbb/report`).expect(200);
      expect(res.text).toBe('sibling');
      expect(readFileSync(other, 'utf8')).toBe('SECRET');
    });

    it('bad params never read outside', async () => {
      await get('/api/rows/..%2F..%2Fetc/runs').expect(404, { message: 'No such repo.', code: 'no-such-repo' });
      await get('/api/rows/..%2F..%2Fetc/trends?last=all').expect(404, { message: 'No such repo.', code: 'no-such-repo' });
      await get(`/api/rows/${id}/runs/..%2F..%2Fx`).expect(404, { message: 'No such run.', code: 'no-such-run' });
      await get(`/api/rows/${id}/runs/..%2F..%2Fx/report`).expect(404, { message: 'No such run.', code: 'no-such-run' });
      const other = makeRepo(root, 'c', [{ file: '2026-11-25-audit.json', run: runAt('20261125T090000-ccccccc') }]);
      writeRegistry(home, [entry(p), entry(other)]);
      await get(`/api/rows/${id}/runs/20261125T090000-ccccccc/report`).expect(404, { message: 'No such run.', code: 'no-such-run' });
      for (const q of ['last=0', 'last=x', 'last=1.5', 'last=-2', 'from=2026-11-30', 'to=2026-11-30', 'from=2026-12-01&to=2026-11-01', 'from=x&to=y', 'from=2026-02-30&to=2026-03-01', 'from=2026-11-01&to=2026-11-31', 'last=3&from=2026-11-01&to=2026-11-30', 'from=2026-13-01&to=2026-12-01', 'from=2026-11-99&to=2026-11-30', 'from=2026-00-10&to=2026-11-30', 'from=2026-02-30&to=2026-03-05', '']) {
        await get(`/api/rows/${id}/trends?${q}`).expect(400, { message: 'Bad range.' });
      }
    });

    it('trends ranges', async () => {
      const a = (await get(`/api/rows/${id}/trends?last=1`).expect(200)).body;
      expect(a.columns).toHaveLength(1);
      expect(a.total).toBe(2);
      const b = (await get(`/api/rows/${id}/trends?from=2026-11-20&to=2026-11-28`).expect(200)).body;
      expect(b.columns.map((c: { runId: string }) => c.runId)).toEqual([r1]);
      // from === to is a one-day range, not a reversed one
      const empty = (await get(`/api/rows/${id}/trends?from=2026-11-28&to=2026-11-28`).expect(200)).body;
      expect(empty.columns).toEqual([]);
      // both ends are inclusive: a run on the `to` day, and on the one day of a from === to range, is in
      const ids = (body: { columns: { runId: string }[] }) => body.columns.map((c) => c.runId);
      expect(ids((await get(`/api/rows/${id}/trends?from=2026-11-21&to=2026-11-29`).expect(200)).body)).toEqual([baseRun().runId]);
      expect(ids((await get(`/api/rows/${id}/trends?from=2026-11-29&to=2026-11-29`).expect(200)).body)).toEqual([baseRun().runId]);
    });
  });

  it('stripped record', async () => {
    const run = strippedRun();
    const p = makeRepo(root, 's', [{ file: '2026-11-30-audit.json', run }]);
    writeRegistry(home, [entry(p)]);
    const rows = (await get('/api/rows').expect(200)).body.rows;
    // A record with no scores still lists: its open count, and a state that measured nothing and has no grade.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'ok', runCount: 1, unreadable: [], latest: { runId: run.runId, open: { C: 0, I: 0, M: 1 } } });
    expect(rows[0].repoState).toMatchObject({ overall: { grade: null, score: null, heldBy: null }, lastMeasured: { runDay: '2026-11-30', dims: [] }, prior: null, delta: null });
    const d = (await get(`/api/rows/${rowId(p)}/runs/${run.runId}`).expect(200)).body;
    expect(d.mode.label).toBeNull();
    const t = (await get(`/api/rows/${rowId(p)}/trends?last=all`).expect(200)).body;
    expect(t.aging).toHaveLength(1);
    expect(t.aging[0].firstSeen).toBe('2026-11-30');
    expect((await get(`/api/rows/${rowId(p)}/runs`).expect(200)).body[0].overall).toEqual({ grade: null, score: null, heldBy: null, regraded: { printed: null } });
  });

  describe('repo state', () => {
    const SEVEN = { architecture: 80, 'fe-be': 71, runtime: 97, tests: 84, docs: 92, bugs: 83, security: 100 };
    const NO_PNPM = { dim: 'dependencies', reason: 'no pnpm project at the audited root' };
    const NOT_HERE = [{ dim: 'db', reason: 'no datastore in scope' }, NO_PNPM];
    const finding = (id: string, severity: Finding['severity'], dimensions: string[], status: Finding['status'] = 'new'): Finding => ({ id, severity, dimensions, status });
    const r1 = '20261120T090000-aaaaaaa';
    const r2 = '20261201T090000-bbbbbbb';
    /** State overall 82 after r1 (six at 84, docs 70, db not applicable), 86 after r2 (docs only, 98). r2's file day differs from its runId's. */
    const deltaRepo = () =>
      makeRepo(root, 'delta', [
        { file: '2026-11-20-audit.json', run: measuredRun(r1, { architecture: 84, 'fe-be': 84, runtime: 84, tests: 84, docs: 70, bugs: 84, security: 84 }, NOT_HERE) },
        { file: '2026-12-02-audit.json', run: measuredRun(r2, { docs: 98 }) }
      ]);
    const rowOf = async (p: string) => {
      writeRegistry(home, [entry(p)]);
      return (await get('/api/rows').expect(200)).body.rows[0];
    };
    const stateOf = async (p: string) => {
      writeRegistry(home, [entry(p)]);
      return (await get(`/api/rows/${rowId(p)}/state`).expect(200)).body;
    };

    describe('plans: whether the repo has its tests-sync and docs-sync plans', () => {
      const TESTS_PLAN = '.tests-sync/plan.json';
      const DOCS_PLAN = 'docs/.docs-sync.yml';
      const record = [{ file: '2026-12-03-audit.json', run: measuredRun('20261203T090000-aaaaaaa', SEVEN, NOT_HERE) }];
      const put = (dir: string, file: string) => {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), '{}');
      };
      const plansAt = async (path: string, scope = '.') => {
        writeRegistry(home, [entry(path, { scope })]);
        return (await get(`/api/rows/${rowId(path)}/state`).expect(200)).body.state.plans;
      };

      it.each([
        ['neither', [], { tests: false, docs: false }],
        ['only the tests-sync plan', [TESTS_PLAN], { tests: true, docs: false }],
        ['only the docs-sync plan', [DOCS_PLAN], { tests: false, docs: true }]
      ])('%s', async (_name, files, plans) => {
        const p = makeRepo(root, 'plans', record);
        for (const f of files) put(p, f);
        expect(await plansAt(p)).toEqual(plans);
      });

      it.each([
        ['tests', TESTS_PLAN, DOCS_PLAN, { tests: false, docs: true }],
        ['docs', DOCS_PLAN, TESTS_PLAN, { tests: true, docs: false }]
      ])('a folder or a symlink at the %s plan is not a plan', async (_dim, file, other, plans) => {
        const p = makeRepo(root, 'plans', record);
        put(p, other);
        mkdirSync(join(p, file), { recursive: true });
        expect(await plansAt(p)).toEqual(plans);
        rmSync(join(p, file), { recursive: true });
        symlinkSync(join(p, other), join(p, file));
        expect(await plansAt(p)).toEqual(plans);
      });

      it.each([
        ['tests', TESTS_PLAN, { tests: null, docs: false }],
        ['docs', DOCS_PLAN, { tests: false, docs: null }]
      ])('a %s plan that cannot be looked at (EACCES) is unknown, not missing', async (_dim, file, plans) => {
        const p = makeRepo(root, 'plans', record);
        const real = fs.lstatSync as (...args: unknown[]) => unknown;
        const spy = jest.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
          if (args[0] === join(p, file)) throw Object.assign(new Error('EACCES: planted'), { code: 'EACCES' });
          return real.apply(fs, args);
        }) as never);
        try {
          expect(await plansAt(p)).toEqual(plans);
        } finally {
          spy.mockRestore();
        }
      });

      it('a scoped entry is asked at the git root, where the plans live, never in its package', async () => {
        const mono = makeRepo(root, 'mono', []);
        const web = makeRepo(mono, 'apps/web', record);
        put(web, TESTS_PLAN);
        put(web, DOCS_PLAN);
        expect(await plansAt(web, 'apps/web')).toEqual({ tests: false, docs: false });
        put(mono, TESTS_PLAN);
        put(mono, DOCS_PLAN);
        expect(await plansAt(web, 'apps/web')).toEqual({ tests: true, docs: true });
      });

      it('a scoped entry whose path does not end in its scope has no known root: unknown', async () => {
        const p = makeRepo(root, 'plans', record);
        put(p, TESTS_PLAN);
        expect(await plansAt(p, 'apps/web')).toEqual({ tests: null, docs: null });
      });

      it('a plan added after the first answer is in the next one', async () => {
        const p = makeRepo(root, 'plans', record);
        expect(await plansAt(p)).toEqual({ tests: false, docs: false });
        put(p, TESTS_PLAN);
        expect(await plansAt(p)).toEqual({ tests: true, docs: false });
      });
    });

    it('the worked example: overall B 86 capped by fe-be, mean 87', async () => {
      const p = makeRepo(root, 'w', [{ file: '2026-12-03-audit.json', run: measuredRun('20261203T090000-aaaaaaa', SEVEN, NOT_HERE) }]);
      const row = await rowOf(p);
      expect(row.repoState.overall).toEqual({ grade: 'B', score: 86, heldBy: 'fe-be' });
      expect(row.repoState.dims.db).toEqual({ status: 'not-applicable', reason: 'no datastore in scope' });
      expect(row.repoState.dims['fe-be']).toEqual({ status: 'measured', grade: 'C', score: 71, runDay: '2026-12-03', depth: 'audit', changedSince: 0 });
      expect(row.repoState.lastMeasured).toEqual({ runDay: '2026-12-03', modeLabel: 'deep · incremental', dims: null });
      const { rowState, state } = await stateOf(p);
      expect(rowState).toBe('ok');
      expect(state.overall).toEqual({ grade: 'B', score: 86, heldBy: 'fe-be', mean: 87 });
      expect(state.basis).toEqual({ size: 1, first: '2026-12-03', last: '2026-12-03' });
      expect(state.dims.architecture).toMatchObject({ status: 'measured', score: 80, runId: '20261203T090000-aaaaaaa', tier: 'deep', inScope: null, readShare: null });
      expect(state.dims.db).toEqual({ status: 'not-applicable', reason: 'no datastore in scope' });
    });

    describe('a measured card\'s buckets, the counts behind the Deep estimate', () => {
      const [t1, t2, t3, t4] = ['20261201T090000-aaaaaaa', '20261202T090000-bbbbbbb', '20261203T090000-ccccccc', '20261204T090000-ddddddd'];
      type Recorded = Record<string, Partial<Buckets> | undefined>;
      /** A record measuring the dimensions `buckets` names, each with those buckets (undefined: none). */
      const recorded = (runId: string, tier: Run['tier'], buckets: Recorded): { file: string; run: Run } => {
        const notHere = NOT_HERE.filter((x) => !(x.dim in buckets));
        const run = measuredRun(runId, Object.fromEntries(Object.keys(buckets).map((d) => [d, 80])), notHere, { tier });
        for (const [d, b] of Object.entries(buckets)) if (b) run.dimensions[d].buckets = { dependents: 0, sample: 0, ...b } as Buckets;
        return { file: `2026-12-${runId.slice(6, 8)}-audit.json`, run };
      };
      let n = 0;
      const bucketsOf = async (...records: { file: string; run: Run }[]) => {
        const { state } = await stateOf(makeRepo(root, `bk${(n += 1)}`, records));
        return Object.fromEntries(Object.entries(state.dims as Record<string, { buckets?: unknown } | null>).map(([d, c]) => [d, c?.buckets]));
      };

      it('dependents and sample come from the record, null when it has no buckets for the dimension', async () => {
        const got = await bucketsOf(recorded(t1, 'deep', { architecture: { inScope: 212, dependents: 5, sample: 6, readShare: 1 }, tests: undefined }));
        expect(got.architecture).toEqual({ dependents: 5, sample: 6, backfill: 0 });
        expect(got.tests).toBeNull();
      });

      it.each<[string, string, Partial<Buckets>, number]>([
        ['the share of the scope without read coverage', 'architecture', { inScope: 168, readShare: 0.565 }, 73],
        ['a grep dimension: only the files never covered, a listed non-hit being reviewed', 'db', { inScope: 160, neverCovered: 7, readShare: 0.166 }, 7],
        ['deferred files that still hold an old read entry', 'architecture', { inScope: 200, readShare: 1, deferred: 83 }, 83],
        ['the larger of the two, not their sum', 'tests', { inScope: 267, readShare: 0.667, deferred: 146 }, 146],
        ['a record older than the deferred count', 'tests', { inScope: 267, readShare: 0.667 }, 89],
        ['a grep dimension with more deferred than never covered', 'db', { inScope: 160, neverCovered: 7, readShare: 0.166, deferred: 20 }, 20],
        ['security reads its whole scope: every file without a read, not only the never covered', 'security', { inScope: 160, neverCovered: 7, readShare: 0.35 }, 104],
        ['runtime reads its whole scope too', 'runtime', { inScope: 150, neverCovered: 9, readShare: 0.28 }, 108],
        ['no ledger', 'architecture', { inScope: 90, readShare: null }, 0]
      ])('backfill: %s', async (_, dim, buckets, backfill) => {
        expect((await bucketsOf(recorded(t1, 'deep', { [dim]: buckets })))[dim]).toEqual({ dependents: 0, sample: 0, backfill });
      });

      it('a dimension the newest record did not measure takes all three from the record that did', async () => {
        const got = await bucketsOf(
          recorded(t1, 'deep', { architecture: { inScope: 100, dependents: 4, sample: 9, readShare: 0.7 } }),
          recorded(t2, 'deep', { docs: { inScope: 10, dependents: 1, sample: 2, readShare: 1 } })
        );
        expect(got.architecture).toEqual({ dependents: 4, sample: 9, backfill: 30 });
        expect(got.docs).toEqual({ dependents: 1, sample: 2, backfill: 0 });
      });

      it('measured on the quick tier with no deep record before it: the whole scope', async () => {
        const quick = { inScope: 173, readShare: 0.4 };
        expect((await bucketsOf(recorded(t1, 'quick', { bugs: quick }))).bugs).toEqual({ dependents: 0, sample: 0, backfill: 173 });
        // A deep record that kept no ledger for the dimension left no coverage to skip.
        const got = await bucketsOf(recorded(t1, 'deep', { bugs: { inScope: 170, dependents: 3, sample: 4, readShare: null } }), recorded(t2, 'quick', { bugs: quick }));
        expect(got.bugs).toEqual({ dependents: 0, sample: 0, backfill: 173 });
      });

      it('deep, then quick: the newest deep record before it, whose coverage the quick run kept', async () => {
        const got = await bucketsOf(
          recorded(t1, 'deep', { bugs: { inScope: 100, dependents: 1, sample: 2, readShare: 0.1 } }),
          recorded(t2, 'deep', { bugs: { inScope: 100, dependents: 7, sample: 8, readShare: 0.75 } }),
          recorded(t3, 'deep', { docs: { inScope: 10, dependents: 50, sample: 60, readShare: 0 } }),
          recorded(t4, 'quick', { bugs: { inScope: 100, readShare: 0.8 } })
        );
        expect(got.bugs).toEqual({ dependents: 7, sample: 8, backfill: 25 });
      });
    });

    it('a newest docs-only record: lastMeasured names docs, delta is the state change, the file day wins over the runId digits', async () => {
      const p = deltaRepo();
      const row = await rowOf(p);
      expect(row.repoState.overall).toEqual({ grade: 'B', score: 86, heldBy: null });
      expect(row.repoState.prior).toEqual({ grade: 'B', score: 82 });
      expect(row.repoState.delta).toBe(4);
      expect(row.repoState.lastMeasured).toEqual({ runDay: '2026-12-02', modeLabel: 'deep · incremental', dims: ['docs'] });
      expect(row.repoState.dims.docs).toMatchObject({ score: 98, runDay: '2026-12-02', changedSince: 0 });
      expect(row.repoState.dims.architecture).toMatchObject({ score: 84, runDay: '2026-11-20', changedSince: null });
      const { state } = await stateOf(p);
      expect(state.basis).toEqual({ size: 2, first: '2026-11-20', last: '2026-12-02' });
      expect(state.newest).toEqual(row.repoState.lastMeasured);
      expect(state.measurements.map((m: { runId: string; delta: number | null }) => [m.runId, m.delta])).toEqual([[r2, 4], [r1, null]]);
      expect(state.measurements[0]).toEqual({ runDay: '2026-12-02', runId: r2, modeLabel: 'deep · incremental', dims: ['docs'], dimCount: 1, inputTokens: 1200, overall: { grade: 'B', score: 86 }, delta: 4 });
      // r1 measured every dimension applicable in the state after it (db is not applicable); r2 only docs
      expect(state.measurements[1]).toMatchObject({ runId: r1, dims: null, dimCount: 7 });
    });

    it('run detail: a partial run has stateAfter, a run measuring every applicable dimension has none', async () => {
      const p = deltaRepo();
      writeRegistry(home, [entry(p)]);
      expect((await get(`/api/rows/${rowId(p)}/runs/${r2}`).expect(200)).body.stateAfter).toEqual({ grade: 'B', score: 86 });
      expect((await get(`/api/rows/${rowId(p)}/runs/${r1}`).expect(200)).body.stateAfter).toBeNull();
    });

    it('run list: measured dims in skill order, and whether the record measured every applicable dimension', async () => {
      const dims = (await loadSkill()).DIMENSIONS;
      const every = Object.fromEntries(dims.map((d, i) => [d, 70 + i]));
      const p = makeRepo(root, 'm', [
        { file: '2026-11-27-audit.json', run: measuredRun('20261127T090000-abc1234', every) },
        { file: '2026-11-29-audit.json', run: measuredRun('20261129T101500-f791402', { docs: 90 }) }
      ]);
      writeRegistry(home, [entry(p)]);
      const list = (await get(`/api/rows/${rowId(p)}/runs`).expect(200)).body;
      expect(list.map((r: { measured: unknown }) => r.measured)).toEqual([{ dims: [...dims], all: true }, { dims: ['docs'], all: false }]);
      // A not-applicable dimension (skipped with a census reason) does not stop the record from having measured everything.
      const seven = dims.filter((d) => d !== 'db');
      const q = makeRepo(root, 'nodb2', [
        { file: '2026-12-03-audit.json', run: measuredRun('20261203T090000-aaaaaaa', Object.fromEntries(seven.map((d) => [d, 80])), NOT_HERE) }
      ]);
      writeRegistry(home, [entry(q)]);
      expect((await get(`/api/rows/${rowId(q)}/runs`).expect(200)).body[0].measured).toEqual({ dims: seven, all: true });
    });

    it('one imported record: delta null, inputTokens null', async () => {
      const run = measuredRun('20261110T090000-aaaaaaa', { docs: 80 }, [], { imported: { from: 'x.md', at: '2026-12-01' }, cost: null });
      const p = makeRepo(root, 'imp', [{ file: '2026-11-10-audit.json', run }]);
      const row = await rowOf(p);
      expect(row.repoState).toMatchObject({ prior: null, delta: null });
      const { state } = await stateOf(p);
      expect(state.measurements).toHaveLength(1);
      expect(state.measurements[0]).toMatchObject({ inputTokens: null, delta: null });
    });

    it('an imported record is flagged imported in the run list and as the next run\'s prior; a real record is not', async () => {
      const imp = measuredRun('20261110T000001-nogit', { docs: 80 }, [], { imported: { from: 'x.md', at: '2026-12-01' }, cost: null });
      const real = measuredRun('20261120T000042-nogit', { docs: 90 });
      const p = makeRepo(root, 'imp2', [
        { file: '2026-11-10-audit.json', run: imp },
        { file: '2026-11-20-audit.json', run: real }
      ]);
      writeRegistry(home, [entry(p)]);
      const list = (await get(`/api/rows/${rowId(p)}/runs`).expect(200)).body;
      expect(list.map((r: { runId: string; imported: boolean }) => [r.runId, r.imported])).toEqual([[imp.runId, true], [real.runId, false]]);
      const d = (await get(`/api/rows/${rowId(p)}/runs/${real.runId}`).expect(200)).body;
      expect(d.prior).toEqual({ runId: imp.runId, runDay: '2026-11-10', imported: true });
    });

    it('a two-dimension finding counts on both cards and once in the open total', async () => {
      const run = measuredRun('20261203T090000-aaaaaaa', SEVEN, NOT_HERE, {
        findings: [finding('F-1', 'Important', ['fe-be', 'bugs']), finding('F-2', 'Minor', ['docs'], 'resolved'), finding('F-3', 'Critical', ['bugs'], 'carried-unchanged')]
      });
      const { state } = await stateOf(makeRepo(root, 'f', [{ file: '2026-12-03-audit.json', run }]));
      expect(state.open).toEqual({ C: 1, I: 1, M: 0 });
      expect(state.dims['fe-be'].open).toEqual({ C: 0, I: 1, M: 0 });
      expect(state.dims.bugs.open).toEqual({ C: 1, I: 1, M: 0 });
      expect(state.dims.docs.open).toEqual({ C: 0, I: 0, M: 0 });
    });

    it('six records give five measurements, newest first', async () => {
      const ids = [1, 2, 3, 4, 5, 6].map((d) => `202611${String(d).padStart(2, '0')}T090000-aaaaaaa`);
      const p = makeRepo(root, 'six', ids.map((id, i) => ({ file: `2026-11-0${i + 1}-audit.json`, run: measuredRun(id, { docs: 70 + i }) })));
      const { state } = await stateOf(p);
      expect(state.measurements.map((m: { runId: string }) => m.runId)).toEqual(ids.slice(1).reverse());
      expect(state.measurements.map((m: { delta: number }) => m.delta)).toEqual([1, 1, 1, 1, 1]);
      expect(state.basis).toEqual({ size: 6, first: '2026-11-01', last: '2026-11-06' });
    });

    it('a reconciled newest-qualifying block whose own id is not the largest: first/last are the smallest/largest run id', async () => {
      const ra = '20261120T090000-aaaaaaa';
      const rb = '20261125T090000-bbbbbbb';
      const rc = '20261202T090000-ccccccc';
      const all = { architecture: 80, 'fe-be': 71, runtime: 97, tests: 84, docs: 92, bugs: 83, security: 100 };
      const entry7 = Object.fromEntries(
        Object.entries(all).map(([d, score]) => [d, { status: 'measured', depth: 'audit', score, grade: 'C', C: 0, I: 0, M: 0, runId: rb, commit: null, tier: null, inScope: null, readShare: null, changedSince: null }])
      );
      const block = { basis: [rc, ra, rb], overall: { grade: 'A', score: 99, heldBy: null }, dims: { ...entry7, db: { status: 'not-applicable', reason: 'no datastore in scope', runId: rb } } };
      const p = makeRepo(root, 'rec', [
        { file: '2026-11-20-audit.json', run: measuredRun(ra, all, NOT_HERE) },
        { file: '2026-11-25-audit.json', run: measuredRun(rb, all, NOT_HERE, { state: block } as never) },
        { file: '2026-12-02-audit.json', run: measuredRun(rc, { docs: 90 }) }
      ]);
      const { state } = await stateOf(p);
      expect(state.overall).toMatchObject({ grade: 'A', score: 99 });
      expect(state.basis).toEqual({ size: 3, first: '2026-11-20', last: '2026-12-02' });
    });

    it('rows without a record have no state; an unknown row is 404', async () => {
      const mdOnly = makeRepo(root, 'md', [], ['2026-11-20-audit.md']);
      const gone = join(root, 'gone');
      writeRegistry(home, [entry(mdOnly), entry(gone)]);
      expect((await get(`/api/rows/${rowId(mdOnly)}/state`).expect(200)).body).toEqual({ rowState: 'no-run-record', state: null });
      expect((await get(`/api/rows/${rowId(gone)}/state`).expect(200)).body).toEqual({ rowState: 'folder-not-found', state: null });
      expect((await get('/api/rows').expect(200)).body.rows.map((r: { repoState: unknown }) => r.repoState)).toEqual([null, null]);
      await get('/api/rows/nope/state').expect(404, { message: 'No such repo.', code: 'no-such-repo' });
    });

    it('a hand-broken basis is served from the fold: the unmeasured dimension loses its changedSince', async () => {
      const r3 = '20261203T090000-ccccccc';
      const broken: RepoState = {
        basis: [r1, '20261125T090000-gone000', r3],
        overall: { grade: 'F', score: 10, heldBy: null },
        dims: {
          architecture: { status: 'measured', depth: 'audit', score: 80, grade: 'B', C: 0, I: 0, M: 0, runId: r1, commit: null, tier: 'deep', inScope: null, readShare: null, changedSince: 7 },
          docs: { status: 'measured', depth: 'audit', score: 90, grade: 'A', C: 0, I: 0, M: 0, runId: r3, commit: null, tier: 'deep', inScope: null, readShare: null, changedSince: 0 }
        }
      };
      const p = makeRepo(root, 'broken', [
        { file: '2026-11-20-audit.json', run: measuredRun(r1, { architecture: 80 }) },
        { file: '2026-12-03-audit.json', run: measuredRun(r3, { docs: 90 }, [], { state: broken }) }
      ]);
      const row = await rowOf(p);
      expect(row.repoState.overall).toEqual({ grade: 'B', score: 85, heldBy: null });
      expect(row.repoState.dims.architecture).toMatchObject({ changedSince: null, runDay: '2026-11-20' });
      expect(row.repoState.dims.docs).toMatchObject({ changedSince: 0 });
    });

    it('a stored entry naming a record no longer present takes its day from the runId digits', async () => {
      const r3 = '20261203T090000-ccccccc';
      const block: RepoState = {
        basis: [r3],
        overall: { grade: 'B', score: 80, heldBy: null },
        dims: { architecture: { status: 'measured', depth: 'audit', score: 80, grade: 'B', C: 0, I: 0, M: 0, runId: '20261105T090000-gone000', commit: null, tier: 'deep', inScope: null, readShare: null, changedSince: 3 } }
      };
      const p = makeRepo(root, 'dangling', [{ file: '2026-12-03-audit.json', run: measuredRun(r3, { docs: 90 }, [], { state: block }) }]);
      const row = await rowOf(p);
      expect(row.repoState.dims.architecture).toEqual({ status: 'measured', grade: 'B', score: 80, runDay: '2026-11-05', depth: 'audit', changedSince: 3 });
    });

    it('two files with one runId: the newer file by name (-audit-2) wins', async () => {
      const p = makeRepo(root, 'dup', [
        { file: '2026-12-01-audit.json', run: measuredRun(r2, { docs: 70 }) },
        { file: '2026-12-01-audit-2.json', run: measuredRun(r2, { docs: 90 }) }
      ]);
      const row = await rowOf(p);
      expect(row.repoState.dims.docs).toMatchObject({ score: 90 });
      const { state } = await stateOf(p);
      expect(state.measurements).toHaveLength(1);
      expect(state.basis.size).toBe(1);
    });

    it('two files with one runId: the row\'s newest record and open counts come from the file the state uses', async () => {
      const p = makeRepo(root, 'dup-open', [
        { file: '2026-12-01-audit.json', run: measuredRun(r2, { docs: 70 }, [], { findings: [finding('F-1', 'Critical', ['docs'])] }) },
        { file: '2026-12-01-audit-2.json', run: measuredRun(r2, { docs: 90 }) }
      ]);
      const row = await rowOf(p);
      expect(row.latest).toEqual({ runId: r2, open: { C: 0, I: 1, M: 5 } });
      expect(row.repoState.dims.docs).toMatchObject({ score: 90 });
    });

    describe('two files with one runId whose name order disagrees with the newer-file rule (-audit-2 sorts first, -audit-3 is newer)', () => {
      const OLDER_OPEN = { C: 1, I: 0, M: 0 };
      const NEWER_OPEN = { C: 0, I: 1, M: 5 };
      let base: string;
      beforeEach(() => {
        const older = (runId: string) => measuredRun(runId, { docs: 60 }, [], { findings: [finding('F-1', 'Critical', ['docs'])] });
        const p = makeRepo(root, 'dup-run', [
          { file: '2026-11-20-audit-2.json', run: older(r1) },
          { file: '2026-11-20-audit-3.json', run: measuredRun(r1, { docs: 80 }) },
          { file: '2026-12-01-audit-2.json', run: older(r2) },
          { file: '2026-12-01-audit-3.json', run: measuredRun(r2, { docs: 90 }) }
        ]);
        writeFileSync(join(p, 'audits', '2026-12-01-audit-2.md'), '# older copy\n');
        writeFileSync(join(p, 'audits', '2026-12-01-audit-3.md'), '# newer copy\n');
        writeRegistry(home, [entry(p)]);
        base = `/api/rows/${rowId(p)}/runs`;
      });

      it('the run list has one entry per run id, each with the newer file\'s open counts', async () => {
        const list = (await get(base).expect(200)).body;
        expect(list.map((r: { runId: string; open: object }) => [r.runId, r.open])).toEqual([
          [r1, NEWER_OPEN],
          [r2, NEWER_OPEN]
        ]);
      });

      it('the run detail opens the newer file, with its open counts', async () => {
        const d = (await get(`${base}/${r2}`).expect(200)).body;
        expect(d.file).toBe('2026-12-01-audit-3.json');
        expect(d.open).toEqual(NEWER_OPEN);
        expect(d.open).not.toEqual(OLDER_OPEN);
      });

      it('the run detail\'s prior is the earlier run id, never the other copy of the run opened', async () => {
        expect((await get(`${base}/${r2}`).expect(200)).body.prior).toEqual({ runId: r1, runDay: '2026-11-20', imported: false });
        expect((await get(`${base}/${r1}`).expect(200)).body.prior).toBeNull();
      });

      it('the report is the newer file\'s markdown', async () => {
        expect((await get(`${base}/${r2}/report`).expect(200)).text).toBe('# newer copy\n');
      });
    });

    it('an all-unscored repo: overall nulls, mean null', async () => {
      const p = makeRepo(root, 'unscored', [{ file: '2026-11-30-audit.json', run: strippedRun() }]);
      const row = await rowOf(p);
      expect(row.repoState.overall).toEqual({ grade: null, score: null, heldBy: null });
      expect(Object.values(row.repoState.dims).every((c) => c === null)).toBe(true);
      const { state } = await stateOf(p);
      expect(state.overall).toEqual({ grade: null, score: null, heldBy: null, mean: null });
      expect(state.measurements[0].overall).toEqual({ grade: null, score: null });
    });

    it('an all-not-applicable repo: overall nulls, mean null, every dimension not applicable', async () => {
      const run = measuredRun('20261130T090000-aaaaaaa', {}, ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security', 'dependencies'].map((dim) => ({ dim, reason: 'nothing to audit' })), { findings: [] });
      const p = makeRepo(root, 'na', [{ file: '2026-11-30-audit.json', run }]);
      const row = await rowOf(p);
      expect(row.repoState.overall).toEqual({ grade: null, score: null, heldBy: null });
      expect(Object.values(row.repoState.dims)).toEqual(Array(9).fill({ status: 'not-applicable', reason: 'nothing to audit' }));
      const { state } = await stateOf(p);
      expect(state.overall).toEqual({ grade: null, score: null, heldBy: null, mean: null });
      expect(state.open).toEqual({ C: 0, I: 0, M: 0 });
      expect((await get(`/api/rows/${rowId(p)}/runs/20261130T090000-aaaaaaa`).expect(200)).body.stateAfter).toBeNull();
    });

    it('seven measured with db never requested: db still counts as applicable', async () => {
      const id = '20261203T090000-aaaaaaa';
      const p = makeRepo(root, 'nodb', [{ file: '2026-12-03-audit.json', run: measuredRun(id, SEVEN, [NO_PNPM]) }]);
      const row = await rowOf(p);
      expect(row.repoState.dims.db).toBeNull();
      expect(row.repoState.lastMeasured.dims).toEqual(['architecture', 'fe-be', 'runtime', 'tests', 'docs', 'bugs', 'security']);
      expect((await get(`/api/rows/${rowId(p)}/runs/${id}`).expect(200)).body.stateAfter).toEqual({ grade: 'B', score: 86 });
    });
  });

  it('no registry.json: an empty registry, so any id is a repo that is not there', async () => {
    await get(`/api/rows/${rowId('/x/a')}/state`).expect(404, { message: 'No such repo.', code: 'no-such-repo' });
  });

  it('unreadable registry', async () => {
    writeRegistry(home, '{nope');
    const res = await get('/api/rows').expect(200);
    expect(res.body).toEqual({ registry: { readable: false, cause: 'invalid JSON' }, rows: [] });
  });
});
