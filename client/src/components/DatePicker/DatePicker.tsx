import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { MONTH_NAMES, formatRange, fullDate, localToday, monthGrid, parseDay, shiftDay, shiftMonth } from './calendar';
import './DatePicker.css';

export type DatePickerValue = string | { from: string; to: string } | null;
export type DatePickerChange = { kind: 'preset'; id: string } | { kind: 'day'; day: string } | { kind: 'range'; from: string; to: string };
export interface DatePickerPreset {
  id: string;
  label: string;
  hint?: string;
}
export interface DatePickerProps {
  mode: 'single' | 'range';
  value: DatePickerValue;
  onChange(change: DatePickerChange): void;
  presets: DatePickerPreset[];
  isSelectable?: (day: string) => boolean;
  min?: string;
  max?: string;
  /** Text of the chip. */
  label: string;
  /** `YYYY-MM-DD`; defaults to the browser's local date. */
  today?: string;
  activePresetId?: string;
}

const WEEKDAY_HEADS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

type Draft = { from: string; to: string | null } | null;

const anchorOf = (value: DatePickerValue): string | null => (value === null ? null : typeof value === 'string' ? value : value.from);

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className="dp-i" viewBox="0 0 16 16" aria-hidden="true">
      <path d={open ? 'M4.5 9.5 8 6l3.5 3.5' : 'M4.5 6.5 8 10l3.5-3.5'} />
    </svg>
  );
}

