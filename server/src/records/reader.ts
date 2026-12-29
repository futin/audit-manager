import { lstatSync, readFileSync, readdirSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';

import type { FolderState, RegistryEntry, RowState, Run, RunRecord } from '../../../shared/types';
import { errorCode, isAbsent } from '../fs-absent';
import type { Skill } from '../skill/skill';
import { regrade } from './regrade';

export type RowData = {
  entry: RegistryEntry;
  state: RowState;
  runs: RunRecord[];
  unreadable: { file: string; cause: string }[];
  /** The first of `unreadable` that failed at its read and not at its content: a run missing from `runs` may be the one in it. */
  failedRead: { file: string; cause: string } | null;
  mdOnly: number;
};

/** What a file's bytes say, good or bad: the same for as long as the file is the same, so it is memoised. */
type Parsed = { record: RunRecord } | { cause: string };
/** The file could not be read at all (EACCES, EMFILE, an I/O error): it says nothing about the bytes and may pass by itself, so it is never memoised. */
type Unread = { cause: string; transient: true };

/**
 * Parsed records by absolute path, held by `skills/audit/read-cache.mjs`: a rewritten file is read again and replaces its old entry under the same key, and a
 * failed read is not held, so the next read tries the file again. Bounded by liveness, not by count: `readRows` — the full read behind
 * `GET /api/rows` — drops every key it did not just read, so a deleted file or an unregistered repo falls out on the next full read and the map never holds
 * more than the live record count. (A count-capped LRU thrashes once the live records outnumber the cap: each read of a fixed-order pass evicts the entry the
 * next pass needs first.)
 */
const memo = new Map<string, unknown>();

/** The memo's current entry count. Tests read it. */
export const memoSize = (): number => memo.size;

const unreadFolder = (code: string): string => `could not read the folder — ${code}`;
const unreadFile = (code: string): string => `could not read the file — ${code}`;

function parse(file: string, path: string, runDay: string, skill: Skill): Parsed | Unread {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return { cause: unreadFile(errorCode(e)), transient: true };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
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

/** Whether a folder is at `path`: anything else there, such as a regular file, is not one. Settings' folder pill and the row's state both ask here. */
export function folderState(path: string): FolderState {
  try {
    return { state: statSync(path).isDirectory() ? 'found' : 'not-found' };
  } catch (e) {
    return isAbsent(e) ? { state: 'not-found' } : { state: 'unreadable', cause: unreadFolder(errorCode(e)) };
  }
}

/**
 * Reads `<entry.path>/audits/` and nothing else. The record's own `repo` is never compared with `entry.path` (a record merged from another machine carries that
 * machine's path), and the run day is the file name's date, never `run.date` (which is UTC). A folder or file that is there and cannot be read is named in
 * `unreadable`, never taken for a missing one. Never prunes the memo; `seen`, when given, collects every memo key this read touched, for `readRows`.
 */
export function readRow(entry: RegistryEntry, skill: Skill, seen?: Set<string>): RowData {
  const row: RowData = { entry, state: 'no-run-record', runs: [], unreadable: [], failedRead: null, mdOnly: 0 };
  /** The row when a whole folder could not be read. */
  const unread = (file: string, cause: string): RowData => {
    const failure = { file, cause };
    return { ...row, state: 'unreadable', unreadable: [failure], failedRead: failure };
  };
  const folder = folderState(entry.path);
  if (folder.state === 'not-found') return { ...row, state: 'folder-not-found' };
  if (folder.state === 'unreadable') return unread(entry.path, folder.cause);
  const audits = join(entry.path, 'audits');
  let names: string[];
  try {
    names = readdirSync(audits);
  } catch (e) {
    if (isAbsent(e)) return row;
    return unread('audits/', unreadFolder(errorCode(e)));
  }
  // By name: a regular file with its stat, or a record whose stat failed, with the cause.
  const found = new Map<string, { st: Stats; day: string; ext: string } | { cause: string; ext: 'json' }>();
  for (const name of names.sort()) {
    // The skill's report-name grammar: the plain name, the same-day `-audit-2` and the legacy `-2-audit` (older merge-ledger renames).
    const report = skill.parseReportName(name);
    if (!report) continue;
    try {
      const st = lstatSync(join(audits, name));
      if (st.isFile()) found.set(name, { st, day: report.date, ext: report.ext });
    } catch (e) {
      // Gone between readdir and lstat: not there. Of the rest only a record matters, a report is never read here.
      if (!isAbsent(e) && report.ext === 'json') found.set(name, { cause: unreadFile(errorCode(e)), ext: report.ext });
    }
  }
  const stems = new Set<string>();
  for (const [name, info] of found) if (info.ext === 'json') stems.add(name.slice(0, -'.json'.length));
  for (const [name, info] of found) {
    if (info.ext === 'md') {
      if (!stems.has(name.slice(0, -'.md'.length))) row.mdOnly += 1;
      continue;
    }
    const path = join(audits, name);
    seen?.add(path);
    if ('cause' in info) {
      row.failedRead ??= { file: name, cause: info.cause };
      row.unreadable.push({ file: name, cause: info.cause });
      continue;
    }
    const parsed = skill.readCache.cachedRead<Parsed | Unread>(memo, path, info.st, () => parse(name, path, info.day, skill));
    if ('record' in parsed) row.runs.push(parsed.record);
    else {
      if ('transient' in parsed) row.failedRead ??= { file: name, cause: parsed.cause };
      row.unreadable.push({ file: name, cause: parsed.cause });
    }
  }
  row.runs.sort((a, b) => (a.run.runId < b.run.runId ? -1 : a.run.runId > b.run.runId ? 1 : 0));
  if (row.runs.length > 0) row.state = 'ok';
  else if (row.failedRead) row.state = 'unreadable';
  return row;
}
