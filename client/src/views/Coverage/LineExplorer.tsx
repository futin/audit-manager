import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import type { Band, CoverageFile, FileEvent, MissingRun } from '../../../../shared/coverage';
import type { RunListItem } from '../../../../shared/types';
import { ApiDown } from '../../components/ApiDown';
import { isReadable, isUnavailable, useCoverage, type CoverageLoad, type CoverageParams } from '../../hooks/useCoverage';
import { ApiDownError } from '../../lib/api';
import { queryString, type FileAt } from '../../lib/route';
import { ShowMore } from './FileList';
import { bandAt, between, bucketOf, countText, lineTip, parseGoTo, passages, railBuckets, tally, type Selection } from './lines';
import { Notice } from './Notice';
import { useSource, type SourceAnswer } from './useSource';
import { atLeast, count, percent, planReasonText, runName } from './words';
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
  /** The commit the code is read at, when known. */
  commit: string | null;
  refresh: string;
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

const TINT = { '0': '0', '1': '1', '2-3': '2', '4-9': '4', '10+': '10', unknown: 'u' } as const;
const tintOf = (band: Band | undefined) => TINT[bucketOf(band ? band.occurrences : null)];

const SOURCE_WORDS: Record<string, (commit: string | null) => string> = {
  'not-mounted': () => 'This repo is not mounted where the board runs, so its code cannot be shown.',
  'commit-missing': (commit) => `${commit ? `Commit ${commit}` : 'The audited commit'} is not in this repo any more, so its code cannot be shown.`,
  mismatch: () => 'The code at this commit is not what the auditors read, so it is not shown.',
  'too-large': () => 'This file is over 2 MB, so its code is not shown.',
  binary: () => 'This file is not text, so its code is not shown.',
  missing: () => 'The evidence of this version is no longer there, so its code cannot be shown.',
  pending: () => 'The evidence of this version is waiting to be ingested, so its code is not shown yet.',
  rejected: () => 'The evidence of this version was rejected, so its code is not shown.',
  'unsupported-schema': () => 'The evidence database has an unsupported schema, so no code is shown.'
};

