import { collapse, regrain, type Bucket, type Grain } from './rollup';
import { quantile, countOf } from './sketch';
import { maxSilence, statusAt, type Interval } from './timeline';
import { DAY, HOUR, type Health, type TimelineStatus } from './types';

/** A monitor with everything the engine needs to reason about it. */
export interface Service {
  id: string;
  /** HEARTBEAT services are jobs that report in; the default is a URL we probe */
  kind?: 'HTTP' | 'HEARTBEAT';
  name: string;
  url: string;
  host: string;
  intervalMs: number;
  /** availability target, e.g. 99.9 */
  sloTarget: number;
  latencyObjectiveMs: number | null;
  dependsOn: string[];
  tlsExpiresAt: number | null;
  lastCheckAt: number | null;
  paused: boolean;
  intervals: Interval[];
  buckets: Bucket[];
}

export interface FleetIncident {
  id: string;
  serviceId: string;
  startedAt: number;
  resolvedAt: number | null;
  summary: string;
}

export interface FleetDeploy {
  id: string;
  serviceId: string;
  at: number;
  version: string;
  url?: string | null;
}

export interface Fleet {
  now: number;
  from: number;
  grain: Grain;
  services: Service[];
  incidents: FleetIncident[];
  deploys?: FleetDeploy[];
}

/** The rule that turns regional votes into one verdict. */
export function quorumStatus(statuses: Health[], ratio = 0.6): Health {
  const quorum = Math.max(1, Math.ceil(statuses.length * ratio));
  const down = statuses.filter((s) => s === 'DOWN').length;
  const degraded = statuses.filter((s) => s === 'DEGRADED').length;
  if (down >= quorum) return 'DOWN';
  if (down + degraded >= quorum) return 'DEGRADED';
  return 'UP';
}

export function watchedUntil(service: Service, now: number): number {
  if (service.lastCheckAt === null) return now;
  return Math.min(now, service.lastCheckAt + maxSilence(service.intervalMs));
}

export function serviceStatus(service: Service, at: number): TimelineStatus {
  return statusAt(service.intervals, at, watchedUntil(service, Infinity));
}

/** Dependencies first, so failures read top to bottom. */
export function orderByDependency(services: Service[]): { service: Service; depth: number }[] {
  const byId = new Map(services.map((s) => [s.id, s]));
  const depths = new Map<string, number>();
  const visit = (id: string, trail: Set<string>): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (trail.has(id)) return 0;
    trail.add(id);
    const parents = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const depth = parents.length ? 1 + Math.max(...parents.map((d) => visit(d, trail))) : 0;
    trail.delete(id);
    depths.set(id, depth);
    return depth;
  };
  return services
    .map((service) => ({ service, depth: visit(service.id, new Set()) }))
    .sort((a, b) => a.depth - b.depth || a.service.name.localeCompare(b.service.name));
}

/** Everything `id` depends on, directly or not. */
export function upstreamOf(services: Service[], id: string): Service[] {
  const byId = new Map(services.map((s) => [s.id, s]));
  const seen = new Set<string>([id]);
  const queue = [...(byId.get(id)?.dependsOn ?? [])];
  const out: Service[] = [];
  while (queue.length) {
    const next = queue.shift()!;
    if (seen.has(next)) continue;
    seen.add(next);
    const service = byId.get(next);
    if (!service) continue;
    out.push(service);
    queue.push(...service.dependsOn);
  }
  return out;
}

/** Everything that depends on `id`, directly or not. */
export function downstreamOf(services: Service[], id: string): Service[] {
  const seen = new Set<string>([id]);
  const out: Service[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const service of services) {
      if (seen.has(service.id) || !service.dependsOn.some((d) => seen.has(d))) continue;
      seen.add(service.id);
      out.push(service);
      grew = true;
    }
  }
  return out;
}

export interface LatencyShift {
  ratio: number;
  recentP50: number;
  usualP50: number;
  /** anything above this is outside the normal range */
  ceiling: number;
  samples: number;
  significant: boolean;
}

const hourly = new WeakMap<Bucket[], { length: number; buckets: Bucket[] }>();

/** Week-long baselines do not need 15-minute detail, so read them by the hour. */
function hourlyBuckets(service: Service): Bucket[] {
  const cached = hourly.get(service.buckets);
  if (cached && cached.length === service.buckets.length) return cached.buckets;
  const buckets = regrain(service.buckets, 'H1');
  hourly.set(service.buckets, { length: service.buckets.length, buckets });
  return buckets;
}

/** The week before a moment, excluding the hour that moment falls in. */
export function usualCell(service: Service, before: number, region?: string) {
  const edge = Math.floor(before / HOUR) * HOUR;
  return collapse(hourlyBuckets(service), edge - 7 * DAY, edge, region);
}

/**
 * Is it slower than usual? Compares the last hour with the week before it, per
 * region, so "Africa is always 600 ms" is never mistaken for a problem.
 *
 * The bar is Tukey's fence (Q3 + 1.5 IQR), not a high percentile, because a slow
 * spell becomes part of its own baseline. A p95 bar goes blind once 5% of the
 * week is slow, which is eight hours. Quartiles hold until a quarter of it is.
 */
export function latencyShift(
  service: Service,
  at: number,
  region?: string,
  recentMs = Math.max(HOUR, 4 * service.intervalMs)
): LatencyShift | null {
  const recent = collapse(service.buckets, at - recentMs, at + 1, region);
  const samples = countOf(recent.b);
  if (samples < 3) return null;
  const usual = usualCell(service, at - recentMs, region);
  if (countOf(usual.b) < 12) return null;

  const recentP50 = quantile(recent.b, 0.5)!;
  const usualP50 = quantile(usual.b, 0.5)!;
  const q1 = quantile(usual.b, 0.25)!;
  const q3 = quantile(usual.b, 0.75)!;
  const ceiling = q3 + 1.5 * (q3 - q1);
  const ratio = recentP50 / usualP50;
  return {
    ratio,
    recentP50,
    usualP50,
    ceiling,
    samples,
    significant: ratio >= 1.5 && recentP50 > ceiling && recentP50 - usualP50 > 40,
  };
}
