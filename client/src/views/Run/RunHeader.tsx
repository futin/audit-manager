import type { RunListItem } from '../../../../shared/types';
import { DatePicker, type DatePickerChange, type DatePickerPreset, type DayItems } from '../../components/DatePicker';
import { GradeChip } from '../../components/GradeChip';
import { Tip } from '../../components/Tip';
import { formatDay, formatDayFull } from '../../lib/dates';
import { dayTime, runTime } from '../../lib/format';

/** What the slot says of the open run. */
export type OpenRun = { runId: string; runDay: string; imported: boolean; tier?: string | null; commit?: string | null };

type Props = {
  open: OpenRun;
  /** The runs on offer, oldest first, one entry per run id (`GET …/runs` already lists one per id). The open run need not be one of them. */
  runs: RunListItem[];
  /** Where a pick or a step leads. */
  href(runId: string): string;
  today: string;
  /** The skill's dimension count (`meta.dimensions.length`), for "3 of 8 dims". */
  dimCount: number;
  /** What the ends of the list call a run: a page that offers only some runs names them. */
  noun?: string;
};

const NOTE = 'one dot per run that day · a day with one run opens on click · outlined day = the run that is open';

/** `all 7 dims` when it measured every dimension that applies to the repo, maybe fewer than the skill has; the names when one or two, else `3 of 8 dims`. */
function measuredText(m: RunListItem['measured'], dimCount: number): string {
  if (m.all) return `all ${m.dims.length} ${m.dims.length === 1 ? 'dim' : 'dims'}`;
  if (m.dims.length > 0 && m.dims.length <= 2) return m.dims.join(' · ');
  return `${m.dims.length} of ${dimCount} dims`;
}

function Chevron({ d }: { d: string }) {
  return (
    <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

/** ‹ or ›: a link to the neighbouring run with a Tip naming it, or, at an end of the row, a disabled button saying so. */
type StepProps = { dir: 'older' | 'newer'; target: RunListItem | null; href: Props['href']; today: string; noun: string };

function Step({ dir, target, href, today, noun }: StepProps) {
  const name = dir === 'older' ? 'Older run' : 'Newer run';
  const icon = <Chevron d={dir === 'older' ? 'M9.5 4.5 6 8l3.5 3.5' : 'M6.5 4.5 10 8l-3.5 3.5'} />;
  if (!target) {
    return (
      <Tip float text={dir === 'older' ? `This is the first ${noun}` : `This is the latest ${noun}`}>
        <button type="button" className="ib off" aria-label={name} aria-disabled="true">
          {icon}
        </button>
      </Tip>
    );
  }
  return (
    <Tip float text={`${name} · ${dayTime(target.runDay, target.runId, target.imported, today)}`}>
      <a className="ib" href={href(target.runId)} aria-label={name}>
        {icon}
      </a>
    </Tip>
  );
}

/** The run picker: a DatePicker in single mode whose days carry a dot per run and, for a day of several runs, list them beside the calendar. */
function RunPicker({ open, runs, href, today, dimCount }: Props) {
  const current = open.runId;
  const go = (runId: string) => {
    if (runId !== current) window.location.hash = href(runId);
  };
  const onDay = (day: string) => runs.filter((r) => r.runDay === day);

  const byPreset: { id: string; label: string; run: RunListItem }[] = [];
  if (runs.length > 0) {
    byPreset.push({ id: 'latest', label: 'Latest run', run: runs[runs.length - 1] });
    byPreset.push({ id: 'first', label: 'First run', run: runs[0] });
  }
  const presets: DatePickerPreset[] = byPreset.map((p) => ({ id: p.id, label: p.label, hint: dayTime(p.run.runDay, p.run.runId, p.run.imported, today) }));

  const dayItems = (day: string): DayItems | null => {
    const list = onDay(day);
    if (list.length < 2) return null;
    return {
      heading: `Runs on ${formatDay(day, today)} · ${list.length} runs`,
      rows: [...list].reverse().map((r) => ({
        key: r.runId,
        current: r.runId === current,
        cells: (
          <>
            <span className="rv-pk-tm">{runTime(r.runId, r.imported) ?? ''}</span>
            <span className="rv-pk-wh">{measuredText(r.measured, dimCount)}</span>
            <GradeChip grade={r.overall.grade} size="sm" />
            <span className="rv-pk-sc">{r.overall.score ?? '–'}</span>
          </>
        )
      }))
    };
  };

  const onChange = (change: DatePickerChange) => {
    if (change.kind === 'preset') {
      const hit = byPreset.find((p) => p.id === change.id);
      if (hit) go(hit.run.runId);
    } else if (change.kind === 'day') {
      const hit = onDay(change.day)[0];
      if (hit) go(hit.runId);
    } else if (change.kind === 'item') {
      go(change.key);
    }
  };

  return (
    <DatePicker
      mode="single"
      value={open.runDay}
      onChange={onChange}
      presets={presets}
      selectableDays={new Set(runs.map((r) => r.runDay))}
      marks={(day) => onDay(day).length}
      dayItems={dayItems}
      note={NOTE}
      label={[formatDayFull(open.runDay), runTime(open.runId, open.imported), open.tier, open.commit ? open.commit.slice(0, 7) : null].filter(Boolean).join(' · ')}
      today={today}
      activePresetId={byPreset.find((p) => p.run.runId === current)?.id}
    />
  );
}

/** The picker slot in RepoHeader on Run and on Run › Reads: ‹, the run picker, ›. */
export function RunHeader(props: Props) {
  const { open, runs, href, today, noun = 'run' } = props;
  // Run ids start with their UTC stamp, so they sort by time; a run that is not on offer still has neighbours.
  const at = runs.findIndex((r) => r.runId === open.runId);
  const older = (at >= 0 ? runs[at - 1] : [...runs].reverse().find((r) => r.runId < open.runId)) ?? null;
  const newer = (at >= 0 ? runs[at + 1] : runs.find((r) => r.runId > open.runId)) ?? null;
  return (
    <div className="rv-rsw">
      <Step noun={noun} dir="older" target={older} href={href} today={today} />
      <RunPicker {...props} />
      <Step noun={noun} dir="newer" target={newer} href={href} today={today} />
    </div>
  );
}
