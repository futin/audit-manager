import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { bootApp, makeHome } from '../fixtures';

const asRoot = process.getuid?.() === 0;
const DEFAULTS = { staleDays: 14, overviewSort: 'worst', trendsRange: 'last5' };

describe('settings API', () => {
  let app: NestExpressApplication;
  let home: string;
  beforeEach(async () => {
    home = makeHome();
    app = await bootApp({ AM_HOME: home });
  });
  afterEach(async () => {
    if (!asRoot) chmodSync(home, 0o700);
    await app.close();
  });
  const file = () => join(home, 'settings.json');

  it('missing file gives defaults', async () => {
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual(DEFAULTS);
  });

  it('an invalid file gives defaults', async () => {
    writeFileSync(file(), '[1,');
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual(DEFAULTS);
  });

  it('an invalid field falls back to its default, the others are kept', async () => {
    writeFileSync(file(), JSON.stringify({ staleDays: 30, overviewSort: 'bogus' }));
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual({ staleDays: 30, overviewSort: 'worst', trendsRange: 'last5' });
  });

  it('PUT merges, returns and persists', async () => {
    const res = await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 60 }).expect(200);
    expect(res.body).toEqual({ ...DEFAULTS, staleDays: 60 });
    expect(JSON.parse(readFileSync(file(), 'utf8')).staleDays).toBe(60);
    await request(app.getHttpServer()).put('/api/settings').send({ trendsRange: 'all' }).expect(200);
    expect((await request(app.getHttpServer()).get('/api/settings')).body).toEqual({ ...DEFAULTS, staleDays: 60, trendsRange: 'all' });
  });

  it('PUT rejects a value outside the set', async () => {
    const res = await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 15 }).expect(400);
    expect(res.body.message).toBe('Unknown value for staleDays: 15');
  });

  it('PUT rejects an unknown key', async () => {
    const res = await request(app.getHttpServer()).put('/api/settings').send({ colour: 'red' }).expect(400);
    expect(res.body.message).toBe('Unknown setting: colour');
  });

  it('PUT rejects a non-object body', async () => {
    await request(app.getHttpServer()).put('/api/settings').send([1]).expect(400);
  });

  (asRoot ? it.skip : it)('PUT with an unwritable home is 500', async () => {
    chmodSync(home, 0o500);
    const res = await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 7 }).expect(500);
    expect(res.body.message).toMatch(/^Could not save settings\.json — /);
  });
});
