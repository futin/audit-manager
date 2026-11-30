import { CONTENT_WIDTHS, DENSITIES, FONT_SCALES, THEMES, type ContentWidth, type Density } from '../../lib/displaySettings';
import { useDisplaySettings } from '../../hooks/useDisplaySettings';

const DENSITY_LABEL: Record<Density, string> = { comfortable: 'Comfortable', compact: 'Compact' };
const WIDTH_LABEL: Record<ContentWidth, string> = { fixed: 'Fixed', full: 'Full' };

function Row<T extends string | number>({ name, hint, value, options, onPick }: {
  name: string;
  hint: string;
  value: T;
  options: { value: T; label: string }[];
  onPick: (v: T) => void;
}) {
  return (
    <div className="st-row">
      <div className="st-grow">
        <div className="st-lt">{name}</div>
        <div className="xs muted">{hint}</div>
      </div>
      <div className="seg" role="group" aria-label={name}>
        {options.map((o) => (
          <button key={String(o.value)} type="button" className={o.value === value ? 'on' : undefined} aria-pressed={o.value === value} onClick={() => onPick(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Per-device display settings: pure CSS values on <html>, saved in localStorage by the provider. */
export function DisplayPane() {
  const { display, update } = useDisplaySettings();
  return (
    <section className="pane" aria-label="Display">
      <div className="st-head">
        <span className="tile">
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1" />
          </svg>
        </span>
        <span className="st-title">Display</span>
        <span className="st-grow" />
        <span className="xs muted">this browser only</span>
      </div>
      <div className="st-lt st-themes-label">Theme</div>
      <div className="st-themes" role="group" aria-label="Theme">
        {THEMES.map((t) => (
          <button key={t.id} type="button" className={t.id === display.theme ? 'st-theme on' : 'st-theme'} aria-pressed={t.id === display.theme} title={t.hint} onClick={() => update({ theme: t.id })}>
            {/* Carries that theme's own data-theme, so board, card and accent come from its tokens — no hex here. */}
            <span className="st-theme-board" data-theme={t.id} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className="st-theme-name">{t.label}</span>
          </button>
        ))}
      </div>
      <Row name="Density" hint="tighter padding, more rows per screen" value={display.density} options={DENSITIES.map((d) => ({ value: d, label: DENSITY_LABEL[d] }))} onPick={(density) => update({ density })} />
      <Row name="Text size" hint="scales the whole board" value={display.fontScale} options={FONT_SCALES.map((v) => ({ value: v, label: `${v}%` }))} onPick={(fontScale) => update({ fontScale })} />
      <Row name="Content width" hint="fixed keeps the measure the board was drawn at" value={display.contentWidth} options={CONTENT_WIDTHS.map((w) => ({ value: w, label: WIDTH_LABEL[w] }))} onPick={(contentWidth) => update({ contentWidth })} />
    </section>
  );
}
