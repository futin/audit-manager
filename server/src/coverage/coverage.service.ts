import { Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

import type {
  CoverageCurrent, CoverageFile, CoverageFiles, CoverageFilters, CoverageNext, CoverageRange, CoverageSource, CoverageSummary, CurrentFilesQuery,
  RangeTooLarge
} from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { DbService } from '../db/db.service';
import { isReadTimeout, reason } from '../db/errors';
import type { Sql } from '../db/sql';
import { type EvidenceSchemaModule, SKILL, type Skill } from '../skill/skill';
import { AGGREGATOR, type Aggregator } from './aggregator';
import type { WindowFacts } from './current';
import type { FilePageQuery } from './file';
import type { FilesPageQuery } from './files';
import { badFilter } from './filters';
import { BusyError, Cancelled, DbFailure, ReadGate } from './gate';
import { SummaryMemo, WindowAnswers } from './memo';
import type { LaterRun, NextPageQuery } from './next';
import { projectKeyOf } from './project-key';
import {
  countRows, evidenceRows, ofFile, previewInputs, RUNS_ONLY, runsPlannedFrom, storedFile, type StoredFile, type StoredRun
} from './queries';
import {
  type Cap, type CoverageContext, type Load, type LocalLoop, packageStates, readFacts, readWindow, type ReportRef, roundsOf, type Size,
  type WindowContext
} from './reader';
import { type FileRow, isConfirmed, type SelectedFacts } from './signals';
import { SOURCE_DEADLINE_MS, type SourceRequest, type SourceResult } from './source';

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

const noSuchFile = () => new NotFoundException({ message: 'No such file version.', code: ERROR_CODES.noSuchFile });

const slowSource = () => new ServiceUnavailableException({ message: 'Reading the source took too long. Retry shortly.', code: 'busy' });

const isDefault = (range: CoverageRange, f: CoverageFilters) =>
  range.last === undefined && range.loop === undefined && f.dim === undefined && f.agent === undefined && f.confidence !== 'both' && !f.attempts &&
  !f.verification && f.versions !== 'all';

const NOTHING = { runs: [], loops: [], verificationCommand: null };
const UNSUPPORTED = { status: 'unsupported-schema', code: ERROR_CODES.dbUnsupportedSchema } as const;
const tooLargeAnswer = (tooLarge: RangeTooLarge) => ({ status: 'range-too-large', code: ERROR_CODES.rangeTooLarge, tooLarge }) as const;

/** A file answer with nothing read: the path is the database's to give, so there is none without it. */
const unread = ({ e, fileId, offset, limit }: FilePageQuery): CoverageFile => ({
  status: 'missing', code: null, fileKey: `${e}:${fileId}`, path: '', commit: null, version: null, lines: null,
  evidence: { state: 'partial', missingShards: [], missingRuns: [] }, bands: [],
  events: { items: [], total: 0, offset, limit }
});

/** Plan tables only: what comparing a later run's plan needs, none of its reads. */
const PLAN_ONLY = { where: { agents: 'false', events: 'false', event_files: 'false', spans: 'false', issues: 'false' }, params: [] };
/** A version key of a run outside the selection: nothing about any file is read. */
const NO_FILE = {
  where: { files: 'false', decisions: 'false', assignments: 'false', event_files: 'false', spans: 'false', events: 'false' }, params: []
};

/** The rows about one file, when the selection holds the key's run; nothing about any file otherwise. */
const oneFile = ({ e, fileId }: FilePageQuery): Load => (t, contract, runs) =>
  evidenceRows(t, contract, runs, runs.some((r) => r.e === e) ? ofFile(contract, e, fileId) : NO_FILE);

@Injectable()
export class CoverageService {
  private readonly log = new Logger('CoverageService');
  private readonly answers = new WindowAnswers();

  constructor(
    private readonly db: DbService,
    @Inject(SKILL) private readonly skill: Skill,
    @Inject(AGGREGATOR) private readonly aggregator: Aggregator,
    private readonly memo: SummaryMemo,
    private readonly gate: ReadGate
  ) {}

  async summary(context: CoverageContext, range: CoverageRange, filters: CoverageFilters, signal?: AbortSignal): Promise<CoverageSummary> {
    const sql = this.database();
    if (!sql) return this.unsupported(context, filters, signal);
    const local: LocalLoop[] = this.skill.launch.listLoops(context.home, context.repo);
    const states = packageStates(context.home, this.skill.evidence);
    const anchor = context.reports.find((r) => r.runId === context.runId)!;
    const e = isDefault(range, filters) ? anchor.evidenceId : null;
    const inputs = e ? JSON.stringify([context.repo, context.scope, context.runId, context.reports, local.map((l) => [l.id, roundsOf(l.loop)])]) : '';
    const ticket = e ? this.memo.ticket(e) : '';
    const kept = e ? this.memo.get(e, inputs) : null;
    // The queue changes without the ingester, so its state is read again.
    if (e && kept) return { ...kept.summary, update: states(e, kept.held).update };

    const { summary, refused, held } = await this.read(sql, async (s) => {
      const facts = await readFacts(s, context, range, states, local, evidenceRows, this.cap());
      if (!facts) throw badFilter('That loop does not hold this run.');
      const added = await this.work(() => this.aggregator.summarize(facts, filters, signal));
      return { summary: added, refused: facts.refused, held: facts.runs.at(-1)?.state === 'ingested' ? facts.held : null };
    }, signal);
    if (refused) {
      // Never memoized, and no usage that reads as a measured zero.
      const { tooLarge, update, parentSession } = refused;
      return {
        ...summary, ...tooLargeAnswer(tooLarge), removedAt: undefined, update, parentSession, anchorRunId: context.runId,
        usage: { ...summary.usage, partial: true }, allAttemptUsage: { ...summary.allAttemptUsage, partial: true }
      };
    }
    if (e && held) this.memo.set(e, inputs, ticket, { summary, held });
    return summary;
  }

  /** What has been read up to now: the newest deep audits added up, within the same row limit, gate and refusals as one run's reads. */
  async current(context: WindowContext, signal?: AbortSignal): Promise<CoverageCurrent> {
    const sql = this.database();
    if (!sql) return { ...(await this.work(() => this.aggregator.current(this.emptyWindow(), signal))), ...UNSUPPORTED };
    return this.windowAnswer(sql, context, ['current'], (facts) => this.aggregator.current(facts, signal), signal);
  }

  async currentFiles(context: WindowContext, query: CurrentFilesQuery, signal?: AbortSignal): Promise<CoverageFiles> {
    const sql = this.database();
    if (!sql) return { ...(await this.work(() => this.aggregator.currentFiles(this.emptyWindow(), query, signal))), ...UNSUPPORTED };
    return this.windowAnswer(sql, context, ['files', query], async (facts) => {
      const page = await this.aggregator.currentFiles(facts, query, signal);
      return facts.tooLarge ? { ...page, ...tooLargeAnswer(facts.tooLarge) } : page;
    }, signal);
  }

  /** The window is the one the summary adds up, so a key of an audit left out for size is as unknown as any other outside it. */
  async currentFile(context: WindowContext, query: FilePageQuery, signal?: AbortSignal): Promise<CoverageFile> {
    const sql = this.database();
    if (!sql) return { ...unread(query), ...UNSUPPORTED };
    const refusal = this.refusedFile(query);
    const facts = await this.window(sql, context, signal, oneFile(query), { ...this.cap(), refused: refusal.refused });
    if (facts.tooLarge) return refusal.answer(facts.tooLarge);
    const found = await this.work(() => this.aggregator.currentFile(facts, query, signal));
    if (!found) throw noSuchFile();
    return found;
  }

  /**
   * As `source`, for a version any audit of the window holds, from that audit's commit. It loads no evidence row, but the row limit still says which audits
   * the window holds; where not even the newest fits it holds none, and every key is a 404.
   */
  async currentSource(context: WindowContext, key: { e: string; fileId: number }, signal?: AbortSignal): Promise<{ bytes: Uint8Array } | CoverageSource> {
    const sql = this.database();
    if (!sql) return { state: 'unsupported-schema', code: UNSUPPORTED.code };
    const { load, stored } = this.storedAt(key);
    const facts = await this.window(sql, context, signal, load, this.cap());
    const run = facts.runs.find((r) => r.state === 'ingested' && r.evidence.run.e === key.e);
    const file = stored();
    if (!run || !file) throw noSuchFile();
    return this.bytes(context, run.runId!, file, signal);
  }

  async files(
    context: CoverageContext, range: CoverageRange, filters: CoverageFilters, query: FilesPageQuery, signal?: AbortSignal
  ): Promise<CoverageFiles> {
    const sql = this.database();
    if (!sql) return { ...(await this.work(() => this.aggregator.files(NOTHING, filters, query, signal))), ...UNSUPPORTED };
    return this.read(sql, async (s) => {
      const facts = await this.selected(s, context, range, evidenceRows, this.cap());
      const page = await this.work(() => this.aggregator.files(facts, filters, query, signal));
      return facts.refused ? { ...page, ...tooLargeAnswer(facts.refused.tooLarge) } : page;
    }, signal);
  }

  async file(
    context: CoverageContext, range: CoverageRange, filters: CoverageFilters, query: FilePageQuery, signal?: AbortSignal
  ): Promise<CoverageFile> {
    const sql = this.database();
    if (!sql) return { ...unread(query), ...UNSUPPORTED };
    // The anchor's own key while the anchor has no evidence names a known run, with no path to give.
    const anchorKey = context.reports.find((r) => r.runId === context.runId)!.evidenceId === query.e;
    const refusal = this.refusedFile(query, anchorKey ? { path: '' } : null);
    const facts = await this.facts(sql, context, range, signal, oneFile(query), { ...this.cap(), refused: refusal.refused });
    if (facts.refused) return refusal.answer(facts.refused.tooLarge);
    const found = await this.work(() => this.aggregator.file(facts, filters, query, signal));
    return found ?? { ...unread(query), ...this.notIngested(context, facts, query.e) };
  }

  /**
   * The bytes of one stored version, or why there are none. The key resolves as `/file`'s does; the repository is the registered row's, the commit the
   * report's and the path and digest the database's.
   */
  async source(
    context: CoverageContext, range: CoverageRange, key: { e: string; fileId: number }, signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array } | CoverageSource> {
    const sql = this.database();
    if (!sql) return { state: 'unsupported-schema', code: UNSUPPORTED.code };
    const { load, stored } = this.storedAt(key);
    const facts = await this.facts(sql, context, range, signal, load);
    const run = facts.runs.find((r) => r.state === 'ingested' && r.evidence.run.e === key.e);
    const file = stored();
    if (!run || !file) {
      const { status, code } = this.notIngested(context, facts, key.e);
      return code ? { state: status, code } : { state: status };
    }
    return this.bytes(context, run.runId!, file, signal);
  }

  /**
   * A one-file read over the row limit loads nothing, but a key that names nothing is still a 404: `refused` looks up the one record that says so and gives
   * the path, `unseen` standing for it when the selection holds no evidence of the key's run; `answer` is for after the read.
   */
  private refusedFile(query: FilePageQuery, unseen: { path: string } | null = null) {
    let named = unseen;
    const refused: Cap['refused'] = async (t, contract, runs) => {
      if (runs.some((r) => r.e === query.e)) named = await storedFile(t, contract, query.e, query.fileId);
    };
    const answer = (tooLarge: RangeTooLarge): CoverageFile => {
      if (!named) throw noSuchFile();
      return { ...unread(query), ...tooLargeAnswer(tooLarge), path: named.path };
    };
    return { refused, answer };
  }

  /** A load of no evidence row that looks up the key's file record when the selection holds its run; `stored` answers it once the read is over. */
  private storedAt({ e, fileId }: { e: string; fileId: number }) {
    let file: StoredFile | null = null;
    const load: Load = async (t, contract, runs) => {
      if (runs.some((r) => r.e === e)) file = await storedFile(t, contract, e, fileId);
      return evidenceRows(t, contract, runs, RUNS_ONLY);
    };
    return { load, stored: () => file };
  }

  /** The stored bytes of a version, read at the commit of the report of the run that holds it. */
  private async bytes(
    { repo, reports }: { repo: string; reports: ReportRef[] }, runId: string, stored: StoredFile, signal?: AbortSignal
  ): Promise<{ bytes: Uint8Array } | CoverageSource> {
    // A version whose bytes were never confirmed has nothing they could be shown to match.
    if (!isConfirmed(stored as FileRow)) return { state: 'mismatch' };
    const { commit } = reports.find((r) => r.runId === runId)!;
    if (!commit) return { state: 'commit-missing' };
    const request = { repoRoot: repo, commit, relPath: stored.path, expected: { sha256: stored.byte_sha256! } };
    const result = await this.work(() => this.sourceInTime(request, signal));
    if ('bytes' in result) return result;
    if (result.state === 'busy') throw slowSource();
    return { state: result.state };
  }

  /** The source job, stopped at its deadline. That is a 503 in the source's own words; a full queue and a client that left stay what they are. */
  private async sourceInTime(request: SourceRequest, signal?: AbortSignal): Promise<SourceResult> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), SOURCE_DEADLINE_MS);
    try {
      return await this.aggregator.source(request, signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
    } catch (err) {
      if (err instanceof Cancelled && deadline.signal.aborted && !signal?.aborted) throw slowSource();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * A key that resolves to nothing: the anchor's own while the anchor has no evidence names a known run, which answers with its state as the other
   * routes do. Any other is a 404.
   */
  private notIngested(context: CoverageContext, facts: SelectedFacts, e: string) {
    const anchor = facts.runs.at(-1)!;
    if (anchor.state !== 'ingested' && context.reports.find((r) => r.runId === context.runId)!.evidenceId === e) {
      return { status: anchor.state, code: anchor.state === 'rejected' ? anchor.code : null };
    }
    throw noSuchFile();
  }

  /** The anchor's saved plan alone, and the earliest later run of the row planned from the same inputs. */
  async next(context: CoverageContext, query: NextPageQuery, signal?: AbortSignal): Promise<CoverageNext> {
    const sql = this.database();
    if (!sql) return { ...(await this.work(() => this.aggregator.next(NOTHING, null, query, signal))), ...UNSUPPORTED };
    let later: LaterRun | null = null;
    const load: Load = async (t, contract, runs) => {
      const rows = await evidenceRows(t, contract, runs);
      const found = runs[0] && (await this.plannedLike(t, contract, context, runs[0]));
      if (found) later = { runId: found.runId, evidence: (await evidenceRows(t, contract, [found.run], PLAN_ONLY)).get(found.run.e)! };
      return rows;
    };
    // The later run's plan is loaded beside the anchor, so it counts against the same limit.
    const size: Size = async (t, contract, run, upTo) => {
      const own = await countRows(t, contract, run.e, upTo);
      const found = own < upTo ? await this.plannedLike(t, contract, context, run) : null;
      return found ? own + (await countRows(t, contract, found.run.e, upTo - own, PLAN_ONLY)) : own;
    };
    const facts = await this.facts(sql, context, {}, signal, load, this.cap(size));
    if (facts.refused) {
      const empty = await this.work(() => this.aggregator.next(NOTHING, null, query, signal));
      return { ...empty, ...tooLargeAnswer(facts.refused.tooLarge), verificationCommand: facts.verificationCommand };
    }
    return this.work(() => this.aggregator.next(facts, later, query, signal));
  }

  /** The earliest report after the anchor's whose run was planned from the inputs the anchor's preview was planned from. */
  private async plannedLike(t: Sql, contract: EvidenceSchemaModule, context: CoverageContext, anchor: StoredRun) {
    const digest = await previewInputs(t, contract, anchor.e);
    if (!digest) return null;
    const after = context.reports
      .slice(context.reports.findIndex((r) => r.runId === context.runId) + 1)
      .filter((r) => r.evidenceId && r.evidenceId !== anchor.e);
    const planned = await runsPlannedFrom(
      t, contract, after.map((r) => r.evidenceId!), projectKeyOf(context.repo, context.scope), context.scope, digest
    );
    // Report order, not query order, decides which is the earliest; evidence joins a report as everywhere else.
    for (const report of after) {
      const run = planned.find((r) => r.e === report.evidenceId && r.run_id === report.runId && r.commit_sha === report.commit);
      if (run) return { runId: report.runId, run };
    }
    return null;
  }

  /** The dimensions current coverage lists: all but those a script measures without reading. */
  private dims(): string[] {
    return this.skill.DIMENSIONS.filter((d) => !this.skill.SCRIPT_DIMENSIONS.includes(d));
  }

  private emptyWindow(): WindowFacts {
    return { runs: [], leftOut: 0, dims: this.dims() };
  }

  /**
   * The window added up, in the slot of its read. `asked` is the route and its query: the same asked of the same window is answered from memory, after the
   * run records said that it is the same.
   */
  private windowAnswer<A extends object>(
    sql: Sql, context: WindowContext, asked: [route: string, query?: CurrentFilesQuery], add: (facts: WindowFacts) => Promise<A>, signal?: AbortSignal
  ): Promise<A> {
    const states = packageStates(context.home, this.skill.evidence);
    return this.read(sql, async (s) => {
      let key = '';
      let kept: A | undefined;
      const window = await readWindow(s, context, states, evidenceRows, this.cap(), (name) => {
        key = JSON.stringify([context.repo, context.scope, asked, name]);
        // The route is part of the key, so what is kept under it is that route's answer.
        kept = this.answers.get(key) as A | undefined;
        return kept !== undefined;
      });
      if (!window) return kept!;
      const answer = await this.work(() => add({ ...window, dims: this.dims() }));
      this.answers.set(key, answer);
      return answer;
    }, signal);
  }

  /** The window's facts, read for one request. */
  private async window(sql: Sql, context: WindowContext, signal?: AbortSignal, load?: Load, cap?: Cap): Promise<WindowFacts> {
    const states = packageStates(context.home, this.skill.evidence);
    const window = await this.read(sql, (s) => readWindow(s, context, states, load, cap), signal);
    return { ...window, dims: this.dims() };
  }

  private cap(size?: Size): Cap {
    return { rows: this.gate.rows, size };
  }

  /** The selected facts, read for one request. */
  private facts(sql: Sql, context: CoverageContext, range: CoverageRange, signal?: AbortSignal, load?: Load, cap?: Cap) {
    return this.read(sql, (s) => this.selected(s, context, range, load, cap), signal);
  }

  /** The selected facts, within a read; a loop that does not hold the anchor is a 400. */
  private async selected(s: Sql, context: CoverageContext, range: CoverageRange, load?: Load, cap?: Cap) {
    const local: LocalLoop[] = this.skill.launch.listLoops(context.home, context.repo);
    const states = packageStates(context.home, this.skill.evidence);
    const facts = await readFacts(s, context, range, states, local, load, cap);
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
  private async read<T>(sql: Sql, fn: (sql: Sql) => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await this.gate.read(sql, fn, signal);
    } catch (err) {
      if (!(err instanceof BusyError || err instanceof DbFailure)) throw err;
      if (!(err instanceof Cancelled)) this.log.warn(`coverage read failed: ${err instanceof DbFailure ? reason(err.failure) : err.message}`);
      throw refusal(err instanceof BusyError || isBusy(err.failure) ? 'busy' : 'unavailable');
    }
  }

  /** Work handed to the aggregator: a full queue is the same `busy` refusal. A bug, or a worker that died, stays a 500. */
  private async work<T>(job: () => Promise<T>): Promise<T> {
    try {
      return await job();
    } catch (err) {
      if (!(err instanceof BusyError)) throw err;
      throw refusal('busy');
    }
  }

  /** A schema newer or otherwise unknown to this server: a known run answers 200 with no numbers. */
  private async unsupported(context: CoverageContext, filters: CoverageFilters, signal?: AbortSignal): Promise<CoverageSummary> {
    const empty = await this.work(() => this.aggregator.summarize(NOTHING, filters, signal));
    return { ...empty, ...UNSUPPORTED, anchorRunId: context.runId };
  }
}
