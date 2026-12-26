import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { amHome, projectsRoot } from '../../server/src/paths';
import { REPO_ROOT } from '../../server/src/skill/skill';

describe('amHome', () => {
  it('is AM_HOME when set', () => {
    expect(amHome({ AM_HOME: '/some/home' })).toBe('/some/home');
  });

  it('falls back to ~/.audit-manager when unset or empty', () => {
    expect(amHome({})).toBe(join(homedir(), '.audit-manager'));
    expect(amHome({ AM_HOME: '' })).toBe(join(homedir(), '.audit-manager'));
  });

  it('gives the skill\'s own answer (skills/audit/am-home.mjs) for unset, empty and a path', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ amHome: typeof amHome }>;
    const skill = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/am-home.mjs')).href);
    for (const env of [{}, { AM_HOME: '' }, { AM_HOME: '/x' }]) expect(amHome(env)).toBe(skill.amHome(env));
    expect(skill.amHome({ AM_HOME: '/x' })).toBe('/x');
  });

  it('reads process.env by default', () => {
    const saved = process.env.AM_HOME;
    try {
      process.env.AM_HOME = '/from/env';
      expect(amHome()).toBe('/from/env');
      delete process.env.AM_HOME;
      expect(amHome()).toBe(join(homedir(), '.audit-manager'));
    } finally {
      if (saved === undefined) delete process.env.AM_HOME;
      else process.env.AM_HOME = saved;
    }
  });
});

describe('projectsRoot', () => {
  it('is AM_PROJECTS_ROOT when set', () => {
    expect(projectsRoot({ AM_PROJECTS_ROOT: '/some/projects' })).toBe('/some/projects');
  });

  it('falls back to ~/Documents/custom-projects when unset or empty', () => {
    expect(projectsRoot({})).toBe(join(homedir(), 'Documents', 'custom-projects'));
    expect(projectsRoot({ AM_PROJECTS_ROOT: '' })).toBe(join(homedir(), 'Documents', 'custom-projects'));
  });

  it('reads process.env by default', () => {
    const saved = process.env.AM_PROJECTS_ROOT;
    try {
      process.env.AM_PROJECTS_ROOT = '/from/env';
      expect(projectsRoot()).toBe('/from/env');
      delete process.env.AM_PROJECTS_ROOT;
      expect(projectsRoot()).toBe(join(homedir(), 'Documents', 'custom-projects'));
    } finally {
      if (saved === undefined) delete process.env.AM_PROJECTS_ROOT;
      else process.env.AM_PROJECTS_ROOT = saved;
    }
  });
});
