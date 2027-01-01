import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import type { FolderState } from '../../shared/types';
import { rowId } from '../../server/src/registry/row-id';
import { baseRun, bootApp, makeHome, makeRepo, writeRegistry } from '../fixtures';

const entry = (path: string, extra: object = {}) => ({
  path,
  scope: '.',
  name: path.split('/').pop(),
  registeredAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
  ...extra
});
const asRoot = process.getuid?.() === 0;

/** Every path under `dir` (recursive) with its type, size and mtime, so any create, write or touch shows as a difference. */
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

describe('registry API', () => {
  let app: NestExpressApplication;
  let home: string;
  let root: string;
  beforeEach(async () => {
    home = makeHome();
    root = makeHome();
    app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: root });
  });
  afterEach(async () => {
    if (!asRoot) chmodSync(home, 0o700);
    await app.close();
  });
  const regFile = () => join(home, 'registry.json');

  it('missing file is a readable empty registry', async () => {
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body).toEqual({ readable: true, entries: [] });
  });

  it('lists entries with row ids and whether each folder is there', async () => {
    const a = makeRepo(root, 'a', []);
    const b = join(root, 'gone');
    writeRegistry(home, [entry(a), entry(b)]);
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body.readable).toBe(true);
    expect(res.body.entries.map((e: { id: string; folder: FolderState }) => [e.id, e.folder])).toEqual([
      [rowId(a), { state: 'found' }],
      [rowId(b), { state: 'not-found' }]
    ]);
  });

  it('reports invalid JSON as unreadable', async () => {
    writeRegistry(home, '{not json');
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body).toEqual({ readable: false, cause: 'invalid JSON', entries: [] });
  });

  it('reports another schema as unreadable', async () => {
    writeRegistry(home, JSON.stringify({ schema: 2, repos: [] }));
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body).toEqual({ readable: false, cause: 'schema 2 — expected 1', entries: [] });
  });

  it('a duplicate path is one entry carrying the first entry scope and name', async () => {
    writeRegistry(home, [entry('/x/p', { scope: 'apps/web', name: 'first' }), entry('/x/p', { scope: '.', name: 'second' })]);
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.entries[0]).toMatchObject({ scope: 'apps/web', name: 'first' });
  });

  it('DELETE /registry/:id removes only that entry', async () => {
    const [a, b, c] = ['/x/a', '/x/b', '/x/c'].map((p) => entry(p));
    writeRegistry(home, [{ ...a, note: 'keep' }, b, c]);
    await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/b')}`).expect(204);
    expect(JSON.parse(readFileSync(regFile(), 'utf8')).repos).toEqual([{ ...a, note: 'keep' }, c]);
  });

  it('DELETE of a duplicated path removes both copies', async () => {
    writeRegistry(home, [entry('/x/a'), entry('/x/b'), entry('/x/a', { name: 'dup' })]);
    await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(204);
    expect(JSON.parse(readFileSync(regFile(), 'utf8')).repos.map((e: { path: string }) => e.path)).toEqual(['/x/b']);
  });

  it('DELETE of an unknown id is 404', async () => {
    writeRegistry(home, [entry('/x/a')]);
    const res = await request(app.getHttpServer()).delete('/api/registry/nope').expect(404);
    expect(res.body).toEqual({ message: 'No such repo.', code: 'no-such-repo' });
  });

  it('DELETE on an unreadable registry is 409 and leaves the file untouched', async () => {
    writeRegistry(home, '{not json');
    const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(409);
    expect(res.body.message).toBe('registry.json could not be read — invalid JSON');
    expect(readFileSync(regFile(), 'utf8')).toBe('{not json');
  });

  it('DELETE while another writer holds the registry lock is 409 and leaves the file untouched', async () => {
    writeRegistry(home, [entry('/x/a')]);
    const before = readFileSync(regFile(), 'utf8');
    writeFileSync(`${regFile()}.lock`, '1 now other\n');
    const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(409);
    expect(res.body.message).toBe('The registry is being written by another process: try again.');
    expect(readFileSync(regFile(), 'utf8')).toBe(before);
    expect(readFileSync(`${regFile()}.lock`, 'utf8')).toBe('1 now other\n');
  });

  it('answers while a DELETE waits on the lock another writer holds: the wait does not block the server', async () => {
    writeRegistry(home, [entry('/x/a')]);
    writeFileSync(`${regFile()}.lock`, '1 now other\n');
    const started = Date.now();
    let deletedAt = 0;
    const deleting = request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).then((r) => ((deletedAt = Date.now()), r));
    await new Promise((r) => setTimeout(r, 200));
    await request(app.getHttpServer()).get('/api/registry').expect(200);
    const answeredAt = Date.now();
    expect((await deleting).status).toBe(409);
    expect(answeredAt - started).toBeLessThan(1_500);
    expect(deletedAt).toBeGreaterThan(answeredAt);
  });

  (asRoot ? it.skip : it)('DELETE with an unwritable home is 500', async () => {
    writeRegistry(home, [entry('/x/a')]);
    const before = readFileSync(regFile(), 'utf8');
    chmodSync(home, 0o500);
    const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(500);
    expect(res.body.message).toMatch(/^Could not save registry\.json — /);
    expect(readFileSync(regFile(), 'utf8')).toBe(before);
  });

  it('GET and DELETE never write into the registered repo', async () => {
    const a = makeRepo(root, 'a', [{ file: '2026-11-29-audit.json', run: baseRun() }], []);
    writeFileSync(join(a, 'audits', '2026-11-29-audit.md'), '# report\n');
    mkdirSync(join(a, 'sub'));
    writeRegistry(home, [entry(a)]);
    const before = listing(root);
    expect(before.length).toBeGreaterThan(3);
    const id = rowId(a);
    const runId = baseRun().runId;
    const http = request(app.getHttpServer());
    await http.get('/api/rows').expect(200);
    await http.get('/api/registry').expect(200);
    await http.get(`/api/rows/${id}/runs`).expect(200);
    await http.get(`/api/rows/${id}/runs/${runId}`).expect(200);
    await http.get(`/api/rows/${id}/runs/${runId}/report`).expect(200);
    await http.get(`/api/rows/${id}/trends?last=all`).expect(200);
    await http.delete(`/api/registry/${id}`).expect(204);
    expect(listing(root)).toEqual(before);
  });

  it('falls back to the folder name and "." when a hand-edited entry has no name or scope', async () => {
    writeRegistry(home, [{ path: '/x/my-repo', registeredAt: 'x', updatedAt: 'x' }, { path: '/x/other', name: 7, scope: null }]);
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body.entries.map((e: { name: string; scope: string }) => [e.name, e.scope])).toEqual([
      ['my-repo', '.'],
      ['other', '.']
    ]);
  });

  it('a regular file at the registered path is not a found folder', async () => {
    const f = join(root, 'plain-file');
    writeFileSync(f, 'x');
    writeRegistry(home, [entry(f)]);
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body.entries[0].folder).toEqual({ state: 'not-found' });
  });

  it.each(['EACCES', 'EMFILE'])('a folder that is there and cannot be looked at (%s) is unreadable, with the cause its row gives', async (code) => {
    const a = makeRepo(root, 'a', []);
    writeRegistry(home, [entry(a)]);
    const real = fs.statSync as (...args: unknown[]) => unknown;
    const spy = jest.spyOn(fs, 'statSync').mockImplementation(((...args: unknown[]) => {
      if (args[0] === a) throw Object.assign(new Error(`${code}: planted`), { code });
      return real.apply(fs, args);
    }) as never);
    try {
      const cause = `could not read the folder — ${code}`;
      expect((await request(app.getHttpServer()).get('/api/registry').expect(200)).body.entries[0].folder).toEqual({ state: 'unreadable', cause });
      expect((await request(app.getHttpServer()).get('/api/rows').expect(200)).body.rows[0]).toMatchObject({ state: 'unreadable', unreadable: [{ file: a, cause }] });
    } finally {
      spy.mockRestore();
    }
  });
});
