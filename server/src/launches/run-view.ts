import { toBox, type LaunchRec, type Liveness, type LoopRec } from '../../../shared/run-box';
import type { Box, RunView } from '../../../shared/types';

/** One run the board knows of: a launch record with its loop, or a loop with no record (typed by hand) under a record made up for it. */
export type RunEntry = { launch: LaunchRec; loop: LoopRec | null; file: string | null; liveness: Liveness };

export type BoxClaim = { dims: string[] | null; summary: boolean };

export type RunViewInput = {
  launches: { file: string; record: LaunchRec }[];
  loops: LoopRec[];
  /** The dimensions the row's state does not call not-applicable: what a Measure claims until its own list is known. */
  applicable: readonly string[];
  now: Date;
  liveness: (a: { launch: LaunchRec; loop: LoopRec | null; now: Date }) => Liveness;
  /** The one launch↔loop pairing rule, `pairLoop` in skills/audit/launch-record.mjs: the one-run gate uses it too, so the two never disagree. */
  pair: (record: LaunchRec, loops: LoopRec[]) => LoopRec | null;
  /** The one rule for the boxes a run claims, `boxClaim` in the same file: `/improve prune` keeps each box's winner by it. `dims` null: not known yet. */
  claim: (launch: LaunchRec, loop: LoopRec | null) => BoxClaim;
  agentsPublicUrl: string;
};

const stamp = (e: RunEntry) => e.launch.startedAt ?? e.loop?.startedAt ?? '';

/** A loop typed by hand has no launch record: this stands in for it, shaped as the record the dismiss route would write. */
export function launchForLoop(loop: LoopRec, repo?: string): LaunchRec & { repo?: string } {
  return {
    launchId: loop.launch ?? `loop-${loop.loopId}`,
    kind: loop.kind ?? 'improve',
    surface: 'dashboard',
    status: 'started',
    loopId: loop.loopId,
    ...(loop.dimension ? { dim: loop.dimension } : {}),
    ...(loop.startedAt ? { startedAt: loop.startedAt } : {}),
    ...(loop.endedAt || loop.beat || loop.startedAt ? { updatedAt: loop.endedAt ?? loop.beat ?? loop.startedAt } : {}),
    ...(typeof loop.allowAutoMerge === 'boolean' ? { allowAutoMerge: loop.allowAutoMerge } : {}),
    ...(repo ? { repo } : {})
  };
}

/** Every run of the repo: its launch records (dismissed ones included, so a dismissed run still shadows an older one) and its unclaimed loops. */
export function collectRuns(input: Pick<RunViewInput, 'launches' | 'loops' | 'now' | 'liveness' | 'pair'>): RunEntry[] {
  const claimed = new Set<string>();
  const out: RunEntry[] = [];
  for (const { file, record } of input.launches) {
    const loop = input.pair(record, input.loops);
    if (record.loopId) claimed.add(record.loopId);
    if (loop) claimed.add(loop.loopId);
    out.push({ launch: record, loop, file, liveness: input.liveness({ launch: record, loop, now: input.now }) });
  }
  for (const loop of input.loops) {
    if (claimed.has(loop.loopId)) continue;
    const launch = launchForLoop(loop);
    out.push({ launch, loop, file: null, liveness: input.liveness({ launch, loop, now: input.now }) });
  }
  return out.sort((a, b) => stamp(a).localeCompare(stamp(b)));
}

