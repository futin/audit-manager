import type { Band, Bucket } from '../../../../shared/coverage';
import { count } from './words';

/** What the one-file page reads off a version's bands: they come ordered, without gaps, over every line. Nothing here depends on what is on screen. */

export function bucketOf(occurrences: number | null): Bucket {
  if (occurrences === null) return 'unknown';
  if (occurrences === 0) return '0';
  if (occurrences === 1) return '1';
  if (occurrences <= 3) return '2-3';
  return occurrences <= 9 ? '4-9' : '10+';
}

/** The index of the band holding `line`, or of the first one after it. */
function indexOf(bands: Band[], line: number): number {
  let lo = 0;
  let hi = bands.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bands[mid].hi < line) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function bandAt(bands: Band[], line: number): Band | undefined {
  const band = bands[indexOf(bands, line)];
  return band && band.lo <= line ? band : undefined;
}

export function tally(bands: Band[]): { read: number; never: number; unknown: number; repeats: number } {
  const sums = { read: 0, never: 0, unknown: 0, repeats: 0 };
  for (const { lo, hi, occurrences } of bands) {
    const n = hi - lo + 1;
    if (occurrences === null) sums.unknown += n;
    else if (occurrences === 0) sums.never += n;
    else {
      sums.read += n;
      sums.repeats += n * (occurrences - 1);
    }
  }
  return sums;
}

/** The suffix of a bucket's classes: `cv-b*` on a count cell and the rail, `lx-t*` on a row. */
export const TINT: Record<Bucket, string> = { '0': '0', '1': '1', '2-3': '2', '4-9': '4', '10+': '10', unknown: 'u' };

export type RailSegment = { bucket: Bucket; rows: number };

/**
 * The whole file in at most `height` pixel rows, equal neighbours merged. A row with any unread line is never-read, so a short gap in a long file stays
 * visible; else it takes its highest count, and it is unknown only when every line of it is.
 */
export function railBuckets(bands: Band[], lines: number, height: number): RailSegment[] {
  const rows = Math.min(lines, Math.max(height, 0));
  const segments: RailSegment[] = [];
  let from = 0;
  for (let row = 0; row < rows; row++) {
    const first = Math.floor((row * lines) / rows) + 1;
    const last = Math.floor(((row + 1) * lines) / rows);
    while (from < bands.length && bands[from].hi < first) from++;
    let most: number | null = null;
    for (let i = from; i < bands.length && bands[i].lo <= last; i++) {
      const n = bands[i].occurrences;
      if (n === null) continue;
      most = n === 0 ? 0 : Math.max(most ?? 0, n);
      if (n === 0) break;
    }
    const bucket = bucketOf(most);
    const previous = segments[segments.length - 1];
    if (previous?.bucket === bucket) previous.rows++;
    else segments.push({ bucket, rows: 1 });
  }
  return segments;
}

/** The first lines of the passages whose every line passes, neighbouring bands joined. */
export function passages(bands: Band[], passes: (occurrences: number | null) => boolean): number[] {
  return bands.filter((b, i) => passes(b.occurrences) && !(i > 0 && passes(bands[i - 1].occurrences))).map((b) => b.lo);
}

export type Selection = { lo: number; hi: number };

export const between = (a: number, b: number): Selection => ({ lo: Math.min(a, b), hi: Math.max(a, b) });

/** “500” or “500-620”, either way round, held inside the file; null for anything else. */
export function parseGoTo(text: string, lines: number): Selection | null {
  const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+)\s*)?$/.exec(text);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2] ?? match[1]);
  if (a < 1 || b < 1 || lines < 1) return null;
  return between(Math.min(a, lines), Math.min(b, lines));
}

/** “13×”, “~2×” for inferred reads only, “0” for never read, “?” where evidence is missing. */
export function countText(band: Band | undefined): string {
  if (!band || band.occurrences === null) return '?';
  return band.occurrences === 0 ? '0' : `${band.inferred ? '~' : ''}${count(band.occurrences)}×`;
}

const READERS_SHOWN = 3;

/** The hover line. `audits` adds how many audits read the line, which only Coverage's sum over several says anything about. */
export function lineTip(band: Band | undefined, audits: boolean): string {
  if (!band || band.occurrences === null) return 'reads unknown';
  if (band.occurrences === 0) return 'never read';
  const named = band.readers.slice(0, READERS_SHOWN).map((r) => (r.occurrences > 1 ? `${r.reader} ×${count(r.occurrences)}` : r.reader));
  const more = band.readers.length - named.length;
  return [
    `read ${countText(band)}`,
    band.inferred && 'inferred',
    `${named.join(', ')}${more > 0 ? ` +${more}` : ''}`,
    audits && `${count(band.runs)} ${band.runs === 1 ? 'audit' : 'audits'}`
  ].filter(Boolean).join(' · ');
}

/** East Asian wide and full-width characters of the basic plane. Those past it are two UTF-16 units, so they already count as two. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

/** How many `ch` a line of code takes: a tab is four, a wide character two. */
export function columns(line: string): number {
  return line.length + 3 * (line.split('\t').length - 1) + (line.match(WIDE)?.length ?? 0);
}
