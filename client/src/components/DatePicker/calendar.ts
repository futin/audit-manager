// Pure calendar maths on `YYYY-MM-DD` strings. Every step goes through UTC so a DST change in the local zone can never shift a day.

const DAY_MS = 86_400_000;

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** Parse `YYYY-MM-DD` into `{ y, m (1-12), d }`. */
export function parseDay(day: string): { y: number; m: number; d: number } {
  const [y, m, d] = day.split('-').map(Number);
  return { y, m, d };
}

export function formatDay(y: number, m: number, d: number): string {
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}

const toUtc = (day: string) => {
  const { y, m, d } = parseDay(day);
  return Date.UTC(y, m - 1, d);
};

const fromUtc = (ms: number) => {
  const dt = new Date(ms);
  return formatDay(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
};

/** The day `n` calendar days after `day` (negative: before). */
export function shiftDay(day: string, n: number): string {
  return fromUtc(toUtc(day) + n * DAY_MS);
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The same day of month `n` months later, clamped to the target month's length (31 Jan + 1 month = 28 Feb). */
export function shiftMonth(day: string, n: number): string {
  const { y, m, d } = parseDay(day);
  const index = y * 12 + (m - 1) + n;
  const ny = Math.floor(index / 12);
  const nm = (index % 12 + 12) % 12 + 1;
  return formatDay(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

/** 6 rows of 7 days, Monday first, `month` is 1-12. Days of the neighbouring months fill the first and last rows. */
export function monthGrid(year: number, month: number): string[][] {
  const first = formatDay(year, month, 1);
  const mondayOffset = (new Date(toUtc(first)).getUTCDay() + 6) % 7;
  const start = shiftDay(first, -mondayOffset);
  return Array.from({ length: 6 }, (_, r) => Array.from({ length: 7 }, (_, c) => shiftDay(start, r * 7 + c)));
}

/** Number of days from `from` to `to`, both included. */
export function rangeLength(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS) + 1;
}

const short = (day: string) => {
  const { m, d } = parseDay(day);
  return `${d} ${MONTH_NAMES[m - 1].slice(0, 3)}`;
};

/** `12 Nov – 29 Nov · 18 days` */
export function formatRange(from: string, to: string): string {
  const n = rangeLength(from, to);
  return `${short(from)} – ${short(to)} · ${n} ${n === 1 ? 'day' : 'days'}`;
}

/** `Friday, 27 November 2026` — the accessible name of a grid cell. */
export function fullDate(day: string): string {
  const { y, m, d } = parseDay(day);
  const weekday = WEEKDAY_NAMES[(new Date(toUtc(day)).getUTCDay() + 6) % 7];
  return `${weekday}, ${d} ${MONTH_NAMES[m - 1]} ${y}`;
}

/** The browser's local date. */
export function localToday(): string {
  const now = new Date();
  return formatDay(now.getFullYear(), now.getMonth() + 1, now.getDate());
}
