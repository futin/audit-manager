import { useEffect, useState } from 'react';
import type { Run } from '../../../../shared/types';
import { FindingModal } from '../../components/FindingModal';
import { FindingRow } from '../../components/FindingRow';
import { Segmented } from '../../components/Segmented';
import { filteredCounts, filteredRows, findingDims, initialTab, tabOf, TABS, type DimFilter, type Row, type Tab } from '../../lib/findings';
import { parseRoute, routeHref } from '../../lib/route';

type Props = {
  run: Run;
  rowId: string;
  findingId?: string;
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
 * The run's findings (docs/subsystems/board.md § Findings list): the dimension filter, the status tabs, the rows of the tab under the filter, and the finding
 * modal, which walks that list as filtered. RunView owns the filter (the report card's Found sets it); this view owns the tab and the open row, and is keyed
 * on the run id.
 *
 * Opening a row writes its finding id into the hash with `replaceState` (an unparsed row, or closing, writes the bare run). Nothing is written until the
 * user opens a row. The route's `findingId` is read on mount only: `useRoute` re-reads the hash on any shell render, so later values of the prop are often
 * our own write echoed back, and a navigation to the id the prop already holds (the same URL pasted again after closing) would not change it at all. Real
 * navigation is a `hashchange` (`replaceState` fires none), so this view listens for it: a finding of this run sets filter All, that finding's tab, and opens
 * it; the bare run closes the modal; an id not in the run changes nothing.
 */
export function FindingsList({ run, rowId, findingId, today, dims, filter, onFilter, found }: Props) {
  const named = (id: string | undefined) => (id === undefined ? undefined : run.findings.find((f) => f.id === id));
  const [tab, setTab] = useState<Tab>(() => {
    const f = named(findingId);
    return f ? tabOf(f.status) : (initialTab(run) ?? 'new');
  });
  const [open, setOpen] = useState<string | null>(() => named(findingId)?.id ?? null);

  // `run` and `rowId` are fixed for this instance (RunView keys it on the run id), and `onFilter` only sets RunView's state, so both effects run once.
  useEffect(() => {
    if (named(findingId)) onFilter(null);
    const onHash = () => {
      const route = parseRoute(window.location.hash);
      // Another view, repo or run: RunView re-renders or re-keys this list.
      if (route.view !== 'run' || route.rowId !== rowId || (route.runId !== undefined && route.runId !== run.runId)) return;
      if (route.findingId === undefined) return setOpen(null);
      const f = named(route.findingId);
      if (!f) return;
      onFilter(null);
      setTab(tabOf(f.status));
      setOpen(f.id);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A Found click (a new `found`, with `filter` already set) moves off a tab the new filter leaves empty; a filter button keeps the tab.
  const [seenFound, setSeenFound] = useState(found);
  if (found !== seenFound) {
    setSeenFound(found);
    const counts = filteredCounts(run, filter);
    const next = TABS.find((t) => counts[t] > 0);
    if (counts[tab] === 0 && next) setTab(next);
  }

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
  const index = open === null ? -1 : rows.findIndex((r, i) => rowKey(r, i) === open);
  const write = (row: Row | undefined) => {
    const id = row?.kind === 'finding' ? row.finding.id : undefined;
    window.history.replaceState(null, '', routeHref({ view: 'run', rowId, runId: run.runId, findingId: id }));
  };
  const show = (i: number) => {
    setOpen(rowKey(rows[i], i));
    write(rows[i]);
  };
  const close = () => {
    setOpen(null);
    write(undefined);
  };

  return (
    <section className="pane" aria-label="Findings">
      <div className="rv-fhead">
        <h2 className="rv-sect-title">Findings</h2>
        <Segmented
          label="Dimension"
          items={[{ key: ALL, label: 'All dimensions' }, ...findingDims(run, dims).map((d) => ({ key: d, label: d }))]}
          value={filter ?? ALL}
          onChange={(k) => onFilter(k === ALL ? null : k)}
        />
        <span className="rv-sp" />
        <Segmented<Tab> label="Status" items={TABS.map((t) => ({ key: t, label: LABELS[t], count: counts[t] }))} value={tab} onChange={setTab} />
      </div>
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
