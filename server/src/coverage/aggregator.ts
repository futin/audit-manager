import type { CoverageFilters, CoverageSummary } from '../../../shared/coverage';
import { summarize } from './metrics';
import type { SelectedFacts } from './signals';

/** The boundary to the aggregation: plain cloneable data in and out, no SQL, so it can run off the event loop. */
export interface Aggregator {
  summarize(facts: SelectedFacts, filters: CoverageFilters): Promise<CoverageSummary>;
}

export const AGGREGATOR = Symbol('AGGREGATOR');

export const inProcess: Aggregator = {
  summarize: async (facts, filters) => summarize(facts, filters)
};
