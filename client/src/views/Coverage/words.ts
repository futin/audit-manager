import { formatDay } from '../../lib/dates';
import { runTime } from '../../lib/format';

/** The words the board puts on the server's reason codes. An unknown code is shown as it is, never as nothing. */
const SIGNAL_REASONS: Record<string, string> = {
  deferred_twice: 'deferred twice in a row',
  unread_twice: 'still unread twice in a row',
  no_accepted_attempt: 'no accepted transcript',
  transcript_missing: 'its shard’s transcript is missing',
  parse_failed: 'its shard’s transcript could not be read',
  // Why a file read before at the same version was given out again (`skills/audit/scope.mjs`), and the server's word for none.
  sample: 'picked for a re-check',
  docs_freshness: 'the doc was due for a freshness check',
  rubric_or_tier: 'the rubric or the tier changed',
  changed_dependency: 'a file it points to changed',
  unknown_baseline_edge: 'it points into the repo, with no earlier state to compare',
  content_change: 'counted as changed',
  listed: 'listed for another look',
  first_review: 'first review',
  unknown: 'no reason recorded',
  // The signals of one audit (`server/src/coverage/signals.ts`): why a file is under the picked one.
  dispatch_missing: 'its dimension has no dispatch record',
  dispatch_facts_missing: 'the run kept no dispatch record',
  plan_missing: 'the run kept no plan',
  run_missing: 'the run has no evidence',
  run_pending: 'the run’s evidence is waiting',
  run_rejected: 'the run’s evidence was rejected',
  no_observed_read: 'no read in its trace',
  assigned: 'given to more than one shard',
  read: 'read by more than one shard',
  same_lines: 'the same lines read again',
  other_shard: 'given to another shard',
  deferred: 'deferred by the plan',
  skipped: 'skipped by the plan',
  outside_scope: 'outside the run’s scope',
  outcome_mismatch: 'the ledger saved another outcome than expected',
  dry_run_stats_changed: 'the ledger’s dry-run counts changed'
};

/** Why a next-run preview is unavailable (`skills/audit/next-plan.mjs`, and `withOutcome` in `evidence-batch.mjs`). */
const PREVIEW_REASONS: Record<string, string> = {
  drift_during_planning: 'Files changed while the preview was being planned.',
  content_changed: 'Files changed during the audit.',
  dirty_changed: 'The working tree’s uncommitted changes differed by the end of the audit.',
  head_moved: 'New commits landed during the audit.',
  git_mode_changed: 'The repository’s git setup changed during the audit.',
  ledger_missing: 'The coverage ledger is missing.',
  ledger_unreadable: 'The coverage ledger could not be read.',
  ledger_mismatch: 'The coverage ledger changed after the audit wrote it.',
  dimension_missing: 'The audit’s own description of a dimension is gone.',
  template_mismatch: 'The audit instructions changed during the audit.',
  tests_override_unknown: 'The tests setting the audit used was not saved.',
  preview_failed: 'The plan could not be computed.',
  preview_row_unmapped: 'Part of the plan names files the preview did not list.'
};

/** `preview_withheld` stands for three causes that only the preview's status tells apart. */
const WITHHELD: Record<string, string> = {
  skipped: 'The audit kept no coverage ledger, so no plan was taken.',
  withheld: 'The coverage ledger was not written, so no plan was taken.',
  stale: 'Files changed after the audit wrote its ledger, so no plan was taken.'
};

export const signalReasonText = (code: string): string => SIGNAL_REASONS[code] ?? code;
/** `status` is the preview's: `PreviewSummary.status`, or `assumptions.previewStatus` of a `next` answer. */
export const previewReasonText = (code: string, status: string | null): string =>
  code === 'preview_withheld' ? (WITHHELD[status ?? ''] ?? WITHHELD.withheld) : (PREVIEW_REASONS[code] ?? code);

/** Every distinct reason once: a preview can store one per drifted input, or the same one for each dimension. */
export const previewReasonsText = (reasons: { code: string }[], status: string | null): string =>
  [...new Set(reasons.map((r) => previewReasonText(r.code, status)))].join(' ');

/** Why the next plan lists a file (`skills/audit/scope.mjs`), where the plan's words differ from a signal's. */
const PLAN_REASONS: Record<string, string> = {
  listed: 'never credited: under half read',
  first_review: 'no read recorded',
  sample: 'routine re-check',
  valid_skip: 'already covered'
};

export const planReasonText = (reason: string | null): string => (reason === null ? '–' : (PLAN_REASONS[reason] ?? signalReasonText(reason)));

/** How the plan read a dimension (`mode` in `skills/audit/scope.mjs`). */
const MODES: Record<string, string> = { delta: 'incremental', full: 'full' };
export const modeText = (code: string): string => MODES[code] ?? code;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `Sat 12 Dec`. */
export function dayName(day: string, today: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${formatDay(day, today)}`;
}

/** `Sat 12 Dec · 11:20`: how one audit is named in a sentence. */
export function runName(day: string, runId: string, imported: boolean, today: string): string {
  const time = runTime(runId, imported);
  return `${dayName(day, today)}${time ? ` · ${time}` : ''}`;
}

export const count = (n: number): string => n.toLocaleString('en-US');
/** “≥ ” before a numerator that missing evidence makes a lower bound. */
export const atLeast = (lowerBound: boolean): string => (lowerBound ? '≥ ' : '');

/**
 * A share of lines. A zero denominator has none and reads “—”, with no “≥”. Only a full share reads 100% and only an empty one 0%; a lower bound too small
 * to round to 1% is “> 0%”.
 */
export function percent(share: number | null, lowerBound = false): string {
  if (share === null) return '—';
  if (share > 0 && share < 0.005) return lowerBound ? '> 0%' : '<1%';
  return `${atLeast(lowerBound)}${share < 1 ? Math.min(Math.round(share * 100), 99) : 100}%`;
}
