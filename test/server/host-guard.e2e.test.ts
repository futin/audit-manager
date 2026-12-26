import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { pgliteSql } from '../../server/src/db/sql';
import { rowId } from '../../server/src/registry/row-id';
import { resetDb } from '../db';
import { bootApp, makeHome, makeRepo, writeRegistry } from '../fixtures';

const BLOCKED = 'Blocked request: Host not allowed';
/** JSON, because the board shows a refusal's `message`. */
const REMOTE_WRITE = { message: 'The board is read-only over the tailnet. Make changes on the machine it runs on.' };
const FOREIGN_PAGE = { message: 'This change was sent by a page that is not the board, so it was refused.' };

describe('Host guard', () => {
  let app: NestExpressApplication;
  let home: string;
  let repoPath: string;
  let db: PGlite;
  beforeAll(() => {
    db = new PGlite();
  });
  afterAll(() => db.close());
  beforeEach(async () => {
    await resetDb(db);
    home = makeHome();
    repoPath = makeRepo(home, 'repo', []);
    writeRegistry(home, [{ path: repoPath, scope: '.', name: 'repo', registeredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' }]);
    app = await bootApp({ AM_HOME: home, db: pgliteSql(db) });
  });
  afterEach(async () => {
    await app.close();
  });
  const snapshot = async () => [readFileSync(join(home, 'registry.json'), 'utf8'), (await db.query('SELECT * FROM board.settings')).rows];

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

  it('refuses DELETE /api/registry/:id and PUT /api/settings from a foreign Host, leaving the registry and the settings untouched', async () => {
    const before = await snapshot();
    const id = rowId(repoPath);
    await request(app.getHttpServer()).delete(`/api/registry/${id}`).set('Host', 'evil.example').expect(403);
    await request(app.getHttpServer()).put('/api/settings').set('Host', 'evil.example').send({ staleDays: 60 }).expect(403);
    expect(await snapshot()).toEqual(before);
  });

  describe('writes from a page', () => {
    const HOST = 'localhost:5179';
    const row = () => rowId(repoPath);

    it.each<[string, () => request.Test]>([
      ['POST /api/rows/:id/launches', () => request(app.getHttpServer()).post(`/api/rows/${row()}/launches`).send({})],
      ['POST /api/rows/:id/live/dismiss', () => request(app.getHttpServer()).post(`/api/rows/${row()}/live/dismiss`).send({})],
      ['DELETE /api/registry/:id', () => request(app.getHttpServer()).delete(`/api/registry/${row()}`)],
      ['PUT /api/settings', () => request(app.getHttpServer()).put('/api/settings').send({ staleDays: 60 })]
    ])('refuses %s from another localhost port, leaving the registry and the settings untouched', async (_name, send) => {
      const before = await snapshot();
      const res = await send().set({ Host: HOST, Origin: 'http://localhost:3000' }).expect(403);
      expect(res.body).toEqual(FOREIGN_PAGE);
      expect(await snapshot()).toEqual(before);
    });

    it('accepts PUT /api/settings from the board page', async () => {
      await request(app.getHttpServer()).put('/api/settings').set({ Host: HOST, Origin: `http://${HOST}` }).send({ staleDays: 60 }).expect(200);
      expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body.staleDays).toBe(60);
    });
  });

  describe('tailnet writes', () => {
    it('refuses POST /api/rows/:id/launches carrying X-Forwarded-For with 403 and a JSON message', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/rows/${rowId(repoPath)}/launches`)
        .set('X-Forwarded-For', '100.64.0.2')
        .send({})
        .expect(403);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.body).toEqual(REMOTE_WRITE);
    });

    it('refuses PUT /api/settings carrying X-Forwarded-For even with Host: localhost, leaving the settings untouched', async () => {
      const before = await snapshot();
      const res = await request(app.getHttpServer())
        .put('/api/settings')
        .set('Host', 'localhost')
        .set('X-Forwarded-For', '100.64.0.2')
        .send({ staleDays: 60 })
        .expect(403);
      expect(res.body).toEqual(REMOTE_WRITE);
      expect(await snapshot()).toEqual(before);
    });

    it('refuses DELETE /api/registry/:id carrying Tailscale-User-Login, leaving the registry untouched', async () => {
      const before = await snapshot();
      const res = await request(app.getHttpServer()).delete(`/api/registry/${rowId(repoPath)}`).set('Tailscale-User-Login', 'a@b').expect(403);
      expect(res.body).toEqual(REMOTE_WRITE);
      expect(await snapshot()).toEqual(before);
    });

    it('serves a forwarded GET /api/rows under a tailnet Host', async () => {
      await request(app.getHttpServer()).get('/api/rows').set('Host', 'box.tail1234.ts.net:5179').set('X-Forwarded-For', '100.64.0.2').expect(200);
    });

    describe('with AM_TAILNET_LOGIN set', () => {
      const HOST = 'box.tail1234.ts.net:5179';
      const saved = process.env.AM_TAILNET_LOGIN;
      beforeEach(() => {
        process.env.AM_TAILNET_LOGIN = 'owner@example.com';
      });
      afterEach(() => {
        if (saved === undefined) delete process.env.AM_TAILNET_LOGIN;
        else process.env.AM_TAILNET_LOGIN = saved;
      });
      const putSettings = (login: string, origin: string) =>
        request(app.getHttpServer())
          .put('/api/settings')
          .set({ Host: HOST, Origin: origin, 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': login })
          .send({ staleDays: 60 });

      it('accepts a write from that login on the board page', async () => {
        await putSettings('owner@example.com', `http://${HOST}`).expect(200);
        expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body.staleDays).toBe(60);
      });

      it.each([
        ['another login', 'peer@example.com', `http://${HOST}`],
        ['that login on a foreign page', 'owner@example.com', 'https://evil.example']
      ])('refuses a write from %s, leaving the settings untouched', async (_name, login, origin) => {
        const before = await snapshot();
        expect((await putSettings(login, origin).expect(403)).body).toEqual(REMOTE_WRITE);
        expect(await snapshot()).toEqual(before);
      });
    });

    it('still accepts a local PUT /api/settings with no forwarding header', async () => {
      await request(app.getHttpServer()).put('/api/settings').send({ staleDays: 60 }).expect(200);
      expect((await request(app.getHttpServer()).get('/api/settings').expect(200)).body.staleDays).toBe(60);
    });
  });
});
