import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { bucketOf, type Band, type CoverageFile, type MissingRun } from '../../../../shared/coverage';
import type { RunListItem } from '../../../../shared/types';
import { LoadError } from '../../components/LoadError';
import { isReadable, isUnavailable, useCoverage, type CoverageParams } from '../../hooks/useCoverage';
import { useReplaceHash } from '../../hooks/useReplaceHash';
import { queryString, routeHref, type FileAt } from '../../lib/route';
import { Events } from './Events';
import { bandAt, between, columns, countText, lineTip, parseGoTo, passages, tally, TINT, type Selection } from './lines';
import { NoCode, PICKABLE } from './NoCode';
import { CoverageLoadError, Notice } from './Notice';
import { Rail } from './Rail';
import { useLocalSource } from './useLocalSource';
import { useSource } from './useSource';
import { atLeast, count, percent, runName } from './words';
import './LineExplorer.css';

export type LineExplorerProps = {
  rowId: string;
  /** Null: current coverage, every audit of the window added up. */
  runId: string | null;
  /** The filters the counts and events are asked with: a run's, none on Coverage. */
  filters: CoverageParams;
  at: FileAt;
  /** The address of this page at another line or selection. */
  href(at: FileAt): string;
  /** The list this file was opened from. */
  back: string;
  /** The repo's runs, to name an audit by its day and time. */
  runs: RunListItem[];
  refresh: string;
  /** The `snapshot` of the page's summary (`useCoverage`). */
  evidence?: string;
  today: string;
};

/** A row's height, fixed so that any line's place is known without drawing the ones before it. LineExplorer.css says the same. */
const ROW = 20;
const OVERSCAN = 10;
/** What a box measures before layout has run (and where nothing is laid out). */
const UNMEASURED = 600;
/** Room under the viewer for the legend and the pane's and page's padding. */
const BELOW = 90;
const LOWEST = 360;
/** How long a selection has to stand still before its reads are asked for, when it moved less than that ago: a held key moves it many times a second. */
const STILL_MS = 250;

const tintOf = (band: Band | undefined) => TINT[bucketOf(band ? band.occurrences : null)];

/** One file version, whole: every line with how often the auditors read it. One component under Coverage's header and under Reads'. */
export function LineExplorer(props: LineExplorerProps) {
  const { rowId, runId, filters, at, back, refresh, evidence } = props;
  const load = useCoverage('file', rowId, runId, { ...filters, file: at.v }, { enabled: at.v !== undefined, refresh, evidence });
  const file = load.data;
  // The last counts of this version (the parents remount on another one). Under another filter they keep the viewer, its scroll and its code in place
  // while the new ones load; none of their numbers are drawn.
  const held = useRef<CoverageFile | undefined>(undefined);
  if (file && isReadable(file.status)) held.current = file;
  const backLink = (
    <a className="chip cv-chip" href={back}>
      ‹ Files
    </a>
  );
  if (at.v === undefined) return <Notice title="No file is named in this address." action={backLink} />;
  if (load.error && (isUnavailable(load.error) || !file || !isReadable(file.status)))
    return <CoverageLoadError error={load.error} onRetry={load.retry} action={backLink} />;
  if (file && !isReadable(file.status))
    return <Notice title={<>This file could not be read (<code className="cv-code">{file.code ?? file.status}</code>).</>} onRetry={load.retry} action={backLink} />;
  const shown = file ?? held.current;
  return shown ? <Viewer {...props} file={shown} loading={!file} stale={load.error} retry={load.retry} backLink={backLink} /> : null;
}

/** “a”, “a and b”, “a, b and c”. */
const listed = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);

