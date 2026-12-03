import { useCopy } from './copy';

type Props = { file: string; line?: number; size?: 'md' | 'lg'; copy?: boolean; version?: string };

/**
 * A finding's location: mono `file:line` (or the file alone) with a file icon, ` @ <version first 7>` for a cited file. `copy` adds a button that copies the
 * path the chip shows; without a clipboard it selects the path and its title says so. The chip never grows past its row: a long path ends in an ellipsis and
 * the chip's title holds all of it.
 */
export function LocationChip({ file, line, size = 'md', copy, version }: Props) {
  const path = line === undefined || line === null ? file : `${file}:${line}`;
  const { ref, failed, copy: onCopy } = useCopy<HTMLSpanElement>(path);
  const short = version ? version.slice(0, 7) : null;
  // A long path ellipsizes to fit its row (components.css); the title keeps the whole of it on hover.
  const chip = (
    <span className={size === 'lg' ? 'loc lg' : 'loc'} title={short ? `${path} @ ${short}` : path}>
      <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 2.5h5.5L12 5v8.5H4z" />
        <path d="M9.5 2.5V5H12" />
      </svg>
      <span className="loc-p" ref={ref}>
        {path}
      </span>
      {short && <span className="loc-v"> @ {short}</span>}
    </span>
  );
  if (!copy) return chip;
  return (
    <span className="loc-row">
      {chip}
      <button type="button" className="ib loc-copy" title={failed ? 'Copy failed: the path is selected, press Ctrl+C' : 'Copy the path'} onClick={onCopy}>
        <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
        </svg>
      </button>
    </span>
  );
}
