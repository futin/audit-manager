import { useLayoutEffect, useRef, useState } from 'react';
import type { Meta, TrendColumn } from '../../../../shared/types';
import { GradeChip } from '../../components/GradeChip';
import { Segmented } from '../../components/Segmented';
import { Tip } from '../../components/Tip';
import { formatDay } from '../../lib/dates';
import { dayTime, runTime } from '../../lib/format';
import { bandLegend, gradeClass } from '../../lib/grades';

type Cell = TrendColumn['grades'][string];
type Mode = 'lines' | 'scores';
type Row = { name: string; overall: boolean; cells: Cell[] };

const NONE: Cell = { grade: null, score: null, carried: false };
const KEPT_TAIL = ' · not measured by this run, score kept';
const MODES: { key: Mode; label: string }[] = [
  { key: 'lines', label: 'Lines' },
  { key: 'scores', label: 'Scores' }
];

const scored = (c: Cell): c is Cell & { score: number } => typeof c.score === 'number' && !c.notApplicable;
const measured = (c: Cell) => scored(c) && !c.carried;

/** The point's x in percent: evenly spaced, oldest left; one column sits in the middle. */
const xOf = (i: number, n: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
/** The point's height in percent on the 40–100 scale; a score below 40 is drawn at 40. */
const yOf = (score: number) => ((Math.min(100, Math.max(40, score)) - 40) / 60) * 100;

/** `▲ N` / `▼ N` / `= 0` from the first column with a score to the last; null when the last has none or fewer than two columns have one. */
function change(cells: Cell[]): { text: string; tone: 'up' | 'down' | 'eq'; from: number } | null {
  const last = cells[cells.length - 1];
  const first = cells.findIndex(scored);
  if (!scored(last) || first === -1 || first === cells.length - 1) return null;
  const from = (cells[first] as Cell & { score: number }).score;
  const d = last.score - from;
  return { text: d > 0 ? `▲ ${d}` : d < 0 ? `▼ ${-d}` : '= 0', tone: d > 0 ? 'up' : d < 0 ? 'down' : 'eq', from };
}

/** The hover text of a point or a score tile: `<day> <time> · <grade> <score>`, with the kept tail when the state carried the score. */
function tipOf(col: TrendColumn, c: Cell, today: string): string {
  const when = dayTime(col.runDay, col.runId, col.imported, today);
  if (!scored(c)) return `${when} · not measured`;
  return `${when} · ${c.grade ?? '–'} ${c.score}${c.carried ? KEPT_TAIL : ''}`;
}

/** The least room between two day ticks, in px. */
const TICK_GAP = 6;

/**
 * The day ticks over the sparklines, one per day at its first column. A tick that would touch the one before it is hidden (it stays in the DOM), so a narrow
 * sparkline column (200 px at ≤ 700 px) thins its days instead of overlapping them; re-measured whenever the column resizes.
 */
function Axis({ columns, firstOfDay, today }: { columns: TrendColumn[]; firstOfDay: boolean[]; today: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState('');
  useLayoutEffect(() => {
    const axis = ref.current;
    if (!axis) return;
    const fit = () => {
      let right = -Infinity;
      const off: number[] = [];
      [...axis.children].forEach((tick, i) => {
        const r = tick.getBoundingClientRect();
        if (!r.width) return;
        if (r.left < right + TICK_GAP) off.push(i);
        else right = r.right;
      });
      setHidden(off.join(','));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(fit);
    watch.observe(axis);
    return () => watch.disconnect();
  }, [columns, today]);
  const off = new Set(hidden.split(',').filter(Boolean).map(Number));
  const n = columns.length;
  const ticks = columns.flatMap((c, i) => (firstOfDay[i] ? [{ c, i }] : []));
  return (
    <div className="tr-axis" ref={ref}>
      {ticks.map(({ c, i }, k) => (
        <span key={c.runId + i} style={{ left: `${xOf(i, n)}%`, ...(off.has(k) ? { visibility: 'hidden' as const } : {}) }}>
          {formatDay(c.runDay, today)}
        </span>
      ))}
    </div>
  );
}

function Sparkline({ row, columns, today }: { row: Row; columns: TrendColumn[]; today: string }) {
  const n = columns.length;
  const points = row.cells.flatMap((c, i) => (scored(c) ? [{ c, i, x: xOf(i, n), y: yOf(c.score) }] : []));
  return (
    <div className="tr-spk">
      {points.length > 1 && (
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline points={points.map((p) => `${p.x},${100 - p.y}`).join(' ')} />
        </svg>
      )}
      {points.map(({ c, i, x, y }) => (
        <span key={columns[i].runId + i} className={x > 50 ? 'tr-p tl' : 'tr-p'} style={{ left: `${x}%`, bottom: `${y}%` }}>
          <Tip float text={tipOf(columns[i], c, today)}>
            <i className={c.carried ? 'kept' : `${gradeClass(c.grade)}${i === n - 1 ? ' last' : ''}`} />
          </Tip>
        </span>
      ))}
    </div>
  );
}

function ScoreCell({ col, c, today, edge, right }: { col: TrendColumn; c: Cell; today: string; edge: boolean; right: boolean }) {
  const cls = ['tr-run', edge && 'ds', right && 'tl'].filter(Boolean).join(' ');
  if (c.notApplicable) {
    return (
      <div role="cell" className={cls}>
        <Tip float text={c.notApplicable.reason}>
          <span className="tr-hc" />
        </Tip>
      </div>
    );
  }
  const tone = c.carried ? 'kept' : scored(c) ? gradeClass(c.grade) : 'gN';
  return (
    <div role="cell" className={cls}>
      <Tip float text={tipOf(col, c, today)}>
        <span className={`tr-hc ${tone}`}>{c.score ?? '–'}</span>
      </Tip>
    </div>
  );
}

/**
 * Trends' "Dimensions across runs": overall then each dimension, with Now and Change, drawn as Lines (a sparkline, Low – high, Last measured) or Scores
 * (one tile per run); the mode is not remembered.
 */
export function DimensionsTable({ columns, dims, bands, today }: { columns: TrendColumn[]; dims: string[]; bands: Meta['bands']; today: string }) {
  const [mode, setMode] = useState<Mode>('lines');
  const n = columns.length;
  const newest = columns[n - 1];
  const rows: Row[] = [
    { name: 'overall', overall: true, cells: columns.map((c) => ({ grade: c.overall, score: c.overallScore, carried: false })) },
    ...dims.map((d) => ({ name: d, overall: false, cells: columns.map((c) => c.grades[d] ?? NONE) }))
  ];
  // A day's first column starts a group: the day label, a rule on its left (not on the first column), and a time under it when the day has several.
  const perDay = new Map<string, number>();
  for (const c of columns) perDay.set(c.runDay, (perDay.get(c.runDay) ?? 0) + 1);
  const firstOfDay = columns.map((c, i) => i === 0 || columns[i - 1].runDay !== c.runDay);
  const regraded = columns.filter((c) => c.regraded).length;
  const lines = mode === 'lines';

  const nameCell = (r: Row) => {
    const k = r.cells.filter(measured).length;
    const any = r.cells.some(scored);
    const na = newest.grades[r.name]?.notApplicable;
    const sub = r.overall ? 'the state after each run' : na ? na.reason : !any ? 'never measured' : `measured by ${k} of ${n} runs`;
    return (
      <div role="rowheader" className={r.overall ? 'tr-name all' : 'tr-name'}>
        <b>{r.name}</b>
        <span className="xs muted">{sub}</span>
      </div>
    );
  };
  const nowCell = (r: Row) => {
    const last = r.cells[n - 1];
    return (
      <div role="cell">
        {scored(last) ? (
          <>
            <GradeChip grade={last.grade} />
            <span className="tr-now">{last.score}</span>
          </>
        ) : (
          <GradeChip grade={null} />
        )}
      </div>
    );
  };
  const changeCell = (r: Row) => {
    const ch = change(r.cells);
    return (
      <div role="cell">
        <div className="tr-two">
          <b className={`tr-${ch?.tone ?? 'eq'}`}>{ch ? ch.text : '–'}</b>
          {ch && <span className="xs muted">from {ch.from}</span>}
        </div>
      </div>
    );
  };
  const lineCells = (r: Row) => {
    const m = r.cells.filter(measured).map((c) => c.score as number);
    const lastI = r.cells.map(measured).lastIndexOf(true);
    const last = r.overall
      ? 'every run'
      : lastI !== -1
        ? dayTime(columns[lastI].runDay, columns[lastI].runId, columns[lastI].imported, today)
        : r.cells.some(scored)
          ? 'before this range'
          : 'never measured';
    return (
      <>
        <div role="cell" className="tr-tk">
          <Sparkline row={r} columns={columns} today={today} />
        </div>
        <div role="cell">
          <span className="tr-range">{m.length ? `${Math.min(...m)}–${Math.max(...m)}` : '–'}</span>
        </div>
        <div role="cell">
          <span className="sm muted">{last}</span>
        </div>
      </>
    );
  };

  return (
    <section className="pane" aria-label="Dimensions across runs">
      <div className="tr-title">
        <h2 className="tr-pt">Dimensions across runs</h2>
        <span className="sm muted">{`${n} ${n === 1 ? 'run' : 'runs'} in range · oldest left · hover a point or a tile for its run`}</span>
        <span className="tr-sp" />
        <Segmented<Mode> label="Draw the runs as" items={MODES} value={mode} onChange={setMode} />
      </div>
      <div className="tr-scroll">
        <div
          className={lines ? 'tr-dt' : 'tr-dt sc'}
          role="table"
          aria-label={lines ? 'Trend per dimension' : 'Score per dimension per run'}
          style={lines ? undefined : { gridTemplateColumns: `190px 92px 86px repeat(${n}, 60px) 1fr` }}
        >
          <div role="row" className="tr-drow">
            <div role="columnheader" className="h">
              Dimension
            </div>
            <div role="columnheader" className="h">
              Now
            </div>
            <div role="columnheader" className="h">
              Change
            </div>
            {lines ? (
              <>
                <div role="columnheader" className="h tr-tk" aria-label="Runs, oldest left">
                  <Axis columns={columns} firstOfDay={firstOfDay} today={today} />
                </div>
                <div role="columnheader" className="h">
                  Low – high
                </div>
                <div role="columnheader" className="h">
                  Last measured
                </div>
              </>
            ) : (
              <>
                {columns.map((c, i) => (
                  <div role="columnheader" key={c.runId + i} className={firstOfDay[i] && i > 0 ? 'h tr-runh ds' : 'h tr-runh'}>
                    <span>{firstOfDay[i] ? formatDay(c.runDay, today) : ''}</span>
                    <i>{(perDay.get(c.runDay) ?? 0) > 1 ? (runTime(c.runId, c.imported) ?? '') : ''}</i>
                  </div>
                ))}
                <div aria-hidden="true" className="h" />
              </>
            )}
          </div>
          {rows.map((r) => (
            <div role="row" key={r.name} className={r.cells.some(scored) ? 'tr-drow' : 'tr-drow off'}>
              {nameCell(r)}
              {nowCell(r)}
              {changeCell(r)}
              {lines ? (
                lineCells(r)
              ) : (
                <>
                  {r.cells.map((c, i) => (
                    <ScoreCell key={columns[i].runId + i} col={columns[i]} c={c} today={today} edge={firstOfDay[i] && i > 0} right={i >= n / 2} />
                  ))}
                  <div aria-hidden="true" />
                </>
              )}
            </div>
          ))}
        </div>
      </div>
      <div className="tr-dleg">
        {lines ? (
          <>
            <span className="tr-lg">
              <i className="tr-key-dot" />
              measured by that run, coloured by grade
            </span>
            <span className="tr-lg">
              <i className="tr-key-dot kept" />
              not measured, the state kept its score
            </span>
            <span className="tr-lg">scale 40–100</span>
          </>
        ) : (
          <>
            {bandLegend(bands).map(({ letter, label }) => (
              <span className="tr-lg" key={letter}>
                <span className={`gr sm ${gradeClass(letter)}`}>{letter}</span>
                {label}
              </span>
            ))}
            <span className="tr-lg">
              <span className="tr-hc tr-key-tile kept">80</span>
              not measured, score kept
            </span>
          </>
        )}
        {regraded > 0 && (
          <>
            <span className="tr-sp" />
            <span className="xs muted">
              {`${regraded} of ${n} runs regraded with the current rule · ${
                regraded === 1 ? 'its markdown report still prints' : 'their markdown reports still print'
              } the older letter`}
            </span>
          </>
        )}
      </div>
    </section>
  );
}
