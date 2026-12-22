import { addCheck, bucketStart, type Bucket, type Grain } from './rollup';
import { quorumStatus, type Fleet, type FleetDeploy, type FleetIncident, type Service } from './fleet';
import { applyCheck, applyEffects, INITIAL_STATE, type MonitorState } from './timeline';
import { DAY, HOUR, MINUTE, type CheckSample, type ErrorKind, type Health, type ProbeSample } from './types';

/**
 * A deterministic fleet simulator. Same seed, same history, to the millisecond.
 *
 * It produces raw checks and pushes them through the real engine (applyCheck,
 * addCheck), so the demo and the benchmarks exercise production code paths. The
 * faults it injects are labelled, which makes the diagnosis engine scorable.
 */

export type FaultKind =
  | 'dns'
  | 'tls'
  | 'connect'
  | 'overload'
  | 'app_error'
  | 'client_error'
  | 'regional'
  | 'slow_server';

export interface Fault {
  service: string;
  kind: FaultKind;
  from: number;
  to: number;
  /** time spent getting worse before it breaks */
  rampMs?: number;
  /** regional faults: who is cut off. All services if service is '*' */
  regions?: string[];
  /** latency multiplier for ramps and slow faults */
  factor?: number;
}

export interface SimService {
  id: string;
  name: string;
  host: string;
  baseMs: number;
  dependsOn: { id: string; hard: boolean }[];
  latencyObjectiveMs?: number;
}

export const REGION_RTT: Record<string, number> = {
  USA: 22,
  Europe: 48,
  India: 105,
  Australia: 118,
  Africa: 135,
};

export const DEMO_SERVICES: SimService[] = [
  { id: 'orders-db', name: 'Orders database', host: 'orders-db.lantern.example', baseMs: 28, dependsOn: [] },
  { id: 'session-cache', name: 'Session cache', host: 'cache.lantern.example', baseMs: 12, dependsOn: [] },
  { id: 'payments', name: 'Payments provider', host: 'api.payvault.example', baseMs: 160, dependsOn: [] },
  { id: 'search', name: 'Search', host: 'search.lantern.example', baseMs: 95, dependsOn: [], latencyObjectiveMs: 1200 },
  { id: 'docs', name: 'Docs site', host: 'docs.lantern.example', baseMs: 18, dependsOn: [] },
  { id: 'auth', name: 'Sign-in', host: 'auth.lantern.example', baseMs: 55, dependsOn: [{ id: 'session-cache', hard: true }] },
  { id: 'orders', name: 'Orders API', host: 'orders.lantern.example', baseMs: 80, dependsOn: [{ id: 'orders-db', hard: true }, { id: 'payments', hard: false }] },
  { id: 'storefront', name: 'Storefront', host: 'lantern.example', baseMs: 110, dependsOn: [{ id: 'orders', hard: true }, { id: 'auth', hard: false }, { id: 'search', hard: false }] },
];

/** The week shown on /demo. `end` is "now". */
export function demoFaults(end: number): Fault[] {
  const ago = (ms: number) => end - ms;
  return [
    { service: 'docs', kind: 'tls', from: ago(6 * DAY + 4 * HOUR), to: ago(6 * DAY + 40 * MINUTE) },
    { service: 'payments', kind: 'app_error', from: ago(5 * DAY + 2 * HOUR), to: ago(5 * DAY + 75 * MINUTE) },
    { service: '*', kind: 'regional', regions: ['Australia'], from: ago(3 * DAY + 14 * HOUR), to: ago(3 * DAY + 9 * HOUR), factor: 3.4 },
    { service: 'search', kind: 'slow_server', from: ago(2 * DAY + 16 * HOUR), to: ago(2 * DAY + 2 * HOUR), rampMs: 12 * HOUR, factor: 7 },
    { service: 'auth', kind: 'app_error', from: ago(2 * DAY + 31 * MINUTE + 25 * HOUR), to: ago(2 * DAY + 25 * HOUR) },
    { service: 'session-cache', kind: 'dns', from: ago(DAY + 7 * HOUR), to: ago(DAY + 6 * HOUR + 25 * MINUTE) },
    { service: 'orders-db', kind: 'overload', from: ago(9 * HOUR), to: ago(8 * HOUR + 5 * MINUTE), rampMs: 100 * MINUTE, factor: 16 },
  ];
}

