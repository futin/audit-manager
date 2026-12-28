import { type RefObject, useEffect, useRef } from 'react';

/** What Tab wraps between inside the panel. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The focus code of a modal dialog (`aria-modal`), one copy for the finding dialog and the Run modal. It returns the ref for the panel — the
 * `role="dialog"` element, which carries `tabIndex={-1}` — and:
 *
 * - takes focus on mount and gives it back on unmount to the element that had it before, so closing never drops focus to `<body>`;
 * - after every commit, pulls focus back to the panel when it left the panel or sits on a control that just turned disabled (a stepper at its end, a Run
 *   button that went busy). No dependency list: any state may disable the focused control, and a list would miss the next one added;
 * - listens for keys on the document for the dialog's lifetime, so they work wherever focus is: Escape calls `onClose`, Tab and Shift+Tab wrap inside the
 *   panel (from the panel itself and from outside it too), and every other key goes to `onKey`. Both callbacks are read through a ref, so a new closure
 *   per render never re-subscribes.
 */
export function useDialogFocus(onClose: () => void, onKey?: (e: KeyboardEvent) => void): RefObject<HTMLDivElement | null> {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => before?.focus();
  }, []);

  useEffect(() => {
    const p = panel.current;
    if (!p) return;
    const at = document.activeElement;
    if (!p.contains(at) || (at instanceof HTMLElement && at.matches(':disabled'))) p.focus();
  });

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    const p = panel.current;
    if (e.key === 'Escape') onClose();
    else if (e.key === 'Tab') {
      if (!p) return;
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
    } else onKey?.(e);
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);

  return panel;
}
