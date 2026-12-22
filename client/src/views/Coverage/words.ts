import { formatDay } from '../../lib/dates';
import { runTime } from '../../lib/format';

/** The words the board puts on the server's reason codes. An unknown code is shown as it is, never as nothing. */
const SIGNAL_REASONS: Record<string, string> = {
  deferred_twice: 'deferred twice in a row',
  unread_twice: 'still unread twice in a row',
  no_accepted_attempt: 'its shard has no accepted attempt',
  transcript_missing: 'its shard’s transcript is missing',
  parse_failed: 'its shard’s transcript could not be read',
  docs_freshness: 'given out again: the doc was due for a freshness check',
  listed: 'given out again: it was listed for another look',
  first_review: 'given out again as a first review',
  content_change: 'given out again as changed',
  rubric_or_tier: 'given out again: the rubric or the tier changed'
};

/** Why a next-run preview is unavailable (`skills/audit/next-plan.mjs`). */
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
  tests_override_unknown: 'The tests setting the audit used was not saved.'
};

export const signalReasonText = (code: string): string => SIGNAL_REASONS[code] ?? code;
export const previewReasonText = (code: string): string => PREVIEW_REASONS[code] ?? code;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** `Sat 12 Dec · 11:20`: how one audit is named in a sentence. */
export function runName(day: string, runId: string, imported: boolean, today: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const time = runTime(runId, imported);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${formatDay(day, today)}${time ? ` · ${time}` : ''}`;
}

export const count = (n: number): string => n.toLocaleString('en-US');
/** “≥ ” before a numerator that missing evidence makes a lower bound. */
export const atLeast = (lowerBound: boolean): string => (lowerBound ? '≥ ' : '');
export const percent = (share: number | null): string => (share === null ? '–' : `${Math.round(share * 100)}%`);
