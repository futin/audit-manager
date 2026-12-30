import { inputTokensOf, modeOf, openCounts, openCountsFor, tierMode } from '../../../shared/derive';
import type { PlansView } from '../../../shared/plans';
import type { Buckets, DimCell, LastMeasured, Measurement, RepoState, Run, RunDetail, RunRecord, StateCard, StateEntry, StateSummary, StateView } from '../../../shared/types';
import type { Skill } from '../skill/skill';

/**
 * The repo state as the board serves it (spec "The board" → "Server"). Every state here comes from the skill's `stateOf` / `stateAfter` and every
 * "measured every applicable dimension" from its `measuredAll`, through the bridge; this file only shapes them. The board never runs git, so a folded
 * state's `changedSince` stays as `stateOf` left it.
 */

type Overall = { grade: string | null; score: number | null };
type MeasuredEntry = Extract<StateEntry, { status: 'measured' }>;

const MEASUREMENTS = 5;

/** `YYYY-MM-DD` from a run id's leading digits (`20261201T…`), for an entry whose measuring record is no longer present. */
const dayOfRunId = (runId: string): string => `${runId.slice(0, 4)}-${runId.slice(4, 6)}-${runId.slice(6, 8)}`;

const diff = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a - b);

const overallOf = (state: RepoState | null): Overall => ({ grade: state?.overall.grade ?? null, score: state?.overall.score ?? null });

/** One repo's records as `stateOf` reads them, with lookups the shapes below share (Trends reads its per-column states through it too). */
export class RepoStateReader {
  /** One record per run id, ordered by run id: the skill's rule for duplicate ids. */
  readonly records: RunRecord[];
  private readonly days: Map<string, string>;
  private readonly after = new Map<string, RepoState | null>();

  constructor(
    runs: RunRecord[],
    private readonly skill: Skill
  ) {
    this.records = skill.state.distinctRecords(runs);
    this.days = new Map(this.records.map((r) => [r.run.runId, r.runDay]));
  }

  /** The record's file day (never `run.date`), else the run id's digits. */
  dayOf(runId: string): string {
    return this.days.get(runId) ?? dayOfRunId(runId);
  }

  /** The state after run `runId`, memoised: `stateAfter` folds when a past record's block does not match. */
  stateAfter(runId: string): RepoState | null {
    if (!this.after.has(runId)) this.after.set(runId, this.skill.state.stateAfter(this.records, runId));
    return this.after.get(runId) ?? null;
  }

  get newest(): RunRecord | undefined {
    return this.records[this.records.length - 1];
  }

  /** The repo's state: the state after the newest record. */
  get state(): RepoState | null {
    return this.newest ? this.stateAfter(this.newest.run.runId) : null;
  }

  /** The state's overall after record `index` minus after the record before it; null for the repo's first record or a side with no score. */
  deltaAt(index: number): number | null {
    if (index < 1) return null;
    return diff(overallOf(this.stateAfter(this.records[index].run.runId)).score, overallOf(this.stateAfter(this.records[index - 1].run.runId)).score);
  }

  cell(entry: StateEntry): DimCell {
    return entry.status === 'not-applicable' ? { status: 'not-applicable', reason: entry.reason } : this.measuredCell(entry);
  }

  measuredCell(entry: MeasuredEntry): DimCell & { status: 'measured' } {
    const { grade, score, depth, changedSince } = entry;
    return { status: 'measured', grade, score, runDay: this.dayOf(entry.runId), depth, changedSince };
  }

  /** The dimensions a (regraded) record scored, in skill order. */
  measuredDims(run: Run): string[] {
    return this.skill.DIMENSIONS.filter((d) => run.dims.run.includes(d) && typeof run.dimensions[d]?.score === 'number');
  }

  /**
   * `StateCard.buckets`, all of it from one record: the one that measured the dimension or, when that was a quick run, the newest deep one before it that kept
   * coverage, because a quick run leaves valid deep coverage in place and its own importer and sample counts are always 0. With no such record a deep run
   * reads the whole scope. Null when the measuring record is gone or has no buckets for the dimension.
   */
  deepBuckets(dim: string, entry: MeasuredEntry): StateCard['buckets'] {
    const at = this.records.findIndex((r) => r.run.runId === entry.runId);
    if (at === -1) return null;
    const bucketsOf = (run: Run) => run.dimensions[dim]?.buckets;
    let basis = bucketsOf(this.records[at].run);
    if (this.records[at].run.tier === 'quick') {
      const keptCoverage = ({ run }: RunRecord) => run.tier !== 'quick' && typeof bucketsOf(run)?.readShare === 'number';
      const deep = this.records.slice(0, at).reverse().find(keptCoverage);
      if (!deep) return entry.inScope === null ? null : { dependents: 0, sample: 0, backfill: entry.inScope };
      basis = bucketsOf(deep.run);
    }
    return basis ? { dependents: basis.dependents, sample: basis.sample, backfill: this.backfill(dim, basis) } : null;
  }

