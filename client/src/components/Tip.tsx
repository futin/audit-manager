import { cloneElement, isValidElement, type ReactElement, type ReactNode, useId } from 'react';

/** Elements a keyboard reaches on their own; any other trigger is made focusable so the tip shows on keyboard focus too. */
const INTERACTIVE = new Set(['button', 'input', 'select', 'textarea', 'summary']);

function interactive(el: ReactElement<{ href?: string }>): boolean {
  if (typeof el.type !== 'string') return false;
  return INTERACTIVE.has(el.type) || (el.type === 'a' && el.props.href !== undefined);
}

/**
 * A hover / focus tooltip (the mocks' `[data-tip]`): the text sits in the DOM as `role="tooltip"`, the trigger names it with `aria-describedby`, and
 * components.css shows it below the trigger on `:hover` and `:focus-within`. A DOM element child is the trigger itself; anything else (text, a component)
 * is wrapped in a span trigger. `focusable` defaults to true for a non-interactive trigger and adds `tabIndex=0`. See docs/subsystems/board.md.
 */
export function Tip({ text, children, focusable }: { text: string; children: ReactElement | ReactNode; focusable?: boolean }) {
  const id = useId();
  const el = isValidElement<{ href?: string; tabIndex?: number; 'aria-describedby'?: string }>(children) && typeof children.type === 'string' ? children : null;
  // A trigger that sets its own tabIndex keeps it.
  const focus = (focusable ?? !(el && interactive(el))) && el?.props.tabIndex === undefined;
  const describedBy = [el?.props['aria-describedby'], id].filter(Boolean).join(' ');
  const props = { 'aria-describedby': describedBy, ...(focus ? { tabIndex: 0 } : {}) };
  return (
    <span className="tip">
      {el ? cloneElement(el, props) : <span {...props}>{children}</span>}
      <span role="tooltip" id={id} className="tip-b">
        {text}
      </span>
    </span>
  );
}
