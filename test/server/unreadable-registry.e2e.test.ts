import { Controller, Get, Module, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { APP_OPTIONS, configureApp } from '../../server/src/app.setup';
import { rowId } from '../../server/src/registry/row-id';
import { bootApp, makeHome, writeRegistry } from '../fixtures';
import { apiRoutes } from './api-routes';

// A registry.json that could not be read says nothing about any repo. Every API route is asked with one, so no route answers "No such repo." or an empty
// success for it. Jest wants the case names before an app can boot, so the routes are named here, and one test compares them with the running app's own
// router: a new route fails it until it is named with what it must answer.

const MESSAGE = 'registry.json could not be read — invalid JSON';
const UNREADABLE = { status: 500, body: { message: MESSAGE, code: 'registry-unreadable' } };
const NO_REGISTRY = 'does not read the registry';

/** Every route about one repo, any method: all of them answer `UNREADABLE`. */
const REPO_ROUTES = [
  'POST /api/rows/:id/launches',
  'GET /api/rows/:id/live',
  'POST /api/rows/:id/live/dismiss',
  'GET /api/rows/:id/state',
  'GET /api/rows/:id/runs',
  'GET /api/rows/:id/runs/:runId',
  'GET /api/rows/:id/runs/:runId/report',
  'GET /api/rows/:id/coverage/current',
  'GET /api/rows/:id/coverage/current/files',
  'GET /api/rows/:id/coverage/current/file',
  'GET /api/rows/:id/coverage/current/file/source',
  'GET /api/rows/:id/coverage/:runId',
  'GET /api/rows/:id/coverage/:runId/files',
  'GET /api/rows/:id/coverage/:runId/file',
  'GET /api/rows/:id/coverage/:runId/file/source',
  'GET /api/rows/:id/coverage/:runId/next',
  'GET /api/rows/:id/trends'
];

const OTHER_ROUTES: [route: string, expected: { status: number; body: object } | typeof NO_REGISTRY][] = [
  ['GET /api/registry', { status: 200, body: { readable: false, cause: 'invalid JSON', entries: [] } }],
  ['DELETE /api/registry/:id', { status: 409, body: { message: MESSAGE } }],
  ['GET /api/rows', { status: 200, body: { registry: { readable: false, cause: 'invalid JSON' }, rows: [] } }],
  ['GET /api/meta', { status: 200, body: expect.objectContaining({ registryCount: null }) }],
  ['GET /api/agents/health', NO_REGISTRY],
  ['GET /api/settings', NO_REGISTRY],
  ['PUT /api/settings', NO_REGISTRY],
  ['GET /api/releases', NO_REGISTRY]
];

/** The queries a route checks before it looks the repo up. */
function queryOf(path: string): string {
  if (/\/file(\/source)?$/.test(path)) return '?file=00000000-0000-4000-8000-000000000000:1';
  return path.endsWith('/trends') ? '?last=all' : '';
}

@Controller('planted')
class PlantedController {
  @Get(':id')
  one() {
    return {};
  }
  @Post()
  add() {
    return {};
  }
}
@Module({ controllers: [PlantedController] })
class PlantedModule {}

describe('apiRoutes', () => {
  it('lists the routes of a planted controller, in the order of registration', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [PlantedModule] }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>(APP_OPTIONS);
    configureApp(app);
    await app.init();
    try {
      expect(apiRoutes(app)).toEqual(['GET /api/planted/:id', 'POST /api/planted']);
    } finally {
      await app.close();
    }
  });
});

describe('every API route with an unreadable registry.json', () => {
  let app: NestExpressApplication;
  beforeAll(async () => {
    const home = makeHome();
    writeRegistry(home, '{nope');
    app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: makeHome() });
  });
  afterAll(() => app.close());

  async function ask(route: string): Promise<{ status: number; body: unknown }> {
    const [method, path] = route.split(' ');
    const url = path.replace(':id', rowId('/x/a')).replace(':runId', '20261129T090000-aaaaaaa') + queryOf(path);
    const http = request(app.getHttpServer());
    const { status, body } = await (method === 'POST' ? http.post(url).send({}) : method === 'DELETE' ? http.delete(url) : http.get(url));
    return { status, body };
  }

  it("lists the real app's routes", () => {
    expect(apiRoutes(app)).toContain('GET /api/meta');
  });

  it('has an expectation for each route the app serves, and for no other', () => {
    expect(apiRoutes(app).sort()).toEqual([...REPO_ROUTES, ...OTHER_ROUTES.map(([route]) => route)].sort());
  });

  it.each(REPO_ROUTES)('%s is a 500 that names the cause', async (route) => {
    expect(await ask(route)).toEqual(UNREADABLE);
  });

  it.each(OTHER_ROUTES)('%s', async (route, expected) => {
    // Not called: only that the app still serves it is checked.
    if (expected === NO_REGISTRY) expect(apiRoutes(app)).toContain(route);
    else expect(await ask(route)).toEqual(expected);
  });
});
