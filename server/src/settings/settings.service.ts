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

const refusal = (code: keyof typeof REFUSALS) => new ServiceUnavailableException({ message: REFUSALS[code], code });

/** The board settings: stored in the `board` schema, served from a copy so a read never waits on the database. */
@Injectable()
export class SettingsService implements OnModuleInit {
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
    return this.queued(() => this.save(body as Partial<BoardSettings>));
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

  private async save(patch: Partial<BoardSettings>): Promise<BoardSettings> {
    // Asked here, not on arrival: the database may have gone while this save was queued.
    const sql = this.db.sql('board');
    if (!sql) {
      const status = this.db.status('board');
      throw refusal(status === 'ready' ? ERROR_CODES.dbUnavailable : status);
    }
    try {
      this.keep(await saveRow(sql, patch));
    } catch (err) {
      this.log.warn(`could not save the board settings: ${reason(err)}`);
      throw refusal(ERROR_CODES.dbUnavailable);
    }
    return this.get();
  }

  private keep({ settings, seeded }: { settings: BoardSettings; seeded: boolean }): void {
    this.copy = settings;
    if (seeded) this.log.warn('the stored board settings were missing and have been seeded again');
  }
}
