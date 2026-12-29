// The board's run view, one box at a time, as one pure function. The server serves the result and the client only draws it.

import type { Box, BoxState, BoxTone, LaunchSurface } from './types';

type Pr = { number: number; url: string; pulled?: boolean } | null;
type Prs = { audit?: Pr; fix?: Pr };
/** The PRs a step has in flight; `repair` is its post-merge repair PR. */
type StepPrs = { prs?: Prs; repair?: { prs?: Prs } };

/** `AM_HOME/launches/<id>.json` as far as the box reads it (`skills/audit/launch-record.mjs` owns the file). */
export type LaunchRec = {
  launchId: string;
  origin?: string;
  kind: string;
  surface?: LaunchSurface;
  status: string;
  phase?: string;
  sessionId?: string;
  loopId?: string;
  depth?: string;
  tier?: string;
  dims?: string[] | null;
  dim?: string;
  rounds?: number;
  startedAt?: string;
  updatedAt?: string;
  beat?: string;
  outcome?: string;
  reason?: string;
  dismissedAt?: string;
  allowAutoMerge?: boolean;
};

/** `improve/<loopId>/loop.json` as far as the box reads it. */
export type LoopRec = {
  loopId: string;
  kind?: string;
  dimension?: string;
  dims?: string[];
  maxRounds?: number;
  rounds?: { n?: number; run?: string; evidenceId?: string; score?: number | null; final?: boolean; session?: string; prs?: Prs }[];
  step?: { round?: number; at?: string; session?: string; merging?: boolean; final?: boolean } & StepPrs;
  /** What an ended loop's step had in flight: ending a loop deletes `step`. */
  lastStep?: StepPrs;
  outcome?: string;
  reason?: string;
  stopCommand?: string;
  startedAt?: string;
  endedAt?: string;
  beat?: string;
  allowAutoMerge?: boolean;
  launch?: string;
};

export type Liveness = { state: 'live' | 'lost' | 'ended'; quietMin?: number; noWord?: boolean };

export type BoxInput = {
  launch: LaunchRec;
  loop?: LoopRec | null;
  liveness: Liveness;
  /** The dashboard's base URL as the browser sees it (`AM_AGENTS_PUBLIC_URL`). */
  agentsPublicUrl: string;
  /** Set for the summary box of a whole-repo or several-dimension Measure: how many dimensions it covers. */
  summary?: number;
};

const MEASURE_STEPS = ['audit', 'PR', 'merge'];
const ROUND_STEPS = ['audit + fix', 'audits PR', 'fix PR'];
const FINAL_STEPS = ['audit', 'audits PR'];
const ROUND_AT: Record<string, number> = { session: 0, 'pr-audit': 1, 'pr-fix': 2, 'ci-fix': 2, resolve: 2 };

const steps = (labels: string[], at: number) => labels.map((label, i) => ({ label, at: i === at, done: i < at }));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const noWord = (min: number | undefined) => `no word from the run for ${min ?? 0} min`;
const prList = (...prs: (Pr | undefined)[]) => prs.filter((p): p is NonNullable<Pr> => !!p && typeof p.number === 'number').map((p) => ({ number: p.number, url: p.url }));

/**
 * The PRs a box links for a loop that no longer runs, each once: the audit and fix PRs of its rounds in order, then those of `step`, else `lastStep`. Two
 * recorded PRs are left out on purpose. A repair PR counts only until it merged, which `pulled` (true or false) says: a merged one needs nobody. A number that
 * only `reason` names, as in a file ended before `lastStep` existed, is not read out of that text: the box shows the reason, without a link.
 */
const loopPrs = (loop: LoopRec | null | undefined) => {
  const last = loop?.step ?? loop?.lastStep;
  const repair = last?.repair?.prs?.audit;
  const all = [...(loop?.rounds ?? []).flatMap((r) => prList(r.prs?.audit, r.prs?.fix)), ...prList(last?.prs?.audit, repair?.pulled === undefined ? repair : null, last?.prs?.fix)];
  return all.filter((p, i) => all.findIndex((q) => q.number === p.number) === i);
};

const ENDED: Record<string, { state: BoxState; head: (score: number | null) => string; tone: BoxTone | null }> = {
  merged: { state: 'measured', head: () => 'Measured', tone: 'green' },
  reached: { state: 'reached', head: (s) => (s === null ? 'Reached' : `Reached ${s}`), tone: 'green' },
  provisional: { state: 'provisional', head: (s) => (s === null ? 'Reached · provisional' : `Reached ${s} · provisional`), tone: 'amber' },
  stopped: { state: 'stopped', head: () => 'Stopped', tone: 'grey' },
  'needs-human': { state: 'needs-human', head: () => 'Needs you', tone: 'amber' },
  budget: { state: 'budget', head: (s) => (s === null ? 'Stopped · budget' : `Stopped at ${s} · budget`), tone: 'grey' },
  stalled: { state: 'stalled', head: (s) => (s === null ? 'Stopped · stalled' : `Stopped at ${s} · stalled`), tone: 'grey' },
  opened: { state: 'opened', head: () => 'PR open · merge it', tone: 'amber' },
  failed: { state: 'failed', head: () => 'Failed', tone: 'red' }
};

