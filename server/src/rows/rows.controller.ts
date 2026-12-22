import { Controller, Get, Header, Param, Query } from '@nestjs/common';

import type { CoverageFile, CoverageFiles, CoverageNext, CoverageSummary } from '../../../shared/coverage';
import type { RowsResponse, RunDetail, RunListItem, StateView, TrendsResponse } from '../../../shared/types';
import { CoverageService } from '../coverage/coverage.service';
import {
  coverageQuery, type Query as CoverageParams, FILE_KEYS, FILES_KEYS, fileQuery, filesQuery, NEXT_KEYS, nextQuery, strings, SUMMARY_KEYS
} from '../coverage/filters';
import { RowsService } from './rows.service';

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

  @Get(':id/coverage/:runId')
  summary(@Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams): Promise<CoverageSummary> {
    const { range, filters } = coverageQuery(strings(query, SUMMARY_KEYS), this.rows.dimensions());
    return this.coverage.summary(this.rows.coverageContext(id, runId), range, filters);
  }

  @Get(':id/coverage/:runId/files')
  files(@Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams): Promise<CoverageFiles> {
    const params = strings(query, FILES_KEYS);
    const { range, filters } = coverageQuery(params, this.rows.dimensions());
    const page = filesQuery(params);
    return this.coverage.files(this.rows.coverageContext(id, runId), range, filters, page);
  }

  @Get(':id/coverage/:runId/file')
  file(@Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams): Promise<CoverageFile> {
    const params = strings(query, FILE_KEYS);
    const { range, filters } = coverageQuery(params, this.rows.dimensions());
    const page = fileQuery(params);
    return this.coverage.file(this.rows.coverageContext(id, runId), range, filters, page);
  }

  @Get(':id/coverage/:runId/next')
  next(@Param('id') id: string, @Param('runId') runId: string, @Query() query: CoverageParams): Promise<CoverageNext> {
    const page = nextQuery(strings(query, NEXT_KEYS), this.rows.dimensions());
    return this.coverage.next(this.rows.coverageContext(id, runId), page);
  }

  @Get(':id/trends')
  trends(@Param('id') id: string, @Query() query: { last?: unknown; from?: unknown; to?: unknown }): TrendsResponse {
    return this.rows.trends(id, query);
  }
}
