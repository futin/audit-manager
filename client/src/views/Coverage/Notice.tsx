import type { ReactNode } from 'react';
import { KEEP_RUNS, UNREGISTERED_GRACE_DAYS, type CoverageStatus, type RangeTooLarge } from '../../../../shared/coverage';
import { LoadError } from '../../components/LoadError';
import { isUnavailable } from '../../hooks/useCoverage';
import { formatDayFull, todayLocal } from '../../lib/dates';
import { count } from './words';

export const UNAFFECTED = 'Reports, grades and scheduling are unaffected.';

/** What the server's retention pass deletes (`server/src/coverage/retention.ts`), for the notices of removed evidence. */
export const RETENTION =
  `The board keeps the detailed evidence of each repo’s newest ${KEEP_RUNS} deep audits, ` +
  `and drops a repo’s evidence ${UNREGISTERED_GRACE_DAYS} days after it leaves the board.`;
/** The local day of a removal. */
export const removalDay = (removedAt: string) => formatDayFull(todayLocal(new Date(removedAt)));

type Props = { title: ReactNode; children?: ReactNode; onRetry?: () => void; red?: boolean; alert?: boolean; action?: ReactNode };

/** What takes the place of everything below the header, on Coverage and on Run › Reads. */
export function Notice({ title, children, onRetry, red, alert, action }: Props) {
  return (
    <section className={`pane cv-empty${red ? ' r' : ''}`} role={alert || red ? 'alert' : 'status'}>
      <h2>{title}</h2>
      {children !== undefined && <p>{children}</p>}
      {action}
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </section>
  );
}

/**
 * A failed coverage request that takes the page's place: a 503 as the notice that says why the database cannot answer now, anything else as `LoadError`. An
 * error does so only when it is a 503 or no readable answer is held for the request; otherwise the page stays, with a `LoadError inline`.
 */
export function CoverageLoadError({ error, onRetry, action }: { error: Error; onRetry: () => void; action?: ReactNode }) {
  if (isUnavailable(error)) return <Notice alert title={error.message} onRetry={onRetry} action={action} />;
  return (
    <LoadError error={error} onRetry={onRetry}>
      {action && <> {action}</>}
    </LoadError>
  );
}

export function UnsupportedSchema({ code }: { code: string | null }) {
  return (
    <Notice red title={<>The evidence database has an unsupported schema (<code className="cv-code">{code}</code>).</>}>
      {UNAFFECTED}
    </Notice>
  );
}

type RunState = { status: CoverageStatus; code: string | null; removedAt?: string; tooLarge?: RangeTooLarge };

type RunNoticeProps = {
  /** The page it stands on. The plan is read together with the later run's plan, so it can be too large where the run's own evidence is not. */
  page: 'reads' | 'plan';
  answer: RunState;
  /** Links the run's report. */
  report: ReactNode;
  onRetry(): void;
};

/** The notice for one run whose evidence gives no numbers, on Run › Reads and on its plan. */
export function RunNotice({ page, answer, report, onRetry }: RunNoticeProps) {
  const { status, code, removedAt, tooLarge } = answer;
  if (status === 'unsupported-schema') return <UnsupportedSchema code={code} />;
  if (status === 'pending') return <Notice alert title="Evidence for this run is waiting to be ingested." onRetry={onRetry} />;
  if (status === 'rejected')
    return (
      <Notice red title={<>This run’s evidence was rejected (<code className="cv-code">{code}</code>).</>}>
        {UNAFFECTED}
      </Notice>
    );
  if (status === 'range-too-large')
    return (
      <Notice title={`This ${page === 'plan' ? 'plan' : 'audit'} holds too much evidence to read at once.`} action={report}>
        {tooLarge &&
          (page === 'plan'
            ? `The audit, together with any later plan it is compared with, holds over ${count(tooLarge.limit)} evidence rows.`
            : `It holds over ${count(tooLarge.limit)} evidence rows.`)}
      </Notice>
    );
  if (status === 'removed')
    return (
      <Notice title="This run’s evidence was removed" action={report}>
        {RETENTION} {removedAt && `This run’s was removed on ${removalDay(removedAt)}. `}Its report and grades are unaffected.
      </Notice>
    );
  return (
    <Notice title="No local read history" action={report}>
      This run’s evidence was recorded on another machine, or before evidence was kept. Its report and grades are unaffected.
    </Notice>
  );
}
