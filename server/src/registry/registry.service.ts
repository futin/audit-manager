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

  /** Removes every entry for the row's path. Re-reads the file just before writing so a concurrent `register.mjs` write is not clobbered. */
  remove(id: string): void {
    const { register } = this.skill;
    const file = this.file();
    const read = register.readRegistry(file);
    if ('unreadable' in read) throw new ConflictException({ message: `registry.json could not be read — ${read.unreadable}` });
    const repos = (read.registry as { repos: RawEntry[] }).repos;
    const target = repos.find((e) => typeof e?.path === 'string' && rowId(e.path) === id);
    if (!target) throw new NotFoundException({ message: 'No such repo.', code: ERROR_CODES.noSuchRepo });
    const { registry } = register.removeEntry(read.registry, target.path);
    try {
      register.saveRegistry(file, registry);
    } catch (err) {
      throw new InternalServerErrorException({ message: `Could not save registry.json — ${(err as Error).message}` });
    }
  }
}
