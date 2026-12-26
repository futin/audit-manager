import { useState } from 'react';
import type { Box, Meta } from '../../../../shared/types';
import { isAbort } from '../../lib/api';
import { gradeClass } from '../../lib/grades';
import { elapsedText, isLive } from './liveRun';

const DASH_TIP = 'Opens this run’s session in claude-agents-dashboard: what it is doing right now, its transcript and cost';
const DESK_TIP = 'Opens this run’s session in the desktop app, where it was started';
const ROUND_TIP =
  'The steps of the round that is running: one session audits and fixes, then the audits PR and the fix PR each wait for their checks and merge. Every round repeats them';
const AUDIT_TIP = 'The steps of this audit';
const SUMMARY_TIP = 'The steps of this audit: one audit, one PR for every dimension';
/** Ended boxes that name the loop's PRs as one "<k> PRs" button rather than a single PR. */
const LIST_STATES: Box['state'][] = ['reached', 'provisional', 'stopped', 'budget', 'stalled'];

const TONE: Record<string, string> = { green: ' ok', amber: ' need', red: ' bad' };

const open = (url: string) => window.open(url, '_blank', 'noopener');
/**
 * A dashboard session opens in one named tab, so a second click loads the next session there instead of stacking tabs. No `noopener`: browsers ignore a
 * window name under it. The board cannot find a dashboard tab opened by hand (unnamed, another origin); only the tab it opened itself is reused.
 */
const DASH_TAB = 'claude-agents-dashboard';
const openSession = (s: NonNullable<Box['session']>) => (s.surface === 'desktop' ? open(s.url) : window.open(s.url, DASH_TAB));

function Ext() {
  return (
    <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 3.5h6.5V10M12.5 3.5l-9 9" />
    </svg>
  );
}

/** One score of the trail: its letter and number, or "…" for the round still running. */
function Trail({ scores, bands }: { scores: Box['trail']; bands: Meta['bands'] }) {
  return (
    <div className="rb-trail" title="The dimension's score after each round's audit">
      {scores.map((n, i) => {
        const letter = n === null ? null : (bands.find((b) => n >= b.min)?.letter ?? null);
        return (
          <span key={i} className="rb-tr">
            {i > 0 && <span className="rb-ta">›</span>}
            <span className={`rb-tg ${n === null ? 'gN' : gradeClass(letter)}`}>{n === null ? '…' : `${letter ?? ''} ${n}`.trim()}</span>
          </span>
        );
      })}
    </div>
  );
}

type Props = {
  box: Box;
  bands: Meta['bands'];
  /** The milliseconds clock a live run's elapsed time reads. */
  now: number;
  /** The summary box of a whole-repo or several-dimension Measure: laid out as a row under the summary's facts. */
  summary?: boolean;
  /** What the box is of, for its accessible name ("run of tests"). */
  label: string;
  /** Rejects when the dismissal failed; the box then stays and says why. */
  onDismiss: (box: Box) => Promise<void>;
};

/**
 * One run's box on a card or under the summary (`State.dc.html`, Tweak `running`): the server sends it ready to draw (`shared/run-box.ts`), this only
 * lays it out. Session and PR are buttons, never links; × is the box's own dismiss, and a dismissal that failed says why under the box's reason until the
 * next click on × or another run's box.
 */
export function RunBox({ box, bands, now, summary, label, onDismiss }: Props) {
  const [prList, setPrList] = useState(false);
  // Kept with its run: the same place on the page may draw another run's box next.
  const [refused, setRefused] = useState<{ launchId: string; message: string } | null>(null);
  const dismiss = () => {
    setRefused(null);
    onDismiss(box).catch((e: unknown) => {
      if (!isAbort(e)) setRefused({ launchId: box.launchId, message: e instanceof Error ? e.message : 'Could not dismiss the run.' });
    });
  };
  const live = isLive(box);
  const time = elapsedText(box.elapsedFrom, box.elapsedTo, now);
  const stepsTip = summary ? SUMMARY_TIP : box.state === 'improving' ? ROUND_TIP : AUDIT_TIP;
  const listed = LIST_STATES.includes(box.state) || box.prs.length > 1;
  const session = box.session;
  const sessionTip = session?.hover ?? (session?.surface === 'desktop' ? DESK_TIP : DASH_TIP);

  const head = (
    <div className="rb-row xs">
      <span className={`dot${live ? ' rb-live' : ''}`} aria-hidden="true" />
      <b className="rb-t">{box.head}</b>
      {box.sub && <span className="muted rb-nw">{box.sub}</span>}
      <span className="rv-sp" />
      {!summary && !live && time && <span className="muted rb-nw">{time}</span>}
      {box.dismissable && !summary && <DismissButton onClick={dismiss} />}
    </div>
  );
  // A live run's time sits where the mock draws it: at the right of the trail row, or of the buttons row when there is no trail; an ended box's is in its head.
  const clock = time && <span className="xs muted rb-nw" title="Running for">{time}</span>;
  const trail = box.trail.length > 0 && (
    <div className="rb-row">
      <Trail scores={box.trail} bands={bands} />
      <span className="rv-sp" />
      {live && !summary && clock}
    </div>
  );
  const steps = box.steps && (
    <div className="rb-steps" title={stepsTip}>
      {box.steps.map((s) => (
        <span key={s.label} className={`rb-sg${s.done ? ' ok' : s.at ? ' on' : ''}`} aria-current={s.at ? 'step' : undefined} title={s.at ? (box.stepTip ?? undefined) : undefined}>
          <i />
          {s.label}
        </span>
      ))}
    </div>
  );
  const buttons = (
    <div className="rb-row rb-btns">
      {summary && time && <span className="xs muted rb-nw rb-clock">{time}</span>}
      {session && (
        <button type="button" className="rb-mini" title={sessionTip} onClick={() => openSession(session)}>
          Session
        </button>
      )}
      {listed && box.prs.length > 0 && (
        <button type="button" className="rb-mini" aria-expanded={prList} onClick={() => setPrList((v) => !v)}>
          {box.prs.length} PR{box.prs.length === 1 ? '' : 's'}
        </button>
      )}
      {!listed &&
        box.prs.map((p) => (
          <PrButton key={p.number} pr={p} />
        ))}
      {listed && prList && box.prs.map((p) => <PrButton key={p.number} pr={p} />)}
      <span className="rv-sp" />
      {live && !summary && box.trail.length === 0 && clock}
      {summary && box.dismissable && <DismissButton onClick={dismiss} />}
    </div>
  );

  return (
    <div className={`rb${TONE[box.tone ?? ''] ?? ''}${summary ? ' rb-sum' : ''}`} role="group" aria-label={`${box.head}, ${label}`}>
      {head}
      {trail}
      {steps}
      {box.reason && <div className="xs rb-reason">{box.reason}</div>}
      {refused?.launchId === box.launchId && (
        <div className="xs rb-reason" role="alert">
          {refused.message}
        </div>
      )}
      {buttons}
    </div>
  );
}

function PrButton({ pr }: { pr: { number: number; url: string } }) {
  return (
    <button type="button" className="rb-mini" title="Opens on GitHub" onClick={() => open(pr.url)}>
      PR #{pr.number}
      <Ext />
    </button>
  );
}

function DismissButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="rb-x" aria-label="Dismiss" title="Dismiss" onClick={onClick}>
      <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
      </svg>
    </button>
  );
}
