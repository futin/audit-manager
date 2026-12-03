import { cloneElement, isValidElement } from 'react';

import { inlineMd } from '../lib/inlineMd';

/** Text whose backtick spans render as code chips and `**bold**` as strong: React nodes from `inlineMd`, never HTML. */
export function CodeText({ text, className }: { text: string; className?: string }) {
  return (
    <span className={className}>
      {inlineMd(text).map((node) => (isValidElement<{ className?: string }>(node) && node.type === 'code' ? cloneElement(node, { className: 'k' }) : node))}
    </span>
  );
}
