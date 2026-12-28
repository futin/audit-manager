import { type RefObject, useRef, useState } from 'react';

/** Select every node inside `target`, so the user can copy it by hand. */
function selectContents(target: HTMLElement | null): void {
  const selection = window.getSelection();
  if (!target || !selection) return;
  selection.removeAllRanges();
  const range = document.createRange();
  range.selectNodeContents(target);
  selection.addRange(range);
}

/**
 * Put `text` on the clipboard: true when the clipboard took it. The clipboard API exists only on a secure origin and the tailnet URL is plain HTTP, so on a
 * missing clipboard or a rejected write this selects `target`'s contents instead and resolves false.
 */
export function copyText(text: string, target: HTMLElement | null): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) {
    selectContents(target);
    return Promise.resolve(false);
  }
  return clipboard.writeText(text).then(
    () => true,
    () => {
      selectContents(target);
      return false;
    }
  );
}

/**
 * A copy button's state: the element to select on failure, whether the last copy failed, and the click handler. A missing clipboard is known at once, so
 * the button says so in the click's own render rather than a tick later, alongside the selection.
 */
export function useCopy<T extends HTMLElement>(text: string): { ref: RefObject<T | null>; failed: boolean; copy: () => void } {
  const ref = useRef<T>(null);
  const [failed, setFailed] = useState(false);
  const copy = () => {
    const missing = !navigator.clipboard?.writeText;
    const done = copyText(text, ref.current);
    if (missing) setFailed(true);
    else void done.then((ok) => setFailed(!ok));
  };
  return { ref, failed, copy };
}
