import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import type { Grade, Run } from '../../shared/types';
import { rowId } from '../../server/src/registry/row-id';
import { baseRun, bootApp, makeHome, makeRepo, runAt, strippedRun, writeRegistry } from '../fixtures';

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
    expect(res.body.rows.map((r: { name: string; latest: { overall: { grade: string } } }) => [r.name, r.latest.overall.grade])).toEqual([
      ['brick', 'B'],
      ['brick › apps/web', 'D']
    ]);
    expect(res.body.rows[0].id).not.toBe(res.body.rows[1].id);
  });

  it('row summary', async () => {
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    expect(row.latest.grades).toEqual({ architecture: null, 'fe-be': 'B', db: null, runtime: 'A', tests: null, docs: 'A', bugs: null, security: 'A' });
    expect(row.latest.open).toEqual({ C: 0, I: 1, M: 5 });
    expect(row.latest.overall).toEqual({ grade: 'A', score: 92, heldBy: null, regraded: { printed: 'B' } });
    expect(row).toMatchObject({ id: rowId(p), state: 'ok', hasPrior: false, priorGrade: null, priorScore: null, runCount: 1, mdOnly: 0, unreadable: [], scope: '.', path: p });
    expect(row.latest).toMatchObject({ runId: baseRun().runId, runDay: '2026-11-29' });
  });

  it('a stored, capped record is served as written', async () => {
    const p = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: capped('20261129T090000-aaaaaaa') }]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    expect(row.latest.overall).toEqual({ grade: 'D', score: 52, heldBy: 'bugs', regraded: null });
    const id = rowId(p);
    expect((await get(`/api/rows/${id}/runs`).expect(200)).body[0].overall).toEqual({ grade: 'D', score: 52, heldBy: 'bugs', regraded: null });
    expect((await get(`/api/rows/${id}/runs/20261129T090000-aaaaaaa`).expect(200)).body.regraded).toBeNull();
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
    expect(row).toMatchObject({ hasPrior: true, priorGrade: 'C', priorScore: 65 });
  });

  it('prior grade', async () => {
    const p = makeRepo(root, 'a', [
      { file: '2026-11-20-audit.json', run: stored(runAt('20261120T090000-aaaaaaa'), 'D') },
      { file: '2026-11-29-audit.json', run: baseRun() }
    ]);
    writeRegistry(home, [entry(p)]);
    const [row] = (await get('/api/rows').expect(200)).body.rows;
    expect(row).toMatchObject({ hasPrior: true, priorGrade: 'D', runCount: 2 });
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
      expect(list[1]).toEqual({ runId: baseRun().runId, runDay: '2026-11-29', tier: 'deep', overall: { grade: 'A', score: 92, heldBy: null, regraded: { printed: 'B' } }, open: { C: 0, I: 1, M: 5 } });
    });

    it('run detail', async () => {
      const d = (await get(`/api/rows/${id}/runs/${baseRun().runId}`).expect(200)).body;
      expect(d.prior).toEqual({ runId: r1, runDay: '2026-11-20' });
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
      await get('/api/rows/..%2F..%2Fetc/trends?last=all').expect(404);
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
      await get(`/api/rows/${id}/trends?from=2026-11-28&to=2026-11-28`).expect(200);
    });
  });

  it('stripped record', async () => {
    const run = strippedRun();
    const p = makeRepo(root, 's', [{ file: '2026-11-30-audit.json', run }]);
    writeRegistry(home, [entry(p)]);
    const rows = (await get('/api/rows').expect(200)).body.rows;
    expect(rows[0].latest.overall).toEqual({ grade: null, score: null, heldBy: null, regraded: { printed: null } });
    expect(Object.values(rows[0].latest.grades).every((g) => g === null)).toBe(true);
    expect(rows[0].latest.mode.label).toBeNull();
    const d = (await get(`/api/rows/${rowId(p)}/runs/${run.runId}`).expect(200)).body;
    expect(d.mode.label).toBeNull();
    const t = (await get(`/api/rows/${rowId(p)}/trends?last=all`).expect(200)).body;
    expect(t.aging).toHaveLength(1);
    expect(t.aging[0].firstSeen).toBe('2026-11-30');
    expect((await get(`/api/rows/${rowId(p)}/runs`).expect(200)).body[0].overall).toEqual({ grade: null, score: null, heldBy: null, regraded: { printed: null } });
  });

  it('unreadable registry', async () => {
    writeRegistry(home, '{nope');
    const res = await get('/api/rows').expect(200);
    expect(res.body).toEqual({ registry: { readable: false, cause: 'invalid JSON' }, rows: [] });
  });
});
