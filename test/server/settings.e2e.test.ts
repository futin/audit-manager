import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { BOARD_SETTING_VALUES, DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import { bootApp, makeHome } from '../fixtures';

const asRoot = process.getuid?.() === 0;
const DEFAULTS = { staleDays: 14, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' };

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

  it('the shared defaults are the served defaults', async () => {
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual(DEFAULT_BOARD_SETTINGS);
  });

  const everyValue = (Object.keys(BOARD_SETTING_VALUES) as (keyof typeof BOARD_SETTING_VALUES)[]).flatMap((key) =>
    BOARD_SETTING_VALUES[key].map((value) => [key, value] as [string, string | number])
  );
  it.each(everyValue)('PUT accepts %s = %p and GET returns it', async (key, value) => {
    await request(app.getHttpServer()).put('/api/settings').send({ [key]: value }).expect(200);
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body[key]).toBe(value);
  });

  it('PUT still rejects a stale-days value between the allowed ones', async () => {
    const res = await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 21 }).expect(400);
    expect(res.body.message).toBe('Unknown value for staleDays: 21');
  });

  it.each([75, '80'])('a settings file with firmReadPct %p reads as 80', async (bad) => {
    writeFileSync(file(), JSON.stringify({ firmReadPct: bad }));
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body.firmReadPct).toBe(80);
  });

  it.each([60, 70, 80, 90, 100])('PUT firmReadPct %p round-trips', async (pct) => {
    await request(app.getHttpServer()).put('/api/settings').send({ firmReadPct: pct }).expect(200);
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body.firmReadPct).toBe(pct);
  });

  it('PUT rejects a firmReadPct between the allowed ones', async () => {
    const res = await request(app.getHttpServer()).put('/api/settings').send({ firmReadPct: 75 }).expect(400);
    expect(res.body.message).toBe('Unknown value for firmReadPct: 75');
  });

  it('an invalid file gives defaults', async () => {
    writeFileSync(file(), '[1,');
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual(DEFAULTS);
  });

  it.each(['[1,2]', 'null', '42', '"text"'])('a valid-JSON settings file that is not an object (%s) gives defaults', async (body) => {
    writeFileSync(file(), body);
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual(DEFAULTS);
  });

  it('an invalid field falls back to its default, the others are kept', async () => {
    writeFileSync(file(), JSON.stringify({ staleDays: 30, overviewSort: 'bogus' }));
    expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body).toEqual({ staleDays: 30, firmReadPct: 80, overviewSort: 'worst', trendsRange: 'last5' });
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
    // The message proves the object guard answered: without it, [1] would reach the key check and fail as 'Unknown setting: 0'.
    const res = await request(app.getHttpServer()).put('/api/settings').send([1]).expect(400);
    expect(res.body.message).toBe('Settings must be a JSON object.');
  });

  (asRoot ? it.skip : it)('PUT with an unwritable home is 500', async () => {
    chmodSync(home, 0o500);
    const res = await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 7 }).expect(500);
    expect(res.body.message).toMatch(/^Could not save settings\.json — /);
  });
});
