import type { Finding, FindingStatus, NewParts, Run, Severity } from '../../../shared/types';

export type Tab = 'new' | 'open' | 'resolved' | 'refuted';
/** A list row: a finding, or an auditor line the skill could not parse (listed under Refuted, no severity). */
export type Row = { kind: 'finding'; finding: Finding } | { kind: 'unparsed'; text: string };

export const TABS: readonly Tab[] = ['new', 'open', 'resolved', 'refuted'];
const SEVERITIES: readonly Severity[] = ['Critical', 'Important', 'Minor'];

export function tabOf(status: FindingStatus): Tab {
  if (status === 'new' || status === 'resolved' || status === 'refuted') return status;
  return 'open';
}

export type Verdict = 'refuted' | 'census' | 'none' | 'auditor' | 'carried' | 'docs-sync' | 'tests-sync' | 'deps' | 'closed' | 'upheld';

/** Row chip, modal tile and tone per verdict. */
export const VERDICT: Record<Verdict, { chip: string | null; tile: string; tone: 'red' | 'green' | 'neutral' }> = {
  refuted: { chip: '✕ refuted', tile: 'Refuted', tone: 'red' },
  census: { chip: 'census-verified', tile: 'Census-verified', tone: 'neutral' },
  none: { chip: 'not verified', tile: 'Not verified', tone: 'neutral' },
  auditor: { chip: null, tile: 'Re-checked by its auditor', tone: 'neutral' },
  carried: { chip: null, tile: 'Not re-checked', tone: 'neutral' },
  'docs-sync': { chip: null, tile: 'Docs-sync', tone: 'neutral' },
  'tests-sync': { chip: null, tile: 'Tests-sync', tone: 'neutral' },
  deps: { chip: null, tile: 'Dependencies', tone: 'neutral' },
  closed: { chip: null, tile: 'Closed', tone: 'neutral' },
  upheld: { chip: '✓ upheld', tile: 'Upheld', tone: 'green' },
};

/**
 * First match wins; the text is matched trimmed and case-sensitive, as the skill writes it. A resolved finding's other text is never a refutation.
 * The census settle prefixes are the texts `skills/audit/census-findings.mjs` writes (`docsSettle`, `testsSettle`, the `deps` source's, the
 * `<source>: duplicate of …` line and `left docs scope (…)`), documented in `docs/subsystems/run-json.md`'s `verification` row; a new census source needs its prefix here.
 */
export function verdictOf(f: Pick<Finding, 'status' | 'verification'>): Verdict {
  if (f.status === 'refuted') return 'refuted';
  const t = (f.verification ?? '').trim();
  if (t === 'census-verified') return 'census';
  if (t === '' || t === 'unverified') return 'none';
  if (t === 're-checked by its auditor') return 'auditor';
  if (t.startsWith('not re-checked')) return 'carried';
  if (t.startsWith('docs-sync') || t.startsWith('left docs scope')) return 'docs-sync';
  if (t.startsWith('tests-sync')) return 'tests-sync';
  if (t.startsWith('deps:')) return 'deps';
  return f.status === 'resolved' ? 'closed' : 'upheld';
}

/** A census coverage row: a plan source below the tests-sync threshold (`tests-sync:<source>`), or the one for coverage that is not current (`tests-stamp`). */
export const isCoverageRow = (f: Pick<Finding, 'key'>): boolean => f.key?.startsWith('tests-sync:') === true || f.key === 'tests-stamp';

/** The tag of a finding that stands for many files; null for any other. */
export const filesText = (f: Pick<Finding, 'standsFor'>): string | null =>
  f.standsFor === undefined ? null : `${f.standsFor} ${f.standsFor === 1 ? 'file' : 'files'}`;

/** What a `new` finding's `origin` adds to its status, short (row) and long (dialog). */
const ORIGIN_SHORT = { introduced: ' · introduced', older: ' · older code' } as const;
const ORIGIN_LONG = { introduced: ' · introduced since the last audit', older: ' · in older code' } as const;

