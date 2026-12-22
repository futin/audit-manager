import type {
  CoverageCurrent, CoverageFile, CoverageFiles, CoverageFilters, CoverageNext, CoverageSummary, CurrentFilesQuery
} from '../../../shared/coverage';
import { currentFileDetail, currentFilesPage, summarizeCurrent, type WindowFacts } from './current';
import { fileDetail, type FilePageQuery } from './file';
import { filesPage, type FilesPageQuery } from './files';
import { summarize } from './metrics';
import { type LaterRun, nextPage, type NextPageQuery } from './next';
import type { SelectedFacts } from './signals';
import { readSource, type SourceRequest, type SourceResult } from './source';

/**
 * The boundary to the work that must stay off the event loop: plain cloneable data in and out, no SQL. An aborted `signal` means the request is gone;
 * the in-process implementation cannot be interrupted and ignores it.
 */
export interface Aggregator {
  summarize(facts: SelectedFacts, filters: CoverageFilters, signal?: AbortSignal): Promise<CoverageSummary>;
  files(facts: SelectedFacts, filters: CoverageFilters, query: FilesPageQuery, signal?: AbortSignal): Promise<CoverageFiles>;
  /** Null when the version key resolves to nothing. */
  file(facts: SelectedFacts, filters: CoverageFilters, query: FilePageQuery, signal?: AbortSignal): Promise<CoverageFile | null>;
  next(facts: SelectedFacts, later: LaterRun | null, query: NextPageQuery, signal?: AbortSignal): Promise<CoverageNext>;
  source(request: SourceRequest, signal?: AbortSignal): Promise<SourceResult>;
  current(facts: WindowFacts, signal?: AbortSignal): Promise<CoverageCurrent>;
  currentFiles(facts: WindowFacts, query: CurrentFilesQuery, signal?: AbortSignal): Promise<CoverageFiles>;
  /** Null when no audit of the window holds the version key. */
  currentFile(facts: WindowFacts, query: FilePageQuery, signal?: AbortSignal): Promise<CoverageFile | null>;
}

export const AGGREGATOR = Symbol('AGGREGATOR');

export const inProcess: Aggregator = {
  summarize: async (facts, filters) => summarize(facts, filters),
  files: async (facts, filters, query) => filesPage(facts, filters, query),
  file: async (facts, filters, query) => fileDetail(facts, filters, query),
  next: async (facts, later, query) => nextPage(facts, later, query),
  source: ({ repoRoot, commit, relPath, expected }) => readSource(repoRoot, commit, relPath, expected),
  current: async (facts) => summarizeCurrent(facts),
  currentFiles: async (facts, query) => currentFilesPage(facts, query),
  currentFile: async (facts, query) => currentFileDetail(facts, query)
};
