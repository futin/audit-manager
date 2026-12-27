import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, Inject, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';

import { isDay, modeOf, openCounts } from '../../../shared/derive';
import { ERROR_CODES } from '../../../shared/errors';
import { type PlanDim, PLANS, type PlansView } from '../../../shared/plans';
import type { OverallView, RegistryEntry, RunRecord, RowsResponse, RowSummary, RunDetail, RunListItem, StateView, TrendsResponse } from '../../../shared/types';
import type { CoverageContext, ReportRef, WindowContext } from '../coverage/reader';
import { errorCode, isAbsent } from '../fs-absent';
import { amHome } from '../paths';
import { RegistryService } from '../registry/registry.service';
import { readRow, readRows, type RowData } from '../records/reader';
import { readable, recordsUnreadable } from '../records/unreadable';
import { SKILL, type Skill } from '../skill/skill';
import { RepoStateReader, stateAfterRun, stateSummary, stateView } from './repo-state';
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
    // The newest record by the skill's duplicate-id rule, the one `repoState` uses, so every count on a row comes from the same file.
    const newest = this.skill.state.distinctRecords(runs).at(-1);
    const latest = newest ? { runId: newest.run.runId, open: openCounts(newest.run.findings) } : null;
    return {
      id: entry.id,
      name: entry.name,
      path: entry.path,
      scope: entry.scope,
      state,
      latest,
      repoState: stateSummary(runs, this.skill),
      runCount: runs.length,
      mdOnly,
      unreadable
    };
  }

  /** The row in whatever state it is in. Only `state()`, which passes that state on, reads it: everything else asks `row()`. */
  private anyRow(id: string): RowData {
    const entry: RegistryEntry | undefined = this.registry.read().entries.find((e) => e.id === id);
    if (!entry) throw new NotFoundException({ message: 'No such repo.', code: ERROR_CODES.noSuchRepo });
    return readRow(entry, this.skill);
  }

  /** The row to answer from: a 500 that names the cause when its records could not be read, so no route takes that for a repo without runs. */
  private row(id: string): RowData {
    return readable(this.anyRow(id));
  }

  /**
   * One record per run id by the skill's duplicate-id rule (the newer file wins), ordered by run id: the list the row summary, state and trends read, so
   * the run list, a run's detail, its prior and its report all come from the same file they do.
   */
  private records(row: RowData): RunRecord[] {
    return this.skill.state.distinctRecords(row.runs);
  }

  /** One run of the row. When it is not among the records read and one could not be, it may be that one, so that is a 500 too, never a 404. */
  private find(id: string, runId: string): { row: RowData; records: RunRecord[]; index: number } {
    const row = this.row(id);
    const records = this.records(row);
    const index = records.findIndex((r) => r.run.runId === runId);
    if (index < 0 && row.failedRead) throw recordsUnreadable(row.failedRead);
    if (index < 0) throw new NotFoundException({ message: 'No such run.', code: ERROR_CODES.noSuchRun });
    return { row, records, index };
  }

  dimensions(): readonly string[] {
    return this.skill.DIMENSIONS;
  }

  /** What the coverage reads join evidence to: the registered path and scope, and the scope's distinct reports as `find` sees them. */
  coverageContext(id: string, runId: string): CoverageContext {
    const { row, records, index } = this.find(id, runId);
    const { path, scope } = row.entry;
    const reports = this.reportsOf(records.filter((r, i) => i === index || inScope(r, scope)), scope);
    return { home: amHome(), repo: path, scope, runId, reports };
  }

  /** The same for current coverage, which selects no run. */
  windowContext(id: string): WindowContext {
    const row = this.row(id);
    const { path, scope } = row.entry;
    const reports = this.reportsOf(this.records(row).filter((r) => inCoverage(r, scope)), scope);
    return { home: amHome(), repo: path, scope, reports };
  }

  private reportsOf(records: RunRecord[], scope: string): ReportRef[] {
    return records.map((record) => {
      const { file, run } = record;
      const deep = inCoverage(record, scope);
      return { runId: run.runId, file, evidenceId: deep ? (run.evidenceId ?? null) : null, commit: run.commit ?? null, deep };
    });
  }

  /** `GET rows/:id/state`: every row but an `ok` one answers with its row state and no state. */
  state(id: string): StateView {
    const row = this.anyRow(id);
    return { rowState: row.state, state: row.state === 'ok' ? stateView(row.runs, this.skill, plansOf(row.entry)) : null };
  }

  runs(id: string): RunListItem[] {
    // One reader for the row: its records are the deduped list, and each record's state after it is memoised, so `measured` costs no second fold.
    const row = this.row(id);
    const reader = new RepoStateReader(row.runs, this.skill);
    return reader.records.map((rec) => {
      const after = reader.stateAfter(rec.run.runId);
      return {
        runId: rec.run.runId,
        runDay: rec.runDay,
        tier: rec.run.tier ?? null,
        overall: overallView(rec),
        open: openCounts(rec.run.findings),
        measured: { dims: reader.measuredDims(rec.run), all: after ? this.skill.state.measuredAll(after, rec.run) : false },
        imported: rec.run.imported !== undefined,
        inCoverage: inCoverage(rec, row.entry.scope)
      };
    });
  }

  detail(id: string, runId: string): RunDetail {
    const { row, records, index } = this.find(id, runId);
    const record = records[index];
    const { run, runDay, file } = record;
    const before = records[index - 1];
    return {
      run,
      runDay,
      file,
      prior: before ? { runId: before.run.runId, runDay: before.runDay, imported: before.run.imported !== undefined } : null,
      open: openCounts(run.findings),
      mode: modeOf(run, this.skill.DIMENSIONS),
      regraded: record.regraded ?? null,
      hasReport: this.reportFile(row, record) !== null,
      stateAfter: stateAfterRun(row.runs, runId, this.skill)
    };
  }

  /**
   * The `.md` beside the record's own file: its absolute path when it is a regular file, `unreadable` when it is there and could not be looked at, else null;
   * `run.reportPath` is never consulted. `detail()` and `report()` both ask here, so the board's link and the route it opens never disagree.
   */
  private reportFile(row: RowData, record: RunRecord): { path: string } | { unreadable: string } | null {
    const path = join(row.entry.path, 'audits', record.file.replace(/\.json$/, '.md'));
    try {
      // lstat, not stat: a symlinked .md could point outside audits/, and the reader skips symlinked records the same way.
      return lstatSync(path).isFile() ? { path } : null;
    } catch (e) {
      return isAbsent(e) ? null : { unreadable: errorCode(e) };
    }
  }

  report(id: string, runId: string): string {
    const { row, records, index } = this.find(id, runId);
    const file = this.reportFile(row, records[index]);
    if (file === null) throw reportMissing();
    if ('unreadable' in file) throw reportUnreadable(file.unreadable);
    try {
      return readFileSync(file.path, 'utf8');
    } catch (e) {
      throw isAbsent(e) ? reportMissing() : reportUnreadable(errorCode(e));
    }
  }

  trends(id: string, query: { last?: unknown; from?: unknown; to?: unknown }): TrendsResponse {
    const row = this.row(id);
    const range = parseRange(query);
    return buildTrends(row.runs, range, this.skill, row.mdOnly, row.unreadable.length);
  }
}

