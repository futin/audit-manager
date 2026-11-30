import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { REPO_ROOT } from '../../server/src/skill/skill';
import { bootApp, makeHome, writeRegistry } from '../fixtures';

const e = (path: string) => ({ path, scope: '.', name: 'n', registeredAt: 'x', updatedAt: 'x' });

describe('meta API', () => {
  let app: NestExpressApplication;
  let home: string;
  beforeEach(async () => {
    home = makeHome();
    app = await bootApp({ AM_HOME: home, AM_PROJECTS_ROOT: '/some/projects' });
  });
  afterEach(() => app.close());

  it('reports version, projects root and the eight dimensions in order', async () => {
    const res = await request(app.getHttpServer()).get('/api/meta').expect(200);
    expect(res.body.version).toBe(JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version);
    expect(res.body.projectsRoot).toBe('/some/projects');
    expect(res.body.dimensions).toEqual(['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security']);
  });

  it('counts deduped registry entries', async () => {
    writeRegistry(home, [e('/a'), e('/b'), e('/a')]);
    expect((await request(app.getHttpServer()).get('/api/meta')).body.registryCount).toBe(2);
  });

  it('counts 0 for an unreadable registry', async () => {
    writeRegistry(home, '{nope');
    expect((await request(app.getHttpServer()).get('/api/meta')).body.registryCount).toBe(0);
  });
});
