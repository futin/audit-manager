import type { ReactNode } from 'react';
import type { CoverageStatus, RangeTooLarge } from '../../../../shared/coverage';
import { count } from './words';

export const UNAFFECTED = 'Reports, grades and scheduling are unaffected.';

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

export function UnsupportedSchema({ code }: { code: string | null }) {
  return (
    <Notice red title={<>The evidence database has an unsupported schema (<code className="cv-code">{code}</code>).</>}>
      {UNAFFECTED}
    </Notice>
  );
}

type RunState = { status: CoverageStatus; code: string | null; tooLarge?: RangeTooLarge };

/** The notice for one run whose evidence gives no numbers, on Run › Reads and on its plan. `report` links the run's report. */
export function RunNotice({ answer, report, onRetry }: { answer: RunState; report: ReactNode; onRetry(): void }) {
  const { status, code, tooLarge } = answer;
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
      <Notice title="This audit holds too much evidence to read at once." action={report}>
        {tooLarge && `It holds over ${count(tooLarge.limit)} evidence rows.`}
      </Notice>
    );
  return (
    <Notice title="No local read history" action={report}>
      This run’s evidence was recorded on another machine, or before evidence was kept. Its report and grades are unaffected.
    </Notice>
  );
}
