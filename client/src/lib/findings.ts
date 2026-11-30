import type { Finding, FindingStatus, Run, Severity } from '../../../shared/types';

export type Tab = 'new' | 'open' | 'resolved' | 'refuted';
/** A list row: a finding, or an auditor line the skill could not parse (listed under Refuted, no severity). */
export type Row = { kind: 'finding'; finding: Finding } | { kind: 'unparsed'; text: string };

export const TABS: readonly Tab[] = ['new', 'open', 'resolved', 'refuted'];
const SEVERITIES: readonly Severity[] = ['Critical', 'Important', 'Minor'];

export function tabOf(status: FindingStatus): Tab {
  if (status === 'new' || status === 'resolved' || status === 'refuted') return status;
  return 'open';
}

/** The tag on a list row and in the detail panel. */
export function statusTag(f: Finding): string {
  switch (f.status) {
    case 'still-open':
      return 're-checked';
    case 'carried-unchanged':
      return 'carried — file unchanged';
    case 'carried-not-run':
      return f.reason ? `carried — ${f.reason}` : 'carried';
    default:
      return f.status;
  }
}

/** One tab's rows: findings grouped Critical, Important, Minor (report order inside a group); for Refuted, the unparsed lines follow. */
export function tabRows(run: Run, tab: Tab): Row[] {
  const mine = run.findings.filter((f) => tabOf(f.status) === tab);
  const rows: Row[] = SEVERITIES.flatMap((s) => mine.filter((f) => f.severity === s)).map((finding) => ({ kind: 'finding', finding }));
  if (tab === 'refuted') for (const text of run.unparsed ?? []) rows.push({ kind: 'unparsed', text });
  return rows;
}

export function tabCounts(run: Run): Record<Tab, number> {
  return Object.fromEntries(TABS.map((t) => [t, tabRows(run, t).length])) as Record<Tab, number>;
}

/** The first of New, Still open, Resolved, Refuted with any rows; null when there are none at all. */
export function initialTab(run: Run): Tab | null {
  return TABS.find((t) => tabRows(run, t).length > 0) ?? null;
}