/** Ordinary releases, and one that was not. */
export function demoDeploys(end: number): FleetDeploy[] {
  const ago = (ms: number) => end - ms;
  const release = (serviceId: string, version: string, at: number) => ({ id: `${serviceId}-${version}`, serviceId, version, at });
  return [
    release('storefront', 'v5.1.0', ago(6 * DAY + 9 * HOUR)),
    release('auth', 'v3.7.4', ago(5 * DAY + 11 * HOUR)),
    release('orders', 'v2.14.0', ago(4 * DAY + 6 * HOUR)),
    release('auth', 'v3.8.0', ago(2 * DAY + 38 * MINUTE + 25 * HOUR)),
    release('auth', 'v3.7.5', ago(2 * DAY + 2 * MINUTE + 25 * HOUR)),
    release('search', 'v1.9.2', ago(2 * DAY + 2 * HOUR)),
    release('storefront', 'v5.2.0', ago(16 * HOUR)),
  ];
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(random: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

export interface SimulateOptions {
  seed?: number;
  from: number;
  to: number;
  stepMs: number;
  services?: SimService[];
  faults: Fault[];
  /** chance that any single probe fails for no reason */
  noise?: number;
  /** chance that an error is reported as the wrong kind */
  confusion?: number;
}

/** Every check of every service, in time order. */
export function* simulateChecks(options: SimulateOptions): Generator<{ service: SimService; check: CheckSample }> {
  const { from, to, stepMs, faults } = options;
  const services = options.services ?? DEMO_SERVICES;
  const noise = options.noise ?? 0.004;
  const confusion = options.confusion ?? 0;
  const random = rng(options.seed ?? 7);
  const regions = Object.keys(REGION_RTT);
  const downAt = new Map<string, number[]>();
  const certificates = new Map(
    services.map((s) => {
      const fault = faults.find((f) => f.kind === 'tls' && f.service === s.id);
      return [s.id, fault ? fault.from : to + 60 * DAY];
    })
  );

  for (let step = Math.ceil(from / stepMs) * stepMs; step <= to; step += stepMs) {
    for (let index = 0; index < services.length; index += 1) {
      const service = services[index];
      const at = step + index * 350;
      const active = faults.filter((f) => (f.service === service.id || f.service === '*') && at >= f.from - (f.rampMs ?? 0) && at < f.to);

      // A dependent notices one check later at the earliest.
      const lostHard = service.dependsOn.some((d) => d.hard && downAt.get(d.id)?.includes(step - stepMs) && (downAt.get(d.id)?.includes(step) || random() < 0.3));
      const lostSoft = service.dependsOn.some((d) => !d.hard && downAt.get(d.id)?.includes(step));

      const hour = (at % DAY) / HOUR;
      const daily = 1 + 0.18 * Math.sin(((hour - 9) / 24) * 2 * Math.PI);

      const probes = regions.map((region): ProbeSample => {
        const rtt = REGION_RTT[region] * Math.exp(0.07 * gaussian(random));
        let server = service.baseMs * daily * Math.exp(0.22 * gaussian(random));
        let network = 1;
        let error: ErrorKind | null = null;
        let code: number | null = 200;

        for (const fault of active) {
          const factor = fault.factor ?? 4;
          const progress = fault.rampMs ? Math.min(1, (at - (fault.from - fault.rampMs)) / fault.rampMs) : 1;
          const broken = at >= fault.from;
          if (fault.regions && !fault.regions.includes(region)) continue;
          switch (fault.kind) {
            case 'slow_server':
              server *= 1 + (factor - 1) * progress ** 1.6;
              break;
            case 'overload':
              server *= 1 + (factor - 1) * progress ** 1.5;
              if (broken && random() < 0.92) {
                if (random() < 0.6) [error, code] = ['TIMEOUT', null];
                else [error, code] = ['HTTP', random() < 0.75 ? 503 : 504];
              }
              break;
            case 'regional':
              network *= factor;
              if (fault.service !== '*' && random() < 0.95) [error, code] = [random() < 0.7 ? 'TIMEOUT' : 'CONNECT', null];
              break;
            case 'dns':
              if (random() < 0.94) [error, code] = ['DNS', null];
              break;
            case 'tls':
              [error, code] = ['TLS', null];
              break;
            case 'connect':
              if (random() < 0.97) [error, code] = ['CONNECT', null];
              break;
            case 'app_error':
              if (random() < 0.9) [error, code] = ['HTTP', 500];
              break;
            case 'client_error':
              if (random() < 0.97) code = 404;
              break;
          }
        }
        if (!error && lostHard && random() < 0.95) [error, code] = ['HTTP', random() < 0.7 ? 502 : 500];
        if (!error && lostSoft) server *= 1.9;
        if (!error && random() < noise) [error, code] = [random() < 0.7 ? 'TIMEOUT' : 'CONNECT', null];
        if (error && error !== 'HTTP' && random() < confusion) error = random() < 0.5 ? 'UNKNOWN' : 'TIMEOUT';

        const phases = {
          dns: Math.round(6 + 10 * random()),
          tcp: Math.round(rtt * network),
          tls: Math.round(1.6 * rtt * network),
          ttfb: Math.round(rtt * network + server),
          download: Math.round(3 + 9 * random()),
        };
        const total = phases.dns + phases.tcp + phases.tls + phases.ttfb + phases.download;
        const ms = Math.round(error === 'TIMEOUT' ? 10_000 : error && error !== 'HTTP' ? 5 + 40 * random() : total);
        let status: Health = 'UP';
        if (error) status = 'DOWN';
        else if ((code ?? 200) >= 400 || ms > 5000) status = 'DEGRADED';
        return { region, status, ms, code, error, phases: error ? null : phases };
      });

      const status = quorumStatus(probes.map((p) => p.status));
      if (status === 'DOWN') {
        const list = downAt.get(service.id) ?? [];
        list.push(step);
        if (list.length > 4) list.shift();
        downAt.set(service.id, list);
      }
      yield { service, check: { at, status, probes, tlsExpiresAt: certificates.get(service.id) } };
    }
  }
}

/** Run the simulator through the real engine and return a queryable fleet. */
export function simulateFleet(options: SimulateOptions & { grain?: Grain; deploys?: FleetDeploy[] }): Fleet {
  const grain = options.grain ?? 'M15';
  const services = options.services ?? DEMO_SERVICES;
  const states = new Map<string, MonitorState>(services.map((s) => [s.id, INITIAL_STATE]));
  const incidents: FleetIncident[] = [];

  const fleet: Service[] = services.map((s) => ({
    id: s.id,
    name: s.name,
    url: `https://${s.host}/`,
    host: s.host,
    intervalMs: options.stepMs,
    sloTarget: 99.9,
    latencyObjectiveMs: s.latencyObjectiveMs ?? null,
    dependsOn: s.dependsOn.map((d) => d.id),
    tlsExpiresAt: null,
    lastCheckAt: null,
    paused: false,
    intervals: [],
    buckets: [],
  }));
  const byId = new Map(fleet.map((s) => [s.id, s]));

  for (const { service: sim, check } of simulateChecks({ ...options, services })) {
    const service = byId.get(sim.id)!;
    const result = applyCheck(states.get(sim.id)!, check, { intervalMs: options.stepMs, confirmAfter: 2 });
    if (!result) continue;
    states.set(sim.id, result.state);
    applyEffects(service.intervals, result.effects);
    for (const effect of result.effects) {
      if (effect.type === 'incident.open') {
        incidents.push({
          id: `${sim.id}-${effect.startedAt}`,
          serviceId: sim.id,
          startedAt: effect.startedAt,
          resolvedAt: null,
          summary: `${sim.name} is down`,
        });
      } else if (effect.type === 'incident.resolve') {
        const open = incidents.findLast((i) => i.serviceId === sim.id && i.resolvedAt === null);
        if (open) open.resolvedAt = effect.at;
      }
    }

    const t = bucketStart(check.at, grain);
    let bucket: Bucket | undefined = service.buckets[service.buckets.length - 1];
    if (!bucket || bucket.t !== t) service.buckets.push((bucket = { t, checks: 0, regions: {} }));
    bucket.checks += 1;
    addCheck(bucket.regions, check);
    service.lastCheckAt = check.at;
    service.tlsExpiresAt = check.tlsExpiresAt ?? null;
  }

  return { now: options.to, from: options.from, grain, services: fleet, incidents, deploys: options.deploys ?? [] };
}
