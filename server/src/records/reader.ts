import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { RegistryEntry, Run, RunRecord } from '../../../shared/types';
import type { Skill } from '../skill/skill';
import { regrade } from './regrade';

/** `<day>[-N]-audit[-N].json|md`: the plain name, the same-day `-audit-2` and the legacy `-2-audit` (older merge-ledger renames). */
export const RECORD_RE = /^(\d{4}-\d{2}-\d{2})(?:-\d+)?-audit(?:-\d+)?\.(json|md)$/;

export type RowData = {
  entry: RegistryEntry;
  state: 'ok' | 'no-run-record' | 'folder-not-found';
  runs: RunRecord[];
  unreadable: { file: string; cause: string }[];
  mdOnly: number;
};

type Parsed = { record: RunRecord } | { cause: string };

/** Parsed records by `path + mtimeMs + size`; a rewritten file has a new key, so it is read again. */
const memo = new Map<string, Parsed>();

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function parse(file: string, path: string, runDay: string, skill: Skill): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { cause: 'invalid JSON' };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { cause: 'run.json is not an object' };
  const schema = (value as { schema?: unknown }).schema;
  if (schema !== 1) return { cause: `schema ${String(schema)} — board knows 1` };
  const errors = skill.validateRun(value);
  if (errors.length > 0) return { cause: errors[0] + (errors.length > 1 ? ` (+${errors.length - 1} more)` : '') };
  const { run, regraded } = regrade(value as Run, skill);
  return { record: { file, runDay, run, ...(regraded ? { regraded } : {}) } };
}

/** Reads `<entry.path>/audits/` and nothing else. The record's own `repo` is never compared with `entry.path`. */
export function readRow(entry: RegistryEntry, skill: Skill): RowData {
  const row: RowData = { entry, state: 'no-run-record', runs: [], unreadable: [], mdOnly: 0 };
  if (!isDir(entry.path)) return { ...row, state: 'folder-not-found' };
  const audits = join(entry.path, 'audits');
  let names: string[];
  try {
    names = readdirSync(audits);
  } catch {
    return row;
  }
  const regular = new Map<string, { mtimeMs: number; size: number; day: string; ext: string }>();
  for (const name of names.sort()) {
    const m = RECORD_RE.exec(name);
    if (!m) continue;
    try {
      const st = lstatSync(join(audits, name));
      if (st.isFile()) regular.set(name, { mtimeMs: st.mtimeMs, size: st.size, day: m[1], ext: m[2] });
    } catch {
      // vanished between readdir and lstat
    }
  }
  const stems = new Set<string>();
  for (const [name, info] of regular) if (info.ext === 'json') stems.add(name.slice(0, -'.json'.length));
  for (const [name, info] of regular) {
    if (info.ext === 'md') {
      if (!stems.has(name.slice(0, -'.md'.length))) row.mdOnly += 1;
      continue;
    }
    const path = join(audits, name);
    const key = `${path}\0${info.mtimeMs}\0${info.size}`;
    let parsed = memo.get(key);
    if (!parsed) {
      parsed = parse(name, path, info.day, skill);
      memo.set(key, parsed);
    }
    if ('record' in parsed) row.runs.push(parsed.record);
    else row.unreadable.push({ file: name, cause: parsed.cause });
  }
  row.runs.sort((a, b) => (a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0));
  if (row.runs.length > 0) row.state = 'ok';
  return row;
}