/** One file version, whole: every line with how often the auditors read it. One component under Coverage's header and under Reads'. */
export function LineExplorer(props: LineExplorerProps) {
  const { rowId, runId, filters, at, back, refresh } = props;
  const load = useCoverage('file', rowId, runId, { ...filters, file: at.v }, { enabled: at.v !== undefined, refresh });
  const file = load.data;
  const backLink = (
    <a className="chip cv-chip" href={back}>
      ‹ Files
    </a>
  );
  if (at.v === undefined) return <Notice title="No file is named in this address." action={backLink} />;
  if (isUnavailable(load.error)) return <Notice alert title={load.error.message} onRetry={load.retry} action={backLink} />;
  if (load.error instanceof ApiDownError) return <ApiDown onRetry={load.retry} />;
  if (!file)
    return load.error ? <Notice alert title={load.error.message} onRetry={load.retry} action={backLink} /> : null;
  if (!isReadable(file.status))
    return <Notice title={<>This file could not be read (<code className="cv-code">{file.code ?? file.status}</code>).</>} onRetry={load.retry} action={backLink} />;
  return <Viewer {...props} file={file} backLink={backLink} />;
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

type ViewerProps = LineExplorerProps & { file: CoverageFile; backLink: ReactNode };

function Viewer({ rowId, runId, filters, at, href, runs, commit, refresh, today, file, backLink }: ViewerProps) {
  const { bands } = file;
  const uncertain = file.evidence.state === 'uncertain' || file.version === null;
  const partial = file.evidence.state === 'partial' || bands.some((b) => b.occurrences === null);
  const short = commit?.slice(0, 7) ?? null;

  // The run's filters are about reads, not bytes, so the source is asked for by its version alone.
  const sourceUrl = uncertain
    ? null
    : `/api/rows/${encodeURIComponent(rowId)}/coverage/${runId === null ? 'current' : encodeURIComponent(runId)}/file/source${queryString({ file: at.v })}`;
  const source = useSource(sourceUrl);
  const text = source.answer && 'text' in source.answer ? source.answer.text : null;
  const code = useMemo(() => {
    if (text === null) return null;
    const split = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    if (split[split.length - 1] === '') split.pop();
    // The longest line sets the width of the whole block, so it scrolls sideways as one however few rows are drawn.
    const widest = split.reduce((w, l) => Math.max(w, l.length + 3 * (l.split('\t').length - 1)), 0);
    return { lines: split, widest };
  }, [text]);
  const lines = file.lines ?? code?.lines.length ?? 0;
  const clamp = (n: number) => Math.min(Math.max(n, 1), Math.max(lines, 1));

  const selection: Selection | null = useMemo(() => {
    const lo = at.lo ?? at.hi;
    return lo === undefined || lines === 0 ? null : between(clamp(lo), clamp(at.hi ?? lo));
    // `clamp` reads only `lines`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at.lo, at.hi, lines]);

  // The active line is held here as well as in the address, which catches up a task later: a second jump has to start from the first.
  const [active, setActive] = useState<number | null>(at.line ?? null);
  useEffect(() => setActive(at.line ?? null), [at.line]);
  const [drag, setDrag] = useState<Selection | null>(null);
  const anchor = useRef<number | null>(at.lo ?? null);
  const shown = drag ?? selection;

  const scroller = useRef<HTMLDivElement>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [size, setSize] = useState({ viewer: 0, view: UNMEASURED });
  const view = size.view;

  // The viewer fills what is left of the window, measured from where it stands with the page at its top. Text size is a zoom on the shell.
  useLayoutEffect(() => {
    const measure = () => {
      const el = viewer.current!;
      const zoom = (el as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
      const offset = el.getBoundingClientRect().top + ((document.querySelector('.main')?.scrollTop ?? 0) + document.documentElement.scrollTop) * zoom;
      const height = Math.max(LOWEST, Math.round((window.innerHeight - offset) / zoom) - BELOW);
      const inner = scroller.current!.clientHeight || UNMEASURED;
      // Set only on a change: this runs after every render, and an update that repeats the value can still schedule the next one.
      if (height !== size.viewer || inner !== size.view) setSize({ viewer: height, view: inner });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  });

  const scrollTo = (line: number) => {
    const most = Math.max(0, lines * ROW - view);
    const next = Math.min(most, Math.max(0, (line - 1) * ROW - Math.floor(view / 3 / ROW) * ROW));
    scroller.current!.scrollTop = next;
    setTop(next);
  };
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
    if (placed.current || lines === 0) return;
    placed.current = true;
    const line = at.line ?? at.lo;
    if (line !== undefined) scrollTo(clamp(line));
  });

  const write = (line: number | null, range: Selection | null) => {
    setActive(line);
    window.location.replace(href({ v: at.v, line: line ?? undefined, lo: range?.lo, hi: range?.hi }));
  };
  const goTo = (line: number) => {
    scrollTo(line);
    write(line, selection);
  };

  const first = Math.max(1, Math.floor(top / ROW) + 1 - OVERSCAN);
  const last = Math.min(lines, Math.ceil((top + view) / ROW) + OVERSCAN);
  const topLine = Math.min(lines, Math.floor(top / ROW) + 1);
  const inView = Math.max(1, Math.floor(view / ROW));
  /** Where a jump starts: the active line while it is on screen, else just before the first one shown. */
  const cursor = active !== null && active >= topLine && active < topLine + inView ? active : null;

  const unread = useMemo(() => passages(bands, (n) => n === 0), [bands]);
  const reread = useMemo(() => passages(bands, (n) => n !== null && n > 1), [bands]);
  const jumps = [
    { label: '↑ unread', to: () => [...unread].reverse().find((l) => l < (cursor ?? topLine)) },
    { label: '↓ unread', to: () => unread.find((l) => l > (cursor ?? topLine - 1)) },
    { label: '↓ re-read', to: () => reread.find((l) => l > (cursor ?? topLine - 1)) }
  ];

  const [typed, setTyped] = useState(selection ? (selection.lo === selection.hi ? `${selection.lo}` : `${selection.lo}-${selection.hi}`) : '');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const range = parseGoTo(typed, lines);
    if (!range) return;
    anchor.current = range.lo;
    scrollTo(range.lo);
    write(range.lo, range);
  };

  // The pointer's line, or the keyboard's while the code has the focus; the pointer wins.
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const tipLine = hover ?? (focused ? active : null);

  const lineOf = (e: MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-line]');
    return row ? Number(row.dataset.line) : null;
  };
  const onNumber = (e: MouseEvent) => (e.target as Element).closest('.lx-ln') !== null;
  const mouseDown = (e: MouseEvent) => {
    const line = lineOf(e);
    if (line === null || e.button !== 0 || !onNumber(e)) return;
    // No text selection while the drag runs over the rows.
    e.preventDefault();
    if (!e.shiftKey || anchor.current === null) anchor.current = line;
    setDrag(between(anchor.current, line));
  };
  const mouseOver = (e: MouseEvent) => {
    const line = lineOf(e);
    setHover(line);
    if (drag && line !== null) setDrag(between(anchor.current!, line));
  };
  const finish = useRef<() => void>(() => {});
  finish.current = () => {
    if (!drag) return;
    setDrag(null);
    write(drag.lo, drag);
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
    const from = cursor ?? topLine;
    const steps: Record<string, number> = {
      ArrowDown: cursor === null ? topLine : from + 1,
      ArrowUp: cursor === null ? topLine : from - 1,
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
        anchor.current ??= from;
        write(line, between(anchor.current, line));
      } else {
        anchor.current = line;
        write(line, selection);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      anchor.current = from;
      write(from, { lo: from, hi: from });
    } else if (e.key === 'Escape' && selection) {
      write(active, null);
    }
  };

  const rows: ReactNode[] = [];
  for (let n = first; n <= last; n++) {
    const band = bandAt(bands, n);
    const tint = tintOf(band);
    const picked = shown !== null && n >= shown.lo && n <= shown.hi;
    rows.push(
      <div key={n} data-line={n} className={`lx-row lx-t${tint}${picked ? ' sel' : ''}${n === active ? ' on' : ''}`} style={{ top: (n - 1) * ROW }}>
        <span className="lx-gut">
          <span className="lx-ln">{count(n)}</span>
          <span className={`lx-cc cv-b${tint}`}>{countText(band)}</span>
        </span>
        <span className="lx-code">{code?.lines[n - 1]}</span>
      </div>
    );
  }

  const sums = useMemo(() => tally(bands), [bands]);
  const bound = atLeast(partial);
  const why = partial ? unknownWhy(file, runs, today) : [];
  const tipTop = tipLine === null ? 0 : (tipLine - 1) * ROW - top;

  return (
    <div className="lx">
      {why.length > 0 && (
        <div className="lx-note sm" role="status">
          <span className="dot cv-amber" />
          <span>
            <b>Some reads are unknown.</b> {why.join(' ')} A line with no other read is marked “?”.
          </span>
        </div>
      )}
      <section className="pane cv-pane" aria-label="File">
        <div className="cv-title">
          {backLink}
          <h2 className="mono lx-path">{file.path}</h2>
          <span className="cv-sp" />
          <span className="xs muted">
            {uncertain ? 'version not confirmed' : (
              <>code at {short ? <>commit <span className="mono">{short}</span></> : 'the audited commit'}</>
            )}
          </span>
        </div>
        <div className="lx-bar sm">
          <span><b>{count(lines)}</b> {lines === 1 ? 'line' : 'lines'}</span>
          <span><b>{bound}{count(sums.read)}</b> read · {percent(lines ? sums.read / lines : null, partial)}</span>
          <span>
            <b>{count(partial ? sums.unknown : sums.never)}</b> {partial ? 'unknown' : 'never read'}
          </span>
          <span><b>{bound}{count(sums.repeats)}</b> repeats</span>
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
        <div className="lx-view" ref={viewer} style={size.viewer ? { height: size.viewer } : undefined}>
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
          <NoCode uncertain={uncertain} answer={source.answer} error={source.error} retry={source.retry} commit={short} />
          {tipLine !== null && tipLine >= first && tipLine <= last && (
            <div className="lx-tip" role="tooltip" style={tipTop > view / 2 ? { bottom: `calc(100% - ${tipTop - 4}px)` } : { top: tipTop + ROW + 4 }}>
              {lineTip(bandAt(bands, tipLine), runId === null)}
            </div>
          )}
          <Rail bands={bands} lines={lines} topLine={topLine} inView={inView} height={size.viewer} scrollTo={scrollTo} />
          {/* The line the keys move, said aloud: its row is not focused. */}
          <span className="lx-said" aria-live="polite">
            {focused && active !== null ? `Line ${count(active)}, ${lineTip(bandAt(bands, active), runId === null)}` : ''}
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
      {selection && (
        <Events
          rowId={rowId}
          runId={runId}
          filters={filters}
          v={at.v!}
          selection={selection}
          partial={partial}
          runs={runs}
          refresh={refresh}
          today={today}
          onClear={() => {
            anchor.current = null;
            write(active, null);
          }}
        />
      )}
    </div>
  );
}

type NoCodeProps = { uncertain: boolean; answer: SourceAnswer | null; error: Error | null; retry(): void; commit: string | null };

/** What takes the code column's place when there is no code; counts, tints and the rail stay. Nothing while the answer is on its way. */
function NoCode({ uncertain, answer, error, retry, commit }: NoCodeProps) {
  let body: ReactNode = null;
  if (uncertain)
    body = (
      <>
        <b>No code for this file.</b>
        <span>The run could not confirm which version of it the auditors read, so no code can be matched to these lines.</span>
      </>
    );
  else if (error)
    body = (
      <>
        <b>{error.message}</b>
        <button type="button" className="btn" onClick={retry}>
          Retry
        </button>
      </>
    );
  else if (answer && !('text' in answer)) body = <b>{SOURCE_WORDS[answer.state]?.(commit) ?? `No code (${answer.state}).`}</b>;
  if (body === null) return null;
  return (
    <div className="lx-nocode" role="status">
      <div>{body}</div>
    </div>
  );
}

type RailProps = { bands: Band[]; lines: number; topLine: number; inView: number; height: number; scrollTo(line: number): void };

/** The whole file beside the code, with the lines on screen boxed. */
function Rail({ bands, lines, topLine, inView, height, scrollTo }: RailProps) {
  const pixels = height > 0 ? height - 8 : UNMEASURED;
  const segments = useMemo(() => railBuckets(bands, lines, pixels), [bands, lines, pixels]);
  const drawn = useMemo(() => segments.map((s, i) => <i key={i} className={`cv-b${TINT[s.bucket]}`} style={{ flex: s.rows }} />), [segments]);
  const go = (line: number) => scrollTo(Math.min(Math.max(line, 1), lines));
  const keys: Record<string, number> = { ArrowUp: topLine - 1, ArrowDown: topLine + 1, PageUp: topLine - inView, PageDown: topLine + inView, Home: 1, End: lines };
  return (
    <div className="lx-rail">
      <div
        role="slider"
        tabIndex={0}
        aria-label="The whole file"
        aria-orientation="vertical"
        aria-valuemin={1}
        aria-valuemax={Math.max(lines, 1)}
        aria-valuenow={Math.max(topLine, 1)}
        aria-valuetext={`Line ${count(Math.max(topLine, 1))} of ${count(lines)}`}
        title="The whole file; the box is what you see"
        onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          if (box.height > 0) go(Math.floor(((e.clientY - box.top) / box.height) * lines) + 1);
        }}
        onKeyDown={(e) => {
          if (!(e.key in keys)) return;
          e.preventDefault();
          go(keys[e.key]);
        }}
      >
        {drawn}
        {lines > 0 && <span className="lx-win" style={{ top: `${((topLine - 1) / lines) * 100}%`, height: `${Math.min(100, (inView / lines) * 100)}%` }} />}
      </div>
    </div>
  );
}

