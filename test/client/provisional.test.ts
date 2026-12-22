import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isProvisional, shownPct } from '../../shared/provisional';

const REPO_ROOT = join(__dirname, '..', '..');

describe('isProvisional', () => {
  it.each([
    [null, 80, true],
    [0.35, 80, true],
    [0.799, 80, true],
    [0, 60, true],
    [0.29, 29, false],
    [0.57, 57, false],
    [0.58, 58, false],
    [0, 80, true],
    [0.79, 80, true],
    [0.7994, 80, true],
    [0.7996, 80, false],
    [0.8, 80, false],
    [1, 80, false],
    [0.6, 60, false],
    [0.59, 60, true],
    [1, 100, false],
    [0.999, 100, true]
  ])('share %p at firm %p -> provisional %p', (share, firm, want) => {
    expect(isProvisional(share, firm)).toBe(want);
  });
});

describe('shownPct', () => {
  it.each([
    [0, 0],
    [0.35, 35],
    [0.799, 79],
    [0.29, 29],
    [0.57, 57],
    [0.5, 50],
    [0.79, 79],
    [0.7994, 79],
    [0.7996, 80],
    [0.8, 80],
    [1, 100]
  ])('share %p shows %p', (share, want) => {
    expect(shownPct(share)).toBe(want);
  });
});

/**
 * The /improve loop decides with skills/improve/read-share.mjs and the board labels with shared/provisional.ts; neither side may import the other, so this is
 * what fails when one moves alone. The path is spelled with a quoted 'skills' segment because bin/ci-scope.js picks a skills-only PR's Jest suites by it.
 */
describe('the loop and the board share one rule', () => {
  type Rule = { isProvisional: typeof isProvisional; shownPct: typeof shownPct };
  let loop: Rule;

  beforeAll(async () => {
    const importEsm = require(join(REPO_ROOT, 'server', 'src', 'skill', 'import-esm.cjs')) as (url: string) => Promise<Rule>;
    loop = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills', 'improve', 'read-share.mjs')).href);
  });

  it('agrees on every share from 0 to 1 in steps of 0.0001, and on null, at every whole firm percent', () => {
    const shares: (number | null)[] = [null, ...Array.from({ length: 10_001 }, (_, i) => i / 10_000)];
    const mismatches: string[] = [];
    for (const share of shares) {
      if (share !== null && loop.shownPct(share) !== shownPct(share)) mismatches.push(`shownPct(${share})`);
      for (let firm = 0; firm <= 100; firm++) {
        if (loop.isProvisional(share, firm) !== isProvisional(share, firm)) mismatches.push(`isProvisional(${share}, ${firm})`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
