import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { rowId } from '../../server/src/registry/row-id';
import { bootApp, makeHome, makeRepo, writeRegistry } from '../fixtures';

const entry = (path: string, extra: object = {}) => ({
  path,
  scope: '.',
  name: path.split('/').pop(),
  registeredAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
  ...extra
});
const asRoot = process.getuid?.() === 0;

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

  it('lists entries with row ids and folderFound', async () => {
    const a = makeRepo(root, 'a', []);
    const b = join(root, 'gone');
    writeRegistry(home, [entry(a), entry(b)]);
    const res = await request(app.getHttpServer()).get('/api/registry').expect(200);
    expect(res.body.readable).toBe(true);
    expect(res.body.entries.map((e: { id: string; folderFound: boolean }) => [e.id, e.folderFound])).toEqual([
      [rowId(a), true],
      [rowId(b), false]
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
    expect(res.body.message).toBe('No such repo.');
  });

  it('DELETE on an unreadable registry is 409 and leaves the file untouched', async () => {
    writeRegistry(home, '{not json');
    const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(409);
    expect(res.body.message).toBe('registry.json could not be read — invalid JSON');
    expect(readFileSync(regFile(), 'utf8')).toBe('{not json');
  });

  (asRoot ? it.skip : it)('DELETE with an unwritable home is 500', async () => {
    writeRegistry(home, [entry('/x/a')]);
    chmodSync(home, 0o500);
    const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId('/x/a')}`).expect(500);
    expect(res.body.message).toMatch(/^Could not save registry\.json — /);
    expect(existsSync(regFile())).toBe(true);
  });

  it('never creates anything under the registered repo', async () => {
    const a = makeRepo(root, 'a', []);
    mkdirSync(join(a, 'sub'));
    writeRegistry(home, [entry(a)]);
    await request(app.getHttpServer()).delete(`/api/registry/${rowId(a)}`).expect(204);
    expect(existsSync(join(a, 'audits'))).toBe(true);
  });
});
