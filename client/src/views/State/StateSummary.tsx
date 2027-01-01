import { isProvisional } from '../../../../shared/provisional';
import type { Box, Meta } from '../../../../shared/types';
import { GradeChip } from '../../components/GradeChip';
import { ageOf, formatDay } from '../../lib/dates';
import { ageText } from './age';
import { RunButton } from './DimensionCard';
import { RunBox } from './RunBox';
import type { StateData } from './StateView';

/** The line under the overall: what caps it and the mean, the mean alone, or that nothing is scored yet. */
function overallLine(state: StateData): string {
  const { score, heldBy, mean } = state.overall;
  const scored = Object.values(state.dims).filter((e) => e?.status === 'measured');
  if (score === null || scored.length === 0) return 'no dimension scored yet';
  if (scored.length === 1) return 'average of 1 dimension';
  const held = heldBy ? state.dims[heldBy] : null;
  if (held?.status === 'measured') {
    // heldBy is set only when the cap decided the overall, so the overall is exactly the weakest score plus the cap.
    return `capped by ${heldBy} (${held.score} + ${score - held.score}) · average ${mean}`;
  }
  return `average of ${scored.length} dimensions`;
}

/** The measured dimension with the oldest measuring day; the first in skill order on a tie. */
function oldest(state: StateData, dims: string[]): { dim: string; runDay: string } | null {
  let found: { dim: string; runDay: string } | null = null;
  for (const dim of dims) {
    const e = state.dims[dim];
    if (e?.status === 'measured' && (found === null || e.runDay < found.runDay)) found = { dim, runDay: e.runDay };
  }
  return found;
}

type SummaryProps = {
  state: StateData;
  dims: string[];
  staleDays: number;
  firmReadPct: number;
  today: string;
  onRun?: () => void;
  /** The `run-live` message while a run holds the repo: Run is greyed and says it. */
  busy?: string | null;
  /** The whole-repo or several-dimension Measure's box, under the facts. */
  box?: Box | null;
  bands?: Meta['bands'];
  now?: number;
  onDismiss?: (box: Box) => Promise<void>;
};

/** The State view's summary strip: overall, newest record, basis, oldest measurement, open total; Run at its right, a whole-repo Measure's box under it. */
export function StateSummary({ state, dims, staleDays, firmReadPct, today, onRun, busy, box, bands, now, onDismiss }: SummaryProps) {
  const { overall, newest, basis, open } = state;
  const scoreText = overall.score === null ? '–' : `${overall.grade ?? ''} ${overall.score}`.trim();
  // An imported record has no tier or mode, and its label is the bare dash: the tile then says only what the record measured.
  const asOf = ['state as of', ...(newest.modeLabel === '–' ? [] : [newest.modeLabel]), ...(newest.dims ? [newest.dims.join(', ')] : [])].join(' · ');
  const first = formatDay(basis.first, today);
  const last = formatDay(basis.last, today);
  // K of M: the measured dimensions (unmeasured and not-applicable ones do not count) whose read share is not firm.
  const measured = Object.values(state.dims).filter((e) => e?.status === 'measured');
  const under = measured.filter((e) => e?.status === 'measured' && isProvisional(e.readShare, firmReadPct)).length;
  const one = under === 1;
  const provTip = `${under} of ${measured.length} dimensions ${one ? 'is' : 'are'} under ${firmReadPct}% read: ${one ? 'its score' : 'their scores'}, and so this one, ${one ? 'counts' : 'count'} findings in read files only`;
  const old = oldest(state, dims);
  const oldAge = old ? ageOf(old.runDay, today) : null;
  return (
    <section className="pane sv-sum" aria-label="State summary">
      <div className="rv-fact-grade">
        <GradeChip grade={overall.score === null ? null : overall.grade} size="big" />
        <div className="rv-fact">
          <b>
            Overall {scoreText}
            {under > 0 && (
              <>
                {' '}
                <span className="pill a sv-ovprov" title={provTip}>
                  provisional
                </span>
              </>
            )}
          </b>
          <span>
            {overallLine(state)}
            {under > 0 && ` · ${under} under ${firmReadPct}% read`}
          </span>
        </div>
      </div>
      <div className="rv-fact">
        <b>{formatDay(newest.runDay, today)}</b>
        <span>{asOf}</span>
      </div>
      <div className="rv-fact">
        <b>
          {basis.size} run{basis.size === 1 ? '' : 's'}
        </b>
        <span>built from · {first === last ? first : `${first} → ${last}`}</span>
      </div>
      <div className="rv-fact">
        <b className={oldAge !== null && oldAge > staleDays ? 'warn' : undefined}>{old && oldAge !== null ? `${old.dim} · ${ageText(oldAge)}` : '–'}</b>
        <span>oldest measurement</span>
      </div>
      <div className="rv-fact">
        <b className="mono sv-open-total">
          {open.C} · {open.I} · {open.M}
        </b>
        <span>open C · I · M</span>
      </div>
      {onRun && (
        <>
          <span className="rv-sp" />
          <RunButton onRun={onRun} busy={busy} />
        </>
      )}
      {box && bands && <RunBox box={box} bands={bands} now={now ?? Date.now()} summary label="run of the repo" onDismiss={onDismiss ?? (() => Promise.resolve())} />}
    </section>
  );
}
