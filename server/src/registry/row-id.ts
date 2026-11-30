import { createHash } from 'node:crypto';

/** The opaque row id the API hands out for a registered folder: the first 12 hex chars of sha256 of its path. */
export function rowId(path: string): string {
  return createHash('sha256').update(path).digest('hex').slice(0, 12);
}
