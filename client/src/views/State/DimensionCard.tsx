import { type PlanDim, PLANS } from '../../../../shared/plans';
import { isProvisional, shownPct } from '../../../../shared/provisional';
import type { Box, Counts, Meta } from '../../../../shared/types';
import { useCopy } from '../../components/copy';
import { GradeChip } from '../../components/GradeChip';
import { ReadShareBar } from '../../components/ReadShareBar';
import { SeverityCounts } from '../../components/Severity';
import { StatTile } from '../../components/StatTile';
import { formatDay } from '../../lib/dates';
import { ageOf, ageText } from './age';
import { RunBox } from './RunBox';
import type { StateData } from './StateView';

type Entry = StateData['dims'][string];

/**
 * The icon-only copy button beside Run: `/audit <dim>` to the clipboard. The same for a scoped registry entry: SKILL.md's invocation grammar has no scope
 * token, a scoped audit is run from inside its folder. The command rides in a visually hidden span so a failed copy has text to select.
 */
function CopyButton({ dim }: { dim: string }) {
  const command = `/audit ${dim}`;
  const { ref, failed, copy } = useCopy<HTMLButtonElement>(command);
  return (
    <button ref={ref} type="button" className="sv-ib" aria-label="Copy the command" title={failed ? 'Copy failed: the command is selected, press Ctrl+C' : `Copy ${command}`} onClick={copy}>
      <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
        <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
      </svg>
      <span className="sv-sr">{command}</span>
    </button>
  );
}

/** The Open row: the dimension's open C / I / M on the newest record, linking to them on that record's Run page. With nothing open there is nothing to link to. */
function OpenRow({ open, weighs, href }: { open: Counts; weighs?: number; href?: string }) {
  if (open.C + open.I + open.M === 0) {
    return (
      <div className="sv-line xs">
        <span className="sv-lab">Open</span>
        <SeverityCounts counts={open} />
      </div>
    );
  }
  return (
    <a className="sv-line xs" href={href} title="Open findings of this dimension, on the newest run">
      <span className="sv-lab">Open</span>
      <span className="sv-opn">
        <SeverityCounts counts={open} />
        {weighs !== undefined && open.M > 0 && <span className="muted sv-weighs">weighs {weighs}</span>}
      </span>
      <span className="rv-sp" />
      <span className="muted">›</span>
    </a>
  );
}

/** The Run button: opens the Run modal; greyed with the `run-live` message as its hover while a run holds the repo. */
export function RunButton({ onRun, busy }: { onRun: () => void; busy?: string | null }) {
  return (
    <button type="button" className="sv-run" disabled={!!busy} title={busy ?? undefined} onClick={onRun}>
      <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M5.5 3.8v8.4L12 8z" />
      </svg>
      Run
    </button>
  );
}

type Props = {
  dim: string;
  /** The state's entry; null when nobody has requested the dimension yet. */
  entry: Entry;
  heldBy: string | null;
  overall: number | null;
  openHref?: string;
  staleDays: number;
  /** The Settings threshold for a firm score, in whole percent. */
  firmReadPct: number;
  today: string;
  /** This dimension when the repo has no sync plan for it; null or absent draws nothing. */
  noPlan?: PlanDim | null;
  /** Opens the Run modal on this dimension. */
  onRun?: () => void;
  /** The run view's box on this dimension, drawn above Run; null when it has none. */
  box?: Box | null;
  /** The `run-live` message while any run holds the repo: Run is greyed and says it. */
  busy?: string | null;
  bands?: Meta['bands'];
  now?: number;
  onDismiss?: (box: Box) => Promise<void>;
};

/** The card's bottom: the live box (if any) above the Run row, the copy button at its right (State.dc.html). */
function CardFoot({ dim, box, busy, bands, now, onRun, onDismiss }: Pick<Props, 'box' | 'busy' | 'bands' | 'now' | 'onRun' | 'onDismiss'> & { dim: string }) {
  return (
    <div className="sv-foot">
      {box && bands && <RunBox box={box} bands={bands} now={now ?? Date.now()} label={`run of ${dim}`} onDismiss={onDismiss ?? (() => Promise.resolve())} />}
      <div className="sv-runrow">
        {onRun && <RunButton onRun={onRun} busy={busy} />}
        <span className="rv-sp" />
        <CopyButton dim={dim} />
      </div>
    </div>
  );
}

