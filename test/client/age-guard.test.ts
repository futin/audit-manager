import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// How many days ago something was is `ageOf` (`lib/dates.ts`), which never goes below 0 and is told the day to count to. A view that counts by itself picks its
// own end day, and for a range that ends in the past it would pick today.

const SRC = join(__dirname, '../../client/src');
const HOME = join('lib', 'dates.ts');
const COUNTS = /\bdaysBetween\s*\(/;

const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));

describe('the client counts days in one place', () => {
  it('knows the call when it sees one', () => {
    for (const line of ['Math.max(0, daysBetween(a.firstSeen, today))', 'daysBetween (a, b)']) expect(line).toMatch(COUNTS);
    for (const line of ["import { daysBetween } from '../../../shared/derive';", 'ageOf(a.firstSeen, today)']) expect(line).not.toMatch(COUNTS);
    expect(readFileSync(join(SRC, HOME), 'utf8')).toMatch(COUNTS);
  });

  it('finds no other in client/src', () => {
    expect(files.length).toBeGreaterThan(50);
    const hits = files.filter((f) => f !== HOME).flatMap((f) =>
      readFileSync(join(SRC, f), 'utf8').split('\n').flatMap((line, i) => (COUNTS.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : []))
    );
    expect(hits).toEqual([]);
  });
});
