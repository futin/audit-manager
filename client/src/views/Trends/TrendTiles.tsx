import type { AgingItem, TrendColumn } from '../../../../shared/types';
import { GradeChip } from '../../components/GradeChip';
import { StatTile } from '../../components/StatTile';
import { ageOf, formatDay } from '../../lib/dates';
import { compactNumber, dayTime } from '../../lib/format';
import { routeHref } from '../../lib/route';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
/** The unit alone, for a tile's muted suffix after its number. */
const unit = (n: number, one: string) => `${one}${n === 1 ? '' : 's'}`;

/** A column measured every dimension when each of its applicable cells has a score that this run produced. */
function measuredAll(c: TrendColumn, dims: string[]): boolean {
  return dims.every((d) => {
    const cell = c.grades[d];
    if (cell?.notApplicable) return true;
    return typeof cell?.score === 'number' && !cell.carried;
  });
}

/** "3 runs on 29 Nov, 2 on 27 Nov." for the days with several runs, most runs first then newest; null when no day has two. */
function severalPerDay(columns: TrendColumn[], today: string): string | null {
  const per = new Map<string, number>();
  for (const c of columns) per.set(c.runDay, (per.get(c.runDay) ?? 0) + 1);
  const days = [...per].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1));
  if (days.length === 0) return null;
  return `${days.map(([day, n], i) => (i === 0 ? `${n} runs on ${formatDay(day, today)}` : `${n} on ${formatDay(day, today)}`)).join(', ')}.`;
}

/** The overall row's Change: the last score minus the first column's score that has one, the same rule as the dimensions table. */
function change(columns: TrendColumn[], today: string): { value: string; label: string; tip?: string } {
  const last = columns[columns.length - 1];
  const x = columns.find((c) => typeof c.overallScore === 'number');
  if (typeof last.overallScore !== 'number' || !x || x === last) return { value: '–', label: `since ${formatDay(columns[0].runDay, today)}` };
  const d = last.overallScore - (x.overallScore as number);
  const day = formatDay(x.runDay, today);
  return {
    value: d > 0 ? `▲ ${d}` : d < 0 ? `▼ ${-d}` : '= 0',
    label: `since ${day}`,
    tip: `${x.overallScore} after the first scored run in range (${day}) → ${last.overallScore} now.`
  };
}

type Props = {
  columns: TrendColumn[];
  aging: AgingItem[];
  /** `TrendsResponse.agingAsOf`: the day the oldest finding's age is counted to; null for today. */
  agingAsOf: string | null;
  rowId: string;
  today: string;
  dims: string[];
};

/** The Trends summary: a big grade chip of the newest run's overall, then the range's tiles. */
export function TrendTiles({ columns, aging, agingAsOf, rowId, today, dims }: Props) {
  const last = columns[columns.length - 1];
  const ch = change(columns, today);
  const days = new Set(columns.map((c) => c.runDay)).size;
  const all = columns.filter((c) => measuredAll(c, dims)).length;
  const runsTip = [severalPerDay(columns, today), `${all} measured every dimension, ${columns.length - all} only some.`].filter(Boolean).join(' ');
  const found = columns.reduce((s, c) => s + c.added, 0);
  const resolved = columns.reduce((s, c) => s + c.resolved, 0);
  const oldest = aging[0];
  const oldestAge = oldest ? ageOf(oldest.firstSeen, agingAsOf ?? today) : 0;
  const loc = oldest?.file ? (oldest.line === undefined || oldest.line === null ? oldest.file : `${oldest.file}:${oldest.line}`) : null;
  const costed = columns.filter((c) => typeof c.inputTokens === 'number');
  const tokens = costed.reduce((s, c) => s + (c.inputTokens as number), 0);
  return (
    <section className="pane tr-sum" aria-label="Trends summary">
      <GradeChip grade={last.overall} size="big" />
      <div className="tr-tiles">
        <StatTile
          value={last.overallScore ?? '–'}
          label="state now"
          href={routeHref({ view: 'state', rowId })}
          tip={`The repo's state after the newest run in range, ${dayTime(last.runDay, last.runId, last.imported, today)}.`}
        />
        <StatTile value={ch.value} label={ch.label} tip={ch.tip} />
        <StatTile value={columns.length} suffix={unit(columns.length, 'run')} label={`over ${plural(days, 'day')}`} tip={runsTip} />
        <StatTile value={`+${found}`} label="found" />
        <StatTile value={`−${resolved}`} label="resolved" />
        <StatTile
          value={last.open.C + last.open.I + last.open.M}
          label="open now"
          tip={`${last.open.C} Critical · ${last.open.I} Important · ${last.open.M} Minor`}
        />
        {oldest ? (
          <StatTile
            value={oldestAge}
            suffix={unit(oldestAge, 'day')}
            label="oldest open"
            tip={[
              oldest.dimensions.join(', '),
              loc,
              `first seen ${formatDay(oldest.firstSeen, today)}`,
              agingAsOf && `counted to ${formatDay(agingAsOf, today)}`
            ]
              .filter(Boolean)
              .join(' · ')}
          />
        ) : (
          <StatTile value="–" label="oldest open" />
        )}
        <StatTile
          value={costed.length === 0 ? '–' : compactNumber(tokens)}
          label="input tokens"
          tip={
            costed.length === 0
              ? undefined
              : costed.length === columns.length
                ? `Auditors + skeptics, all ${columns.length} runs in range.`
                : `Auditors + skeptics, ${costed.length} of ${columns.length} runs in range; ${columns.length - costed.length} carry no cost.`
          }
        />
      </div>
    </section>
  );
}
