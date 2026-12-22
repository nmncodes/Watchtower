import { HOUR } from './types';

/**
 * How many regions should this check use?
 *
 * Probe networks bill per region, so five regions every time spends five
 * credits to learn, almost always, that nothing changed. The planner spreads
 * what is left of the hour over the checks still to come:
 *
 *   plenty left  -> every region, every time
 *   getting low  -> a few scouts, rotating, so each region is still visited
 *   nearly gone  -> scout from this server for free
 *
 * A share is always held back so that when a scout sees anything wrong, the
 * remaining regions can be asked at once and the verdict is still a full
 * quorum. Being short of credits slows down good news, never bad news.
 */

export interface ProbeBudget {
  /** credits left in the current window; null when unknown */
  remaining: number | null;
  /** when the window resets, epoch ms */
  resetAt: number | null;
}

/** Kept back for full sweeps when a scout finds a problem. */
export const SWEEP_RESERVE = 0.2;

export function scoutsPerCheck(input: {
  budget: ProbeBudget;
  regions: number;
  /** checks expected per hour across every active URL */
  checksPerHour: number;
  now: number;
}): number {
  const { budget, regions, checksPerHour, now } = input;
  if (budget.remaining === null) return regions;
  const windowLeft = Math.min(HOUR, Math.max(0, (budget.resetAt ?? now + HOUR) - now));
  const checksLeft = Math.max(1, (checksPerHour * windowLeft) / HOUR);
  const spendable = budget.remaining * (1 - SWEEP_RESERVE);
  return Math.max(0, Math.min(regions, Math.floor(spendable / checksLeft)));
}

/** Rotates so that over a few checks every region gets its turn. */
export function pickScouts(regions: string[], count: number, turn: number): string[] {
  if (count >= regions.length) return regions;
  const start = (((turn * Math.max(1, count)) % regions.length) + regions.length) % regions.length;
  return Array.from({ length: count }, (_, i) => regions[(start + i) % regions.length]);
}

/** Exponential backoff with full jitter, so retries do not arrive together. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const steps = [30_000, 2 * 60_000, 10 * 60_000, HOUR, 4 * HOUR];
  const base = steps[Math.min(steps.length - 1, Math.max(0, attempt - 1))];
  return Math.round(base * (0.75 + 0.5 * random()));
}