/** Why some lines are “?”: the shards with no transcript and the audits with no evidence. */
function unknownWhy(file: CoverageFile, runs: RunListItem[], today: string): string[] {
  const { missingShards, missingRuns } = file.evidence;
  const shards = [...new Set(missingShards.map((s) => `${s.dim} · shard ${s.shard}`))];
  const nameOf = (m: MissingRun) => {
    const run = runs.find((r) => r.runId === m.runId);
    return run ? runName(run.runDay, run.runId, run.imported, today) : (m.runId ?? m.file ?? `round ${m.round}`);
  };
  const why: string[] = [];
  if (shards.length > 0) why.push(`${listed(shards)} ${shards.length === 1 ? 'was' : 'were'} given this file and left no transcript.`);
  if (missingRuns.length === 1) why.push(`The run of ${nameOf(missingRuns[0])} has no evidence.`);
  else if (missingRuns.length > 1) why.push(`The runs of ${listed(missingRuns.map(nameOf))} have no evidence.`);
  return why;
}

/** `loading`: `file` is the answer to another filter, kept for its version only. */
type ViewerProps = LineExplorerProps & {
  file: CoverageFile;
  loading: boolean;
  /** Why asking again failed, with `file` still the answer from before. */
  stale: Error | null;
  retry(): void;
  backLink: ReactNode;
};

const NO_BANDS: Band[] = [];

/** The address's selection as it stands there, before the file's length is known. */
const rangeOf = ({ lo, hi }: FileAt): Selection | null => {
  const from = lo ?? hi;
  return from === undefined ? null : { lo: from, hi: hi ?? from };
};

/**
 * The selection once it stands still: at once when it had not changed for `STILL_MS`, else when it has not for that long, the last one meanwhile. None is
 * none at once.
 */
