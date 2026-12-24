import { useState, type ReactNode } from 'react';
import type { CoverageSummary, FileSort, SignalCode } from '../../../../shared/coverage';
import { compactNumber } from '../../lib/format';
import type { ReadsQuery } from '../../lib/route';
import { atLeast, count, percent } from './words';

export const SIGNAL_LABELS: [SignalCode, string][] = [
  ['missing_evidence', 'Missing evidence'],
  ['assigned_no_read', 'Assigned, no read'],
  ['overlap', 'Overlap'],
  ['repeated_within_agent', 'Repeated in agent'],
  ['outside_assignment', 'Outside assignment'],
  ['ledger_discrepancy', 'Ledger discrepancy'],
  ['reassigned_unchanged', 'Reassigned unchanged'],
  ['stuck', 'Stuck']
];
const TONE: Partial<Record<SignalCode, string>> = { missing_evidence: 'r', assigned_no_read: 'a', ledger_discrepancy: 'r' };

type Metric = 'touched' | 'unique' | 'repeats' | 'assigned' | 'tokens';

/** `380K` rather than `380.0K`. */
export const tokens = (n: number): string => compactNumber(n).replace('.0', '');
const tokenSum = (u: CoverageSummary['usage']) => u.input + u.cacheRead + u.cacheCreation + u.output;

/** The metric the list is set to by its signal and sort; null when it is set to neither's. */
function metricOf(signal: SignalCode | undefined, sort: FileSort): Metric | null {
  if (signal !== undefined) return signal === 'assigned_no_read' ? 'assigned' : null;
  return sort === 'repeats' ? 'repeats' : sort === 'coverage' ? 'touched' : null;
}

function MetricButton({ name, value, open, onClick, children }: { name: string; value: ReactNode; open: boolean; onClick(): void; children?: ReactNode }) {
  return (
    <button type="button" className={open ? 'rd-met on' : 'rd-met'} aria-expanded={open} onClick={onClick}>
      <span className="rd-met-h sm">
        <b>{name}</b>
        <span className="cv-sp" />
        <span>{value}</span>
      </span>
      {children}
    </button>
  );
}

const Bar = ({ share, tone = 'bL' }: { share: number; tone?: string }) => (
  <span className="bar cv-bar-lg">
    <i className={tone} style={{ width: `${(share * 100).toFixed(1)}%` }} />
  </span>
);

/** Said under a dimension: its counts never include them, whatever the toggle, so they are neither counted nor left out. */
const NO_DIMENSION = 'Verification agents belong to no dimension.';

/** What the Repeats total leaves out, or counts, under the two header toggles. */
function repeatsScope({ dim, attempts, verification }: ReadsQuery, left: CoverageSummary['excluded']): string {
  if (dim !== undefined) return `${attempts ? 'Counts retries.' : `Leaves out ${count(left.retryAgents)} retries.`} ${NO_DIMENSION}`;
  if (attempts && verification) return 'Counts retries and verification agents too.';
  const out = [!attempts && `${count(left.retryAgents)} retries`, !verification && `${count(left.skepticAgents)} verification agents`].filter(Boolean);
  const counted = attempts ? 'Counts retries. ' : verification ? 'Counts verification agents. ' : '';
  return `${counted}Leaves out ${out.join(' and ')}.`;
}

/** Whose messages the token total sums, and what the agents still left out used: `unknown` when one of those left no usage, so the figure is only a part. */
function tokensScope({ dim, attempts, verification }: ReadsQuery, more: number, unknown: boolean): string {
  const who = ['the accepted auditors', attempts && 'their retries', dim === undefined && verification && 'the verification agents'].filter((w): w is string => !!w);
  const from = who.length === 3 ? `${who[0]}, ${who[1]} and ${who[2]}` : who.join(' and ');
  const out = [!attempts && 'retries', dim === undefined && !verification && 'verification'].filter(Boolean).join(' and ');
  const used = unknown ? (more > 0 ? `at least ${tokens(more)} more` : 'an unknown amount more') : `${tokens(more)} more`;
  const rest = out && `${out[0].toUpperCase()}${out.slice(1)} used ${used}. `;
  return `From the messages of ${from}, once per agent. ${rest}${dim === undefined ? '' : `${NO_DIMENSION} `}Not a price, and not split by file.`;
}

