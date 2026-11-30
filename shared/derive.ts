// Pure derived values shared by the server and the client: no Node imports.
import type { Counts, Finding, Mode, Run } from './types';

const OPEN = new Set(['new', 'still-open', 'carried-unchanged', 'carried-not-run']);
const DAY_MS = 86_400_000;

/** Open findings (new, still-open, carried-unchanged, carried-not-run) counted once each by severity, however many dimensions they name. */
export function openCounts(findings: readonly Finding[]): Counts {
  const counts: Counts = { C: 0, I: 0, M: 0 };
  for (const f of findings) {
    if (!OPEN.has(f.status)) continue;
    if (f.severity === 'Critical') counts.C += 1;
    else if (f.severity === 'Important') counts.I += 1;
    else counts.M += 1;
  }
  return counts;
}

/** `order` is the skill's `DIMENSIONS`; `fullDims` follow it, not the record's key order. */
export function modeOf(run: Run, order: readonly string[]): Mode {
  const tier = run.tier ?? null;
  const mode = run.mode ?? {};
  const keys = Object.keys(mode);
  if (tier === 'quick' || keys.length === 0) return { tier, label: null, fullDims: fullOf(mode, order) };
  const label = keys.every((k) => mode[k]?.mode === 'full') ? 'full' : 'incremental';
  return { tier, label, fullDims: fullOf(mode, order) };
}

function fullOf(mode: NonNullable<Run['mode']>, order: readonly string[]): Mode['fullDims'] {
  return order.filter((d) => mode[d]?.mode === 'full').map((dim) => (mode[dim]?.reason ? { dim, reason: mode[dim].reason } : { dim }));
}

/** `quick`, `deep · incremental`, `deep · full`, a lone tier or label, or `–` when the record has neither. */
export function tierMode(m: Mode): string {
  if (m.tier === 'quick') return 'quick';
  if (m.tier && m.label) return `${m.tier} · ${m.label}`;
  return m.tier ?? m.label ?? '–';
}

/** Which dimensions ran full inside an incremental run, and why; empty for any other label. */
export function modeNote(m: Mode): string {
  if (m.label !== 'incremental') return '';
  return m.fullDims.map((d) => (d.reason ? `${d.dim} ran full — ${d.reason}` : `${d.dim} ran full`)).join('; ');
}

export const GRADE_ORDER: readonly string[] = ['F', 'D', 'C', 'B', 'A'];

/** Index in `GRADE_ORDER`; -1 for null, undefined or an unknown letter. */
export function gradeIndex(g: string | null | undefined): number {
  return g ? GRADE_ORDER.indexOf(g) : -1;
}

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Whole days from `a` to `b`, both `YYYY-MM-DD`, as UTC midnights so a DST change never shifts the count. */
export function daysBetween(a: string, b: string): number {
  return Math.round((utc(b) - utc(a)) / DAY_MS);
}

export function addDays(day: string, n: number): string {
  return new Date(utc(day) + n * DAY_MS).toISOString().slice(0, 10);
}
