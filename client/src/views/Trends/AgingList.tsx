import type { AgingItem } from '../../../../shared/types';
import { daysBetween } from '../../../../shared/derive';
import { statusTag } from '../../lib/findings';
import { formatDay } from '../../lib/dates';
import { routeHref } from '../../lib/route';
import { sevClass } from '../Run/FindingDetail';

/** The newest run's open findings, oldest first seen first (the API sorts and cuts to ten). */
export function AgingList({ items, rowId, today }: { items: AgingItem[]; rowId: string; today: string }) {
  return (
    <section className="pane tr-aging" aria-label="Open the longest">
      <div className="tr-title">
        <h2 className="tr-pt">Open the longest</h2>
        <span className="sm muted">by first seen</span>
      </div>
      {items.length === 0 && <p className="muted tr-none">None.</p>}
      {items.map((a) => {
        const loc = a.file ? (a.line === undefined ? a.file : `${a.file}:${a.line}`) : null;
        const href = routeHref({ view: 'run', rowId, runId: a.runId, findingId: a.id });
        return (
          <a
            key={`${a.runId}|${a.id}`}
            className="tr-age"
            href={href}
            onClick={(e) => {
              // A plain click sets the hash itself; a modified click keeps the browser's own open-in-new-tab.
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              window.location.hash = href;
            }}
          >
            <span className="tr-days">
              {Math.max(0, daysBetween(a.firstSeen, today))}
              <span className="xs muted tr-days-unit">{Math.max(0, daysBetween(a.firstSeen, today)) === 1 ? 'day' : 'days'}</span>
            </span>
            <span className="tr-agebody">
              <span className="tr-agehead">
                <span className={`pill ${sevClass(a.severity)}`}>{a.severity}</span>
                <span className="xs muted">
                  {a.dimensions.join(', ')} · since {formatDay(a.firstSeen, today)} · {statusTag(a)}
                </span>
              </span>
              {a.claim && <span className="tr-claim">{a.claim}</span>}
              {loc && <span className="mono muted tr-loc">{loc}</span>}
            </span>
          </a>
        );
      })}
    </section>
  );
}