export function DatePicker(props: DatePickerProps) {
  const { mode, value, onChange, presets, isSelectable, min, max, label, activePresetId } = props;
  const today = props.today ?? localToday();
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(today);
  const [draft, setDraft] = useState<Draft>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  // Set by keyboard moves so the new cursor cell takes focus; clicks and month buttons leave focus where it is.
  const moveFocus = useRef(false);

  const inBounds = (day: string) => (min === undefined || day >= min) && (max === undefined || day <= max);
  const pickable = (day: string) => inBounds(day) && (isSelectable?.(day) ?? true);
  // A range's endpoints may be any in-bounds day; the predicate only gates Apply.
  const enabled = (day: string) => (mode === 'range' ? inBounds(day) : pickable(day));

  const close = (refocus: boolean) => {
    setOpen(false);
    setDraft(null);
    if (refocus) chipRef.current?.focus();
  };

  const toggle = () => {
    if (open) return close(false);
    setCursor(anchorOf(value) ?? today);
    setDraft(mode === 'range' && value !== null && typeof value === 'object' ? { from: value.from, to: value.to } : null);
    moveFocus.current = true;
    setOpen(true);
  };

  useEffect(() => {
    if (!open || !moveFocus.current) return;
    moveFocus.current = false;
    gridRef.current?.querySelector<HTMLButtonElement>(`button[data-day="${cursor}"]`)?.focus();
  }, [open, cursor]);

  // A click outside the chip and popover discards, like Cancel.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const pickDay = (day: string) => {
    if (!enabled(day)) return;
    if (mode === 'single') {
      onChange({ kind: 'day', day });
      close(true);
      return;
    }
    setDraft((d) => {
      if (d === null || d.to !== null) return { from: day, to: null };
      return day < d.from ? { from: day, to: d.from } : { from: d.from, to: day };
    });
  };

  const applyPreset = (id: string) => {
    onChange({ kind: 'preset', id });
    close(true);
  };

  const hasSelectable = (d: NonNullable<Draft>) => {
    if (d.to === null) return false;
    for (let day = d.from; day <= d.to; day = shiftDay(day, 1)) if (pickable(day)) return true;
    return false;
  };
  const complete = draft !== null && draft.to !== null ? { from: draft.from, to: draft.to } : null;
  const canApply = draft !== null && hasSelectable(draft);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return close(true);
    }
    const step: Record<string, (d: string) => string> = {
      ArrowLeft: (d) => shiftDay(d, -1),
      ArrowRight: (d) => shiftDay(d, 1),
      ArrowUp: (d) => shiftDay(d, -7),
      ArrowDown: (d) => shiftDay(d, 7),
      PageUp: (d) => shiftMonth(d, -1),
      PageDown: (d) => shiftMonth(d, 1)
    };
    // Base the move on the focused cell, not on `cursor`, which a just-delivered focus event may not have committed yet.
    const from = (e.target as HTMLElement).dataset.day ?? cursor;
    if (e.key in step && (e.target as HTMLElement).closest('[role="grid"]')) {
      e.preventDefault();
      moveFocus.current = true;
      setCursor(step[e.key](from));
    } else if (e.key === 'Enter' && (e.target as HTMLElement).dataset.day) {
      e.preventDefault();
      pickDay((e.target as HTMLElement).dataset.day as string);
    }
  };

  const { y, m } = parseDay(cursor);
  const inRange = (day: string) => draft !== null && draft.to !== null && day >= draft.from && day <= draft.to;

  return (
    <div className="dp" ref={rootRef}>
      <button ref={chipRef} type="button" className={`dp-chip${open ? ' open' : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>
        <span className="dp-chip-label">{label}</span>
        <Chevron open={open} />
      </button>
      {open && (
        <div className="dp-pop" role="dialog" aria-label={mode === 'range' ? 'Pick a date range' : 'Pick a date'} onKeyDown={onKeyDown}>
          <div className="dp-body">
            <div className="dp-presets">
              {presets.map((p) => (
                <button key={p.id} type="button" className={`dp-opt${p.id === activePresetId ? ' on' : ''}`} aria-pressed={p.id === activePresetId} onClick={() => applyPreset(p.id)}>
                  <span className="dp-ck" aria-hidden="true">{p.id === activePresetId ? '✓' : ''}</span>
                  <span className="dp-opt-label">{p.label}</span>
                  {p.hint && <span className="dp-hint">{p.hint}</span>}
                </button>
              ))}
            </div>
            <div className="dp-month">
              <div className="dp-nav">
                <button type="button" className="dp-step" aria-label="Previous month" onClick={() => setCursor(shiftMonth(cursor, -1))}>
                  <svg className="dp-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 4.5 6 8l3.5 3.5" /></svg>
                </button>
                <h2 className="dp-title" aria-live="polite">{`${MONTH_NAMES[m - 1]} ${y}`}</h2>
                <button type="button" className="dp-step" aria-label="Next month" onClick={() => setCursor(shiftMonth(cursor, 1))}>
                  <svg className="dp-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 4.5 10 8l-3.5 3.5" /></svg>
                </button>
              </div>
              <div className="dp-cal" role="grid" ref={gridRef}>
                <div className="dp-row" role="row">
                  {WEEKDAY_HEADS.map((h) => <div key={h} className="dp-dw" role="columnheader">{h}</div>)}
                </div>
                {monthGrid(y, m).map((week) => (
                  <div key={week[0]} className="dp-row" role="row">
                    {week.map((day) => {
                      // The mock leaves the neighbouring months' days blank; arrow keys and PageUp / PageDown change the month before landing on them.
                      if (parseDay(day).m !== m) return <div key={day} className="dp-d blank" role="gridcell" />;
                      const edge = draft !== null && (day === draft.from || day === draft.to);
                      const selected = mode === 'single' ? value === day : edge;
                      const cls = ['dp-d'];
                      if (inRange(day) && draft?.from !== draft?.to) cls.push('in');
                      if (draft !== null && day === draft.from && draft.to !== null && draft.to !== draft.from) cls.push('s');
                      if (draft !== null && day === draft.to && draft.to !== draft.from) cls.push('e');
                      if (selected) cls.push('sel');
                      if (!enabled(day)) cls.push('dis');
                      return (
                        <div key={day} className={cls.join(' ')} role="gridcell">
                          <button
                            type="button"
                            className="dp-n"
                            data-day={day}
                            tabIndex={day === cursor ? 0 : -1}
                            aria-label={fullDate(day)}
                            aria-disabled={!enabled(day) || undefined}
                            aria-pressed={selected}
                            aria-current={day === today ? 'date' : undefined}
                            onFocus={() => setCursor(day)}
                            onClick={() => pickDay(day)}
                          >
                            {parseDay(day).d}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="dp-foot">
            {mode === 'single' ? (
              <span className="dp-note">Picks on click</span>
            ) : (
              <>
                <span className="dp-note">{complete ? formatRange(complete.from, complete.to) : draft ? 'Pick an end date' : 'Pick a start date'}</span>
                <span className="dp-sp" />
                <button type="button" className="dp-btn ghost" onClick={() => close(true)}>Cancel</button>
                <button
                  type="button"
                  className="dp-btn ink"
                  disabled={!canApply}
                  onClick={() => {
                    if (complete && canApply) {
                      onChange({ kind: 'range', ...complete });
                      close(true);
                    }
                  }}
                >
                  Apply
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
