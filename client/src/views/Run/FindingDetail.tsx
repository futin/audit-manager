import type { Finding } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';
import { statusTag, type Row } from '../../lib/findings';

export const sevClass = (s: Finding['severity']) => (s === 'Critical' ? 'r' : s === 'Important' ? 'a' : '');
export const where = (f: Finding) => (f.file ? (f.line === undefined ? f.file : `${f.file}:${f.line}`) : null);

function Section({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <h4>{title}</h4>
      <p>{text}</p>
    </div>
  );
}

/** The selected row, as text only: every field is a React text node, never markup. */
export function FindingDetail({ row, today }: { row: Row; today: string }) {
  if (row.kind === 'unparsed') {
    return (
      <aside className="rv-detail pane" aria-label="Finding detail">
        <div className="rv-dl">
          <div className="rv-pills">
            <span className="pill">unparsed</span>
          </div>
          <p className="rv-mono-text">{row.text}</p>
          <p className="sm muted">An auditor line the skill could not read as a finding.</p>
        </div>
      </aside>
    );
  }
  const f = row.finding;
  const loc = where(f);
  return (
    <aside className="rv-detail pane" aria-label="Finding detail">
      <div className="rv-dl">
        <div className="rv-pills">
          <span className={`pill ${sevClass(f.severity)}`}>{f.severity}</span>
          <span className="pill">{f.dimensions.join(', ')}</span>
          <span className="pill">{statusTag(f)}</span>
        </div>
        {f.claim && <div className="rv-claim">{f.claim}</div>}
        {loc && <div className="mono rv-loc">{loc}</div>}
        {f.evidence && <Section title="Evidence" text={f.evidence} />}
        {f.failureScenario && <Section title="Failure scenario" text={f.failureScenario} />}
        <Section title="Verification" text={f.verification?.trim() || (f.severity === 'Minor' ? 'Not verified — skeptics check Critical and Important only.' : '—')} />
        {f.fix && <Section title="Fix" text={f.fix} />}
        <div className="xs muted rv-meta">
          {f.firstSeen && <span>First seen {formatDay(f.firstSeen, today)}</span>}
          <span className="mono">{f.id}</span>
        </div>
        {f.cited && f.cited.length > 0 && (
          <div>
            <h4>Cited files</h4>
            <ul className="rv-cited mono">
              {f.cited.map((c) => (
                <li key={c.path}>
                  {c.path}
                  {c.v ? ` @ ${c.v}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </aside>
  );
}
