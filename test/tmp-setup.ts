import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

declare global {
  var __TEST_TMP__: { dir: string; before: string | undefined } | undefined;
}

// Jest's globalSetup: points TMPDIR at one new folder before the workers start, so they inherit it and every temp folder a suite makes lands inside.
// tmp-teardown.ts deletes it. Jest's own caches are placed before this runs and stay where they were. The node suites' counterpart is
// skills/audit/test/tmp-cleanup.mjs.
export default function setup(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-jest-'));
  globalThis.__TEST_TMP__ = { dir, before: process.env.TMPDIR };
  process.env.TMPDIR = dir;
}
