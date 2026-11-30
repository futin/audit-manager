import type { ReactNode } from 'react';

const TOKEN = /(`[^`]+`|\*\*[^*]+\*\*)/;

/** Inline markdown for the Run view's "Not covered" bullets: `code` and **bold** only. Builds React nodes, never HTML; everything else stays plain text. */
export function inlineMd(text: string): ReactNode[] {
  return text
    .split(TOKEN)
    .filter((part) => part !== '')
    .map((part, i) => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
      if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
      return part;
    });
}
