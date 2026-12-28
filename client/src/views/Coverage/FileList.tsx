import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BUCKETS, type Bucket, type CoverageFiles, type FileRow, type FileSort, type SignalCode } from '../../../../shared/coverage';
import { LoadError } from '../../components/LoadError';
import { Tip } from '../../components/Tip';
import { count, whyText } from './words';

export type FileColumn = {
  head: string;
  /** The column header is then a button that sorts by it; each sort has one direction, the server's. */
  sort?: FileSort;
  right?: boolean;
  /** The line strip, which the reason column replaces while a signal is picked. */
  strip?: boolean;
  cell(file: FileRow): ReactNode;
};

export type SignalChip = { code: SignalCode; label: string; count: number };

/**
 * The plan, next or credit entry a row shows of the several dimensions that can decide on one file: the picked dimension's, else the one that gives the file
 * to a shard, else the first by dimension name. `others` are the rest by name, none with a picked dimension.
 */
export function shownDecision<T extends { dim: string; shard?: number | null }>(entries: T[], dim?: string): { shown: T | null; others: T[] } {
  if (dim !== undefined) return { shown: entries.find((e) => e.dim === dim) ?? null, others: [] };
  const byName = [...entries].sort((a, b) => a.dim.localeCompare(b.dim));
  const shown = byName.find((e) => e.shard != null) ?? byName[0] ?? null;
  return { shown, others: byName.filter((e) => e !== shown) };
}

/** A decision cell: the shown entry's words, then “+N” whose tooltip names every entry. */
export function Decision<T extends { dim: string; shard?: number | null }>(props: {
  entries: T[];
  dim?: string;
  words(entry: T): string;
  /** One entry of the tooltip, where the cell's words already name its dimension. */
  tip?(entry: T): string;
}) {
  const { entries, dim, words, tip = (e: T) => `${e.dim}: ${words(e)}` } = props;
  const { shown, others } = shownDecision(entries, dim);
  if (!shown) return <span className="muted">–</span>;
  return (
    <>
      {words(shown)}
      {others.length > 0 && (
        <>
          {' '}
          <Tip float text={[shown, ...others].map(tip).join(' · ')}>
            <span className="muted">+{others.length}</span>
          </Tip>
        </>
      )}
    </>
  );
}

/** The dimension a list is narrowed to, as a chip. */
export function DimensionChip({ value, dims, onPick }: { value?: string; dims: string[]; onPick(dim: string | undefined): void }) {
  // What the address names is on offer even where the audit has no such dimension to read, or the box would show “all” and could not clear it.
  const offered = value === undefined || dims.includes(value) ? dims : [...dims, value];
  return (
    <label className={`chip cv-chip${value ? ' on' : ''}`}>
      <span className="muted">Dimension</span>
      <select aria-label="Dimension" value={value ?? ''} onChange={(e) => onPick(e.target.value || undefined)}>
        <option value="">all</option>
        {offered.map((d) => (
          <option key={d} value={d}>
            {d}
          </option>
        ))}
      </select>
    </label>
  );
}

/** “Show 100 more” under a paged list, fewer when fewer remain, and nothing once it is complete. */
export function ShowMore({ left, loading, onMore }: { left: number; loading: boolean; onMore(): void }) {
  if (left <= 0) return null;
  return (
    <button type="button" className="chip cv-chip" disabled={loading} onClick={onMore}>
      Show {Math.min(PAGE, left)} more
    </button>
  );
}

const BAND: Record<Bucket, { className: string; word: string; legend: string }> = {
  '0': { className: 'cv-b0', word: 'never read', legend: 'never read' },
  '1': { className: 'cv-b1', word: 'read once', legend: 'once' },
  '2-3': { className: 'cv-b2', word: 'read 2–3×', legend: '2–3×' },
  '4-9': { className: 'cv-b4', word: 'read 4–9×', legend: '4–9×' },
  '10+': { className: 'cv-b10', word: 'read 10×+', legend: '10×+' },
  unknown: { className: 'cv-bu', word: 'unknown', legend: 'unknown' }
};

function Strip({ strip }: { strip: Bucket[] }) {
  if (strip.length === 0) return <span className="muted">–</span>;
  // The colours' text equivalent.
  const parts = BUCKETS.map((b) => ({ b, n: strip.filter((s) => s === b).length })).filter((p) => p.n > 0);
  const label = parts.map((p) => `${Math.round((p.n / strip.length) * 100)}% ${BAND[p.b].word}`).join(', ');
  return (
    <span className="cv-strip" role="img" aria-label={`Line bands: ${label}`}>
      {strip.map((b, i) => (
        <i key={i} className={BAND[b].className} />
      ))}
    </span>
  );
}

export const pathColumn = (href: (file: FileRow) => string): FileColumn => ({
  head: 'File',
  sort: 'path',
  cell: (f) => (
    <span className="cv-path mono">
      <a href={href(f)}>{f.path}</a>
      {f.versionTag !== null && <span className="muted"> {f.versionTag}</span>}
    </span>
  )
});
export const stripColumn: FileColumn = { head: 'Lines, 1 to end', strip: true, cell: (f) => <Strip strip={f.strip} /> };

const SORT_WORDS: Record<FileSort, string> = { coverage: 'least read first', path: 'by path', lines: 'longest first', repeats: 'most repeats first', calls: 'most calls first' };
const ASCENDING: readonly FileSort[] = ['coverage', 'path'];
const WHY: FileColumn = { head: 'Why', cell: (f) => <span className="muted">{f.signalReason === undefined ? '–' : whyText(f.signalReason, f.signalCause, f.signalUnits)}</span> };
const PAGE = 100;
const SEARCH_DELAY_MS = 250;

