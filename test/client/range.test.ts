import { RANGE_PRESETS, rangeQuery } from '../../client/src/lib/range';
import { BOARD_SETTING_VALUES } from '../../shared/settings';

describe('rangeQuery', () => {
  it('maps the run-count presets to last=', () => {
    expect(rangeQuery({ preset: 'last5' }, '2026-11-30')).toBe('last=5');
    expect(rangeQuery({ preset: 'last10' }, '2026-11-30')).toBe('last=10');
    expect(rangeQuery({ preset: 'all' }, '2026-11-30')).toBe('last=all');
  });
  it('resolves last30d to the 30 days ending today', () => {
    expect(rangeQuery({ preset: 'last30d' }, '2026-11-30')).toBe('from=2026-11-01&to=2026-11-30');
  });
  it('passes a custom range through', () => {
    expect(rangeQuery({ from: '2026-11-12', to: '2026-11-29' }, '2026-11-30')).toBe('from=2026-11-12&to=2026-11-29');
  });
  it('lists the four presets in order', () => {
    expect(RANGE_PRESETS.map((p) => p.label)).toEqual(['Last 5 runs', 'Last 10 runs', 'Last 30 days', 'All runs']);
  });
  it('builds the presets from the shared trendsRange values, in order', () => {
    expect(RANGE_PRESETS.map((p) => p.id)).toEqual([...BOARD_SETTING_VALUES.trendsRange]);
  });
});
