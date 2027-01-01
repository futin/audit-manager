import { addDays, daysBetween } from '../../../shared/derive';
import type { DimCell } from '../../../shared/types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** The browser's local calendar day as `YYYY-MM-DD`; every "today" on the board comes from here. */
export function todayLocal(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Whole days from `day` to `until`, never below 0. */
export const ageOf = (day: string, until: string): number => Math.max(0, daysBetween(day, until));

export function isStale(runDay: string, staleDays: number, today: string): boolean {
  return daysBetween(runDay, today) > staleDays;
}

/**
 * Stale after, per dimension: the measured dimensions of a state measured more than `staleDays` ago (in the order given), and how many are measured.
 * A not-applicable or never-requested dimension is neither.
 */
export function staleDims(dims: Record<string, DimCell | null | undefined>, staleDays: number, today: string): { stale: string[]; measured: number } {
  const measured = Object.entries(dims).filter((e): e is [string, Extract<DimCell, { status: 'measured' }>] => e[1]?.status === 'measured');
  return { stale: measured.filter(([, c]) => isStale(c.runDay, staleDays, today)).map(([d]) => d), measured: measured.length };
}

/** The last 30 days, today included. */
export function last30(today: string): { from: string; to: string } {
  return { from: addDays(today, -29), to: today };
}

/** `27 Nov 2026`: the day with its year always, as the run picker's chip label draws it. */
export function formatDayFull(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** `27 Nov`, or `27 Nov 2025` when the year is not today's. */
export function formatDay(day: string, today: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const label = `${d} ${MONTHS[m - 1]}`;
  return y === Number(today.slice(0, 4)) ? label : `${label} ${y}`;
}