/** The entry's git root: its path, minus the trailing `/<scope>` of a scoped one (as `entryName` in the skill's `register.mjs`); null when it has none. */
function gitRootOf({ path, scope }: RegistryEntry): string | null {
  if (scope === '.') return path;
  return path.endsWith(`/${scope}`) ? path.slice(0, -(scope.length + 1)) : null;
}

/** Whether the repo's checkout has each sync plan. Only a regular file counts, as in `reportFile`; anything that hides the answer is null, never "missing". */
function plansOf(entry: RegistryEntry): PlansView {
  const root = gitRootOf(entry);
  const has = (dim: PlanDim): boolean | null => {
    if (root === null) return null;
    try {
      return lstatSync(join(root, PLANS[dim].file)).isFile();
    } catch (e) {
      return isAbsent(e) ? false : null;
    }
  };
  return { tests: has('tests'), docs: has('docs') };
}

const inScope = ({ run }: RunRecord, scope: string): boolean => (run.scope ?? '.') === scope;

/** `RunListItem.inCoverage`, and the one place that rule is written: the coverage reads and the run list both ask here, so they never differ. */
const inCoverage = (record: RunRecord, scope: string): boolean => record.run.tier === 'deep' && !record.run.imported && inScope(record, scope);

const reportMissing = () => new NotFoundException({ message: "This run's markdown report is missing.", code: ERROR_CODES.reportMissing });
const reportUnreadable = (cause: string) =>
  new InternalServerErrorException({ message: `This run's markdown report could not be read — ${cause}.`, code: ERROR_CODES.reportUnreadable });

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
