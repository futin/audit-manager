import type { ReactNode } from 'react';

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