/** The run view without `live` and `busy`, which `LaunchesService.live` adds from the busy gate. */
export function buildRunView(input: RunViewInput): Omit<RunView, 'live' | 'busy'> {
  const runs = collectRuns(input).map((e) => {
    const { dims: claimed, summary } = input.claim(e.launch, e.loop);
    return { ...e, claimed: claimed ?? input.applicable, summary };
  });
  const boxOf = (e: RunEntry, summary?: number): Box => toBox({ launch: e.launch, loop: e.loop, liveness: e.liveness, agentsPublicUrl: input.agentsPublicUrl, summary });

  // Oldest first, so a later run on a dimension takes its box over; a dismissed run still takes it, and then draws nothing.
  const winner = new Map<string, (typeof runs)[number]>();
  for (const e of runs) for (const d of e.claimed) winner.set(d, e);

  // A whole-repo or several-dimension Measure is one session and one PR: its box sits under the summary only. Drawing it on every card it measures
  // read as one session per dimension, a copy of one refusal each. It still wins those cards, so an older run's box on them does not come back.
  const dims: Record<string, Box> = {};
  for (const [d, e] of winner) if (!e.launch.dismissedAt && !e.summary) dims[d] = boxOf(e);

  let repo: Box | null = null;
  const newest = runs.at(-1);
  if (newest && !newest.launch.dismissedAt && newest.launch.kind === 'audit') repo = boxOf(newest);
  else {
    const holders = new Set(winner.values());
    for (const e of [...runs].reverse()) {
      if (!holders.has(e) || e.launch.dismissedAt || !e.summary) continue;
      repo = boxOf(e, e.claimed.length);
      break;
    }
  }

  const flagged = [...runs].reverse().map((e) => (typeof e.loop?.allowAutoMerge === 'boolean' ? e.loop.allowAutoMerge : e.launch.allowAutoMerge)).find((v) => typeof v === 'boolean');
  return { repo, dims, allowAutoMerge: flagged ?? null };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown) => v === undefined || typeof v === 'string';
const optBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const strList = (v: unknown) => Array.isArray(v) && v.every((d) => typeof d === 'string');
const prsOk = (v: unknown) => v === undefined || (isObj(v) && ['audit', 'fix'].every((k) => v[k] == null || (isObj(v[k]) && typeof v[k].number === 'number' && typeof v[k].url === 'string')));
const stepPrsOk = (v: Record<string, unknown>) => prsOk(v.prs) && (v.repair === undefined || (isObj(v.repair) && prsOk(v.repair.prs)));

/** Whether a schema-1 launch record has the field shapes the run view reads; a record that fails is skipped, never drawn and never allowed to throw. */
export function wellFormedLaunch(r: unknown): r is LaunchRec {
  if (!isObj(r)) return false;
  return (
    typeof r.launchId === 'string' && typeof r.kind === 'string' && typeof r.status === 'string' &&
    ['origin', 'surface', 'phase', 'sessionId', 'loopId', 'depth', 'tier', 'dim', 'startedAt', 'updatedAt', 'beat', 'outcome', 'reason', 'dismissedAt'].every((k) => optStr(r[k])) &&
    (r.dims === undefined || r.dims === null || strList(r.dims)) &&
    (r.rounds === undefined || typeof r.rounds === 'number') &&
    optBool(r.allowAutoMerge)
  );
}

/** The same for a loop.json. */
export function wellFormedLoop(l: unknown): l is LoopRec {
  if (!isObj(l) || typeof l.loopId !== 'string') return false;
  if (!['kind', 'dimension', 'outcome', 'reason', 'stopCommand', 'startedAt', 'endedAt', 'beat', 'launch'].every((k) => optStr(l[k]))) return false;
  if (!optBool(l.allowAutoMerge) || (l.maxRounds !== undefined && typeof l.maxRounds !== 'number') || (l.dims !== undefined && !strList(l.dims))) return false;
  if (l.rounds !== undefined && !(Array.isArray(l.rounds) && l.rounds.every((r) => isObj(r) && optStr(r.session) && prsOk(r.prs) && (r.score === undefined || r.score === null || typeof r.score === 'number')))) return false;
  if (l.step !== undefined && !(isObj(l.step) && optStr(l.step.at) && optStr(l.step.session) && stepPrsOk(l.step) && (l.step.round === undefined || typeof l.step.round === 'number'))) return false;
  if (l.lastStep !== undefined && !(isObj(l.lastStep) && stepPrsOk(l.lastStep))) return false;
  return true;
}
