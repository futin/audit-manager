import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import type {
  CoverageFile, CoverageFiles, CoverageFilters, CoverageNext, CoverageRange, CoverageSummary
} from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { DbService } from '../db/db.service';
import { isReadTimeout, reason } from '../db/errors';
import type { Sql } from '../db/sql';
import { SKILL, type Skill } from '../skill/skill';
import { AGGREGATOR, type Aggregator } from './aggregator';
import type { FilePageQuery } from './file';
import type { FilesPageQuery } from './files';
import { badFilter } from './filters';
import { BusyError, DbFailure, ReadGate } from './gate';
import { SummaryMemo } from './memo';
import type { LaterRun, NextPageQuery } from './next';
import { evidenceRows, ofFile, previewInputs, runsPlannedFrom } from './queries';
import { type CoverageContext, type Load, type LocalLoop, packageStates, projectKeyOf, readFacts, roundsOf } from './reader';

/** The words the board shows for each 503; nothing of the failure itself leaves the server. */
const REFUSALS = {
  busy: 'The evidence database did not answer in time. Retry shortly.',
  unavailable: 'The evidence database is unavailable. Retry once it is running.',
  'not-configured': 'No database is configured. Set AM_PG_URL and restart the server.'
} as const;

const refusal = (code: keyof typeof REFUSALS) => new ServiceUnavailableException({ message: REFUSALS[code], code });

/** PostgreSQL cancelling a statement at its timeout, `pg` giving up on the answer, or its pool on a free client. */
const isBusy = (err: unknown) =>
  (err as { code?: unknown })?.code === '57014' || isReadTimeout(err) || (err as Error | undefined)?.message === 'timeout exceeded when trying to connect';

const isDefault = (range: CoverageRange, f: CoverageFilters) =>
  range.last === undefined && range.loop === undefined && f.dim === undefined && f.agent === undefined && f.confidence !== 'both' && !f.attempts &&
  !f.verification && f.versions !== 'all';

const NOTHING = { runs: [], loops: [], verificationCommand: null };
const UNSUPPORTED = { status: 'unsupported-schema', code: ERROR_CODES.dbUnsupportedSchema } as const;

/** A file answer with nothing read: the path is the database's to give, so there is none without it. */
const unread = ({ e, fileId, offset, limit }: FilePageQuery): CoverageFile => ({
  status: 'missing', code: null, fileKey: `${e}:${fileId}`, path: '', version: null, lines: null,
  evidence: { state: 'partial', missingShards: [], missingRuns: [] }, bands: [],
  events: { items: [], total: 0, offset, limit }, history: { items: [], total: 0, offset, limit }
});

/** Plan tables only: what comparing a later run's plan needs, none of its reads. */
const PLAN_ONLY = { where: { agents: 'false', events: 'false', event_files: 'false', spans: 'false', issues: 'false' }, params: [] };
/** A version key of a run outside the selection: nothing about any file is read. */
const NO_FILE = {
  where: { files: 'false', decisions: 'false', assignments: 'false', event_files: 'false', spans: 'false', events: 'false' }, params: []
};

@Injectable()
export class CoverageService {
  private readonly log = new Logger('CoverageService');

  constructor(
    private readonly db: DbService,
    @Inject(SKILL) private readonly skill: Skill,
    @Inject(AGGREGATOR) private readonly aggregator: Aggregator,
    private readonly memo: SummaryMemo,
    private readonly gate: ReadGate
  ) {}

  async summary(context: CoverageContext, range: CoverageRange, filters: CoverageFilters): Promise<CoverageSummary> {
    const sql = this.database();
    if (!sql) return this.unsupported(context, filters);
    const local: LocalLoop[] = this.skill.launch.listLoops(context.home, context.repo);
    const states = packageStates(context.home, this.skill.evidence);
    const anchor = context.reports.find((r) => r.runId === context.runId)!;
    const e = isDefault(range, filters) ? anchor.evidenceId : null;
    const inputs = e ? JSON.stringify([context.repo, context.scope, context.runId, context.reports, local.map((l) => [l.id, roundsOf(l.loop)])]) : '';
    const ticket = e ? this.memo.ticket(e) : '';
    const kept = e ? this.memo.get(e, inputs) : null;
    // The queue changes without the ingester, so its state is read again.
    if (e && kept) return { ...kept.summary, update: states(e, kept.held).update };

    const facts = await this.read(sql, (s) => readFacts(s, context, range, states, local));
    if (!facts) throw badFilter('That loop does not hold this run.');
    const summary = await this.aggregator.summarize(facts, filters);
    if (e && facts.runs.at(-1)?.state === 'ingested') this.memo.set(e, inputs, ticket, { summary, held: facts.held! });
    return summary;
  }

