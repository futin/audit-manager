import { formatDay, isStale, last30, staleDims, todayLocal } from '../../client/src/lib/dates';
import type { DimCell } from '../../shared/types';
import { daysBetween } from '../../shared/derive';

describe('dates', () => {
  it('reads the local day', () => {
    expect(todayLocal(new Date(2026, 10, 30, 0, 30))).toBe('2026-11-30');
    expect(todayLocal(new Date(2026, 9, 25, 23, 30))).toBe('2026-10-25');
  });

  it('is stale only beyond staleDays', () => {
    expect(isStale('2026-11-15', 14, '2026-11-30')).toBe(true);
    expect(isStale('2026-11-16', 14, '2026-11-30')).toBe(false);
  });

  it('names the measured dimensions older than staleDays and counts the measured ones', () => {
    const m = (runDay: string): DimCell => ({ status: 'measured', grade: 'B', score: 80, runDay, depth: 'audit', changedSince: 0 });
    const dims: Record<string, DimCell | null> = {
      architecture: m('2026-11-09'),
      'fe-be': m('2026-11-16'),
      db: { status: 'not-applicable', reason: 'no database' },
      runtime: null,
      tests: m('2026-11-15')
    };
    expect(staleDims(dims, 14, '2026-11-30')).toEqual({ stale: ['architecture', 'tests'], measured: 3 });
    expect(staleDims(dims, 30, '2026-11-30')).toEqual({ stale: [], measured: 3 });
    expect(staleDims({}, 14, '2026-11-30')).toEqual({ stale: [], measured: 0 });
  });

  it('spans 30 days inclusive', () => {
    expect(last30('2026-11-30')).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(last30('2026-03-01')).toEqual({ from: '2026-01-31', to: '2026-03-01' });
  });

  it('counts days across a DST change', () => {
    expect(daysBetween('2026-10-20', '2026-10-30')).toBe(10);
    expect(daysBetween('2026-03-25', '2026-04-01')).toBe(7);
  });

  it('formats a day', () => {
    expect(formatDay('2026-11-27', '2026-11-30')).toBe('27 Nov');
    expect(formatDay('2025-11-27', '2026-11-30')).toBe('27 Nov 2025');
  });
});
