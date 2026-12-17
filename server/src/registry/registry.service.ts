import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { ConflictException, Inject, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';

import { ERROR_CODES } from '../../../shared/errors';
import type { RegistryEntry } from '../../../shared/types';
import { amHome } from '../paths';
import { SKILL, type Skill } from '../skill/skill';
import { rowId } from './row-id';

export type RegistryRead = { readable: true; entries: RegistryEntry[] } | { readable: false; cause: string; entries: [] };

type RawEntry = { path: string; scope: string; name: string; registeredAt: string; updatedAt: string };

@Injectable()
export class RegistryService {
  constructor(@Inject(SKILL) private readonly skill: Skill) {}

  private file(): string {
    return this.skill.register.registryFile({ ...process.env, AM_HOME: amHome() });
  }

  /** Entries in file order; a later entry for a path already seen is dropped (first wins). */
  read(): RegistryRead {
    const out = this.skill.register.readRegistry(this.file());
    if ('unreadable' in out) return { readable: false, cause: out.unreadable, entries: [] };
    const repos = (out.registry as { repos: RawEntry[] }).repos;
    const seen = new Set<string>();
    const entries: RegistryEntry[] = [];
    for (const e of repos) {
      if (typeof e?.path !== 'string' || seen.has(e.path)) continue;
      seen.add(e.path);
      entries.push({ id: rowId(e.path), path: e.path, scope: typeof e.scope === 'string' ? e.scope : '.', name: typeof e.name === 'string' && e.name ? e.name : basename(e.path), registeredAt: e.registeredAt, updatedAt: e.updatedAt });
    }
    return { readable: true, entries };
  }

  folderFound(entry: RegistryEntry): boolean {
    try {
      return statSync(entry.path).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Removes every entry for the row's path, under the registry's lock (`updateRegistryAsync`), so a `register.mjs` write in another process is never
   * clobbered. The wait is on a timer: the board keeps serving while another writer holds the lock.
   */
  async remove(id: string): Promise<void> {
    const { register } = this.skill;
    let found = false;
    let out: Awaited<ReturnType<typeof register.updateRegistryAsync>>;
    try {
      out = await register.updateRegistryAsync(
        this.file(),
        (registry) => {
          const target = (registry.repos as RawEntry[]).find((e) => typeof e?.path === 'string' && rowId(e.path) === id);
          found = target !== undefined;
          return target ? register.removeEntry(registry, target.path).registry : null;
        },
        { mkdir: false }
      );
    } catch (err) {
      throw new InternalServerErrorException({ message: `Could not save registry.json — ${(err as Error).message}` });
    }
    if ('unreadable' in out) throw new ConflictException({ message: `registry.json could not be read — ${out.unreadable}` });
    if ('locked' in out) throw new ConflictException({ message: 'The registry is being written by another process: try again.' });
    if (!found) throw new NotFoundException({ message: 'No such repo.', code: ERROR_CODES.noSuchRepo });
  }
}