type Props = { summary: CoverageSummary; query: ReadsQuery; go(patch: ReadsQuery): void };

/** One audit's totals and signals. A metric says what it counts and sets the files list to match. */
export function ReadsSummary({ summary, query, go }: Props) {
  const totals = summary.totals!;
  const { usage, allAttemptUsage, excluded } = summary;
  const { signal } = query;
  const [clicked, setClicked] = useState<Metric | null>(null);
  const set = metricOf(signal, query.sort ?? 'repeats');
  // Touched and unique lines sort the list the same way, and tokens not at all, so the address alone does not say which was picked.
  const open = clicked === 'tokens' || (clicked === 'unique' && set === 'touched') ? clicked : set;
  const bound = atLeast(totals.lowerBound);
  const { expected, complete } = totals.shards;
  const share = (n: number, of: number) => (of === 0 ? 0 : n / of);

  const pick = (metric: Metric) => {
    setClicked(metric);
    if (metric === 'touched' || metric === 'unique') go({ signal: undefined, sort: 'coverage' });
    else if (metric === 'repeats') go({ signal: undefined, sort: undefined });
    else if (metric === 'assigned') go({ signal: 'assigned_no_read' });
  };

  const parts: [string, number, string][] = [
    ['within an agent', totals.repeats.withinAgent, 'rd-p1'],
    ['between agents of a dimension', totals.repeats.betweenAgents, 'rd-p2'],
    ['across dimensions', totals.repeats.acrossDimensions, 'rd-p3']
  ];
  const used = tokenSum(usage);
  const signals = [...SIGNAL_LABELS.slice(1), SIGNAL_LABELS[0]];
  // Missing evidence leads once there is some.
  if (summary.signals.missing_evidence > 0) signals.unshift(signals.pop()!);
  const assigned = totals.assignedWithoutRead;
  // Targets of a shard with no usable transcript: nothing says whether they were opened.
  const untraced = assigned.targets - assigned.targetsWithTrace;

  return (
    <section className="pane cv-pane" aria-label="Summary">
      <span className="cv-pt">Summary</span>
      <div className={`rd-note sm ${totals.lowerBound ? 'a' : 'g'}`}>
        <span className={`dot ${totals.lowerBound ? 'a' : 'g'}`} />
        <b>{totals.lowerBound ? 'Evidence incomplete.' : 'Evidence complete.'}</b>{' '}
        <span>
          {count(complete)} of {count(expected)} expected shards have accepted transcripts.{totals.lowerBound && ' Counts below are lower bounds.'}
        </span>
        {expected > complete && (
          <>
            <span className="cv-sp" />
            <button type="button" className="cv-link u" onClick={() => go({ signal: 'missing_evidence' })}>
              {count(expected - complete)} missing ›
            </button>
          </>
        )}
      </div>
      <div className="rd-grid">
        <div className="cv-col">
          <MetricButton
            name="Files touched"
            value={`${bound}${count(totals.filesTouched)} of ${count(totals.filesInScope)} in scope · ${percent(totals.filesInScope === 0 ? null : totals.filesTouched / totals.filesInScope, totals.lowerBound)}`}
            open={open === 'touched'}
            onClick={() => pick('touched')}
          >
            <Bar share={share(totals.filesTouched, totals.filesInScope)} />
            {open === 'touched' && (
              <span className="rd-why">
                Of the {count(totals.filesInScope)} files the run had in scope, how many an auditor opened. Leaves out {count(summary.outsideScope.files)} files read
                outside that scope. The list below starts with the least covered.
              </span>
            )}
          </MetricButton>
          <MetricButton
            name="Unique lines"
            value={`${bound}${count(totals.uniqueLines)} of ${count(totals.lines)} eligible · ${percent(totals.coverage, totals.lowerBound)}`}
            open={open === 'unique'}
            onClick={() => pick('unique')}
          >
            <Bar share={share(totals.uniqueLines, totals.lines)} />
            {open === 'unique' && (
              <span className="rd-why">
                Of every line of the files in scope, how many reached an auditor at least once. Leaves out {count(summary.versions.excludedFiles)} files whose version
                is not confirmed. The list below starts with the least covered.
              </span>
            )}
          </MetricButton>
          <MetricButton
            name="Repeats"
            value={
              totals.occurrences === 0
                ? '—'
                : `${bound}${count(totals.repeated)} of ${count(totals.occurrences)} read${totals.repeatShare === null ? '' : ` · ${percent(totals.repeatShare)}`}`
            }
            open={open === 'repeats'}
            onClick={() => pick('repeats')}
          >
            <span className="rd-stack">
              {parts.map(([name, n, tone]) => (
                <i key={name} className={tone} style={{ width: `${(share(n, totals.occurrences) * 100).toFixed(1)}%` }} />
              ))}
            </span>
            {open === 'repeats' && (
              <span className="rd-why">
                Of every line returned to an auditor, how many it or another had already seen. {repeatsScope(query, excluded)} The list below is sorted to match.
              </span>
            )}
          </MetricButton>
          <ul className="rd-parts">
            {parts.map(([name, n, tone]) => (
              <li key={name}>
                <i className={tone} />
                {name} <b>{count(n)}</b>
              </li>
            ))}
          </ul>
          <MetricButton
            name="Assigned, not read"
            value={`${count(assigned.count)} of ${count(assigned.targetsWithTrace)} targets${totals.lowerBound ? ' with a trace' : ''}`}
            open={open === 'assigned'}
            onClick={() => pick('assigned')}
          >
            <Bar share={share(assigned.count, assigned.targetsWithTrace)} tone="w" />
            {open === 'assigned' && (
              <span className="rd-why">
                Of the files an auditor was given, how many it never opened. Empty files are left out
                {untraced > 0 && `, and so are ${count(untraced)} whose shard left no transcript`}. The list below shows only these.
              </span>
            )}
          </MetricButton>
          <div className="rd-tok">
            <MetricButton
              name="Tokens"
              value={
                <>
                  <b>{atLeast(usage.partial)}{tokens(used)}</b> · {count(usage.agents)} {query.verification && query.dim === undefined ? 'agents' : 'auditors'}
                </>
              }
              open={open === 'tokens'}
              onClick={() => pick('tokens')}
            >
              <span className="xs muted">
                {tokens(usage.cacheRead)} cache read · {tokens(usage.cacheCreation)} cache write · {tokens(usage.output)} output · {tokens(usage.input)} input
                {usage.partial && (
                  <>
                    {' · '}
                    <b className="rd-partial">partial</b>
                  </>
                )}
              </span>
              {open === 'tokens' && (
                <span className="rd-why">
                  {tokensScope(query, tokenSum(allAttemptUsage) - used, allAttemptUsage.agentsWithoutUsage > usage.agentsWithoutUsage)}
                </span>
              )}
            </MetricButton>
          </div>
        </div>
        <div>
          <span className="rd-mh">Signals</span>
          {signals.map(([code, label]) => (
            <button key={code} type="button" className="rd-sig" aria-pressed={signal === code} onClick={() => go({ signal: signal === code ? undefined : code })}>
              <span>{label}</span>
              <span className="cv-sp" />
              <span className={`pill ${summary.signals[code] > 0 ? (TONE[code] ?? '') : ''}`}>{count(summary.signals[code])}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
