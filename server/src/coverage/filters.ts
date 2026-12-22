import { BadRequestException } from '@nestjs/common';

import { type CoverageFilters, type CoverageRange, CONFIDENCES, VERSION_MODES } from '../../../shared/coverage';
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
