import { cloneElement, isValidElement, type ReactElement, type ReactNode, useEffect, useId, useRef } from 'react';

/** Elements a keyboard reaches on their own; any other trigger is made focusable so the tip shows on keyboard focus too. */
const INTERACTIVE = new Set(['button', 'input', 'select', 'textarea', 'summary']);
/** A floating bubble's gap to the trigger and its least distance to the viewport's edges, in px (components.css's 6 px gap). */
const GAP = 6;
const EDGE = 8;

function interactive(el: ReactElement<{ href?: string }>): boolean {
  if (typeof el.type !== 'string') return false;
  return INTERACTIVE.has(el.type) || (el.type === 'a' && el.props.href !== undefined);
}

/**
 * Lifts a shown bubble out of any clipping ancestor: reads where the stylesheet put it (below the trigger, or leftwards under a `.tl`), then fixes it to the
 * viewport at that spot, moved inside the viewport's edges and above the trigger when there is no room below. Rects are viewport px; a fixed box's offsets
 * are scaled by the shell's CSS zoom, so they are divided by it.
 */
function lift(tip: HTMLElement, bubble: HTMLElement) {
  bubble.style.position = bubble.style.left = bubble.style.top = bubble.style.right = '';
  const t = tip.getBoundingClientRect();
  const b = bubble.getBoundingClientRect();
  // Not innerWidth: on a phone it grows to take in the bubble while that still overflows the page. jsdom lays nothing out and reports 0.
  const width = document.documentElement.clientWidth || window.innerWidth;
  const left = Math.max(EDGE, Math.min(b.left, width - EDGE - b.width));
  const top = b.bottom > window.innerHeight - EDGE && t.top - GAP - b.height >= EDGE ? t.top - GAP - b.height : b.top;
  const zoom = (bubble as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
  Object.assign(bubble.style, { position: 'fixed', right: 'auto', left: `${left / zoom}px`, top: `${top / zoom}px` });
}

type Props = {
  /** Unset while there is nothing to say yet: no bubble, and the trigger stays the same element when the text comes. */
  text?: string;
  children: ReactElement | ReactNode;
  focusable?: boolean;
  /** For a trigger inside a sideways scroller: the shown bubble is fixed to the viewport, so the scroller cannot clip it. */
  float?: boolean;
};

/**
 * A hover / focus tooltip (the mocks' `[data-tip]`): the text sits in the DOM as `role="tooltip"`, the trigger names it with `aria-describedby`, and
 * components.css shows it below the trigger on `:hover` and `:focus-within`. A DOM element child is the trigger itself; anything else (text, a component)
 * is wrapped in a span trigger. `focusable` defaults to true for a non-interactive trigger and adds `tabIndex=0`. `float` lifts the shown bubble out of a
 * clipping scroller and keeps it on screen (Trends' bars, points and score tiles).
 */
export function Tip({ text, children, focusable, float }: Props) {
  const id = useId();
  const tipRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  // While a floating bubble shows, a scroll anywhere moves its trigger: place it again.
  const onScroll = useRef<(() => void) | null>(null);
  const unwatch = () => {
    if (onScroll.current) window.removeEventListener('scroll', onScroll.current, true);
    onScroll.current = null;
  };
  useEffect(() => unwatch, []);
  const show = () => {
    const tip = tipRef.current;
    const bubble = bubbleRef.current;
    if (!tip || !bubble) return;
    lift(tip, bubble);
    if (!onScroll.current) {
      onScroll.current = () => lift(tip, bubble);
      window.addEventListener('scroll', onScroll.current, { capture: true, passive: true });
    }
  };
  const el = isValidElement<{ href?: string; tabIndex?: number; 'aria-describedby'?: string }>(children) && typeof children.type === 'string' ? children : null;
  // A trigger that sets its own tabIndex keeps it.
  const focus = text !== undefined && (focusable ?? !(el && interactive(el))) && el?.props.tabIndex === undefined;
  const describedBy = [el?.props['aria-describedby'], text && id].filter(Boolean).join(' ') || undefined;
  const props = { 'aria-describedby': describedBy, ...(focus ? { tabIndex: 0 } : {}) };
  const events = float ? { onMouseEnter: show, onFocus: show, onMouseLeave: unwatch, onBlur: unwatch } : {};
  return (
    <span className={float ? 'tip float' : 'tip'} ref={tipRef} {...events}>
      {el ? cloneElement(el, props) : <span {...props}>{children}</span>}
      {text !== undefined && (
        <span role="tooltip" id={id} className="tip-b" ref={bubbleRef}>
          {text}
        </span>
      )}
    </span>
  );
}