export function toBox({ launch, loop, liveness, agentsPublicUrl, summary }: BoxInput): Box {
  const typedAudit = launch.kind === 'audit';
  const measure = !typedAudit && (launch.kind === 'measure' || loop?.kind === 'measure');
  const rounds = loop?.rounds ?? [];
  const surface: LaunchSurface = launch.surface ?? 'dashboard';
  const ended = liveness.state === 'ended' || !!(loop?.outcome ?? launch.outcome);
  const outcome = loop?.outcome ?? launch.outcome;

  const sessionId = surface === 'desktop' ? launch.sessionId : (loop?.step?.session ?? [...rounds].reverse().find((r) => r.session)?.session ?? launch.sessionId);
  const stop = loop?.stopCommand ?? null;
  const session: Box['session'] = sessionId
    ? {
        surface,
        id: sessionId,
        url: surface === 'desktop' ? `claude://resume?session=${encodeURIComponent(sessionId)}` : `${agentsPublicUrl.replace(/\/+$/, '')}/?session=${encodeURIComponent(sessionId)}`,
        stopCommand: stop,
        hover: stop && !ended && liveness.state === 'live' ? `To stop it, run: ${stop}` : null
      }
    : null;

  const base: Box = {
    state: 'starting',
    head: '',
    sub: null,
    steps: null,
    stepAt: null,
    trail: [],
    elapsedFrom: launch.startedAt ?? loop?.startedAt ?? null,
    reason: null,
    session,
    prs: [],
    elapsedTo: null,
    tone: null,
    stepTip: null,
    dismissable: false,
    launchId: launch.launchId,
    loopId: loop?.loopId ?? launch.loopId ?? null
  };
  const scores = rounds.map((r) => r.score ?? null);
  const endedAt = loop?.endedAt ?? launch.updatedAt ?? null;
  const done = (state: BoxState, head: string, extra: Partial<Box> = {}): Box => ({ ...base, state, head, elapsedTo: endedAt, dismissable: true, ...extra });

  if (launch.status === 'refused') return done('refused', 'Refused', { tone: 'red', reason: launch.reason ?? null, elapsedFrom: null, elapsedTo: null });
  if (launch.status === 'failed') return done('failed', 'Failed', { tone: 'red', reason: launch.reason ?? null, elapsedFrom: null, elapsedTo: null });

  if (outcome) {
    if (typedAudit) {
      if (outcome === 'done') return done('audited', 'Audited', { reason: 'new record on the checkout, not committed' });
      return done('failed', 'Failed', { tone: 'red', reason: launch.reason ?? null });
    }
    const row = ENDED[outcome] ?? ENDED.failed;
    const last = [...rounds].reverse().find((r) => typeof r.score === 'number');
    const score = last?.score ?? null;
    const improve = !measure;
    const prs = loopPrs(loop);
    let reason = loop?.reason ?? launch.reason ?? null;
    if (outcome === 'merged' && rounds.some((r) => r.prs?.audit?.pulled === false || r.prs?.fix?.pulled === false)) reason = 'merged · pull to see it';
    return done(row.state, row.head(score), { tone: row.tone, reason, trail: improve ? scores : [], prs });
  }

  if (liveness.state === 'lost') return done('lost', 'Lost', { tone: 'red', reason: noWord(liveness.quietMin), elapsedFrom: null, elapsedTo: null, prs: loopPrs(loop) });
  if (liveness.state === 'ended') return done('stopped', 'Stopped', { tone: 'grey' });

  // A record still `starting` whose loop exists did start (its `started` write-back did not land): draw the loop.
  if (launch.status === 'starting' && !loop) {
    return surface === 'desktop'
      ? { ...base, state: 'waiting', head: 'Waiting for you in the app', dismissable: true }
      : { ...base, state: 'starting', head: 'Starting…' };
  }

  const quiet = liveness.noWord === true;
  const live = (box: Partial<Box>): Box => ({ ...base, ...box, dismissable: quiet, reason: quiet ? noWord(liveness.quietMin) : null });

  if (typedAudit) return live({ state: 'auditing', head: `Auditing · ${launch.tier ?? launch.depth ?? 'quick'}`, sub: 'typed in a terminal' });

  if (measure) {
    const depth = launch.depth ?? launch.tier ?? 'quick';
    const at = !loop ? 0 : loop.step?.merging ? 2 : 1;
    const pr = prList(loop?.step?.prs?.audit);
    const dims = launch.dims ?? loop?.dims ?? null;
    const head = summary !== undefined ? (dims === null && !loop?.dims ? `Auditing the whole repo · ${depth}` : `Auditing ${plural(summary, 'dimension')} · ${depth}`) : `Auditing · ${depth}`;
    return live({
      state: 'auditing',
      head,
      sub: summary !== undefined ? `${plural(summary, 'dimension')} · one PR` : null,
      steps: steps(MEASURE_STEPS, at),
      stepAt: MEASURE_STEPS[at],
      prs: pr
    });
  }

  const max = loop?.maxRounds ?? launch.rounds ?? null;
  const step = loop?.step;
  const final = step?.final === true;
  const labels = final ? FINAL_STEPS : ROUND_STEPS;
  const at = Math.min(ROUND_AT[step?.at ?? 'session'] ?? 0, labels.length - 1);
  const round = step?.round ?? rounds.filter((r) => !r.final).length + 1;
  return live({
    state: 'improving',
    head: final ? 'Improving · final audit' : `Improving · ${round}${max === null ? '' : ` of ${max}`}`,
    steps: steps(labels, at),
    stepAt: labels[at],
    stepTip: step?.at === 'ci-fix' ? 'fixing a red check' : step?.at === 'resolve' ? 'resolving a merge conflict' : null,
    trail: final ? scores : [...scores, null],
    prs: prList(step?.prs?.fix, step?.prs?.audit).slice(0, 1)
  });
}
