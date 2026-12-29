import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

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

  it('reports projects root and every dimension in order', async () => {
    const res = await request(app.getHttpServer()).get('/api/meta').expect(200);
    expect(res.body).not.toHaveProperty('version');
    expect(res.body.projectsRoot).toBe('/some/projects');
    expect(res.body.dimensions).toEqual(['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security', 'dependencies']);
    expect(res.body.scriptDimensions).toEqual(['dependencies']);
  });

  it('names the dashboard as the browser reaches it, for session links', async () => {
    expect((await request(app.getHttpServer()).get('/api/meta')).body.agentsUrl).toBe('http://localhost:4173');
  });

  it('serves the grade bands best first, as grade.mjs BANDS mapped to { letter, min }', async () => {
    const { bands } = (await request(app.getHttpServer()).get('/api/meta').expect(200)).body;
    expect(bands).toEqual([
      { letter: 'A', min: 90 },
      { letter: 'B', min: 75 },
      { letter: 'C', min: 60 },
      { letter: 'D', min: 45 },
      { letter: 'E', min: 30 },
      { letter: 'F', min: 0 }
    ]);
  });

  it('counts deduped registry entries', async () => {
    writeRegistry(home, [e('/a'), e('/b'), e('/a')]);
    expect((await request(app.getHttpServer()).get('/api/meta')).body.registryCount).toBe(2);
  });

  it('gives no count, null, for an unreadable registry', async () => {
    writeRegistry(home, '{nope');
    expect((await request(app.getHttpServer()).get('/api/meta')).body.registryCount).toBeNull();
  });

  it('counts 0 when there is no registry.json', async () => {
    expect((await request(app.getHttpServer()).get('/api/meta')).body.registryCount).toBe(0);
  });
});