/** What an audit alone leaves out while the plan is missing. */
const WITHOUT_PLAN: Record<PlanDim, string> = { tests: 'coverage not measured', docs: 'docs not tracked' };

function NoPlanLine({ dim }: { dim: PlanDim }) {
  const { name, command } = PLANS[dim];
  return (
    <span className="sv-noplan xs" title={`Set up once: run ${command} in this repo`}>
      {`${WITHOUT_PLAN[dim]} · no ${name} plan`}
    </span>
  );
}

/** One dimension of the State view: its latest measurement, why it does not apply, or that nobody has measured it yet. */
export function DimensionCard({ dim, entry, heldBy, overall, openHref, staleDays, firmReadPct, today, noPlan, onRun, box, busy, bands, now, onDismiss }: Props) {
  const foot = <CardFoot dim={dim} box={box} busy={busy} bands={bands} now={now} onRun={onRun} onDismiss={onDismiss} />;
  const name = <h3 className="sv-name">{dim}</h3>;
  if (entry === null || entry.status === 'not-applicable') {
    const applies = entry === null;
    return (
      <div className={`sv-card ${applies ? 'unreq' : 'off'}`}>
        <div className="sv-top">{name}</div>
        <div className="sv-na">
          <span className="sm sv-na-title">{applies ? 'not measured yet' : 'not measured'}</span>
          {!applies && <span className="xs muted">{entry.reason}</span>}
          {applies && noPlan && <NoPlanLine dim={noPlan} />}
        </div>
        {applies && foot}
      </div>
    );
  }

  const age = ageOf(entry.runDay, today);
  const stale = age > staleDays;
  return (
    <div className={`sv-card${stale ? ' stale' : ''}`}>
      <div className="sv-top">
        {name}
        <span className="rv-sp" />
        {stale ? <span className="pill a">stale · {age} d</span> : heldBy === dim && overall !== null && <span className="pill sv-k">caps overall at {overall}</span>}
      </div>
      <div className="sv-body">
        <div className="sv-head">
          <GradeChip grade={entry.grade} className={stale ? 'sv-lg sv-stale' : 'sv-lg'} />
          <span className="sv-score">{entry.score}</span>
          <span className={entry.readShare === null ? 'xs muted sv-on sv-on-null' : 'xs muted sv-on'} title="Share of this dimension's files the auditors have read at their current version (coverage ledger)">
            {/* non-breaking spaces keep each phrase whole, so the note wraps only between `on N%` and `of files`; the null note may break at every space */}
            {entry.readShare === null ? 'no coverage ledger' : `on\u00a0${shownPct(entry.readShare)}% of\u00a0files`}
          </span>
          <span className="sv-tail">
            <span className="pill sv-k">{entry.depth}</span>
            <span className="xs muted sv-day">{formatDay(entry.runDay, today)}</span>
          </span>
        </div>
        <ReadShareBar share={entry.readShare} firmPct={firmReadPct} grade={entry.grade} inScope={entry.inScope} />
        {isProvisional(entry.readShare, firmReadPct) && (
          <div className="sv-prov xs">
            <span className="sv-provw">provisional</span>
            <span className="muted">· firm at {firmReadPct}% read</span>
          </div>
        )}
        {noPlan && <NoPlanLine dim={noPlan} />}
        <div className="sv-tiles">
          <StatTile value={ageText(age)} label="since measured" warn={stale} />
          <StatTile
            value={entry.changedSince === null ? '–' : entry.changedSince}
            suffix={entry.changedSince !== null && entry.inScope !== null ? `of ${entry.inScope}` : undefined}
            label="files changed"
            title="Files in this dimension's scope that changed since it was measured, of all files in its scope"
          />
        </div>
        <OpenRow open={entry.open} weighs={entry.minorsWeighed} href={openHref} />
        {foot}
      </div>
    </div>
  );
}
