import { availableParallelism } from 'node:os';
import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  // Node by default: most suites here are server-side. The component suites opt into jsdom with a `@jest-environment jsdom` docblock, which keeps one
  // preset and one transform config for the whole repo rather than duplicating them across `projects`.
  testEnvironment: 'node',
  rootDir: '.',
  testMatch: ['<rootDir>/test/**/*.test.ts', '<rootDir>/test/**/*.test.tsx'],
  // `cjs` and `mjs` are listed so the skill bridge's files resolve; neither matches `transform`, so ts-jest leaves them alone and the `import()` inside
  // server/src/skill/import-esm.cjs reaches Node's real ESM loader (needs --experimental-vm-modules, set in `test:app`).
  moduleFileExtensions: ['ts', 'tsx', 'js', 'cjs', 'mjs', 'json'],
  // Components import their own .css; jest has no use for it.
  moduleNameMapper: { '\\.css$': '<rootDir>/test/style-stub.cjs' },
  // Nest's DI reads decorator metadata at class-definition time.
  setupFiles: ['reflect-metadata'],
  // One temp folder per run, deleted at the end with whatever the suites left in it.
  globalSetup: '<rootDir>/test/tmp-setup.ts',
  globalTeardown: '<rootDir>/test/tmp-teardown.ts',
  // Raises Testing Library's 1 s wait limit. After the env, because importing Testing Library registers its afterEach cleanup.
  setupFilesAfterEnv: ['<rootDir>/test/async-wait.ts'],
  testTimeout: 30_000,
  // Jest's default is one worker per core minus one, and each worker holds ts-jest plus, in many suites, jsdom or PGlite: on a 16-core WSL machine with
  // 15.6 GB that used up all RAM and swap and froze it. Four at most; a machine with fewer cores keeps Jest's own default.
  maxWorkers: Math.min(4, Math.max(1, availableParallelism() - 1)),
  // A worker's memory grows from suite to suite, so one that is over this when it finishes a suite is restarted.
  workerIdleMemoryLimit: '1GB'
};

export default config;
