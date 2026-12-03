import type { Counts, Severity } from '../../../shared/types';

const COUNTS = [
  ['C', 'Critical', 'c'],
  ['I', 'Important', 'i'],
  ['M', 'Minor', '']
] as const;

/** `N C` `N I` `N M` chips, each titled with its severity; a zero chip is outlined and muted. */
export function SeverityCounts({ counts, size = 'md' }: { counts: Counts; size?: 'md' | 'lg' }) {
  return (
    <span className="sev">
      {COUNTS.map(([k, title, tone]) => (
        <span key={k} className={['sv', counts[k] === 0 ? 'z' : tone, size === 'lg' && 'lg'].filter(Boolean).join(' ')} title={title}>
          {counts[k]} {k}
        </span>
      ))}
    </span>
  );
}

const TONE: Record<Severity, string> = { Critical: 'sv lg r', Important: 'sv lg a', Minor: 'sv lg' };

/** One finding's severity: Critical red, Important amber, Minor neutral. */
export function SeverityChip({ severity }: { severity: Severity }) {
  return <span className={TONE[severity]}>{severity}</span>;
}
