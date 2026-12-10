import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { bootApp, makeHome } from '../fixtures';
import { deadUrl, startStub } from './agents-stub';

describe('GET /api/agents/health', () => {
  let app: NestExpressApplication;
  beforeEach(async () => {
    app = await bootApp({ AM_HOME: makeHome() });
  });
  afterEach(async () => {
    delete process.env.AM_AGENTS_URL;
    await app.close();
  });

  it('serves the three booleans when the dashboard answers', async () => {
    const stub = await startStub({ 'GET /api/health': { body: { spawnAvailable: true, spawnMaxPermission: 'auto' } } });
    try {
      process.env.AM_AGENTS_URL = stub.url;
      const res = await request(app.getHttpServer()).get('/api/agents/health').expect(200);
      expect(res.body).toEqual({ reachable: true, spawnAvailable: true, desktopAvailable: false });
    } finally {
      await stub.close();
    }
  });

  it('is all false, still 200, when the dashboard is down', async () => {
    process.env.AM_AGENTS_URL = await deadUrl();
    const res = await request(app.getHttpServer()).get('/api/agents/health').expect(200);
    expect(res.body).toEqual({ reachable: false, spawnAvailable: false, desktopAvailable: false });
  });
});
