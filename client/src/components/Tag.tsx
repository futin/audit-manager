import type { ReactNode } from 'react';

/** A rounded tag (dimension, status, `unparsed`): neutral, or `ink` (ink on paper, inverted). */
export function Tag({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'ink' }) {
  return <span className={tone === 'ink' ? 'tag k' : 'tag'}>{children}</span>;
}
