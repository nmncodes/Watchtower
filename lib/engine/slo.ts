import { collapse, type Bucket } from './rollup';
import { countAbove, countOf } from './sketch';
import { summarize, type Interval } from './timeline';
import { DAY, HOUR, MINUTE } from './types';

/**
 * Error budgets and burn-rate alerting, after the Google SRE Workbook.
 *
 * A 99.9% target over 30 days allows 43.2 minutes of downtime. That allowance
 * is the budget. Burn rate is how many times faster than "just barely fine" it
 * is being spent: 1x lasts exactly the window, 14.4x is gone in about two days.
 */

export const SLO_WINDOW_MS = 30 * DAY;

/** Latency objectives ask for this share of requests to be fast enough. */
export const LATENCY_TARGET = 0.95;

export interface BurnPolicy {
  id: 'fast' | 'medium' | 'slow';
  longMs: number;
  shortMs: number;
  rate: number;
  severity: 'page' | 'ticket';
}

export const BURN_POLICIES: BurnPolicy[] = [
  { id: 'fast', longMs: HOUR, shortMs: 5 * MINUTE, rate: 14.4, severity: 'page' },
  { id: 'medium', longMs: 6 * HOUR, shortMs: 30 * MINUTE, rate: 6, severity: 'page' },
  { id: 'slow', longMs: 3 * DAY, shortMs: 6 * HOUR, rate: 1, severity: 'ticket' },
];

export interface BudgetStatus {
  /** e.g. 99.9 */
  target: number;
  allowedMs: number;
  spentMs: number;
  /** 1 = untouched, 0 = used up, negative = overspent */
  remaining: number;
  /** burn over the last 6 hours */
  burnRate: number;
  /** when the budget hits zero at the current burn, if it is burning */
  exhaustsAt: number | null;
}

export function budgetStatus(
  intervals: Interval[],
  target: number,
  now: number,
  watchedUntil = now
): BudgetStatus {
  const errorShare = Math.max(1e-6, 1 - target / 100);
  const allowedMs = SLO_WINDOW_MS * errorShare;
  const spentMs = summarize(intervals, now - SLO_WINDOW_MS, now, watchedUntil).downMs;
  const remaining = 1 - spentMs / allowedMs;
  const burnRate = availabilityBurn(intervals, target, now, 6 * HOUR, watchedUntil);
  const exhaustsAt =
    remaining > 0 && burnRate > 1
      ? now + (remaining * allowedMs) / (burnRate * errorShare)
      : null;
  return { target, allowedMs, spentMs, remaining, burnRate, exhaustsAt };
}

export function availabilityBurn(
  intervals: Interval[],
  target: number,
  now: number,
  windowMs: number,
  watchedUntil = now
): number {
  const { downMs, upMs, degradedMs } = summarize(intervals, now - windowMs, now, watchedUntil);
  const watched = downMs + upMs + degradedMs;
  if (watched === 0) return 0;
  return downMs / watched / Math.max(1e-6, 1 - target / 100);
}

export function latencyBurn(
  buckets: Bucket[],
  objectiveMs: number,
  now: number,
  windowMs: number
): number {
  const cell = collapse(buckets, now - windowMs, now + 1);
  const total = countOf(cell.b);
  if (total === 0) return 0;
  return countAbove(cell.b, objectiveMs) / total / (1 - LATENCY_TARGET);
}

export interface BurnAlert {
  kind: 'availability' | 'latency';
  policy: BurnPolicy;
  burnRate: number;
}

/**
 * Fires only when both the long and the short window are burning: the long one
 * proves it matters, the short one proves it is still happening. The short
 * window is stretched to two check intervals, because a 5-minute window over
 * 15-minute checks would usually be empty.
 */
export function evaluateBurn(input: {
  intervals: Interval[];
  buckets: Bucket[];
  target: number;
  latencyObjectiveMs: number | null;
  intervalMs: number;
  now: number;
  watchedUntil?: number;
}): BurnAlert[] {
  const { intervals, buckets, target, latencyObjectiveMs, intervalMs, now } = input;
  const watchedUntil = input.watchedUntil ?? now;
  const alerts: BurnAlert[] = [];

  const firing = (burn: (windowMs: number) => number) => {
    for (const policy of BURN_POLICIES) {
      const shortMs = Math.max(policy.shortMs, 2 * intervalMs);
      const longMs = Math.max(policy.longMs, 2 * shortMs);
      const long = burn(longMs);
      if (long >= policy.rate && burn(shortMs) >= policy.rate) return { policy, burnRate: long };
    }
    return null;
  };

  const availability = firing((w) => availabilityBurn(intervals, target, now, w, watchedUntil));
  if (availability) alerts.push({ kind: 'availability', ...availability });

  if (latencyObjectiveMs) {
    const latency = firing((w) => latencyBurn(buckets, latencyObjectiveMs, now, w));
    if (latency) alerts.push({ kind: 'latency', ...latency });
  }
  return alerts;
}
