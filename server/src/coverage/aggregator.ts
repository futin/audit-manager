import type { CoverageFile, CoverageFiles, CoverageFilters, CoverageNext, CoverageSummary } from '../../../shared/coverage';
import { fileDetail, type FilePageQuery } from './file';
import { filesPage, type FilesPageQuery } from './files';
import { summarize } from './metrics';
import { type LaterRun, nextPage, type NextPageQuery } from './next';
import type { SelectedFacts } from './signals';

/** The boundary to the aggregation: plain cloneable data in and out, no SQL, so it can run off the event loop. */
export interface Aggregator {
  summarize(facts: SelectedFacts, filters: CoverageFilters): Promise<CoverageSummary>;
  files(facts: SelectedFacts, filters: CoverageFilters, query: FilesPageQuery): Promise<CoverageFiles>;
  /** Null when the version key resolves to nothing. */
  file(facts: SelectedFacts, filters: CoverageFilters, query: FilePageQuery): Promise<CoverageFile | null>;
  next(facts: SelectedFacts, later: LaterRun | null, query: NextPageQuery): Promise<CoverageNext>;
}

export const AGGREGATOR = Symbol('AGGREGATOR');

export const inProcess: Aggregator = {
  summarize: async (facts, filters) => summarize(facts, filters),
  files: async (facts, filters, query) => filesPage(facts, filters, query),
  file: async (facts, filters, query) => fileDetail(facts, filters, query),
  next: async (facts, later, query) => nextPage(facts, later, query)
};
