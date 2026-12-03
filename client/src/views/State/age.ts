import { daysBetween } from '../../../../shared/derive';

/** Days since `runDay`, never below 0. */
export const ageOf = (runDay: string, today: string): number => Math.max(0, daysBetween(runDay, today));

/** `today`, `1 day`, `21 days`: how long ago a dimension was measured. */
export function ageText(days: number): string {
  if (days <= 0) return 'today';
  return days === 1 ? '1 day' : `${days} days`;
}
