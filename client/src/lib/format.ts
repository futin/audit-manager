import { formatDay } from './dates';

/** `950`, `66.7K`, `17.3M`: one decimal; a K value that rounds to 1000.0 moves to M. */
export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  const k = Math.round(n / 100) / 10;
  if (k < 1000) return `${k.toFixed(1)}K`;
  return `${(Math.round(n / 100000) / 10).toFixed(1)}M`;
}

const RUN_ID = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})-([0-9a-f]{7}|nogit)$/;
const IMPORTED = /^\d{8}T0000\d{2}-nogit$/;

/** The runId's UTC stamp as the browser's local `HH:MM`; null for an imported record or an id of another shape (docs/subsystems/board.md). */
export function runTime(runId: string): string | null {
  const m = RUN_ID.exec(runId);
  if (!m || IMPORTED.test(runId)) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const at = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/** `29 Nov 11:15`, or the day alone when the run has no time. */
export function dayTime(day: string, runId: string, today: string): string {
  const t = runTime(runId);
  return t ? `${formatDay(day, today)} ${t}` : formatDay(day, today);
}