  /**
   * How many files a deep run after this record would read for lacking valid coverage. In a grep dimension (`db`) a file its grep did not match counts as
   * reviewed, so only the never covered ones are left; elsewhere it is every file without `read` coverage. A deferred file may still hold an outdated `read`
   * entry that `readShare` counts, or have none and be in both numbers, hence the larger of the two and not the sum.
   *
   * An estimate with known limits. The planner stops at a budget of lines per dimension (`CEILING_LINES`, skills/audit/budget.mjs) and the record holds no line
   * counts, so a large `deferred` makes this too high. Too low: files a later rubric change makes stale, listed files the grep did match, and files edited
   * between a deep run and a later quick one.
   */
  private backfill(dim: string, b: Buckets): number {
    if (typeof b.readShare !== 'number') return 0;
    const uncovered = this.skill.GREP_DIMENSIONS.includes(dim) ? (b.neverCovered ?? 0) : Math.round(b.inScope * (1 - b.readShare));
    return Math.max(uncovered, b.deferred ?? 0);
  }

  modeLabel(run: Run): string {
    return tierMode(modeOf(run, this.skill.DIMENSIONS));
  }

  lastMeasured(state: RepoState, newest: RunRecord): LastMeasured {
    const all = this.skill.state.measuredAll(state, newest.run);
    return { runDay: newest.runDay, modeLabel: this.modeLabel(newest.run), dims: all ? null : this.measuredDims(newest.run) };
  }
}

/** `RowSummary.repoState`: null when the row has no valid record. */
export function stateSummary(runs: RunRecord[], skill: Skill): StateSummary | null {
  const r = new RepoStateReader(runs, skill);
  const { state, newest } = r;
  if (!state || !newest) return null;
  const n = r.records.length;
  return {
    overall: { grade: state.overall.grade, score: state.overall.score, heldBy: state.overall.heldBy },
    dims: Object.fromEntries(skill.DIMENSIONS.map((d) => [d, state.dims[d] ? r.cell(state.dims[d]) : null])),
    lastMeasured: r.lastMeasured(state, newest),
    prior: n > 1 ? overallOf(r.stateAfter(r.records[n - 2].run.runId)) : null,
    delta: r.deltaAt(n - 1)
  };
}

/** `StateView.state`: what the State view draws; null when the row has no valid record. `plans` is the caller's: this file reads no files. */
export function stateView(runs: RunRecord[], skill: Skill, plans: PlansView): StateView['state'] {
  const r = new RepoStateReader(runs, skill);
  const { state, newest } = r;
  if (!state || !newest) return null;
  const findings = newest.run.findings;
  const scores = Object.values(state.dims).flatMap((e) => (e.status === 'measured' ? [e.score] : []));
  const dims: NonNullable<StateView['state']>['dims'] = {};
  for (const d of skill.DIMENSIONS) {
    const e = state.dims[d];
    if (!e) dims[d] = null;
    else if (e.status === 'not-applicable') dims[d] = { status: 'not-applicable', reason: e.reason };
    else {
      const open = openCountsFor(findings, d);
      dims[d] = { ...r.measuredCell(e), runId: e.runId, tier: e.tier, inScope: e.inScope, readShare: e.readShare, open, buckets: r.deepBuckets(d, e),
        ...(e.minorsWeighed !== undefined ? { minorsWeighed: e.minorsWeighed } : {}) };
    }
  }
  const measurements: Measurement[] = [];
  for (let i = r.records.length - 1; i >= Math.max(0, r.records.length - MEASUREMENTS); i -= 1) {
    const { run, runDay } = r.records[i];
    const measured = r.measuredDims(run);
    const after = r.stateAfter(run.runId);
    measurements.push({
      runDay,
      runId: run.runId,
      modeLabel: r.modeLabel(run),
      dims: after && skill.state.measuredAll(after, run) ? null : measured,
      dimCount: measured.length,
      inputTokens: inputTokensOf(run),
      overall: overallOf(r.stateAfter(run.runId)),
      delta: r.deltaAt(i)
    });
  }
  return {
    overall: {
      grade: state.overall.grade,
      score: state.overall.score,
      heldBy: state.overall.heldBy,
      mean: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null
    },
    // Run ids sort by time; a reconciled block ends in its own id, which need not be the newest, so the span is the smallest and largest id.
    basis: { size: state.basis.length, first: r.dayOf([...state.basis].sort()[0]), last: r.dayOf([...state.basis].sort().at(-1) as string) },
    newest: r.lastMeasured(state, newest),
    open: openCounts(findings),
    dims,
    measurements,
    plans
  };
}

/** `RunDetail.stateAfter`: the state's overall after run `runId`, or null when that run measured every applicable dimension of that state. */
export function stateAfterRun(runs: RunRecord[], runId: string, skill: Skill): RunDetail['stateAfter'] {
  const r = new RepoStateReader(runs, skill);
  const record = r.records.find((x) => x.run.runId === runId);
  const state = r.stateAfter(runId);
  if (!record || !state || skill.state.measuredAll(state, record.run)) return null;
  return overallOf(state);
}
