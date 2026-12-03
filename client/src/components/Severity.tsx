import type { Counts, Severity } from '../../../shared/types';

const COUNTS = [
  ['C', 'Critical', 'c'],
  ['I', 'Important', 'i'],
  ['M', 'Minor', '']
] as const;

/** A count a record may lack or carry malformed (validateRun does not require C/I/M on a dimension): only an integer ≥ 0 is a number, anything else is null. */
const valid = (n: unknown): number | null => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null);

/**
 * `N C` `N I` `N M` chips, each titled with its severity; a zero chip is outlined and muted. A missing or malformed count draws `–` in an outlined chip, so a
 * record's own gaps never print "undefined".
 */
export function SeverityCounts({ counts, size = 'md' }: { counts: { [K in keyof Counts]?: number | null }; size?: 'md' | 'lg' }) {
  return (
    <span className="sev">
      {COUNTS.map(([k, title, tone]) => {
        const n = valid(counts[k]);
        return (
          <span key={k} className={['sv', n ? tone : 'z', size === 'lg' && 'lg'].filter(Boolean).join(' ')} title={title}>
            {n ?? '–'} {k}
          </span>
        );
      })}
    </span>
  );
}

const TONE: Record<Severity, string> = { Critical: 'sv lg r', Important: 'sv lg a', Minor: 'sv lg' };

/** One finding's severity: Critical red, Important amber, Minor neutral. */
export function SeverityChip({ severity }: { severity: Severity }) {
  return <span className={TONE[severity]}>{severity}</span>;
}
