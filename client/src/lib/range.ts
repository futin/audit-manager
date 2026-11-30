import type { RangeValue } from './route';
import { last30 } from './dates';

export type RangePresetId = 'last5' | 'last10' | 'last30d' | 'all';

export const RANGE_PRESETS: { id: RangePresetId; label: string }[] = [
  { id: 'last5', label: 'Last 5 runs' },
  { id: 'last10', label: 'Last 10 runs' },
  { id: 'last30d', label: 'Last 30 days' },
  { id: 'all', label: 'All runs' }
];

/** The query string of `GET /api/rows/:id/trends` for a range; "last 30 days" is resolved against the browser's today (spec §5, one clock). */
export function rangeQuery(range: RangeValue, today: string): string {
  if ('from' in range) return `from=${range.from}&to=${range.to}`;
  switch (range.preset) {
    case 'last5':
      return 'last=5';
    case 'last10':
      return 'last=10';
    case 'all':
      return 'last=all';
    case 'last30d': {
      const { from, to } = last30(today);
      return `from=${from}&to=${to}`;
    }
  }
}
