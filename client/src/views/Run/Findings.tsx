import { useEffect, useRef, useState } from 'react';
import type { Run } from '../../../../shared/types';
import { routeHref } from '../../lib/route';
import { initialTab, statusTag, tabCounts, tabOf, tabRows, TABS, type Row, type Tab } from '../../lib/findings';
import { FindingDetail, sevClass, where } from './FindingDetail';

const LABELS: Record<Tab, string> = { new: 'New', open: 'Still open', resolved: 'Resolved', refuted: 'Refuted' };
const rowKey = (r: Row, i: number) => (r.kind === 'finding' ? r.finding.id : `unparsed-${i}`);

/** Where the view starts: the route's finding and its tab, else the first non-empty tab and its first row. */
function start(run: Run, findingId: string | undefined): { tab: Tab; key: string | null } | null {
  const named = findingId === undefined ? undefined : run.findings.find((f) => f.id === findingId);
  if (named) return { tab: tabOf(named.status), key: named.id };
  const tab = initialTab(run);
  if (tab === null) return null;
  const rows = tabRows(run, tab);
  return { tab, key: rowKey(rows[0], 0) };
}

/**
 * The selection lives in state; each pick is also written into the hash with `replaceState` so a reload or a shared link opens it. `replaceState` adds no
 * history entry and fires no `hashchange`, but `useRoute` re-reads the hash on any render, so the next shell render hands that write back as the
 * `findingId` prop. The view is keyed on the run only, and `written` tells our own write echoed back (selection stays) from real navigation to another
 * finding (an aging-list link, a pasted URL), which re-selects it and its tab. Nothing is written until the user picks.
 */
export function Findings({ run, rowId, findingId, today }: { run: Run; rowId: string; findingId?: string; today: string }) {
  const initial = start(run, findingId);
  const [tab, setTab] = useState<Tab>(initial?.tab ?? 'new');
  const [selected, setSelected] = useState<string | null>(initial?.key ?? null);
  const written = useRef(findingId);

  useEffect(() => {
    if (findingId === written.current) return;
    written.current = findingId;
    const next = start(run, findingId);
    if (next) {
      setTab(next.tab);
      setSelected(next.key);
    }
    // `run` is fixed for this instance: the parent keys Findings on its run id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findingId]);

  if (initial === null) {
    return (
      <section className="pane" aria-label="Findings">
        <h2 className="rv-sect-title">Findings</h2>
        <p className="muted rv-none">No findings in this run.</p>
      </section>
    );
  }

  const counts = tabCounts(run);
  const rows = tabRows(run, tab);
  const current = rows.find((r, i) => rowKey(r, i) === selected) ?? rows[0];
  const select = (key: string | null, row: Row | undefined) => {
    setSelected(key);
    const id = row?.kind === 'finding' ? row.finding.id : undefined;
    written.current = id;
    window.history.replaceState(null, '', routeHref({ view: 'run', rowId, runId: run.runId, findingId: id }));
  };
  const pick = (t: Tab) => {
    setTab(t);
    const first = tabRows(run, t)[0];
    select(first ? rowKey(first, 0) : null, first);
  };

  return (
    <section className="pane rv-findings" aria-label="Findings">
      <div className="rv-sect-head">
        <h2 className="rv-sect-title">Findings</h2>
        <span className="rv-sp" />
        <div className="seg" role="group" aria-label="Status">
          {TABS.map((t) => (
            <button key={t} type="button" className={tab === t ? 'on' : undefined} aria-pressed={tab === t} onClick={() => pick(t)}>
              {LABELS[t]} <span className="n">{counts[t]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="rv-split">
        <div className="rv-list">
          {rows.length === 0 && <p className="muted rv-none">None.</p>}
          {rows.map((r, i) => {
            const key = rowKey(r, i);
            const on = current === r;
            return (
              <button key={key} type="button" className={`rv-frow${on ? ' on' : ''}`} aria-pressed={on} onClick={() => select(key, r)}>
                {r.kind === 'finding' ? (
                  <>
                    <span className={`pill ${sevClass(r.finding.severity)}`}>{r.finding.severity}</span>
                    <span className="rv-cl">
                      {r.finding.claim}
                      <br />
                      {where(r.finding) && <span className="mono muted">{where(r.finding)}</span>}
                      <span className="xs muted">
                        {' '}
                        · {r.finding.dimensions.join(', ')} · {statusTag(r.finding)}
                      </span>
                    </span>
                  </>
                ) : (
                  <>
                    <span className="pill">unparsed</span>
                    <span className="rv-cl">
                      <span className="mono">{r.text}</span>
                    </span>
                  </>
                )}
              </button>
            );
          })}
        </div>
        {current && <FindingDetail row={current} today={today} />}
      </div>
    </section>
  );
}
