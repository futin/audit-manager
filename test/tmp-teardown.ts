import fs from 'node:fs';

// Jest's globalTeardown: deletes tmp-setup.ts's folder and puts TMPDIR back, because `--watch` runs setup again in this same process.
export default function teardown(): void {
  const held = globalThis.__TEST_TMP__;
  if (!held) return;
  globalThis.__TEST_TMP__ = undefined;
  if (held.before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = held.before;
  try {
    fs.rmSync(held.dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // A leftover folder must not turn a green run red.
    console.warn(`tmp-teardown: could not remove ${held.dir}: ${(error as Error).message}`);
  }
}
