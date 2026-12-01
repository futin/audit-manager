import fs from 'node:fs';
import path from 'node:path';
import type { UserConfig } from 'vite';

// Same loading pattern as vite-proxy.test.ts: `defineConfig` as an identity, the React plugin stubbed.
jest.mock('vite', () => ({ defineConfig: (config: unknown) => config }));
jest.mock('@vitejs/plugin-react', () => ({ __esModule: true, default: () => ({ name: 'react-stub' }) }));

const REPO = path.resolve(__dirname, '..');

function loadConfig(): UserConfig {
  let config: UserConfig = {};
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    config = require('../vite.config').default as UserConfig;
  });
  return config;
}

/** Vite resolves a relative `server.fs.allow` entry against `root`, which is itself relative to the config file's directory. */
function allowed(config: UserConfig): string[] {
  const root = path.resolve(REPO, config.root ?? '.');
  return (config.server?.fs?.allow ?? []).map((entry) => path.resolve(root, entry));
}

describe('vite dev server file serving (#17)', () => {
  it('allows exactly client/, shared/ and node_modules/ of this repo', () => {
    expect(new Set(allowed(loadConfig()))).toEqual(
      // node_modules by its real path: Vite compares real paths, and a worktree's node_modules is a symlink
      new Set([path.join(REPO, 'client'), path.join(REPO, 'shared'), fs.realpathSync(path.join(REPO, 'node_modules'))])
    );
  });

  it('allows neither the repo root nor any ancestor of it', () => {
    for (const entry of allowed(loadConfig())) {
      expect(entry === REPO || REPO.startsWith(`${entry}${path.sep}`)).toBe(false);
    }
  });

  it('keeps fs.strict on', () => {
    expect(loadConfig().server?.fs?.strict).not.toBe(false);
  });
});
