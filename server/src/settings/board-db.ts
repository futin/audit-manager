import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import { BOARD_SETTING_VALUES, DEFAULT_BOARD_SETTINGS } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import { reason } from '../db/errors';
import type { Row, Sql } from '../db/sql';
import type { Columns, Subsystem } from '../db/subsystem';
import { amHome } from '../paths';

/**
 * The board settings as a subsystem of the shared database: one row of typed columns in the `board` schema, seeded once from the `settings.json` that held
 * them before. The allowed values are checked here, not by SQL constraints, so a new option needs no migration.
 */

export const ALLOWED: { [K in keyof BoardSettings]: readonly BoardSettings[K][] } = BOARD_SETTING_VALUES;
export const KEYS = Object.keys(ALLOWED) as (keyof BoardSettings)[];

const COLUMN: Record<keyof BoardSettings, string> = {
  staleDays: 'stale_days',
  firmReadPct: 'firm_read_pct',
  overviewSort: 'overview_sort',
  trendsRange: 'trends_range'
};

/** Field by field: an absent or disallowed value is its default, the others are kept. */
function validSettings(src: unknown): BoardSettings {
  const fields = src !== null && typeof src === 'object' && !Array.isArray(src) ? (src as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...DEFAULT_BOARD_SETTINGS };
  for (const k of KEYS) if ((ALLOWED[k] as readonly unknown[]).includes(fields[k])) out[k] = fields[k];
  return out as BoardSettings;
}

// The settings service's name: to whoever reads the log this is one subject.
const log = new Logger('SettingsService');

const settingsFile = () => join(amHome(), 'settings.json');

/**
 * Never throws: inside a migration a throw would refuse the whole schema, for good while the file stays as it is. The import happens once, so a file that is
 * there but cannot be used, wholly or in part, is reported: the warning is the only trace that its choices were dropped.
 */
function fileSettings(): BoardSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`settings.json could not be read (${reason(err)}): storing the default settings; the file is renamed to settings.json.imported`);
    }
    return { ...DEFAULT_BOARD_SETTINGS };
  }
  const settings = validSettings(parsed);
  reportDropped(parsed, settings);
  return settings;
}

/** One warning for what the import leaves behind, by name only. A setting the file omits, and a key that is not a setting, are not losses. */
function reportDropped(parsed: unknown, kept: BoardSettings): void {
  const rename = 'the file is renamed to settings.json.imported';
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log.warn(`settings.json holds no settings object: storing the default settings; ${rename}`);
    return;
  }
  const fields = parsed as Record<string, unknown>;
  const dropped = KEYS.filter((k) => Object.hasOwn(fields, k) && fields[k] !== kept[k]);
  if (dropped.length) log.warn(`settings.json holds a value that is not allowed for ${dropped.join(', ')}: storing the default there; ${rename}`);
}

/** Renames an imported `settings.json` out of the way; no file is nothing to do. */
export function retireSettingsFile(): void {
  const file = settingsFile();
  try {
    renameSync(file, `${file}.imported`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Seeds the row when there is none; true when it did. */
async function seedMissing(t: Sql): Promise<boolean> {
  if ((await t.query('SELECT 1 FROM board.settings')).rows.length) return false;
  const seed = fileSettings();
  const columns = KEYS.map((k) => COLUMN[k]).join(', ');
  const params = KEYS.map((_, i) => `$${i + 1}`).join(', ');
  await t.query(`INSERT INTO board.settings (id, ${columns}) VALUES (1, ${params})`, KEYS.map((k) => seed[k]));
  return true;
}

/**
 * `FOR UPDATE`: after a read timeout PostgreSQL may still be finishing a COMMIT this side gave up on. That transaction holds the row, so a locking read waits
 * for its outcome, where a plain one would return the value from before it.
 */
async function readRow(t: Sql): Promise<BoardSettings> {
  const { rows } = await t.query(`SELECT ${KEYS.map((k) => `${COLUMN[k]} AS "${k}"`).join(', ')} FROM board.settings WHERE id = 1 FOR UPDATE`);
  return validSettings(rows[0]);
}

/**
 * Writes the patched columns only, in one transaction, and reads the row back; `seeded` when the row had to be put back first. `before` is called ahead of
 * each statement and, last of all, of the commit: what it throws ends the save there and rolls it back.
 */
export function saveRow(
  sql: Sql,
  patch: Partial<BoardSettings>,
  before: (step: 'statement' | 'commit') => void = () => undefined
): Promise<{ settings: BoardSettings; seeded: boolean }> {
  return sql.tx(async (tx) => {
    const t: Sql = {
      tx: tx.tx,
      query: async <T extends Row>(text: string, params?: unknown[]) => {
        before('statement');
        return tx.query<T>(text, params);
      }
    };
    const seeded = await seedMissing(t);
    const keys = KEYS.filter((k) => Object.hasOwn(patch, k));
    if (keys.length) {
      await t.query(`UPDATE board.settings SET ${keys.map((k, i) => `${COLUMN[k]} = $${i + 1}`).join(', ')} WHERE id = 1`, keys.map((k) => patch[k]));
    }
    const settings = await readRow(t);
    before('commit');
    return { settings, seeded };
  });
}

/** The stored settings; a deleted row is seeded again. */
export const loadRow = (sql: Sql) => saveRow(sql, {});

export function boardSubsystem(): Subsystem {
  const columns: Columns = {
    schema_version: [['version', 'integer', false]],
    settings: [
      ['id', 'integer', false],
      ['stale_days', 'integer', false],
      ['firm_read_pct', 'integer', false],
      ['overview_sort', 'text', false],
      ['trends_range', 'text', false]
    ]
  };
  return {
    name: 'board',
    version: 1,
    migrations: [
      async (t) => {
        await t.query('CREATE TABLE board.schema_version (version integer NOT NULL)');
        await t.query(
          'CREATE TABLE board.settings (id integer PRIMARY KEY CHECK (id = 1), stale_days integer NOT NULL, firm_read_pct integer NOT NULL, ' +
            'overview_sort text NOT NULL, trends_range text NOT NULL)'
        );
        await seedMissing(t);
      }
    ],
    expectedColumns: () => columns
  };
}