  async files(context: CoverageContext, range: CoverageRange, filters: CoverageFilters, query: FilesPageQuery): Promise<CoverageFiles> {
    const sql = this.database();
    if (!sql) return { ...(await this.aggregator.files(NOTHING, filters, query)), ...UNSUPPORTED };
    return this.aggregator.files(await this.facts(sql, context, range), filters, query);
  }

  async file(context: CoverageContext, range: CoverageRange, filters: CoverageFilters, query: FilePageQuery): Promise<CoverageFile> {
    const sql = this.database();
    if (!sql) return { ...unread(query), ...UNSUPPORTED };
    const load: Load = (t, contract, runs) =>
      evidenceRows(t, contract, runs, runs.some((r) => r.e === query.e) ? ofFile(contract, query.e, query.fileId) : NO_FILE);
    const facts = await this.facts(sql, context, range, load);
    const found = await this.aggregator.file(facts, filters, query);
    if (found) return found;
    // The anchor's own key while the anchor has no evidence names a known run: it answers with the run's state, as the other routes do.
    const anchor = facts.runs.at(-1)!;
    if (anchor.state !== 'ingested' && context.reports.find((r) => r.runId === context.runId)!.evidenceId === query.e) {
      const code = anchor.state === 'rejected' ? anchor.code : null;
      return { ...unread(query), status: anchor.state, code };
    }
    throw new NotFoundException({ message: 'No such file version.', code: ERROR_CODES.noSuchFile });
  }

  /** The anchor's saved plan alone, and the earliest later run of the row planned from the same inputs. */
  async next(context: CoverageContext, query: NextPageQuery): Promise<CoverageNext> {
    const sql = this.database();
    if (!sql) return { ...(await this.aggregator.next(NOTHING, null, query)), ...UNSUPPORTED };
    let later: LaterRun | null = null;
    const load: Load = async (t, contract, runs) => {
      const rows = await evidenceRows(t, contract, runs);
      const [anchor] = runs;
      const digest = anchor ? await previewInputs(t, contract, anchor.e) : null;
      if (!digest) return rows;
      const after = context.reports
        .slice(context.reports.findIndex((r) => r.runId === context.runId) + 1)
        .filter((r) => r.evidenceId && r.evidenceId !== anchor.e);
      const planned = await runsPlannedFrom(
        t, contract, after.map((r) => r.evidenceId!), projectKeyOf(context.repo, context.scope), context.scope, digest
      );
      // Report order, not query order, decides which is the earliest; evidence joins a report as everywhere else.
      for (const report of after) {
        const run = planned.find((r) => r.e === report.evidenceId && r.run_id === report.runId && r.commit_sha === report.commit);
        if (!run) continue;
        later = { runId: report.runId, evidence: (await evidenceRows(t, contract, [run], PLAN_ONLY)).get(run.e)! };
        break;
      }
      return rows;
    };
    return this.aggregator.next(await this.facts(sql, context, {}, load), later, query);
  }

  /** The selected facts, read for one request; a loop that does not hold the anchor is a 400. */
  private async facts(sql: Sql, context: CoverageContext, range: CoverageRange, load?: Load) {
    const local: LocalLoop[] = this.skill.launch.listLoops(context.home, context.repo);
    const states = packageStates(context.home, this.skill.evidence);
    const facts = await this.read(sql, (s) => readFacts(s, context, range, states, local, load));
    if (!facts) throw badFilter('That loop does not hold this run.');
    return facts;
  }

  /** The evidence database, or null when its schema is not one this server reads; any other state is a 503, even where the memo could answer. */
  private database(): Sql | null {
    const sql = this.db.sql('evidence');
    if (sql) return sql;
    const status = this.db.status('evidence');
    if (status === 'unsupported-schema') return null;
    throw refusal(status === 'not-configured' ? status : 'unavailable');
  }

  /** Every read of the evidence goes through here: admitted by the gate, with database failures turned into typed 503s. A bug stays a 500. */
  private async read<T>(sql: Sql, fn: (sql: Sql) => Promise<T>): Promise<T> {
    try {
      return await this.gate.read(sql, fn);
    } catch (err) {
      if (!(err instanceof BusyError || err instanceof DbFailure)) throw err;
      this.log.warn(`coverage read failed: ${err instanceof DbFailure ? reason(err.failure) : err.message}`);
      throw refusal(err instanceof BusyError || isBusy(err.failure) ? 'busy' : 'unavailable');
    }
  }

  /** A schema newer or otherwise unknown to this server: a known run answers 200 with no numbers. */
  private async unsupported(context: CoverageContext, filters: CoverageFilters): Promise<CoverageSummary> {
    const empty = await this.aggregator.summarize(NOTHING, filters);
    return { ...empty, ...UNSUPPORTED, anchorRunId: context.runId };
  }
}
