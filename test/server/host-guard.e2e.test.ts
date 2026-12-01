import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { rowId } from '../../server/src/registry/row-id';
import { bootApp, makeHome, makeRepo, writeRegistry } from '../fixtures';

const BLOCKED = 'Blocked request: Host not allowed';

describe('Host guard', () => {
  let app: NestExpressApplication;
  let home: string;
  let repoPath: string;
  beforeEach(async () => {
    home = makeHome();
    repoPath = makeRepo(home, 'repo', []);
    writeRegistry(home, [{ path: repoPath, scope: '.', name: 'repo', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ staleDays: 30 }));
    app = await bootApp({ AM_HOME: home });
  });
  afterEach(async () => {
    await app.close();
  });
  const snapshot = () => [readFileSync(join(home, 'registry.json'), 'utf8'), readFileSync(join(home, 'settings.json'), 'utf8')];

  it('accepts the default loopback Host', async () => {
    await request(app.getHttpServer()).get('/api/rows').expect(200);
  });

  it('refuses a foreign Host with 403 and a plain-text body', async () => {
    const res = await request(app.getHttpServer()).get('/api/rows').set('Host', 'evil.example:4323').expect(403);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toBe(BLOCKED);
  });

  it('accepts a tailnet Host', async () => {
    await request(app.getHttpServer()).get('/api/rows').set('Host', 'box.tail1234.ts.net:5179').expect(200);
  });

  it('refuses DELETE /api/registry/:id and PUT /api/settings from a foreign Host, leaving the files untouched', async () => {
    const before = snapshot();
    const id = rowId(repoPath);
    await request(app.getHttpServer()).delete(`/api/registry/${id}`).set('Host', 'evil.example').expect(403);
    await request(app.getHttpServer()).put('/api/settings').set('Host', 'evil.example').send({ staleDays: 60 }).expect(403);
    expect(snapshot()).toEqual(before);
  });
});