const EVIDENCE_HEADS = ['Reader', 'Role', 'Lines', 'Evidence', 'Run', 'Why it had the file'];

type EventsProps = {
  rowId: string;
  runId: string | null;
  filters: CoverageParams;
  v: string;
  selection: Selection;
  partial: boolean;
  runs: RunListItem[];
  refresh: string;
  today: string;
  onClear(): void;
};

/** The reads behind the selected lines, asked for only now, in the server's order: audit by audit from the oldest, each agent's calls in turn. */
function Events({ rowId, runId, filters, v, selection, partial, runs, refresh, today, onClear }: EventsProps) {
  const { lo, hi } = selection;
  const load: CoverageLoad<CoverageFile> = useCoverage('file', rowId, runId, { ...filters, file: v, lo, hi }, { refresh });
  const events = load.data?.events;
  const run = (ev: FileEvent) => {
    const found = runs.find((r) => r.runId === ev.runId);
    return found ? runName(found.runDay, found.runId, found.imported, today) : ev.runId;
  };
  return (
    <section className="pane cv-pane" aria-label="Reads of the selected lines">
      <div className="cv-title">
        <span className="cv-pt">{lo === hi ? `Reads of line ${count(lo)}` : `Reads of lines ${count(lo)}–${count(hi)}`}</span>
        {events && (
          <span className="sm muted">
            {count(events.total)} {events.total === 1 ? 'call' : 'calls'}
          </span>
        )}
        <span className="cv-sp" />
        <button type="button" className="chip cv-chip" onClick={onClear}>
          Clear selection
        </button>
      </div>
      {load.error && (
        <p className="sm" role="alert">
          {load.error.message}{' '}
          <button type="button" className="cv-link u" onClick={load.retry}>
            Retry
          </button>
        </p>
      )}
      {events && events.total === 0 && <p className="sm muted">{partial ? 'No read of these lines is known.' : 'No read of these lines.'}</p>}
      {events && events.items.length > 0 && (
        <div className="cv-scroll">
          <table className="cv-table" aria-label="Reads">
            <thead>
              <tr>
                {EVIDENCE_HEADS.map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {events.items.map((ev, i) => (
                <tr key={i}>
                  <td>{ev.reader}</td>
                  <td>{ev.role ?? '–'}</td>
                  <td>{ev.lo === null || ev.hi === null ? '–' : `${count(ev.lo)}–${count(ev.hi)}`}</td>
                  <td>{ev.confidence ?? '–'}</td>
                  <td>{run(ev)}</td>
                  <td className={ev.reason === null ? 'muted' : undefined}>
                    {ev.reason === null ? 'not assigned to this shard' : `assigned · ${planReasonText(ev.reason)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {events && <ShowMore left={events.total - events.items.length} loading={load.loadingMore} onMore={load.loadMore} />}
    </section>
  );
}
