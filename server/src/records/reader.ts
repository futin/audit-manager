import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { RegistryEntry, Run, RunRecord } from '../../../shared/types';
import type { Skill } from '../skill/skill';
import { regrade } from './regrade';

export type RowData = {
  entry: RegistryEntry;
  state: 'ok' | 'no-run-record' | 'folder-not-found';
  runs: RunRecord[];
  unreadable: { file: string; cause: string }[];
  mdOnly: number;
};

type Parsed = { record: RunRecord } | { cause: string };

/**
 * Parsed records by absolute path, each stamped with the file's `mtimeMs` and `size`: a rewritten file has a new stamp, so it is read again and replaces
 * its old entry under the same key. Bounded by liveness, not by count: `readRows` — the full read behind `GET /api/rows` — drops every key it did not just
 * read, so a deleted file or an unregistered repo falls out on the next full read and the map never holds more than the live record count. (A count-capped
 * LRU thrashes once the live records outnumber the cap: each read of a fixed-order pass evicts the entry the next pass needs first.)
 */
const memo = new Map<string, { mtimeMs: number; size: number; parsed: Parsed }>();

/** The memo's current entry count. Tests read it. */
export const memoSize = (): number => memo.size;

function memoised(path: string, mtimeMs: number, size: number, parse: () => Parsed): Parsed {
  const hit = memo.get(path);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.parsed;
  const parsed = parse();
  memo.set(path, { mtimeMs, size, parsed });
  return parsed;
}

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
  let errors = skill.validateRun(value);
  if (errors.length === 0) errors = skill.state.validateState(value as Run);
  if (errors.length > 0) return { cause: errors[0] + (errors.length > 1 ? ` (+${errors.length - 1} more)` : '') };
  // A record past the validators can still make the skill throw. Regrade it and fold it once here, so the throw lands in this row's `unreadable` (and is
  // memoised) instead of escaping later from the per-request state fold, where it would 500 `GET /api/rows` for every repo.
  try {
    const { run, regraded } = regrade(value as Run, skill);
    skill.state.applyRun(null, run);
    return { record: { file, runDay, run, ...(regraded ? { regraded } : {}) } };
  } catch (e) {
    return { cause: `could not read the record — ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Reads every entry's row, then drops every memo key this pass did not read, so the memo holds only live records. */
export function readRows(entries: RegistryEntry[], skill: Skill): RowData[] {
  const seen = new Set<string>();
  const rows = entries.map((entry) => readRow(entry, skill, seen));
  for (const key of memo.keys()) if (!seen.has(key)) memo.delete(key);
  return rows;
}

/**
 * Reads `<entry.path>/audits/` and nothing else. The record's own `repo` is never compared with `entry.path` (a record merged from another machine carries that
 * machine's path), and the run day is the file name's date, never `run.date` (which is UTC). Never prunes the memo; `seen`, when given, collects every memo key
 * this read touched, for `readRows`.
 */
export function readRow(entry: RegistryEntry, skill: Skill, seen?: Set<string>): RowData {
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
    // The skill's report-name grammar: the plain name, the same-day `-audit-2` and the legacy `-2-audit` (older merge-ledger renames).
    const report = skill.parseReportName(name);
    if (!report) continue;
    try {
      const st = lstatSync(join(audits, name));
      if (st.isFile()) regular.set(name, { mtimeMs: st.mtimeMs, size: st.size, day: report.date, ext: report.ext });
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
    seen?.add(path);
    const parsed = memoised(path, info.mtimeMs, info.size, () => parse(name, path, info.day, skill));
    if ('record' in parsed) row.runs.push(parsed.record);
    else row.unreadable.push({ file: name, cause: parsed.cause });
  }
  row.runs.sort((a, b) => (a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0));
  if (row.runs.length > 0) row.state = 'ok';
  return row;
}
