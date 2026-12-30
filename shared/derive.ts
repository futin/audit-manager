// Pure derived values shared by the server and the client: no Node imports.
import type { Counts, Finding, FindingStatus, Mode, NewParts, Run } from './types';

/** Whether each status is still open. A `Record` so a new `FindingStatus` fails to compile until it is classified here. */
const IS_OPEN: Record<FindingStatus, boolean> = {
  new: true,
  'still-open': true,
  'carried-unchanged': true,
  'carried-deferred': true,
  'carried-not-run': true,
  resolved: false,
  refuted: false
};

/** The open statuses: what `openCounts` counts and the Trends aging list holds. */
export const OPEN_STATUSES: ReadonlySet<FindingStatus> = new Set((Object.keys(IS_OPEN) as FindingStatus[]).filter((s) => IS_OPEN[s]));
const DAY_MS = 86_400_000;

/** The skill's `isNotRequested` (`skills/audit/run-schema.mjs`), which the client cannot import: trimmed, case-insensitive; a server test pins it to the skill's constant. */
export function isNotRequested(reason: string): boolean {
  return reason.trim().toLowerCase() === 'not requested';
}

/** `cost.auditors.inputTotal + cost.skeptics.inputTotal`; null when the record has no cost (imported records). */
export function inputTokensOf(run: Run): number | null {
  const cost = run.cost;
  return cost ? cost.auditors.inputTotal + cost.skeptics.inputTotal : null;
}

/** Open findings (new, still-open, carried-unchanged, carried-deferred, carried-not-run) counted once each by severity, however many dimensions they name. */
export function openCounts(findings: readonly Finding[]): Counts {
  const counts: Counts = { C: 0, I: 0, M: 0 };
  for (const f of findings) {
    if (!OPEN_STATUSES.has(f.status)) continue;
    if (f.severity === 'Critical') counts.C += 1;
    else if (f.severity === 'Important') counts.I += 1;
    else counts.M += 1;
  }
  return counts;
}

/** Open findings that name `dim`, by severity: a finding naming several dimensions counts for each of them, as `grade.mjs` counts it. */
export function openCountsFor(findings: readonly Finding[], dim: string): Counts {
  return openCounts(findings.filter((f) => f.dimensions.includes(dim)));
}

/** The parts of the `new` findings, as the markdown report counts them (`skills/audit/render-report.mjs`): a keyed one is a script's, whatever else it has. */
export function countNewParts(findings: readonly Finding[]): NewParts {
  const parts: NewParts = { introduced: 0, older: 0, script: 0, undated: 0 };
  for (const f of findings) {
    if (f.status !== 'new') continue;
    parts[f.key ? 'script' : (f.origin ?? 'undated')] += 1;
  }
  return parts;
}

/** `countNewParts`, or null when no `new` finding has an origin: the run cannot tell new from old, which is not the same as "0 introduced". */
export function newParts(findings: readonly Finding[]): NewParts | null {
  return findings.some((f) => f.status === 'new' && f.origin) ? countNewParts(findings) : null;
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

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day as `YYYY-MM-DD`: `2026-13-01`, `2026-02-30` and `2025-02-29` are not. Compares UTC fields, so it never throws on bad input. */
export function isDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Whole days from `a` to `b`, both `YYYY-MM-DD`, as UTC midnights so a DST change never shifts the count. */
export function daysBetween(a: string, b: string): number {
  return Math.round((utc(b) - utc(a)) / DAY_MS);
}

export function addDays(day: string, n: number): string {
  return new Date(utc(day) + n * DAY_MS).toISOString().slice(0, 10);
}
