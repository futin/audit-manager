import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { isDay, modeOf, openCounts } from '../../../shared/derive';
import { ERROR_CODES } from '../../../shared/errors';
import type { OverallView, RegistryEntry, RunRecord, RowsResponse, RowSummary, RunDetail, RunListItem, StateView, TrendsResponse } from '../../../shared/types';
import { RegistryService } from '../registry/registry.service';
import { readRow, readRows, type RowData } from '../records/reader';
import { SKILL, type Skill } from '../skill/skill';
import { stateAfterRun, stateSummary, stateView } from './repo-state';
import { buildTrends, type TrendRange } from './trends';

/**
 * Every lookup compares a URL param by equality with data read from the registry or from `audits/`; no param is ever joined into a path.
 */
@Injectable()
export class RowsService {
  constructor(
    @Inject(SKILL) private readonly skill: Skill,
    private readonly registry: RegistryService
  ) {}

  list(): RowsResponse {
    const read = this.registry.read();
    const registry = read.readable ? { readable: true } : { readable: false, cause: read.cause };
    // An unreadable registry gives no entries; a pruning read of none would empty the memo for nothing, so only a readable one does the full read.
    const rows = read.readable ? readRows(read.entries, this.skill) : [];
    return { registry, rows: rows.map((r) => this.summary(r)) };
  }

  private summary({ entry, state, runs, unreadable, mdOnly }: RowData): RowSummary {
    const newest = runs[runs.length - 1];
    const prior = runs[runs.length - 2];
    const latest = newest
      ? {
          runId: newest.run.runId,
          runDay: newest.runDay,
          mode: modeOf(newest.run, this.skill.DIMENSIONS),
          overall: overallView(newest),
          grades: Object.fromEntries(
            this.skill.DIMENSIONS.map((d) => [d, newest.run.dims.run.includes(d) ? (newest.run.dimensions[d]?.grade ?? null) : null])
          ),
          open: openCounts(newest.run.findings)
        }
      : null;
    return {
      id: entry.id,
      name: entry.name,
      path: entry.path,
      scope: entry.scope,
      state,
      latest,
      hasPrior: prior !== undefined,
      repoState: stateSummary(runs, this.skill),
      runCount: runs.length,
      mdOnly,
      unreadable
    };
  }

  private row(id: string): RowData {
    const entry: RegistryEntry | undefined = this.registry.read().entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundException({ message: 'No such repo.', code: ERROR_CODES.noSuchRepo });
    return readRow(entry, this.skill);
  }

  private find(id: string, runId: string): { row: RowData; index: number } {
    const row = this.row(id);
    const index = row.runs.findIndex((r) => r.run.runId === runId);
    if (index < 0) throw new NotFoundException({ message: 'No such run.', code: ERROR_CODES.noSuchRun });
    return { row, index };
  }

  /** `GET rows/:id/state`: a row with no valid record (or no folder) answers with its row state and no state. */
  state(id: string): StateView {
    const row = this.row(id);
    return { rowState: row.state, state: row.state === 'ok' ? stateView(row.runs, this.skill) : null };
  }

  runs(id: string): RunListItem[] {
    return this.row(id).runs.map((rec) => ({
      runId: rec.run.runId,
      runDay: rec.runDay,
      tier: rec.run.tier ?? null,
      overall: overallView(rec),
      open: openCounts(rec.run.findings)
    }));
  }

  detail(id: string, runId: string): RunDetail {
    const { row, index } = this.find(id, runId);
    const { run, runDay, file } = row.runs[index];
    const before = row.runs[index - 1];
    return {
      run,
      runDay,
      file,
      prior: before ? { runId: before.run.runId, runDay: before.runDay } : null,
      open: openCounts(run.findings),
      mode: modeOf(run, this.skill.DIMENSIONS),
      regraded: row.runs[index].regraded ?? null,
      hasReport: this.reportPath(row, index) !== null,
      stateAfter: stateAfterRun(row.runs, runId, this.skill)
    };
  }

  /**
   * The absolute path of the `.md` beside the record's own file when it is a regular file, else null; `run.reportPath` is never consulted. `detail()` and
   * `report()` both ask here, so the board's link and the route it opens never disagree.
   */
  private reportPath(row: RowData, index: number): string | null {
    const p = join(row.entry.path, 'audits', row.runs[index].file.replace(/\.json$/, '.md'));
    try {
      // lstat, not stat: a symlinked .md could point outside audits/, and the reader skips symlinked records the same way.
      return lstatSync(p).isFile() ? p : null;
    } catch {
      return null;
    }
  }

  report(id: string, runId: string): string {
    const { row, index } = this.find(id, runId);
    const p = this.reportPath(row, index);
    try {
      if (p === null) throw new Error('no regular .md');
      return readFileSync(p, 'utf8');
    } catch {
      throw new NotFoundException({ message: "This run's markdown report is missing.", code: ERROR_CODES.reportMissing });
    }
  }

  trends(id: string, query: { last?: unknown; from?: unknown; to?: unknown }): TrendsResponse {
    const row = this.row(id);
    const range = parseRange(query);
    return buildTrends(row.runs, range, this.skill.DIMENSIONS, row.mdOnly, row.unreadable.length);
  }
}

function overallView({ run, regraded }: RunRecord): OverallView {
  return { grade: run.overall?.grade ?? null, score: run.overall?.score ?? null, heldBy: run.overall?.heldBy ?? null, regraded: regraded ?? null };
}

function parseRange({ last, from, to }: { last?: unknown; from?: unknown; to?: unknown }): TrendRange {
  const bad = () => new BadRequestException({ message: 'Bad range.' });
  if (last !== undefined) {
    if (from !== undefined || to !== undefined || typeof last !== 'string') throw bad();
    if (last === 'all') return { last: 'all' };
    if (/^[1-9]\d{0,8}$/.test(last)) return { last: Number(last) };
    throw bad();
  }
  if (typeof from !== 'string' || typeof to !== 'string' || !isDay(from) || !isDay(to) || from > to) throw bad();
  return { from, to };
}
