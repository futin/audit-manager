import { BadRequestException, Injectable, Logger, ServiceUnavailableException, type OnModuleInit } from '@nestjs/common';

import { ERROR_CODES } from '../../../shared/errors';
import { DEFAULT_BOARD_SETTINGS, type SettingsSource } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import { DbService, type DbStatus } from '../db/db.service';
import { reason } from '../db/errors';
import type { Sql } from '../db/sql';
import { ALLOWED, KEYS, boardSubsystem, loadRow, retireSettingsFile, saveRow } from './board-db';

const REFUSALS: Record<Exclude<DbStatus, 'ready'>, string> = {
  [ERROR_CODES.dbNotConfigured]: "Settings can't be saved: no database is configured (AM_PG_URL is unset).",
  [ERROR_CODES.dbUnavailable]: "Settings can't be saved: the database is unavailable. Try again shortly.",
  [ERROR_CODES.dbUnsupportedSchema]: "Settings can't be saved: the database schema is not one this board supports."
};

/**
 * How long a save may take from its arrival, its wait for earlier saves included, before it is answered `busy`. The board's `REQUEST_TIMEOUT_MS`
 * (`client/src/lib/api.ts`) is longer, so the reader gets this answer and not a guess. `test/server/request-budgets.test.ts` guards the two.
 */
export const SAVE_LIMIT_MS = 10_000;

const LATE = {
  nothingStored: "Settings can't be saved: the database did not answer in time. Nothing was stored. Try again shortly.",
  mayBeStored: 'The database did not confirm the save in time. It may still be stored: reload the board to see.'
};

/** One save against its limit. `late`: the client has its answer. `committing`: the commit was sent, so only the database knows whether it is stored. */
type Attempt = { late: boolean; committing: boolean };

const busy = (message: string) => new ServiceUnavailableException({ message, code: ERROR_CODES.dbBusy });
const mayBeStored = () => busy(LATE.mayBeStored);
const refusal = (code: keyof typeof REFUSALS) => new ServiceUnavailableException({ message: REFUSALS[code], code });

/** The board settings: stored in the `board` schema, served from a copy so a read never waits on the database. */
@Injectable()
export class SettingsService implements OnModuleInit {
  /** Injectable for tests. */
  saveLimitMs = SAVE_LIMIT_MS;
  private readonly log = new Logger(SettingsService.name);
  private copy?: BoardSettings;
  /** The last queued read or write of the row; they run one at a time, so the copy is never older than the last save. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: DbService) {}

  onModuleInit(): void {
    this.db.register(boardSubsystem(), { onReady: (sql) => this.queued(() => this.load(sql)) });
  }

  /** The stored settings as last read, the defaults before the first load; `source` says which. */
  get(): BoardSettings {
    return { ...(this.copy ?? DEFAULT_BOARD_SETTINGS) };
  }

  source(): SettingsSource {
    return this.copy ? 'database' : 'defaults';
  }

  async update(patch: unknown): Promise<BoardSettings> {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new BadRequestException({ message: 'Settings must be a JSON object.' });
    const body = patch as Record<string, unknown>;
    for (const [k, v] of Object.entries(body)) {
      if (!(KEYS as string[]).includes(k)) throw new BadRequestException({ message: `Unknown setting: ${k}` });
      if (!(ALLOWED[k as keyof BoardSettings] as readonly unknown[]).includes(v)) {
        throw new BadRequestException({ message: `Unknown value for ${k}: ${JSON.stringify(v)}` });
      }
    }
    return this.inTime((attempt) => this.queued(() => this.save(body as Partial<BoardSettings>, attempt)));
  }

  /**
   * `run`'s outcome, or at the limit a `busy` that says whether anything can still be stored. Only the answer stops waiting: the work goes on until the
   * database lets go of it, and keeps its place in the queue. One flag decides both the answer and what the work may still do, so they cannot disagree.
   */
  private inTime<T>(run: (attempt: Attempt) => Promise<T>): Promise<T> {
    const attempt: Attempt = { late: false, committing: false };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        attempt.late = true;
        reject(attempt.committing ? mayBeStored() : busy(LATE.nothingStored));
      }, this.saveLimitMs);
      void run(attempt)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  private queued<T>(run: () => Promise<T>): Promise<T> {
    const next = this.tail.then(run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async load(sql: Sql): Promise<void> {
    this.keep(await loadRow(sql));
    try {
      retireSettingsFile();
    } catch (err) {
      this.log.warn(`settings.json is imported but could not be renamed: ${reason(err)}`);
    }
  }

  private async save(patch: Partial<BoardSettings>, attempt: Attempt): Promise<BoardSettings> {
    // Nobody hears these: a late save has been answered, and "nothing was stored" must stay true.
    const refuseLate = () => {
      if (attempt.late) throw new Error('the save passed its limit');
    };
    refuseLate();
    // Asked here, not on arrival: the database may have gone while this save was queued.
    const sql = this.db.sql('board');
    if (!sql) {
      const status = this.db.status('board');
      throw refusal(status === 'ready' ? ERROR_CODES.dbUnavailable : status);
    }
    try {
      const saved = await saveRow(sql, patch, (step) => {
        refuseLate();
        if (step === 'commit') attempt.committing = true;
      });
      this.keep(saved);
    } catch (err) {
      const outcome = attempt.committing ? await this.afterCommit(sql, patch) : 'not-stored';
      if (outcome === 'stored') return this.get();
      // A late save that rolled back did what its answer said; one that failed at the commit did not, and only the log can tell.
      if (!attempt.late || attempt.committing) this.log.warn(`could not save the board settings: ${reason(err)}`);
      throw outcome === 'unknown' ? mayBeStored() : refusal(ERROR_CODES.dbUnavailable);
    }
    return this.get();
  }

  /**
   * What became of a save whose COMMIT was sent and failed: the error may be a lost answer to a COMMIT that PostgreSQL stored, and only the row can tell. The
   * copy follows the row; when that cannot be read either, the next database pass loads it, and until then no save is taken.
   */
  private async afterCommit(sql: Sql, patch: Partial<BoardSettings>): Promise<'stored' | 'not-stored' | 'unknown'> {
    try {
      const read = await loadRow(sql);
      this.keep(read);
      return KEYS.every((k) => !Object.hasOwn(patch, k) || read.settings[k] === patch[k]) ? 'stored' : 'not-stored';
    } catch {
      this.db.markStale('board');
      return 'unknown';
    }
  }

  private keep({ settings, seeded }: { settings: BoardSettings; seeded: boolean }): void {
    this.copy = settings;
    if (seeded) this.log.warn('the stored board settings were missing and have been seeded again');
  }
}
