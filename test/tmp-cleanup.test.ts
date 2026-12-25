import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../jest.config';
import setup from './tmp-setup';
import teardown from './tmp-teardown';

describe('the temp folder of a Jest run', () => {
  const before = process.env.TMPDIR;
  afterEach(() => {
    teardown();
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });

  it('is where this suite already runs', () => {
    expect(config.globalSetup).toBe('<rootDir>/test/tmp-setup.ts');
    expect(config.globalTeardown).toBe('<rootDir>/test/tmp-teardown.ts');
    expect(path.basename(os.tmpdir())).toMatch(/^am-jest-/);
  });

  it('holds what a suite leaves, and teardown deletes it and puts TMPDIR back', () => {
    // Read off process.env: a suite gets a copy of it, and os.tmpdir() keeps reading the worker's own.
    setup();
    const dir = process.env.TMPDIR!;
    expect(path.dirname(dir)).toBe(os.tmpdir());
    expect(dir).not.toBe(before);
    fs.writeFileSync(path.join(fs.mkdtempSync(path.join(dir, 'leak-')), 'f'), 'x');
    teardown();
    expect(fs.existsSync(dir)).toBe(false);
    expect(process.env.TMPDIR).toBe(before);
  });

  it('leaves TMPDIR unset when it was unset', () => {
    delete process.env.TMPDIR;
    setup();
    expect(process.env.TMPDIR).toBeDefined();
    teardown();
    expect('TMPDIR' in process.env).toBe(false);
  });
});
