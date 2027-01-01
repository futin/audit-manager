import { useState } from 'react';
import type { AgingItem } from '../../../../shared/types';
import { FindingModal } from '../../components/FindingModal';
import { FindingRow } from '../../components/FindingRow';
import { ageOf } from '../../lib/dates';
import type { Row } from '../../lib/findings';
import { routeHref } from '../../lib/route';

type Props = {
  items: AgingItem[];
  /** `TrendsResponse.agingAsOf`: the day the ages are counted to; null for today. */
  asOf: string | null;
  rowId: string;
  /** The newest column's run id, the target of "All N open". */
  latestRunId: string;
  openNow: number;
  today: string;
};

/** An aging item is a finding with the run it was read from on top; the shared row and modal take it as one. */
const toRow = (a: AgingItem): Row => ({ kind: 'finding', finding: a });

/**
 * The longest-open findings of the newest run, oldest first seen first. A row opens the FindingModal over Trends, walking this list; the hash never changes,
 * so the modal state is local. It is the open finding's id, since a refetch under the dialog can move the finding or drop it from the list; without its run id,
 * which a newer run changes.
 */
export function LongestOpen({ items, asOf, rowId, latestRunId, openNow, today }: Props) {
  const [open, setOpen] = useState<string | null>(null);
  const index = items.findIndex((a) => a.id === open);
  // Forgotten rather than hidden, so the dialog does not open again by itself when the finding comes back.
  if (open !== null && index < 0) setOpen(null);
  const rows = items.map(toRow);
  return (
    <section className="pane tr-aging" aria-label="Open the longest">
      <div className="tr-title">
        <h2 className="tr-pt">Open the longest</h2>
        <span className="sm muted">by first seen · a row opens the finding</span>
        <span className="tr-sp" />
        <a className="sm" href={routeHref({ view: 'run', rowId, runId: latestRunId })}>
          All {openNow} open ›
        </a>
      </div>
      {items.length === 0 && <p className="sm muted tr-none">None.</p>}
      <div className="tr-flist">
        {items.map((a, i) => {
          const days = ageOf(a.firstSeen, asOf ?? today);
          return (
            <FindingRow
              key={`${a.runId}|${a.id}`}
              row={rows[i]}
              today={today}
              lead={
                <span className="tr-agec">
                  <b>{days}</b> {days === 1 ? 'day' : 'days'} open
                </span>
              }
              onOpen={() => setOpen(a.id)}
            />
          );
        })}
      </div>
      {index >= 0 && <FindingModal rows={rows} index={index} today={today} onIndex={(i) => setOpen(items[i].id)} onClose={() => setOpen(null)} />}
    </section>
  );
}