/** The parts of New other than introduced, as the board words them; a part of zero is not named. */
export function otherNewWords(p: NewParts): string[] {
  const others: [number, string][] = [[p.older, 'in older code'], [p.script, 'filed by a script'], [p.undated, 'not dated']];
  return others.filter(([n]) => n > 0).map(([n, words]) => `${n} ${words}`);
}

/** The parts of New as the line under the tabs says them: introduced always, in the stronger ink; any other part only when it is not zero. */
export function newSplitText(p: NewParts): { introduced: string; rest: string } {
  return { introduced: `${p.introduced} introduced since the last audit`, rest: otherNewWords(p).map((words) => ` · ${words}`).join('') };
}

/** The Verification block's text. */
export function verificationText(f: Finding): string {
  const v = verdictOf(f);
  if (v === 'census') return 'Measured by the census script, not an LLM claim.';
  if (v === 'none') return f.severity === 'Minor' ? 'Not verified — skeptics check Critical and Important findings only.' : 'Not verified.';
  return (f.verification ?? '').trim();
}

/** The row tag. */
export function statusShort(f: Finding): string {
  if (f.status === 'new' && f.origin) return `new${ORIGIN_SHORT[f.origin]}`;
  switch (f.status) {
    case 'still-open':
      return 're-checked';
    case 'carried-deferred':
    case 'carried-unchanged':
    case 'carried-not-run':
      return 'carried';
    default:
      return f.status;
  }
}

/** The modal header's status. */
export function statusLong(f: Finding): string {
  switch (f.status) {
    case 'new':
      return `new in this run${f.origin ? ORIGIN_LONG[f.origin] : ''}`;
    case 'still-open':
      return 'still open · re-checked';
    case 'carried-unchanged':
      return 'still open · file unchanged';
    case 'carried-deferred':
      return "still open · over this run's read budget";
    case 'carried-not-run':
      return `still open · ${f.reason || 'dimension not run'}`;
    case 'resolved':
      return 'resolved since last audit';
    case 'refuted':
      return 'refuted by skeptic';
  }
}

/** The dimension filter: a dimension id, or null for All. */
export type DimFilter = string | null;

/** One tab's rows, narrowed to a dimension; the unparsed lines belong to All only. */
export function filteredRows(run: Run, tab: Tab, dim: DimFilter): Row[] {
  if (dim === null) return tabRows(run, tab);
  return tabRows(run, tab).filter((r) => r.kind === 'finding' && r.finding.dimensions.includes(dim));
}

export function filteredCounts(run: Run, dim: DimFilter): Record<Tab, number> {
  return Object.fromEntries(TABS.map((t) => [t, filteredRows(run, t, dim).length])) as Record<Tab, number>;
}

/** The dimensions with at least one finding of any status, in `order`. */
export function findingDims(run: Run, order: string[]): string[] {
  return order.filter((d) => run.findings.some((f) => f.dimensions.includes(d)));
}

/**
 * The filter a page opens on when its address names `dim`: that dimension, or All when no finding of the run has it or when the finding the address opens is
 * outside it (the dialog walks the list as filtered, so the finding must be in it).
 */
export function openingDim(run: Run, order: string[], dim: string | undefined, findingId: string | undefined): DimFilter {
  if (dim === undefined || !findingDims(run, order).includes(dim)) return null;
  const f = run.findings.find((x) => x.id === findingId);
  return f && !f.dimensions.includes(dim) ? null : dim;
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

/**
 * The tab to show under a dimension filter: `tab` while it has rows there, else the first that has, else `tab`. A run that did not measure a dimension carries
 * its findings, so they are all under Still open while New holds only other dimensions' rows.
 */
export function tabUnder(run: Run, dim: DimFilter, tab: Tab): Tab {
  const counts = filteredCounts(run, dim);
  return counts[tab] > 0 ? tab : (TABS.find((t) => counts[t] > 0) ?? tab);
}

/** The tab a page opens on when its address names no tab: the open finding's own, else the first with rows under the filter it opens on (`openingDim`). */
export function openingTab(run: Run, findingId: string | undefined, dim: DimFilter): Tab {
  const f = run.findings.find((x) => x.id === findingId);
  return f ? tabOf(f.status) : tabUnder(run, dim, 'new');
}
