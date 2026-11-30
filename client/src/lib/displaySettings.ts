/**
 * The per-device display settings (Settings › Display). They live in `localStorage` and never reach the server: a phone wants the light theme at a larger
 * scale, the laptop the dark one at 100%. Ported from backlog-manager's `lib/settings.ts`, display subset only. Kept flat for the same reason.
 */

export const THEMES = [
  { id: 'daylight', label: 'Daylight', hint: 'the reference light board — warm grey, white cards, green ramp' },
  { id: 'midnight', label: 'Midnight Radar', hint: 'the original — deep navy scope room' },
  { id: 'graphite', label: 'Graphite', hint: 'neutral dark, no blue cast' },
  { id: 'amber', label: 'Amber CRT', hint: 'black glass and amber phosphor' },
  { id: 'nightshift', label: 'Nightshift', hint: 'deep green radar scope' }
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];
export const DENSITIES = ['comfortable', 'compact'] as const;
export type Density = (typeof DENSITIES)[number];
/** The stops the Text size row offers. Anything else stored reads as 100 — stricter than backlog-manager's 80–130 clamp. */
export const FONT_SCALES = [90, 100, 110, 120];
export const CONTENT_WIDTHS = ['fixed', 'full'] as const;
export type ContentWidth = (typeof CONTENT_WIDTHS)[number];

export type DisplaySettings = { theme: ThemeId; density: Density; fontScale: number; contentWidth: ContentWidth };

export const DEFAULT_DISPLAY: DisplaySettings = { theme: 'daylight', density: 'comfortable', fontScale: 100, contentWidth: 'fixed' };

export const STORAGE_KEY = 'audit-manager.settings';

const THEME_IDS: readonly ThemeId[] = THEMES.map((t) => t.id);

function pickOne<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Each field on its own: an unknown value becomes that field's default and leaves the others alone. */
export function clampDisplay(raw: unknown): DisplaySettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    theme: pickOne(s.theme, THEME_IDS, DEFAULT_DISPLAY.theme),
    density: pickOne(s.density, DENSITIES, DEFAULT_DISPLAY.density),
    fontScale: typeof s.fontScale === 'number' && FONT_SCALES.includes(s.fontScale) ? s.fontScale : DEFAULT_DISPLAY.fontScale,
    contentWidth: pickOne(s.contentWidth, CONTENT_WIDTHS, DEFAULT_DISPLAY.contentWidth)
  };
}

export function loadDisplay(): DisplaySettings {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return clampDisplay(stored === null ? null : JSON.parse(stored));
  } catch {
    return DEFAULT_DISPLAY;
  }
}

export function saveDisplay(settings: DisplaySettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage blocked or full: the setting still applies for this page load.
  }
}
