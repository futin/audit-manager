import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import type { CoverageFilters, CoverageRange, CoverageSummary } from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { DbService } from '../db/db.service';
import { isReadTimeout, reason } from '../db/errors';
import type { Sql } from '../db/sql';
import { SKILL, type Skill } from '../skill/skill';
import { AGGREGATOR, type Aggregator } from './aggregator';
import { badFilter } from './filters';
import { BusyError, DbFailure, ReadGate } from './gate';
import { SummaryMemo } from './memo';
import { type CoverageContext, type LocalLoop, packageStates, readFacts, roundsOf } from './reader';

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
    const empty = await this.aggregator.summarize({ runs: [], loops: [], verificationCommand: null }, filters);
    return { ...empty, status: 'unsupported-schema', code: ERROR_CODES.dbUnsupportedSchema, anchorRunId: context.runId };
  }
}
