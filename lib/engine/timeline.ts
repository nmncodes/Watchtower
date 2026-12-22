import { MINUTE, type CheckSample, type TimelineStatus } from './types';

/**
 * Uptime as a timeline of states, not a ratio of rows.
 *
 * A row is written only when the status changes, yet uptime stays exact,
 * because it is measured in time: "DOWN from 14:05 to 14:50". Periods where no
 * check ran (cron stopped, deploy broke the worker) become UNKNOWN, so the
 * product never claims uptime for time it was not watching.
 */

export interface Interval {
  status: TimelineStatus;
  from: number;
  /** null while it is the current state */
  to: number | null;
}

/** What has to be remembered about a monitor between two checks. */
export interface MonitorState {
  /** current interval, if any check has ever run */
  current: { status: TimelineStatus; from: number } | null;
  lastCheckAt: number | null;
  consecutiveDown: number;
  /** first failed check of the current streak */
  downSince: number | null;
  incidentOpen: boolean;
}

export const INITIAL_STATE: MonitorState = {
  current: null,
  lastCheckAt: null,
  consecutiveDown: 0,
  downSince: null,
  incidentOpen: false,
};

export type Effect =
  | { type: 'interval.close'; at: number }
  | { type: 'interval.open'; status: TimelineStatus; at: number }
  | { type: 'interval.gap'; from: number; to: number }
  | { type: 'incident.open'; startedAt: number }
  | { type: 'incident.resolve'; at: number };

export interface MonitorPolicy {
  intervalMs: number;
  /** failed checks in a row before it is an incident */
  confirmAfter: number;
}

/** Longest silence between checks that still counts as continuous watching. */
export function maxSilence(intervalMs: number): number {
  return Math.max(3 * intervalMs, intervalMs + 10 * MINUTE);
}

/**
 * The state machine. Returns null when the check is a duplicate or arrived out
 * of order, which is what makes queue redelivery harmless.
 */
export function applyCheck(
  state: MonitorState,
  check: Pick<CheckSample, 'at' | 'status'>,
  policy: MonitorPolicy
): { state: MonitorState; effects: Effect[]; statusChanged: boolean } | null {
  if (state.lastCheckAt !== null && check.at <= state.lastCheckAt) return null;

  const effects: Effect[] = [];
  let current = state.current;
  let streak = { count: state.consecutiveDown, since: state.downSince };

  if (current && state.lastCheckAt !== null) {
    if (check.at - state.lastCheckAt > maxSilence(policy.intervalMs)) {
      const blindFrom = state.lastCheckAt + policy.intervalMs;
      effects.push({ type: 'interval.close', at: blindFrom });
      effects.push({ type: 'interval.gap', from: blindFrom, to: check.at });
      current = null;
      // Failures on either side of a blind spot are not consecutive.
      streak = { count: 0, since: null };
    }
  }

  const statusChanged = state.current?.status !== check.status;
  if (!current || current.status !== check.status) {
    if (current) effects.push({ type: 'interval.close', at: check.at });
    effects.push({ type: 'interval.open', status: check.status, at: check.at });
    current = { status: check.status, from: check.at };
  }

  const down = check.status === 'DOWN';
  const consecutiveDown = down ? streak.count + 1 : 0;
  const downSince = down ? (streak.since ?? check.at) : null;
  let incidentOpen = state.incidentOpen;

  if (down && !incidentOpen && consecutiveDown >= policy.confirmAfter) {
    // Dated from the first failure, not from the check that confirmed it.
    effects.push({ type: 'incident.open', startedAt: downSince ?? check.at });
    incidentOpen = true;
  } else if (check.status === 'UP' && incidentOpen) {
    effects.push({ type: 'incident.resolve', at: check.at });
    incidentOpen = false;
  }

  return {
    state: { current, lastCheckAt: check.at, consecutiveDown, downSince, incidentOpen },
    effects,
    statusChanged,
  };
}

export interface UptimeSummary {
  upMs: number;
  degradedMs: number;
  downMs: number;
  unknownMs: number;
  /** share of watched time that was not DOWN; null if never watched */
  ratio: number | null;
}

/**
 * Time spent in each state inside [from, to). `watchedUntil` caps the open
 * interval so a monitor that stopped being checked stops earning uptime.
 */
export function summarize(
  intervals: Interval[],
  from: number,
  to: number,
  watchedUntil = to
): UptimeSummary {
  const sum: Record<TimelineStatus, number> = { UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  for (const interval of intervals) {
    const end = interval.to ?? watchedUntil;
    const overlap = Math.min(end, to) - Math.max(interval.from, from);
    if (overlap > 0) sum[interval.status] += overlap;
  }
  const watched = sum.UP + sum.DEGRADED + sum.DOWN;
  return {
    upMs: sum.UP,
    degradedMs: sum.DEGRADED,
    downMs: sum.DOWN,
    unknownMs: sum.UNKNOWN,
    ratio: watched > 0 ? (watched - sum.DOWN) / watched : null,
  };
}

export function statusAt(
  intervals: Interval[],
  at: number,
  watchedUntil = Infinity
): TimelineStatus {
  for (let i = intervals.length - 1; i >= 0; i -= 1) {
    const { from, to, status } = intervals[i];
    if (from <= at && at < (to ?? watchedUntil + 1)) return status;
  }
  return 'UNKNOWN';
}

/** Apply effects to an in-memory list. The database layer mirrors this in SQL. */
export function applyEffects(intervals: Interval[], effects: Effect[]): void {
  for (const effect of effects) {
    if (effect.type === 'interval.close') {
      const last = intervals[intervals.length - 1];
      if (last && last.to === null) last.to = effect.at;
    } else if (effect.type === 'interval.gap') {
      intervals.push({ status: 'UNKNOWN', from: effect.from, to: effect.to });
    } else if (effect.type === 'interval.open') {
      intervals.push({ status: effect.status, from: effect.at, to: null });
    }
  }
}
