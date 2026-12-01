import { BOARD_SETTING_VALUES } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import type { RangeValue } from './route';
import { last30 } from './dates';

export type RangePresetId = BoardSettings['trendsRange'];

/** A `Record` so a new range value fails to compile until it has a label. */
const RANGE_LABELS: Record<RangePresetId, string> = { last5: 'Last 5 runs', last10: 'Last 10 runs', last30d: 'Last 30 days', all: 'All runs' };

export const RANGE_PRESETS: { id: RangePresetId; label: string }[] = BOARD_SETTING_VALUES.trendsRange.map((id) => ({ id, label: RANGE_LABELS[id] }));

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
