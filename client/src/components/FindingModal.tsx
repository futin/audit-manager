import { useEffect, useRef } from 'react';

import { formatDay } from '../lib/dates';
import { isCoverageRow, type Row, statusLong, statusShort, VERDICT, verdictOf, verificationText } from '../lib/findings';
import { CodeText } from './CodeText';
import { LocationChip } from './LocationChip';
import { SeverityChip } from './Severity';
import { StatTile } from './StatTile';
import { Tag } from './Tag';
import { Tip } from './Tip';

type Props = { rows: Row[]; index: number; today: string; onIndex(i: number): void; onClose(): void };

const TONE = { red: 'no', green: 'ok', neutral: '' } as const;

/** Arrow keys belong to a text field or a selection inside one, never to the dialog. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function Block({ title, text, tone = '', icon }: { title: string; text: string; tone?: string; icon?: boolean }) {
  return (
    <div className={`fm-blk ${tone}`.trim()}>
      <h4>
        {icon && (
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.5 14 13H2z" />
            <path d="M8 6.5v3M8 11.2v.1" />
          </svg>
        )}
        {title}
      </h4>
      <p>
        <CodeText text={text} />
      </p>
    </div>
  );
}

/**
 * The finding dialog over a scrim, one for Run and Trends. It steps through `rows` (the list it was opened from),
 * takes focus on open and gives it back to the element that had it before.
 */
export function FindingModal({ rows, index, today, onIndex, onClose }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => before?.focus();
  }, []);

  // Stepping to an end disables the focused button; keep focus in the dialog so Escape and the arrows keep working.
  useEffect(() => {
    const at = document.activeElement;
    if (!panel.current?.contains(at) || (at instanceof HTMLButtonElement && at.disabled)) panel.current?.focus();
  }, [index]);

  // The keys live on the document while the dialog is open, so Escape and the arrows work wherever focus is, and Tab wraps inside the panel.
  const keys = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const p = panel.current;
    if (e.key === 'Escape') onClose();
    else if (e.key === 'Tab' && p) {
      const items = Array.from(p.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const end = items[items.length - 1];
      const at = document.activeElement;
      if (!first || !end) {
        e.preventDefault();
        p.focus();
      } else if (e.shiftKey && (at === first || at === p || !p.contains(at))) {
        e.preventDefault();
        end.focus();
      } else if (!e.shiftKey && (at === end || !p.contains(at))) {
        e.preventDefault();
        first.focus();
      }
    } else if (typing(e.target)) return;
    else if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
    else if (e.key === 'ArrowRight' && index < rows.length - 1) onIndex(index + 1);
  };
  useEffect(() => {
    const on = (e: globalThis.KeyboardEvent) => keys.current(e);
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);

  const row = rows[index];
  if (!row) return null;
  const last = rows.length - 1;
  const go = (i: number) => {
    if (i >= 0 && i <= last) onIndex(i);
  };

  const f = row.kind === 'finding' ? row.finding : null;
  const verdict = f ? VERDICT[verdictOf(f)] : null;
  const labelId = 'fm-title';
  return (
    <div className="fm-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} className="fm" role="dialog" aria-modal="true" aria-labelledby={labelId} tabIndex={-1}>
        <div className="fm-head">
          {f ? (
            <>
              <SeverityChip severity={f.severity} />
              {f.dimensions.map((d) => (
                <Tag key={d}>{d}</Tag>
              ))}
              {isCoverageRow(f) && <Tag>coverage</Tag>}
              <Tag>{statusLong(f)}</Tag>
            </>
          ) : (
            <Tag>unparsed</Tag>
          )}
          <span className="fm-sp" />
          <span className="fm-count">
            <b>{index + 1}</b> of {rows.length}
          </span>
          <Tip text="Previous finding">
            <button type="button" className="ib" aria-label="Previous finding" disabled={index === 0} onClick={() => go(index - 1)}>
              <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M10 3.5 5.5 8l4.5 4.5" />
              </svg>
            </button>
          </Tip>
          <Tip text="Next finding">
            <button type="button" className="ib" aria-label="Next finding" disabled={index === last} onClick={() => go(index + 1)}>
              <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6 3.5 10.5 8 6 12.5" />
              </svg>
            </button>
          </Tip>
          <button type="button" className="ib fm-x" aria-label="Close" onClick={onClose}>
            <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        {f && verdict ? (
          <>
            <div id={labelId} className="fm-title">
              <CodeText text={f.claim || f.id} />
            </div>
            {f.file && <LocationChip file={f.file} line={f.line} size="lg" copy />}
            <div className="fm-tiles">
              <StatTile className="fm-tile" value={f.severity} label="severity" />
              <StatTile className="fm-tile" value={verdict.tile} label="skeptic verdict" />
              <StatTile className="fm-tile" value={f.firstSeen ? formatDay(f.firstSeen, today) : '–'} label="first seen" />
              <StatTile className="fm-tile" value={statusShort(f)} label="in this run" />
            </div>
            {f.evidence && <Block title="Evidence" text={f.evidence} />}
            {f.failureScenario && <Block title="Failure scenario" text={f.failureScenario} tone="warn" icon />}
            <Block title="Verification" text={verificationText(f)} tone={TONE[verdict.tone]} />
            {f.fix && <Block title="Fix" text={f.fix} />}
            {f.cited && f.cited.length > 0 && (
              <div className="fm-blk">
                <h4>Cited files</h4>
                <div className="fm-cited">
                  {f.cited.map((c, i) => (
                    <LocationChip key={`${i}-${c.path}`} file={c.path} version={c.v} />
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <div id={labelId} className="fm-title fm-mono">
              {row.kind === 'unparsed' ? row.text : ''}
            </div>
            <p className="fm-note">An auditor line the skill could not read as a finding.</p>
          </>
        )}
        <div className="fm-foot">
          {f && <span className="fm-id">{f.id}</span>}
          <span className="fm-sp" />
          <span>
            <kbd>←</kbd> <kbd>→</kbd> step through the list as filtered · <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
