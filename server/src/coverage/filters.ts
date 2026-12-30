import { BadRequestException } from '@nestjs/common';

import {
  type CoverageFilters, type CoverageRange, CONFIDENCES, CURRENT_SIGNALS, FILE_SORTS, PLAN_BUCKETS, SIGNAL_CODES, VERSION_MODES
} from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';

/** Query validation of the coverage routes: every value is checked against a whitelist or a range before anything reads the database. */

export type Query = Record<string, unknown>;

export const badFilter = (message: string) => new BadRequestException({ message, code: ERROR_CODES.badFilter });

/** The parameters `route` accepts, each given at most once. Anything else, a `path` selector included, is refused. */
export function strings(query: Query, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (!keys.includes(key)) throw badFilter('Unknown filter.');
    if (typeof value !== 'string') throw badFilter(`Give ${key} once.`);
    out[key] = value;
  }
  return out;
}

export function integer(value: string | undefined, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9]\d{0,8})$/.test(value) || Number(value) < min || Number(value) > max) throw badFilter(`${name} must be ${min} to ${max}.`);
  return Number(value);
}

export function oneOf<T extends string>(value: string | undefined, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw badFilter(`Unknown ${name}.`);
  return value as T;
}

/** An id the client echoes back; it is only ever compared by equality. */
export function id(value: string | undefined, name: string): string | undefined {
  if (value !== undefined && (value.length === 0 || value.length > 200)) throw badFilter(`Bad ${name}.`);
  return value;
}

export const SUMMARY_KEYS = ['last', 'loop', 'dim', 'shard', 'agent', 'confidence', 'attempts', 'verification', 'versions'] as const;

/** The range and filters every route but `/next` shares. `dims` is the skill's `DIMENSIONS`. */
export function coverageQuery(params: Record<string, string>, dims: readonly string[]): { range: CoverageRange; filters: CoverageFilters } {
  const flag = (name: string) => {
    const value = oneOf(params[name], name, ['0', '1']);
    return value === undefined ? undefined : value === '1';
  };
  const range: CoverageRange = { last: integer(params.last, 'last', 1, 50), loop: id(params.loop, 'loop') };
  const filters: CoverageFilters = {
    dim: oneOf(params.dim, 'dimension', dims),
    shard: integer(params.shard, 'shard', 1, 999_999_999),
    agent: id(params.agent, 'agent'),
    confidence: oneOf(params.confidence, 'confidence', CONFIDENCES),
    attempts: flag('attempts'),
    verification: flag('verification'),
    versions: oneOf(params.versions, 'versions', VERSION_MODES)
  };
  const ranged = range.last !== undefined || range.loop !== undefined;
  if (range.last !== undefined && range.loop !== undefined) throw badFilter('Choose last or loop.');
  if (filters.shard !== undefined && filters.dim === undefined) throw badFilter('A shard needs its dimension.');
  if (filters.agent !== undefined && filters.shard !== undefined) throw badFilter('Choose an agent or a shard.');
  if (filters.agent !== undefined && ranged) throw badFilter('An agent belongs to one run.');
  return { range, filters };
}

const PAGE_KEYS = ['offset', 'limit'] as const;
export const FILES_KEYS = [...SUMMARY_KEYS, ...PAGE_KEYS, 'q', 'signal', 'sort'] as const;
export const FILE_KEYS = [...SUMMARY_KEYS, ...PAGE_KEYS, 'file', 'lo', 'hi'] as const;
/** `/file/source` takes the version key, and the range that resolves it as `/file` does. */
export const SOURCE_KEYS = ['last', 'loop', 'file'] as const;
/** `/next` filters the saved plan alone: the range and read filters of the other routes do not apply to it. */
export const NEXT_KEYS = [...PAGE_KEYS, 'dim', 'shard', 'bucket'] as const;

/** Current coverage selects no run, so it takes none of the range or read filters. */
export const CURRENT_FILES_KEYS = [...PAGE_KEYS, 'dim', 'q', 'signal', 'sort'] as const;
export const CURRENT_FILE_KEYS = [...PAGE_KEYS, 'file', 'lo', 'hi'] as const;
export const CURRENT_SOURCE_KEYS = ['file'] as const;

const MAX_LINE = 999_999_999;
const MAX_SEARCH = 500;
const VERSION_KEY = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9]\d{0,8})$/;

const pageQuery = (params: Record<string, string>) => ({
  offset: integer(params.offset, 'offset', 0, MAX_LINE) ?? 0,
  limit: integer(params.limit, 'limit', 1, 250) ?? 100
});

/** `q` is matched as literal text against the listed paths; it never reaches SQL or the filesystem. */
function listQuery(params: Record<string, string>) {
  const q = params.q;
  if (q !== undefined && q.length > MAX_SEARCH) throw badFilter('That search is too long.');
  return { ...pageQuery(params), q, sort: oneOf(params.sort, 'sort', FILE_SORTS) };
}

export const filesQuery = (params: Record<string, string>) => ({ ...listQuery(params), signal: oneOf(params.signal, 'signal', SIGNAL_CODES) });

export const currentFilesQuery = (params: Record<string, string>, dims: readonly string[]) => ({
  ...listQuery(params), signal: oneOf(params.signal, 'signal', CURRENT_SIGNALS), dim: oneOf(params.dim, 'dimension', dims)
});

/** The file is named by its version key `<evidenceId>:<fileId>`, never by a path. */
export function versionKeyQuery(params: Record<string, string>) {
  const key = VERSION_KEY.exec(params.file ?? '');
  if (!key) throw badFilter('Name the file by its version key.');
  return { e: key[1], fileId: Number(key[2]) };
}

/** `lo` and `hi` select the events whose ranges intersect them. */
export function fileQuery(params: Record<string, string>) {
  const key = versionKeyQuery(params);
  const lo = integer(params.lo, 'lo', 1, MAX_LINE);
  const hi = integer(params.hi, 'hi', 1, MAX_LINE);
  if (lo !== undefined && hi !== undefined && lo > hi) throw badFilter('lo must not pass hi.');
  return { ...pageQuery(params), ...key, lo, hi };
}

export function nextQuery(params: Record<string, string>, dims: readonly string[]) {
  const query = {
    ...pageQuery(params),
    dim: oneOf(params.dim, 'dimension', dims),
    shard: integer(params.shard, 'shard', 1, MAX_LINE),
    bucket: oneOf(params.bucket, 'bucket', [...PLAN_BUCKETS, 'picked'] as const)
  };
  if (query.shard !== undefined && query.dim === undefined) throw badFilter('A shard needs its dimension.');
  return query;
}
