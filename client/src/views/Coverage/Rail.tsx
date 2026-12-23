import { useMemo } from 'react';
import type { Band } from '../../../../shared/coverage';
import { railBuckets, TINT } from './lines';
import { count } from './words';

/** What the rail takes for its height before layout has run. */
const UNMEASURED = 600;

type RailProps = {
  bands: Band[];
  lines: number;
  topLine: number;
  inView: number;
  height: number;
  /** Brings a line into view with some of the file above it: for a jump. */
  scrollTo(line: number): void;
  /** Makes a line the first one in view: for the keys, which count from the first one. */
  scrollToTop(line: number): void;
};

/** The whole file beside the code, with the lines on screen boxed. */
export function Rail({ bands, lines, topLine, inView, height, scrollTo, scrollToTop }: RailProps) {
  const pixels = height > 0 ? height - 8 : UNMEASURED;
  // No bands is no counts yet (they are still loading), which is not the same as unknown ones: nothing is drawn of them.
  const segments = useMemo(() => (bands.length ? railBuckets(bands, lines, pixels) : []), [bands, lines, pixels]);
  const drawn = useMemo(() => segments.map((s, i) => <i key={i} className={`cv-b${TINT[s.bucket]}`} style={{ flex: s.rows }} />), [segments]);
  const held = (line: number) => Math.min(Math.max(line, 1), lines);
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
          if (box.height > 0) scrollTo(held(Math.floor(((e.clientY - box.top) / box.height) * lines) + 1));
        }}
        onKeyDown={(e) => {
          if (!(e.key in keys)) return;
          e.preventDefault();
          scrollToTop(held(keys[e.key]));
        }}
      >
        {drawn}
        {lines > 0 && <span className="lx-win" style={{ top: `${((topLine - 1) / lines) * 100}%`, height: `${Math.min(100, (inView / lines) * 100)}%` }} />}
      </div>
    </div>
  );
}