/** The path search: typing is committed after a pause, and a query set from outside (back, a shared address) fills the box. */
function Search({ value, onSearch }: { value: string; onSearch(q: string): void }) {
  const [typed, setTyped] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The latest one: a chip or dimension picked during the pause is part of the address the search is written into.
  const commit = useRef(onSearch);
  commit.current = onSearch;
  useEffect(() => setTyped(value), [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <input
      className="cv-search"
      type="search"
      aria-label="Search paths"
      placeholder="Search paths"
      value={typed}
      onChange={(e) => {
        const next = e.target.value;
        setTyped(next);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => commit.current(next), SEARCH_DELAY_MS);
      }}
    />
  );
}

type Props = {
  columns: FileColumn[];
  chips: SignalChip[];
  /** Controls ahead of the signal chips. */
  picker?: ReactNode;
  signal?: SignalCode;
  onSignal(signal: SignalCode | undefined): void;
  sort: FileSort;
  onSort(sort: FileSort): void;
  q: string;
  onSearch(q: string): void;
  /** Something besides the search and the signal narrows the list, so its total is a match count and not the scope's. */
  narrowed: boolean;
  /** Null while the first page loads. */
  page: CoverageFiles | null;
  /** Shown in place of the table when the answer is a typed state without a list. */
  problem?: ReactNode;
  /** Why the newest request failed: under the rows of a loaded page, else in their place. */
  error: Error | null;
  onRetry(): void;
  loadingMore: boolean;
  onMore(): void;
  /** Evidence is missing, so a line may be drawn as unknown. */
  unknown: boolean;
  /** What the total counts when nothing narrows the list. */
  whole?: string;
  /** The header also says the sort in words. */
  sortWords?: boolean;
};

/** The flat, searchable, sortable, paged files list, shared by Coverage and Run › Reads; the caller gives the columns, the chips and the sort. */
export function FileList({ columns, chips, picker, signal, onSignal, sort, onSort, q, onSearch, narrowed, page, problem, error, onRetry, loadingMore, onMore, unknown, whole = 'in scope', sortWords = true }: Props) {
  const shown = signal === undefined ? columns : [...columns.filter((c) => !c.strip), WHY];
  // While another sort, chip or search is asked for, the last rows hold their place unseen: the page keeps its height, so it does not jump, and the header
  // keeps the button that was pressed.
  const last = useRef<CoverageFiles | undefined>(undefined);
  if (page) last.current = page;
  const drawn = page ?? last.current;
  const unseen = page ? undefined : ({ visibility: 'hidden' } as const);
  const items = drawn?.items ?? [];
  const left = drawn ? drawn.total - items.length : 0;
  // A failed request leaves nothing to show but its reason, unless there is a list to keep.
  const failed = error !== null && (!page || Boolean(problem));
  const listed = !failed && !problem;
  const match = narrowed || q !== '' || signal !== undefined;
  return (
    <section className="pane cv-pane" aria-label="Files">
      <div className="cv-title">
        <span className="cv-pt">Files</span>
        {page && (
          <span className="sm muted">
            {count(page.total)} {match ? 'match' : whole}
            {sortWords && ` · ${SORT_WORDS[sort]}`}
          </span>
        )}
        <span className="cv-sp" />
        <Search value={q} onSearch={onSearch} />
      </div>
      <div className="cv-chips">
        {picker}
        {chips.map((chip) => (
          <button key={chip.code} type="button" className={`chip cv-chip${signal === chip.code ? ' on' : ''}`} aria-pressed={signal === chip.code} onClick={() => onSignal(signal === chip.code ? undefined : chip.code)}>
            {chip.label} <span className="cv-n">{count(chip.count)}</span>
          </button>
        ))}
      </div>
      {!failed && problem}
      {listed && page && items.length === 0 && <p className="sm muted">No files match.</p>}
      {listed && items.length > 0 && (
        <div className="cv-scroll">
          <table className="cv-table" aria-label="Files" aria-busy={!page}>
            <thead>
              <tr>
                {shown.map((c) => {
                  const active = c.sort !== undefined && c.sort === sort;
                  const ascending = c.sort !== undefined && ASCENDING.includes(c.sort);
                  return (
                    <th key={c.head} className={c.right ? 'r' : undefined} aria-sort={active ? (ascending ? 'ascending' : 'descending') : undefined}>
                      {c.sort === undefined ? (
                        c.head
                      ) : (
                        <button type="button" className={active ? 'cv-sort on' : 'cv-sort'} onClick={() => onSort(c.sort!)}>
                          {c.head}
                          {active && (ascending ? ' ↑' : ' ↓')}
                        </button>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody style={unseen}>
              {items.map((file) => (
                <tr key={file.fileKey}>
                  {shown.map((c) => (
                    <td key={c.head} className={c.right ? 'r' : undefined}>
                      {c.right && c.sort === sort ? <b>{c.cell(file)}</b> : c.cell(file)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <LoadError inline error={error} onRetry={onRetry} />}
      {listed && drawn && items.length > 0 && (
        <div className="cv-foot sm muted" style={unseen}>
          <ShowMore left={left} loading={loadingMore} onMore={onMore} />
          <span>
            {count(items.length)} of {count(drawn.total)}
          </span>
          <span className="cv-sp" />
          {signal === undefined && (
            <ul className="cv-legend" aria-label="Line bands">
              {BUCKETS.filter((b) => b !== 'unknown' || unknown).map((b) => (
                <li key={b}>
                  <i className={BAND[b].className} />
                  {BAND[b].legend}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
