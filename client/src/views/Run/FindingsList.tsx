import { useEffect, useRef, useState } from 'react';
import { countNewParts, newParts } from '../../../../shared/derive';
import type { Run } from '../../../../shared/types';
import { FindingModal } from '../../components/FindingModal';
import { FindingRow } from '../../components/FindingRow';
import { Segmented } from '../../components/Segmented';
import { filteredCounts, filteredRows, findingDims, initialTab, newSplitText, openingDim, openingTab, tabUnder, TABS, type DimFilter, type Row, type Tab } from '../../lib/findings';
import { parseRoute, routeHref } from '../../lib/route';

type Props = {
  run: Run;
  rowId: string;
  findingId?: string;
  /** The tab the address names; a named finding's own tab wins. */
  routeTab?: Tab;
  today: string;
  /** The skill's dimension order (`meta.dimensions`). */
  dims: string[];
  filter: DimFilter;
  onFilter(d: DimFilter): void;
  /** Bumped by RunView on each report-card Found click, which also sets `filter`. */
  found: number;
};

const LABELS: Record<Tab, string> = { new: 'New', open: 'Still open', resolved: 'Resolved', refuted: 'Refuted' };
/** The dimension filter's key for "All dimensions" (Segmented keys are strings; a dimension id is never empty). */
const ALL = '';
const rowKey = (r: Row, i: number) => (r.kind === 'finding' ? r.finding.id : `unparsed-${i}`);

/**
 * The run's findings: the dimension filter, the status tabs, the rows of the tab under the filter, and the finding
 * modal, which walks that list as filtered. RunView owns the filter (the report card's Found sets it); this view owns the tab and the open row, and is keyed
 * on the run id.
 *
 * The filter, the tab and the open finding are in the hash, so a reload and a copied link keep them. Every pick, row and close writes all three with
 * `replaceState`, leaving out All, a tab the page would open on anyway, and the id of an unparsed row, which has none; nothing is written until the user acts.
 * The route's values are read on mount only: `useRoute` re-reads the hash on any shell render, so later values of the props are often our own write echoed
 * back, and a navigation to the values the props already hold (the same URL pasted again after closing) would not change them at all. Real navigation is a
 * `hashchange` (`replaceState` fires none), so this view listens for it and shows what the hash names, as on mount: a finding of this run opens on its own tab,
 * under the named dimension when it belongs to it and under All otherwise; no finding closes the modal. An id not in the run changes nothing.
 */
export function FindingsList({ run, rowId, findingId, routeTab, today, dims, filter, onFilter, found }: Props) {
  const named = (id: string | undefined) => (id === undefined ? undefined : run.findings.find((f) => f.id === id));
  const tabFor = (id: string | undefined, wanted: Tab | undefined, dim: DimFilter) => (named(id) ? undefined : wanted) ?? openingTab(run, id, dim);
  const [tab, setTab] = useState<Tab>(() => tabFor(findingId, routeTab, filter));
  const [open, setOpen] = useState<string | null>(() => named(findingId)?.id ?? null);

  // `run` and `rowId` are fixed for this instance (RunView keys it on the run id), and `onFilter` only sets RunView's state, so the effect runs once.
  useEffect(() => {
    const onHash = () => {
      const route = parseRoute(window.location.hash);
      // Another view, repo or run: RunView re-renders or re-keys this list.
      if (route.view !== 'run' || route.rowId !== rowId || (route.runId !== undefined && route.runId !== run.runId)) return;
      if (route.findingId !== undefined && !named(route.findingId)) return;
      const dim = openingDim(run, dims, route.dim, route.findingId);
      onFilter(dim);
      setTab(tabFor(route.findingId, route.tab, dim));
      setOpen(route.findingId ?? null);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A Found click (a new `found`, with `filter` already set) moves off a tab the new filter leaves empty, as a filter button does in `pickDim`.
  const [seenFound, setSeenFound] = useState(found);
  if (found !== seenFound) {
    setSeenFound(found);
    setTab(tabUnder(run, filter, tab));
  }

  /** What the reader now sees, as the hash: the open finding (`id`), the filter and the tab. */
  const write = (id: string | undefined, dim: DimFilter, on: Tab) =>
    window.history.replaceState(
      null,
      '',
      routeHref({ view: 'run', rowId, runId: run.runId, findingId: id, dim: dim ?? undefined, tab: on === openingTab(run, id, dim) ? undefined : on })
    );
  // The tab a Found click lands on is settled only by the render above, so that click is written here; the other picks are written where they happen.
  const writtenFound = useRef(found);
  useEffect(() => {
    if (writtenFound.current === found) return;
    writtenFound.current = found;
    write(undefined, filter, tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found]);

  if (initialTab(run) === null) {
    return (
      <section className="pane" aria-label="Findings">
        <h2 className="rv-sect-title">Findings</h2>
        <p className="sm muted rv-none">No findings in this run.</p>
      </section>
    );
  }

  const counts = filteredCounts(run, filter);
  const rows = filteredRows(run, tab, filter);
  // Whether the run can tell new from old is the whole run's matter (`newParts`); what the line counts is the New rows as filtered.
  const split = tab === 'new' && rows.length > 0 && newParts(run.findings) ? newSplitText(countNewParts(rows.flatMap((r) => (r.kind === 'finding' ? [r.finding] : [])))) : null;
  const index = open === null ? -1 : rows.findIndex((r, i) => rowKey(r, i) === open);
  const show = (i: number) => {
    const row = rows[i];
    setOpen(rowKey(row, i));
    write(row.kind === 'finding' ? row.finding.id : undefined, filter, tab);
  };
  const close = () => {
    setOpen(null);
    write(undefined, filter, tab);
  };
  const pickDim = (dim: DimFilter) => {
    const on = tabUnder(run, dim, tab);
    onFilter(dim);
    setTab(on);
    write(undefined, dim, on);
  };
  const pickTab = (on: Tab) => {
    setTab(on);
    write(undefined, filter, on);
  };

  return (
    <section className="pane" aria-label="Findings">
      <div className="rv-fhead">
        <h2 className="rv-sect-title">Findings</h2>
        <Segmented
          label="Dimension"
          items={[{ key: ALL, label: 'All dimensions' }, ...findingDims(run, dims).map((d) => ({ key: d, label: d }))]}
          value={filter ?? ALL}
          onChange={(k) => pickDim(k === ALL ? null : k)}
        />
        <span className="rv-sp" />
        <Segmented<Tab> label="Status" items={TABS.map((t) => ({ key: t, label: LABELS[t], count: counts[t] }))} value={tab} onChange={pickTab} />
      </div>
      {split && (
        <p className="sm muted rv-split">
          <span>{split.introduced}</span>
          {split.rest}
        </p>
      )}
      {rows.length === 0 && <p className="sm muted rv-none">{filter === null ? 'No findings in this tab.' : `No findings for ${filter} in this tab.`}</p>}
      <div className="rv-flist">
        {rows.map((r, i) => (
          <FindingRow key={rowKey(r, i)} row={r} today={today} onOpen={() => show(i)} />
        ))}
      </div>
      {index >= 0 && <FindingModal rows={rows} index={index} today={today} onIndex={show} onClose={close} />}
    </section>
  );
}
