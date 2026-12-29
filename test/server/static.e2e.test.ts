import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../../server/src/app.setup';
import { clientDistModules } from '../../server/src/static';
import { listenLoopback } from '../listen-loopback';

describe('clientDistModules', () => {
  let dist: string;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    dist = mkdtempSync(join(tmpdir(), 'am-dist-'));
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    rmSync(dist, { recursive: true, force: true });
  });

  it('registers nothing when the bundle has no index.html', () => {
    expect(clientDistModules(dist)).toEqual([]);
    expect(clientDistModules(join(dist, 'missing'))).toEqual([]);
  });

  describe('with a bundle', () => {
    let app: NestExpressApplication;
    beforeEach(async () => {
      writeFileSync(join(dist, 'index.html'), '<!doctype html><title>board</title>');
      const modules = clientDistModules(dist);
      expect(modules).toHaveLength(1);
      @Module({ imports: modules })
      class StaticOnly {}
      // NestFactory, not Test.createTestingModule: the testing module instantiates providers before the HTTP adapter exists, so ServeStaticModule's
      // loader factory would pick its no-op loader and nothing would be served at all.
      app = await NestFactory.create<NestExpressApplication>(StaticOnly, { ...APP_OPTIONS, logger: false });
      configureApp(app);
      await app.init();
      await listenLoopback(app);
    });
    afterEach(() => app.close());

    it('serves the SPA fallback for client routes', async () => {
      const res = await request(app.getHttpServer()).get('/runs/x').expect(200);
      expect(res.text).toContain('<title>board</title>');
    });

    it('never answers an unknown /api path with index.html', async () => {
      const res = await request(app.getHttpServer()).get('/api/no-such-route');
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<title>board</title>');
    });

    it.each([
      ['a client route', '/runs/x', 'localhost', 200],
      ['an unknown /api path', '/api/no-such-route', 'localhost', 404],
      ['a refused Host', '/runs/x', 'evil.example', 403]
    ])('forbids framing on %s', async (_case, url, host, status) => {
      const res = await request(app.getHttpServer()).get(url).set('Host', host).expect(status);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    });
  });
});
