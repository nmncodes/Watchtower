/**
 * Shared vocabulary for the telemetry engine.
 *
 * Everything in lib/engine is pure: no database, no network, no clock. Time
 * always comes in as an argument. That is what lets the same code run inside
 * the cron route, the queue workers, the tests, and the browser (/demo).
 */

export type Health = 'UP' | 'DEGRADED' | 'DOWN';

/** UNKNOWN means nobody was watching. It never counts as uptime or downtime. */
export type TimelineStatus = Health | 'UNKNOWN';

export type ErrorKind =
  | 'TIMEOUT'
  | 'DNS'
  | 'TLS'
  | 'CONNECT'
  | 'HTTP'
  | 'UNKNOWN'
  /** answered, but without the text it should contain */
  | 'CONTENT'
  /** a scheduled job never reported in */
  | 'MISSED'
  /** a scheduled job reported that it failed */
  | 'JOB_FAILED';

/** Where the milliseconds of one request went. */
export interface Phases {
  dns: number;
  tcp: number;
  tls: number;
  ttfb: number;
  download: number;
}

export const PHASE_NAMES = ['dns', 'tcp', 'tls', 'ttfb', 'download'] as const;

/** One probe, from one region. */
export interface ProbeSample {
  region: string;
  status: Health;
  ms: number;
  code: number | null;
  error: ErrorKind | null;
  phases?: Phases | null;
}

/** One check: every region's probe plus the quorum verdict. */
export interface CheckSample {
  /** epoch milliseconds */
  at: number;
  status: Health;
  probes: ProbeSample[];
  tlsExpiresAt?: number | null;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
