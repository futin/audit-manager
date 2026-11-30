import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { DEFAULT_DISPLAY, clampDisplay, loadDisplay, saveDisplay, type DisplaySettings } from '../lib/displaySettings';

type DisplayControl = { display: DisplaySettings; update: (patch: Partial<DisplaySettings>) => void };

const DisplayContext = createContext<DisplayControl | null>(null);

/** Per-device display settings. Theme, density, text scale and width are pure CSS keyed off four values on <html>, so a change applies instantly. */
export function DisplaySettingsProvider({ children }: { children: ReactNode }) {
  const [display, setDisplay] = useState<DisplaySettings>(loadDisplay);

  const update = useCallback((patch: Partial<DisplaySettings>) => {
    setDisplay((prev) => {
      const next = clampDisplay({ ...prev, ...patch });
      saveDisplay(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = display.theme;
    root.dataset.density = display.density;
    root.dataset.width = display.contentWidth;
    root.style.setProperty('--font-scale', String(display.fontScale / 100));
  }, [display.theme, display.density, display.contentWidth, display.fontScale]);

  const value = useMemo(() => ({ display, update }), [display, update]);
  return <DisplayContext.Provider value={value}>{children}</DisplayContext.Provider>;
}

export function useDisplaySettings(): DisplayControl {
  return useContext(DisplayContext) ?? { display: DEFAULT_DISPLAY, update: () => {} };
}
