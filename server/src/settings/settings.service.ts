import { readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';

import type { BoardSettings } from '../../../shared/types';
import { amHome } from '../paths';

const DEFAULTS: BoardSettings = { staleDays: 14, overviewSort: 'worst', trendsRange: 'last5' };
const ALLOWED: { [K in keyof BoardSettings]: readonly BoardSettings[K][] } = {
  staleDays: [7, 14, 30, 60],
  overviewSort: ['worst', 'newest', 'name'],
  trendsRange: ['last5', 'last10', 'last30d', 'all']
};
const KEYS = Object.keys(ALLOWED) as (keyof BoardSettings)[];

@Injectable()
export class SettingsService {
  private file(): string {
    return join(amHome(), 'settings.json');
  }

  /** The saved settings; a missing or invalid file is the defaults, an invalid field its default with the others kept. */
  get(): BoardSettings {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file(), 'utf8'));
    } catch {
      return { ...DEFAULTS };
    }
    const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const out: Record<string, unknown> = { ...DEFAULTS };
    for (const k of KEYS) if ((ALLOWED[k] as readonly unknown[]).includes(src[k])) out[k] = src[k];
    return out as BoardSettings;
  }

  update(patch: unknown): BoardSettings {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new BadRequestException({ message: 'Settings must be a JSON object.' });
    const body = patch as Record<string, unknown>;
    for (const [k, v] of Object.entries(body)) {
      if (!(KEYS as string[]).includes(k)) throw new BadRequestException({ message: `Unknown setting: ${k}` });
      if (!(ALLOWED[k as keyof BoardSettings] as readonly unknown[]).includes(v)) {
        throw new BadRequestException({ message: `Unknown value for ${k}: ${JSON.stringify(v)}` });
      }
    }
    const next = { ...this.get(), ...body } as BoardSettings;
    this.save(next);
    return next;
  }

  private save(settings: BoardSettings): void {
    const file = this.file();
    const dir = amHome();
    const tmp = join(dir, `.settings.json.${process.pid}.tmp`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new InternalServerErrorException({ message: `Could not save settings.json — ${(err as Error).message}` });
    }
  }
}
