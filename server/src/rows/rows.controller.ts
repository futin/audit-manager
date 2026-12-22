import { Controller, Get, Header, Param, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';

import type { CoverageCurrent, CoverageFile, CoverageFiles, CoverageNext, CoverageSource, CoverageSummary } from '../../../shared/coverage';
import type { RowsResponse, RunDetail, RunListItem, StateView, TrendsResponse } from '../../../shared/types';
import { CoverageService } from '../coverage/coverage.service';
import {
  coverageQuery, type Query as CoverageParams, CURRENT_FILE_KEYS, CURRENT_FILES_KEYS, CURRENT_SOURCE_KEYS, currentFilesQuery, FILE_KEYS,
  FILES_KEYS, fileQuery, filesQuery, NEXT_KEYS, nextQuery, SOURCE_KEYS, strings, SUMMARY_KEYS,
  versionKeyQuery
} from '../coverage/filters';
import { RowsService } from './rows.service';

/** Aborted when the client closes the connection before its answer: a coverage request left behind gives up its place in the queues. */
function abandoned(res: Response): AbortSignal {
  const abort = new AbortController();
  const gone = () => {
    if (!res.writableFinished) abort.abort();
  };
  if (res.closed) gone();
  else res.once('close', gone);
  return abort.signal;
}

/** Set before anything can refuse: no answer of a source route may be kept or sniffed. */
function sourceHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

/** The bytes as plain text, or the typed state as it is. */
function sourceAnswer(answer: { bytes: Uint8Array } | CoverageSource): StreamableFile | CoverageSource {
  if (!('bytes' in answer)) return answer;
  // A worker's bytes arrive as a plain Uint8Array.
  const { buffer, byteOffset, byteLength } = answer.bytes;
  return new StreamableFile(Buffer.from(buffer, byteOffset, byteLength), { type: 'text/plain; charset=utf-8', length: byteLength });
}

@Controller('rows')
export class RowsController {
  constructor(
    private readonly rows: RowsService,
    private readonly coverage: CoverageService
  ) {}

  @Get()
  list(): RowsResponse {
    return this.rows.list();
  }

  @Get(':id/state')
  state(@Param('id') id: string): StateView {
    return this.rows.state(id);
  }

  @Get(':id/runs')
  runs(@Param('id') id: string): RunListItem[] {
    return this.rows.runs(id);
  }

  @Get(':id/runs/:runId')
  detail(@Param('id') id: string, @Param('runId') runId: string): RunDetail {
    return this.rows.detail(id, runId);
  }

  @Get(':id/runs/:runId/report')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  report(@Param('id') id: string, @Param('runId') runId: string): string {
    return this.rows.report(id, runId);
  }

  /** Declared before `:runId`, so that `current` is never read as a run id. */
  @Get(':id/coverage/current')
  current(@Param('id') id: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response): Promise<CoverageCurrent> {
    strings(query, []);
    return this.coverage.current(this.rows.windowContext(id), abandoned(res));
  }

  @Get(':id/coverage/current/files')
  currentFiles(@Param('id') id: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response): Promise<CoverageFiles> {
    const page = currentFilesQuery(strings(query, CURRENT_FILES_KEYS), this.rows.dimensions());
    return this.coverage.currentFiles(this.rows.windowContext(id), page, abandoned(res));
  }

  @Get(':id/coverage/current/file')
  currentFile(@Param('id') id: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response): Promise<CoverageFile> {
    const page = fileQuery(strings(query, CURRENT_FILE_KEYS));
    return this.coverage.currentFile(this.rows.windowContext(id), page, abandoned(res));
  }

  @Get(':id/coverage/current/file/source')
  async currentSource(
    @Param('id') id: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<StreamableFile | CoverageSource> {
    sourceHeaders(res);
    const key = versionKeyQuery(strings(query, CURRENT_SOURCE_KEYS));
    return sourceAnswer(await this.coverage.currentSource(this.rows.windowContext(id), key, abandoned(res)));
  }

  @Get(':id/coverage/:runId')
  summary(
    @Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<CoverageSummary> {
    const { range, filters } = coverageQuery(strings(query, SUMMARY_KEYS), this.rows.dimensions());
    return this.coverage.summary(this.rows.coverageContext(id, runId), range, filters, abandoned(res));
  }

  @Get(':id/coverage/:runId/files')
  files(
    @Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<CoverageFiles> {
    const params = strings(query, FILES_KEYS);
    const { range, filters } = coverageQuery(params, this.rows.dimensions());
    const page = filesQuery(params);
    return this.coverage.files(this.rows.coverageContext(id, runId), range, filters, page, abandoned(res));
  }

  @Get(':id/coverage/:runId/file')
  file(
    @Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<CoverageFile> {
    const params = strings(query, FILE_KEYS);
    const { range, filters } = coverageQuery(params, this.rows.dimensions());
    const page = fileQuery(params);
    return this.coverage.file(this.rows.coverageContext(id, runId), range, filters, page, abandoned(res));
  }

  /** Source bytes as plain text, or a typed state as JSON. No answer of this route, a refusal included, may be kept or sniffed. */
  @Get(':id/coverage/:runId/file/source')
  async source(
    @Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<StreamableFile | CoverageSource> {
    sourceHeaders(res);
    const params = strings(query, SOURCE_KEYS);
    const { range } = coverageQuery(params, this.rows.dimensions());
    const key = versionKeyQuery(params);
    return sourceAnswer(await this.coverage.source(this.rows.coverageContext(id, runId), range, key, abandoned(res)));
  }

  @Get(':id/coverage/:runId/next')
  next(
    @Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams, @Res({ passthrough: true }) res: Response
  ): Promise<CoverageNext> {
    const page = nextQuery(strings(query, NEXT_KEYS), this.rows.dimensions());
    return this.coverage.next(this.rows.coverageContext(id, runId), page, abandoned(res));
  }

  @Get(':id/trends')
  trends(@Param('id') id: string, @Query() query: { last?: unknown; from?: unknown; to?: unknown }): TrendsResponse {
    return this.rows.trends(id, query);
  }
}