function useStill(selection: Selection | null): Selection | null {
  const key = selection && `${selection.lo}-${selection.hi}`;
  const [still, setStill] = useState(selection);
  const changed = useRef({ key, at: -Infinity });
  useEffect(() => {
    if (changed.current.key === key) return;
    const now = performance.now();
    const moving = now - changed.current.at < STILL_MS;
    changed.current = { key, at: now };
    if (selection === null || !moving) {
      setStill(selection);
      return;
    }
    const timer = setTimeout(() => setStill(selection), STILL_MS);
    return () => clearTimeout(timer);
    // `key` is all there is to a selection, which is a new object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return still;
}

function Viewer({ rowId, runId, filters, at, href, runs, refresh, evidence, today, file, loading, stale, retry, backLink }: ViewerProps) {
  const bands = loading ? NO_BANDS : file.bands;
  const uncertain = file.evidence.state === 'uncertain' || file.version === null;
  const partial = !loading && (file.evidence.state === 'partial' || bands.some((b) => b.occurrences === null));
  const why = partial ? unknownWhy(file, runs, today) : [];
  const banner = why.join(' ');
  const short = file.commit?.slice(0, 7) ?? null;

  // The run's filters are about reads, not bytes, so the source is asked for by its version alone.
  const sourceUrl = uncertain
    ? null
    : `/api/rows/${encodeURIComponent(rowId)}/coverage/${runId === null ? 'current' : encodeURIComponent(runId)}/file/source${queryString({ file: at.v })}`;
  const source = useSource(sourceUrl);
  const scroller = useRef<HTMLDivElement>(null);
  const served = source.answer && 'text' in source.answer ? source.answer.text : null;

  // Every stored version of this path, seen from the newest audit coverage joins, whichever audit this page is on. `runs` is oldest first.
  const audits = runs.filter((r) => r.inCoverage);
  const newest = audits[audits.length - 1]?.runId ?? runId ?? '';
  const range = `/api/rows/${encodeURIComponent(rowId)}/coverage/${encodeURIComponent(newest)}`;
  const local = useLocalSource(file.path, uncertain ? null : file.version, {
    audits: audits.length,
    files: (last, offset, signal) =>
      `${range}/files${queryString({ q: file.path, versions: 'all', last, signal, sort: 'path', limit: 250, offset: offset || undefined })}`,
    summary: (last) => `${range}${queryString({ versions: 'all', last })}`
  });
  // Only where the server answered with no code: an answer of its own replaces the reader's copy.
  const pickable = source.answer !== null && !('text' in source.answer) && PICKABLE.has(source.answer.state);
  const copy = pickable && local.picked?.kind === 'text' ? local.picked.text : null;
  const text = served ?? copy;
  // A run holds one version of a path, so another one opens only on Coverage's page, which adds the audits up.
  const openHref = (key: string) => (runId === null ? href({ v: key }) : routeHref({ view: 'coverage-file', rowId, v: key }));
  // The panel that held the focus is gone once their copy is drawn.
  useEffect(() => {
    if (copy !== null) scroller.current!.focus({ preventScroll: true });
  }, [copy]);
  const code = useMemo(() => {
    if (text === null) return null;
    const split = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    if (split[split.length - 1] === '') split.pop();
    // The longest line sets the width of the whole block, so it scrolls sideways as one however few rows are drawn.
    const widest = split.reduce((w, l) => Math.max(w, columns(l)), 0);
    return { lines: split, widest };
  }, [text]);
  const lines = file.lines ?? code?.lines.length ?? 0;
  const clamp = (n: number) => Math.min(Math.max(n, 1), Math.max(lines, 1));

  const inFile = (r: Selection | null) => (r === null || lines === 0 ? null : between(clamp(r.lo), clamp(r.hi)));

  // The active line and the selection are held here as well as in the address, which is written a few times a second at most: every repeat of a held key
  // has to start from the one before it.
  const { replace, isOwn, moves } = useReplaceHash();
  const [active, setActive] = useState<number | null>(at.line ?? null);
  const [chosen, setChosen] = useState(() => rangeOf(at));
  const [drag, setDrag] = useState<Selection | null>(null);
  // Where the selection was begun, which is what Shift extends it from. It says nothing without a selection: `startOf` is where one begins then.
  const anchor = useRef<number | null>(rangeOf(at)?.lo ?? null);
  /** The selection was cleared, and nothing has moved since: a Shift-click then selects its own line, not from the active one. */
  const cleared = useRef(false);
  useEffect(() => {
    // This viewer's own write coming back late: the reader may be lines ahead of it by now.
    if (isOwn()) return;
    setActive(at.line ?? null);
    const range = rangeOf(at);
    setChosen(range);
    // A filter names the same line as before: that is no move.
    if (range !== null || (at.line ?? null) !== active) cleared.current = false;
    // The known start may belong to a selection the address never got to. A drag under way keeps its own.
    if (!drag && anchor.current !== range?.lo && anchor.current !== range?.hi) anchor.current = range?.lo ?? null;
    // `moves`: a filter changed while a write was held names the same line and selection as before, and the viewer is past them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at.line, at.lo, at.hi, isOwn, moves]);
  const selection = inFile(chosen);
  /** The selection to list the reads of: the address's, or none as soon as there is none here. */
  const addressed = selection === null ? null : inFile(rangeOf(at));
  const settled = useStill(addressed);
  const shown = drag ?? selection;
  /** The one place that says where a selection starts that is about to be extended: where it was begun, or at `other` when there is none. */
  const startOf = (other: number) => (selection !== null && anchor.current !== null ? anchor.current : other);

  const viewer = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(0);
  const [view, setView] = useState(UNMEASURED);

  // The viewer fills what is left of the window, measured from where it stands with the page at its top. Text size is a zoom on the shell. Measured only
  // when something above it can have moved, never after every render: a place that kept shifting would then keep asking for another. The page's own
  // filters and notes can change height on an answer this component never sees, so the page's height is watched; where it stands does not depend on the
  // viewer's height, so measuring again for that settles at once.
  useLayoutEffect(() => {
    const measure = () => {
      const el = viewer.current!;
      const zoom = (el as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
      const offset = el.getBoundingClientRect().top + ((document.querySelector('.main')?.scrollTop ?? 0) + document.documentElement.scrollTop) * zoom;
      setHeight(Math.max(LOWEST, Math.round((window.innerHeight - offset) / zoom) - BELOW));
    };
    measure();
    window.addEventListener('resize', measure);
    const watch = window.ResizeObserver ? new ResizeObserver(measure) : undefined;
    watch?.observe(viewer.current!.closest('.cv')!);
    return () => {
      window.removeEventListener('resize', measure);
      watch?.disconnect();
    };
  }, [banner, stale, loading, lines]);
  // What the box inside then holds: less than its height once the code brings a sideways scrollbar.
  useLayoutEffect(() => {
    const measure = () => setView(scroller.current!.clientHeight || UNMEASURED);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [height, code]);

  /** Puts the line at the top of the box, or `above` pixels below it, as far as the file reaches. */
  const place = (line: number, above: number) => {
    const most = Math.max(0, lines * ROW - view);
    const next = Math.min(most, Math.max(0, (line - 1) * ROW - above));
    scroller.current!.scrollTop = next;
    setTop(next);
  };
  const scrollTo = (line: number) => place(line, Math.floor(view / 3 / ROW) * ROW);
  /** Moves only as far as it takes to show the line. */
  const reveal = (line: number) => {
    const y = (line - 1) * ROW;
    const next = y < top ? y : y + ROW > top + view ? y + ROW - view : null;
    if (next === null) return;
    scroller.current!.scrollTop = next;
    setTop(next);
  };

  // The address's line, once there are rows to scroll to.
  const placed = useRef(false);
  useLayoutEffect(() => {
    // Not before the viewer has its height, or a line near the end would be placed for a taller box and fall below it.
    if (placed.current || lines === 0 || height === 0 || view !== (scroller.current!.clientHeight || UNMEASURED)) return;
    placed.current = true;
    const line = at.line ?? at.lo;
    if (line !== undefined) scrollTo(clamp(line));
  });

  const write = (line: number | null, range: Selection | null) => {
    cleared.current = false;
    setActive(line);
    setChosen(range);
    replace(href({ v: at.v, line: line ?? undefined, lo: range?.lo, hi: range?.hi }));
  };
  /** The next extension starts anew. */
  const clear = () => {
    write(on, null);
    cleared.current = true;
    // Or an address that names a selection ending on that line would take the old start for its own. A drag under way keeps its own.
    if (!drag) anchor.current = null;
  };
  const goTo = (line: number) => {
    scrollTo(line);
    write(line, selection);
  };

  const first = Math.max(1, Math.floor(top / ROW) + 1 - OVERSCAN);
  const last = Math.min(lines, Math.ceil((top + view) / ROW) + OVERSCAN);
  const topLine = Math.min(lines, Math.floor(top / ROW) + 1);
  // A line named past the end is the last one.
  const on = active === null || lines === 0 ? null : clamp(active);
  const inView = Math.max(1, Math.floor(view / ROW));
  // Seen is seen in pixels: the box is rarely a whole number of rows, and the line brought to its bottom edge leaves a part of one at the top. A pixel of
  // slack for a zoomed scroll position.
  const whole = Math.min(lines, Math.ceil((top - 1) / ROW) + 1);
  /** Where a key or a jump starts: the active line while the whole of it is on screen, else the first whole one shown. */
  const cursor = on !== null && (on - 1) * ROW >= top - 1 && on * ROW <= top + view + 1 ? on : null;

  const unread = useMemo(() => passages(bands, (n) => n === 0), [bands]);
  const reread = useMemo(() => passages(bands, (n) => n !== null && n > 1), [bands]);
  // A jump is greyed when the whole file has no such line (an unknown one is not unread), wherever the reader stands.
  const jumps = [
    { label: '↑ unread', in: unread, to: () => [...unread].reverse().find((l) => l < (cursor ?? whole)) },
    { label: '↓ unread', in: unread, to: () => unread.find((l) => l > (cursor ?? whole - 1)) },
    { label: '↓ re-read', in: reread, to: () => reread.find((l) => l > (cursor ?? whole - 1)) }
  ];

  // The box says what is selected, however it was selected, until something else is typed in it.
  const [typed, setTyped] = useState('');
  const said = !selection ? '' : selection.lo === selection.hi ? `${selection.lo}` : `${selection.lo}-${selection.hi}`;
  useEffect(() => setTyped(said), [said]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const range = parseGoTo(typed, lines);
    if (!range) return;
    anchor.current = range.lo;
    // The same lines typed another way change nothing above, so say them here.
    setTyped(range.lo === range.hi ? `${range.lo}` : `${range.lo}-${range.hi}`);
    scrollTo(range.lo);
    write(range.lo, range);
  };

  // The pointer's line, or the keyboard's while the code has the focus; the pointer wins.
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const tipLine = loading ? null : (hover ?? (focused ? on : null));

  const lineOf = (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-line]');
    return row ? Number(row.dataset.line) : null;
  };
  /** The line the pointer last picked: the keys go on from there. */
  const picked = useRef(1);
  const onNumber = (e: MouseEvent) => (e.target as Element).closest('.lx-ln') !== null;
  const mouseDown = (e: MouseEvent) => {
    const line = lineOf(e);
    if (line === null || e.button !== 0 || !onNumber(e)) return;
    // No text selection while the drag runs over the rows.
    e.preventDefault();
    // Which also keeps the focus where it was, so it is given to the lines by hand.
    scroller.current!.focus({ preventScroll: true });
    picked.current = line;
    anchor.current = e.shiftKey ? startOf(cleared.current || on === null ? line : on) : line;
    setDrag(between(anchor.current, line));
  };
  const mouseOver = (e: MouseEvent) => {
    const line = lineOf(e);
    setHover(line);
    if (drag && line !== null) {
      picked.current = line;
      setDrag(between(anchor.current!, line));
    }
  };
  const finish = useRef<() => void>(() => {});
  finish.current = () => {
    if (!drag) return;
    setDrag(null);
    // A line clicked while part of it was past an edge is brought in whole, or the keys would start elsewhere. Not before the drag ends: rows moving
    // under the pointer would stretch it.
    reveal(picked.current);
    write(picked.current, drag);
  };
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const up = () => finish.current();
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, [dragging]);

  const keyDown = (e: KeyboardEvent) => {
    if (lines === 0) return;
    const from = cursor ?? whole;
    const steps: Record<string, number> = {
      ArrowDown: cursor === null ? whole : from + 1,
      ArrowUp: cursor === null ? whole : from - 1,
      PageDown: from + inView,
      PageUp: from - inView,
      Home: 1,
      End: lines
    };
    if (e.key in steps) {
      e.preventDefault();
      const line = clamp(steps[e.key]);
      reveal(line);
      if (e.shiftKey) {
        anchor.current = startOf(from);
        write(line, between(anchor.current, line));
      } else write(line, selection);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      anchor.current = from;
      write(from, { lo: from, hi: from });
    } else if (e.key === 'Escape' && selection) {
      clear();
    }
  };

  const rows: ReactNode[] = [];
  for (let n = first; n <= last; n++) {
    const band = bandAt(bands, n);
    const tint = loading ? null : tintOf(band);
    const picked = shown !== null && n >= shown.lo && n <= shown.hi;
    rows.push(
      <div key={n} data-line={n} className={`lx-row${tint === null ? '' : ` lx-t${tint}`}${picked ? ' sel' : ''}${n === on ? ' on' : ''}`} style={{ top: (n - 1) * ROW }}>
        <span className="lx-gut">
          <span className="lx-ln">{count(n)}</span>
          <span className={tint === null ? 'lx-cc' : `lx-cc cv-b${tint}`}>{tint === null ? '…' : countText(band)}</span>
        </span>
        <span className="lx-code">{code?.lines[n - 1]}</span>
      </div>
    );
  }

  const sums = useMemo(() => tally(bands), [bands]);
  const bound = atLeast(partial);
  const tipTop = tipLine === null ? 0 : (tipLine - 1) * ROW - top;

  return (
    <div className="lx">
      {stale && (
        <div className="lx-note sm">
          <span className="dot cv-amber" />
          <div>
            <b>These counts may be out of date.</b> <LoadError inline error={stale} onRetry={retry} />
          </div>
        </div>
      )}
      {why.length > 0 && (
        <div className="lx-note sm" role="status">
          <span className="dot cv-amber" />
          <span>
            <b>Some reads are unknown.</b> {banner} A line with no other read is marked “?”.
          </span>
        </div>
      )}
      <section className="pane cv-pane" aria-label="File">
        <div className="cv-title">
          {backLink}
          <h2 className="mono lx-path">{file.path}</h2>
          {uncertain && <span className="pill a">version not confirmed</span>}
          <span className="cv-sp" />
          {!uncertain && (
            <span className="xs muted">
              {copy !== null ? 'code from your copy' : <>code at {short ? <>commit <span className="mono">{short}</span></> : 'the audited commit'}</>}
            </span>
          )}
        </div>
        <div className="lx-bar sm">
          <span><b>{count(lines)}</b> {lines === 1 ? 'line' : 'lines'}</span>
          {loading ? (
            <span className="muted" role="status">
              Loading counts…
            </span>
          ) : (
            <>
              <span><b>{bound}{count(sums.read)}</b> read · {percent(lines ? sums.read / lines : null, partial)}</span>
              <span>
                <b>{count(partial ? sums.unknown : sums.never)}</b> {partial ? 'unknown' : 'never read'}
              </span>
              <span><b>{bound}{count(sums.repeats)}</b> repeats</span>
            </>
          )}
          <span className="cv-sp" />
          <form className="lx-goto" onSubmit={submit}>
            <label>
              <span className="muted">Go to line</span>
              <input type="text" inputMode="numeric" placeholder="500 or 500-620" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </label>
          </form>
          {/* One group, so the label wraps with its buttons. */}
          <span className="lx-jumps">
            <span className="muted">Next</span>
            {jumps.map((jump) => (
              <button
                key={jump.label}
                type="button"
                className="chip cv-chip"
                disabled={loading || jump.in.length === 0}
                onClick={() => {
                  const line = jump.to();
                  if (line !== undefined) goTo(line);
                }}
              >
                {jump.label}
              </button>
            ))}
          </span>
        </div>
        <div className="lx-view" ref={viewer} style={height ? { height } : undefined}>
          <div
            className="lx-scroll"
            ref={scroller}
            role="region"
            aria-label="Lines"
            tabIndex={0}
            onScroll={(e) => setTop(e.currentTarget.scrollTop)}
            onMouseDown={mouseDown}
            onMouseOver={mouseOver}
            onMouseLeave={() => setHover(null)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={keyDown}
          >
            <div className="lx-body" style={{ height: lines * ROW, minWidth: code ? `calc(${code.widest}ch + var(--lx-gutter) + 32px)` : undefined }}>
              {rows}
            </div>
          </div>
          <NoCode
            uncertain={uncertain}
            answer={source.answer}
            error={source.error}
            retry={source.retry}
            commit={short}
            local={local}
            openHref={openHref}
          />
          {tipLine !== null && tipLine >= first && tipLine <= last && (
            <div className="lx-tip" role="tooltip" style={tipTop > view / 2 ? { bottom: `calc(100% - ${tipTop - 4}px)` } : { top: tipTop + ROW + 4 }}>
              {lineTip(bandAt(bands, tipLine), runId === null)}
            </div>
          )}
          <Rail bands={bands} lines={lines} topLine={topLine} inView={inView} height={height} scrollTo={scrollTo} scrollToTop={(line) => place(line, 0)} />
          {/* The line the keys move, said aloud: its row is not focused. */}
          <span className="lx-said" aria-live="polite">
            {focused && !loading && on !== null ? `Line ${count(on)}, ${lineTip(bandAt(bands, on), runId === null)}` : ''}
          </span>
        </div>
        <div className="cv-foot">
          <ul className="cv-legend" aria-label="Line bands">
            <li><i className="cv-b0" />never read</li>
            <li><i className="cv-b1" />once</li>
            <li><i className="cv-b2" />2–3×</li>
            <li><i className="cv-b4" />4–9×</li>
            <li><i className="cv-b10" />10×+</li>
            {partial && <li><i className="cv-bu" />unknown</li>}
          </ul>
          <span className="cv-sp" />
          <span className="xs muted">Drag over line numbers, or click one and Shift-click another, to list their reads</span>
        </div>
      </section>
      {addressed && settled && (
        <Events
          rowId={rowId}
          runId={runId}
          filters={filters}
          v={at.v!}
          selection={settled}
          // Until this filter's answer says what is missing, no read found is not yet none.
          partial={partial || loading}
          runs={runs}
          refresh={refresh}
          evidence={evidence}
          today={today}
          onClear={clear}
        />
      )}
    </div>
  );
}
