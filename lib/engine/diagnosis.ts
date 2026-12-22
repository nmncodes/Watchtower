import { formatDuration, formatMs, joinNames } from './format';
import {
  downstreamOf,
  latencyShift,
  serviceStatus,
  upstreamOf,
  usualCell,
  type Fleet,
  type LatencyShift,
  type Service,
} from './fleet';
import { bucketStart, collapse, GRAIN_MS, type Cell } from './rollup';
import { countOf, quantile } from './sketch';
import { HOUR, MINUTE, PHASE_NAMES, type ErrorKind } from './types';

/**
 * Root-cause diagnosis.
 *
 * Every hypothesis starts from a prior and collects evidence for and against
 * it, each piece carrying a weight in log-odds. The scores are then normalised
 * into shares. Nothing is a black box: the UI shows the exact evidence that
 * moved each hypothesis, and a wrong answer can be traced to the line that
 * caused it.
 *
 * The shares rank hypotheses. They are not calibrated probabilities.
 */

export type CauseKind =
  | 'UPSTREAM'
  | 'DNS'
  | 'TLS'
  | 'CONNECT'
  | 'OVERLOAD'
  | 'APP_ERROR'
  | 'CLIENT_ERROR'
  | 'REGIONAL'
  | 'SHARED_HOST'
  | 'MONITORING'
  | 'SLOW_SERVER'
  | 'SLOW_NETWORK'
  | 'DEPLOY'
  | 'CONTENT'
  | 'MISSED'
  | 'JOB_FAILED';

export interface Evidence {
  text: string;
  /** log-odds; positive supports, negative argues against */
  weight: number;
}

export interface Hypothesis {
  kind: CauseKind;
  title: string;
  share: number;
  evidence: Evidence[];
}

export interface Diagnosis {
  serviceId: string;
  /** partial: up overall, but some regions cannot reach it */
  mode: 'failing' | 'partial' | 'slow';
  /** when the trouble began */
  onset: number;
  /** the service to go and fix; the service itself unless a dependency broke */
  rootId: string;
  hypotheses: Hypothesis[];
  /** services that depend on the root and are failing with it */
  blastRadius: string[];
  nextSteps: string[];
  /** the affected regions, when it is not all of them */
  regions: string[];
}

interface Run {
  onset: number;
  flaps: number;
}

const BLIP_MS = 30 * MINUTE;

/** The stretch of trouble ending at `at`, bridging brief recoveries. */
export function troubleRun(service: Service, at: number): Run | null {
  const past = service.intervals.filter((i) => i.from <= at);
  if (!past.length) return null;
  let i = past.length - 1;
  if (past[i].status !== 'DOWN' && past[i].status !== 'DEGRADED') return null;

  let onset = past[i].from;
  let flaps = 0;
  while (i > 0) {
    const previous = past[i - 1];
    const bad = previous.status === 'DOWN' || previous.status === 'DEGRADED';
    const blip =
      previous.status === 'UP' && previous.to !== null && previous.to - previous.from <= BLIP_MS && i > 1;
    if (bad) onset = previous.from;
    else if (blip) flaps += 1;
    else break;
    i -= 1;
  }
  return { onset, flaps };
}

/** Did `other` get into trouble early enough to have caused trouble at `onset`? */
function troubledBy(other: Service, onset: number, at: number, slackMs: number): number | null {
  for (const interval of other.intervals) {
    if (interval.status !== 'DOWN' && interval.status !== 'DEGRADED') continue;
    if (interval.from > at) break;
    const overlapsOnset = (interval.to ?? Infinity) >= onset - 2 * slackMs;
    if (interval.from <= onset + slackMs && overlapsOnset) return interval.from;
  }
  return null;
}

function share(cell: Cell, kinds: ErrorKind[]): number {
  // Over every bad probe, so one stray refusal among fifty 404s stays small.
  const bad = cell.d + cell.g;
  if (!bad) return 0;
  return kinds.reduce((sum, kind) => sum + (cell.e?.[kind] ?? 0), 0) / bad;
}

function codeShare(cell: Cell, test: (code: number) => boolean): number {
  const bad = cell.d + cell.g;
  if (!bad || !cell.c) return 0;
  let hits = 0;
  for (const code in cell.c) if (test(Number(code))) hits += cell.c[code];
  return Math.min(1, hits / bad);
}

function topCode(cell: Cell, test: (code: number) => boolean): string | null {
  const codes = Object.entries(cell.c ?? {}).filter(([code]) => test(Number(code)));
  codes.sort((a, b) => b[1] - a[1]);
  return codes[0]?.[0] ?? null;
}

/** A deploy is a suspect if trouble began soon after it. */
const DEPLOY_SUSPECT_MS = HOUR;

export function suspectDeploy(fleet: Fleet, serviceId: string, onset: number, slackMs: number) {
  const own = (fleet.deploys ?? []).filter((d) => d.serviceId === serviceId).sort((a, b) => a.at - b.at);
  // The first failed check can be stamped just before a deploy that caused it.
  const index = own.findLastIndex((d) => d.at <= onset + slackMs && d.at >= onset - DEPLOY_SUSPECT_MS);
  return index === -1 ? null : { deploy: own[index], previous: own[index - 1] ?? null };
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function normalise(
  drafts: { kind: CauseKind; title: string; prior: number; evidence: (Evidence | null)[] }[]
): Hypothesis[] {
  const scored = drafts.map((draft) => {
    const evidence = draft.evidence.filter((e): e is Evidence => e !== null);
    return { ...draft, evidence, score: draft.prior + evidence.reduce((s, e) => s + e.weight, 0) };
  });
  const top = Math.max(...scored.map((s) => s.score));
  const total = scored.reduce((sum, s) => sum + Math.exp(s.score - top), 0);
  return scored
    .map(({ kind, title, evidence, score }) => ({
      kind,
      title,
      evidence: evidence.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
      share: Math.exp(score - top) / total,
    }))
    .sort((a, b) => b.share - a.share);
}

export function diagnose(fleet: Fleet, serviceId: string, at: number): Diagnosis | null {
  const service = fleet.services.find((s) => s.id === serviceId);
  if (!service) return null;
  const run = troubleRun(service, at);
  if (run && serviceStatus(service, at) !== 'UNKNOWN') return diagnoseFailure(fleet, service, run, at);
  if (serviceStatus(service, at) !== 'UP') return null;
  const partial = partialOutage(service, at);
  if (partial) return diagnoseFailure(fleet, service, partial, at, 'partial');
  return diagnoseSlowness(fleet, service, at);
}

/**
 * Two dead regions out of five do not make a quorum, so the status stays UP.
 * Those users are still locked out, and someone should know.
 */
function partialOutage(service: Service, at: number): Run | null {
  // The last three checks' worth of buckets.
  const recentFrom = at - 3 * service.intervalMs;
  const recent = service.buckets.filter((b) => b.t <= at && b.t >= recentFrom);
  const names = new Set(recent.flatMap((b) => Object.keys(b.regions)));
  const dead = [...names].filter((name) => {
    const cell = collapse(recent, recentFrom, at + 1, name);
    return cell.d >= 2 && cell.d / cell.n >= 0.5;
  });
  if (!dead.length || dead.length === names.size) return null;

  let onset = recentFrom;
  for (let i = service.buckets.length - 1; i >= 0; i -= 1) {
    const bucket = service.buckets[i];
    if (bucket.t > at) continue;
    const cell = bucket.regions[dead[0]];
    if (cell && cell.d === 0) break;
    onset = bucket.t;
  }
  return { onset, flaps: 0 };
}

function diagnoseFailure(
  fleet: Fleet,
  service: Service,
  run: Run,
  at: number,
  mode: 'failing' | 'partial' = 'failing'
): Diagnosis {
  if (service.kind === 'HEARTBEAT') return diagnoseJob(fleet, service, run, at);
  const { onset } = run;
  const slack = service.intervalMs;
  const windowFrom = bucketStart(onset, fleet.grain);
  const failing = collapse(service.buckets, windowFrom, at + 1);

  // Regions: who can still reach it?
  const names = [...new Set(service.buckets.flatMap((b) => Object.keys(b.regions)))];
  const regions = names
    .map((name) => ({ name, cell: collapse(service.buckets, windowFrom, at + 1, name) }))
    .filter((r) => r.cell.n > 0);
  const failingRegions = regions.filter((r) => (r.cell.d + r.cell.g) / r.cell.n >= 0.5);
  const isPartial = failingRegions.length > 0 && failingRegions.length <= Math.ceil(regions.length * 0.6)
    && failingRegions.length < regions.length;

  // Was it slowing down before it broke? Judged from the region that felt it
  // most. Far-away regions are mostly network time and would average it away.
  const beforeFrom = bucketStart(onset - 45 * MINUTE, fleet.grain);
  let ramp: number | null = null;
  let normalP50: number | null = null;
  let beforeP50: number | null = null;
  for (const { name } of regions) {
    const normal = collapse(service.buckets, onset - 48 * HOUR, onset - 3 * HOUR, name);
    const before = collapse(service.buckets, beforeFrom, windowFrom, name);
    if (countOf(before.b) < 3 || countOf(normal.b) < 12) continue;
    const usual = quantile(normal.b, 0.5)!;
    const late = quantile(before.b, 0.5)!;
    if (ramp === null || late / usual > ramp) [ramp, normalP50, beforeP50] = [late / usual, usual, late];
  }
  const ramped = ramp !== null && ramp >= 1.6;

  // Dependencies: walk to the deepest one that broke first.
  const upstream = upstreamOf(fleet.services, service.id);
  const broken = upstream
    .map((dep) => ({ dep, since: troubledBy(dep, onset, at, slack) }))
    .filter((d): d is { dep: Service; since: number } => d.since !== null);
  const root =
    broken.find(({ dep, since }) =>
      upstreamOf(fleet.services, dep.id).every(
        (u) => !broken.some((b) => b.dep.id === u.id && b.since <= since + slack)
      )
    ) ?? broken[0];

  const related = new Set([
    service.id,
    ...upstream.map((s) => s.id),
    ...downstreamOf(fleet.services, service.id).map((s) => s.id),
  ]);
  const watched = fleet.services.filter((s) => !s.paused);
  const strangers = watched.filter((s) => s.kind !== 'HEARTBEAT' && !related.has(s.id));
  const failingStrangers = strangers.filter((s) => troubledBy(s, onset, at, 2 * slack) !== null);
  const strangerShare = strangers.length ? failingStrangers.length / strangers.length : 0;
  const neighbours = strangers.filter((s) => s.kind !== 'HEARTBEAT' && s.host === service.host);
  const failingNeighbours = neighbours.filter((s) => troubledBy(s, onset, at, 2 * slack) !== null);

  const dns = share(failing, ['DNS']);
  const tls = share(failing, ['TLS']);
  const connect = share(failing, ['CONNECT']);
  const timeout = share(failing, ['TIMEOUT']);
  const busy = codeShare(failing, (c) => c === 503 || c === 504 || c === 429);
  const crash = codeShare(failing, (c) => c === 500 || c === 501 || (c > 504 && c < 600));
  const gateway = codeShare(failing, (c) => c === 502);
  const client = codeShare(failing, (c) => c >= 400 && c < 500 && c !== 429);

  const certExpired = service.tlsExpiresAt !== null && service.tlsExpiresAt <= at;
  const clientCode = topCode(failing, (c) => c >= 400 && c < 500 && c !== 429);
  const crashCode = topCode(failing, (c) => c === 500 || c === 501 || (c > 504 && c < 600));
  const abrupt = ramp !== null && ramp < 1.3;
  const content = share(failing, ['CONTENT']);
  const suspect = suspectDeploy(fleet, service.id, onset, slack);
  const sinceDeploy = suspect ? Math.max(0, onset - suspect.deploy.at) : 0;
  const codeFault = Math.min(1, crash + connect + client + content + gateway);

  const hypotheses = normalise([
    ...(upstream.length
      ? [{
          kind: 'UPSTREAM' as const,
          title: root ? `${root.dep.name} is failing, and ${service.name} depends on it` : 'Something it depends on is failing',
          prior: -0.5,
          evidence: root
            ? [
                {
                  text:
                    root.since < onset
                      ? `${root.dep.name} broke ${formatDuration(onset - root.since)} before ${service.name} did`
                      : `${root.dep.name} broke at the same time`,
                  weight: root.since <= onset ? 5 : 3.5,
                },
                gateway > 0.3
                  ? { text: `${percent(gateway)} of failures are 502, which means a backend behind it did not answer`, weight: 2 * gateway }
                  : null,
              ]
            : [{ text: `Everything it depends on is healthy (${joinNames(upstream.slice(0, 3).map((s) => s.name))})`, weight: -4 }],
        }]
      : []),
    ...(suspect
      ? [{
          kind: 'DEPLOY' as const,
          title: `Version ${suspect.deploy.version} broke it`,
          prior: -1,
          evidence: [
            {
              text: sinceDeploy < MINUTE
                ? `${suspect.deploy.version} was deployed at the moment it broke`
                : `${suspect.deploy.version} was deployed ${formatDuration(sinceDeploy)} before it broke`,
              weight: sinceDeploy <= 15 * MINUTE ? 4.5 : 3,
            },
            codeFault > 0.3 ? { text: 'It fails the way broken code does, not the way a network does', weight: 2.5 * codeFault } : null,
            dns + tls > 0.3 ? { text: 'A deploy rarely causes DNS or certificate failures', weight: -5 } : null,
            isPartial ? { text: 'A bad deploy would fail everywhere, not in some regions', weight: -4 } : null,
            root ? { text: `${root.dep.name}, which it depends on, is failing too`, weight: -3.5 } : null,
          ],
        }]
      : []),
    ...(content > 0
      ? [{
          kind: 'CONTENT' as const,
          title: 'The page loads, but the expected text is missing',
          prior: -0.5,
          evidence: [{ text: `${percent(content)} of failures answered normally without the text this monitor looks for`, weight: 6 * content }],
        }]
      : []),
    {
      kind: 'DNS',
      title: 'The domain name is not resolving',
      prior: -1,
      evidence: [
        dns > 0.2
          ? { text: `${percent(dns)} of failures never got past the DNS lookup`, weight: 6 * dns }
          : { text: 'The domain still resolves', weight: -3 },
      ],
    },
    {
      kind: 'TLS',
      title: certExpired ? 'The TLS certificate has expired' : 'The TLS handshake is failing',
      prior: -1,
      evidence: [
        tls > 0.2
          ? { text: `${percent(tls)} of failures happened during the TLS handshake`, weight: 5.5 * tls }
          : { text: 'TLS handshakes are succeeding', weight: -3 },
        certExpired
          ? { text: `The certificate expired ${formatDuration(at - service.tlsExpiresAt!)} ago`, weight: tls > 0.2 ? 2.5 : 0.5 }
          : null,
      ],
    },
    {
      kind: 'CONNECT',
      title: 'Nothing is accepting connections',
      prior: -0.5,
      evidence: [
        connect > 0.2
          ? { text: `${percent(connect)} of failures were refused or reset before any HTTP`, weight: 5 * connect }
          : { text: 'The server is accepting connections', weight: -2.5 },
        connect > 0.2 && abrupt ? { text: 'It stopped suddenly, with no slowdown first', weight: 0.5 } : null,
      ],
    },
    {
      kind: 'OVERLOAD',
      title: 'The server is overloaded',
      prior: 0,
      evidence: [
        timeout > 0.2 ? { text: `${percent(timeout)} of failures timed out`, weight: 3 * timeout } : null,
        busy > 0.2 ? { text: `${percent(busy)} of failures say "too busy" (503, 504 or 429)`, weight: 3.5 * busy } : null,
        ramped
          ? { text: `Responses had already slowed ${ramp!.toFixed(1)}x (${formatMs(normalP50)} to ${formatMs(beforeP50)}) before it failed`, weight: 2.5 }
          : null,
        abrupt ? { text: 'Response times were normal right up to the failure', weight: -1.5 } : null,
        timeout + busy < 0.2 ? { text: 'It is not timing out or reporting that it is busy', weight: -2 } : null,
      ],
    },
    {
      kind: 'APP_ERROR',
      title: 'The application is throwing errors',
      prior: 0,
      evidence: [
        crash > 0.2
          ? { text: `${percent(crash)} of failures are HTTP ${crashCode}`, weight: 4.5 * crash }
          : { text: 'Few or no 500 errors', weight: -2.5 },
        crash > 0.2 && abrupt ? { text: 'It began suddenly, which fits a bad deploy or config change', weight: 1 } : null,
        crash > 0.2 && ramped ? { text: 'It slowed down first, which fits load better than a bug', weight: -1.2 } : null,
      ],
    },
    {
      kind: 'CLIENT_ERROR',
      title: clientCode ? `The URL is answering ${clientCode}` : 'The URL is rejecting requests',
      prior: -0.5,
      evidence: [
        client > 0.2
          ? { text: `${percent(client)} of failures are HTTP ${clientCode}: it is up, but refusing this request`, weight: 5.5 * client }
          : { text: 'No 4xx responses', weight: -3 },
      ],
    },
    {
      kind: 'REGIONAL',
      title: `Only ${joinNames(failingRegions.map((r) => r.name)) || 'some regions'} can't reach it`,
      prior: -0.5,
      evidence: [
        isPartial
          ? { text: `${joinNames(regions.filter((r) => !failingRegions.includes(r)).map((r) => r.name))} can still reach it`, weight: 6 }
          : { text: `All ${regions.length} regions see the failure`, weight: -4 },
      ],
    },
    ...(neighbours.length
      ? [{
          kind: 'SHARED_HOST' as const,
          title: `The host ${service.host} is failing`,
          prior: -0.5,
          evidence: [
            failingNeighbours.length
              ? { text: `${joinNames(failingNeighbours.map((s) => s.name))} on the same host failed too`, weight: 3.5 * (failingNeighbours.length / neighbours.length) }
              : { text: `${joinNames(neighbours.slice(0, 2).map((s) => s.name))} on the same host is fine`, weight: -3 },
          ],
        }]
      : []),
    ...(strangers.length >= 3
      ? [{
          kind: 'MONITORING' as const,
          title: 'This may be the probes, not your service',
          prior: -1,
          evidence: [
            strangerShare >= 0.7
              ? { text: `${failingStrangers.length} of ${strangers.length} unrelated services failed at the same moment`, weight: 8 * strangerShare }
              : { text: 'Unrelated services are fine', weight: -3 },
          ],
        }]
      : []),
  ]);

  const rootId = hypotheses[0].kind === 'UPSTREAM' && root ? root.dep.id : service.id;
  return {
    serviceId: service.id,
    mode,
    onset,
    rootId,
    hypotheses,
    blastRadius: downstreamOf(fleet.services, rootId)
      .filter((s) => troubleRun(s, at) !== null)
      .map((s) => s.id),
    nextSteps:
      hypotheses[0].kind === 'DEPLOY' && suspect
        ? [
            suspect.previous
              ? `Roll ${service.name} back to ${suspect.previous.version}.`
              : `Roll ${service.name} back to the version before ${suspect.deploy.version}.`,
            'Then read the error logs from the first minute after the deploy.',
          ]
        : nextSteps(hypotheses[0].kind, fleet.services.find((s) => s.id === rootId) ?? service),
    regions: isPartial ? failingRegions.map((r) => r.name) : [],
  };
}

/** Jobs have fewer ways to fail: they did not run, they failed, or something they need is down. */
function diagnoseJob(fleet: Fleet, service: Service, run: Run, at: number): Diagnosis {
  const cell = collapse(service.buckets, bucketStart(run.onset, fleet.grain), at + 1);
  const failed = cell.e?.JOB_FAILED ?? 0;
  const missed = cell.e?.MISSED ?? 0;
  const lastGood = service.buckets.findLast((b) => b.t <= at && Object.values(b.regions).some((c) => c.u > 0));
  const broken = upstreamOf(fleet.services, service.id)
    .map((dep) => ({ dep, since: troubledBy(dep, run.onset, at, service.intervalMs) }))
    .find((d) => d.since !== null);
  const suspect = suspectDeploy(fleet, service.id, run.onset, 5 * MINUTE);

  const hypotheses = normalise([
    {
      kind: 'MISSED',
      title: 'The job did not run on time',
      prior: 0,
      evidence: [
        missed ? { text: `Nothing was heard when it was due. It should report every ${formatDuration(service.intervalMs)}`, weight: 4 } : null,
        missed && lastGood ? { text: `It last succeeded about ${formatDuration(Math.max(MINUTE, at - lastGood.t))} ago`, weight: 0.5 } : null,
        !missed ? { text: 'It did report in', weight: -4 } : null,
      ],
    },
    {
      kind: 'JOB_FAILED',
      title: 'The job ran and reported a failure',
      prior: 0,
      evidence: [failed ? { text: failed === 1 ? 'It sent a failure signal' : `It sent ${failed} failure signals`, weight: 5 } : { text: 'It never said it failed', weight: -3 }],
    },
    ...(broken
      ? [{ kind: 'UPSTREAM' as const, title: `${broken.dep.name} is failing, and ${service.name} depends on it`, prior: 0, evidence: [{ text: `${broken.dep.name} was already in trouble when the job was due`, weight: 6 }] }]
      : []),
    ...(suspect
      ? [{ kind: 'DEPLOY' as const, title: `Version ${suspect.deploy.version} broke it`, prior: 0, evidence: [{ text: `${suspect.deploy.version} was the last thing deployed before it stopped working`, weight: failed ? 5.5 : 3 }] }]
      : []),
  ]);

  const rootId = hypotheses[0].kind === 'UPSTREAM' && broken ? broken.dep.id : service.id;
  return {
    serviceId: service.id,
    mode: 'failing',
    onset: run.onset,
    rootId,
    hypotheses,
    blastRadius: downstreamOf(fleet.services, rootId).filter((s) => troubleRun(s, at) !== null).map((s) => s.id),
    nextSteps: nextSteps(hypotheses[0].kind, fleet.services.find((s) => s.id === rootId) ?? service),
    regions: [],
  };
}

function diagnoseSlowness(fleet: Fleet, service: Service, at: number): Diagnosis | null {
  const names = [...new Set(service.buckets.flatMap((b) => Object.keys(b.regions)))];
  const shifts = names.map((name) => ({ name, shift: latencyShift(service, at, name) }));
  const slow = shifts.filter((s) => s.shift?.significant);
  if (!slow.length) return null;
  if (service.kind === 'HEARTBEAT') return slowJob(service, slow[0].shift!, at);
  const measured = shifts.filter((s) => s.shift !== null);
  // Nearby regions feel a slow server most, because so little of their time is
  // network. So a region only counts as unaffected if its own increase in
  // milliseconds is small, not merely if its ratio is.
  const increase = (s: (typeof shifts)[number]) => s.shift!.recentP50 - s.shift!.usualP50;
  const typicalIncrease = slow.map(increase).sort((a, b) => a - b)[Math.floor(slow.length / 2)];
  const unaffected = measured.filter((s) => !slow.includes(s) && increase(s) < 0.35 * typicalIncrease);
  const partial = unaffected.length > 0 && unaffected.length === measured.length - slow.length;
  // One noisy region out of five is weather, unless it is drastic.
  if (slow.length === 1 && measured.length > 1 && slow[0].shift!.ratio < 2) return null;

  const recentMs = Math.max(HOUR, 4 * service.intervalMs);
  const recent = collapse(service.buckets, at - recentMs, at + 1);
  const usual = usualCell(service, at - recentMs);
  const phases = PHASE_NAMES.map((name, i) => ({
    name,
    grew:
      recent.pn && usual.pn ? recent.p![i] / recent.pn - usual.p![i] / usual.pn : 0,
  }));
  const grown = phases.reduce((sum, p) => sum + Math.max(0, p.grew), 0);
  const serverShare = grown > 0 ? Math.max(0, phases[3].grew) / grown : null;

  // Walk back to where it started being slow.
  let onset = at - recentMs;
  for (let i = service.buckets.length - 1; i >= 0; i -= 1) {
    const bucket = service.buckets[i];
    if (bucket.t > at) continue;
    const cell = collapse([bucket], bucket.t, bucket.t + 1, slow[0].name);
    const p50 = quantile(cell.b, 0.5);
    if (p50 !== null && p50 < slow[0].shift!.ceiling) break;
    onset = bucket.t;
  }

  const upstream = upstreamOf(fleet.services, service.id);
  const slowDep = upstream.find(
    (dep) => troubledBy(dep, onset, at, 2 * service.intervalMs) !== null || latencyShift(dep, at)?.significant
  );
  const worst = slow.reduce((a, b) => (b.shift!.ratio > a.shift!.ratio ? b : a));
  const lead: Evidence = {
    text: `${worst.name} went from ${formatMs(worst.shift!.usualP50)} to ${formatMs(worst.shift!.recentP50)}`,
    weight: 1,
  };

  const hypotheses = normalise([
    {
      kind: 'REGIONAL',
      title: `The network path from ${joinNames(slow.map((s) => s.name))} is slow`,
      prior: -0.5,
      evidence: [
        partial
          ? { text: `${joinNames(unaffected.map((s) => s.name))} ${unaffected.length === 1 ? 'sees' : 'see'} normal response times`, weight: 5 }
          : { text: 'Every region slowed down by a similar amount', weight: -4 },
        partial && serverShare !== null && serverShare >= 0.6
          ? { text: 'The extra time is spent on the server, which one region cannot cause', weight: -4 }
          : null,
        partial ? lead : null,
      ],
    },
    {
      kind: 'SLOW_SERVER',
      title: 'The server is taking longer to answer',
      prior: 0,
      evidence: [
        serverShare === null
          ? null
          : serverShare >= 0.5
            ? { text: `${percent(serverShare)} of the extra time is spent waiting for the first byte`, weight: 4 * serverShare }
            : { text: 'Most of the extra time is spent before the server starts working', weight: -2.5 },
        partial ? null : lead,
      ],
    },
    {
      kind: 'SLOW_NETWORK',
      title: 'Connections are slow to set up',
      prior: -0.5,
      evidence: [
        serverShare === null
          ? null
          : serverShare < 0.5
            ? { text: `${percent(1 - serverShare)} of the extra time goes to DNS, TCP and TLS`, weight: 3.5 * (1 - serverShare) }
            : { text: 'DNS, TCP and TLS are as fast as usual', weight: -2 },
        partial ? null : lead,
      ],
    },
    ...(upstream.length
      ? [{
          kind: 'UPSTREAM' as const,
          title: slowDep ? `${slowDep.name} is struggling, and ${service.name} waits on it` : 'Something it depends on is slow',
          prior: -0.5,
          evidence: [
            slowDep
              ? { text: `${slowDep.name} got worse at the same time`, weight: partial ? 1 : 5 }
              : { text: 'Everything it depends on is responding normally', weight: -3 },
          ],
        }]
      : []),
  ]);

  const rootId = hypotheses[0].kind === 'UPSTREAM' && slowDep ? slowDep.id : service.id;
  return {
    serviceId: service.id,
    mode: 'slow',
    onset,
    rootId,
    hypotheses,
    blastRadius: [],
    nextSteps: nextSteps(hypotheses[0].kind, fleet.services.find((s) => s.id === rootId) ?? service),
    regions: slow.map((s) => s.name),
  };
}

function slowJob(service: Service, shift: LatencyShift, at: number): Diagnosis {
  return {
    serviceId: service.id,
    mode: 'slow',
    onset: at - service.intervalMs,
    rootId: service.id,
    hypotheses: [{
      kind: 'SLOW_SERVER',
      title: 'The job is taking longer than usual',
      share: 1,
      evidence: [{ text: `It went from ${formatMs(shift.usualP50)} to ${formatMs(shift.recentP50)}`, weight: 3 }],
    }],
    blastRadius: [],
    nextSteps: ['Compare how much data it handled with a normal run.'],
    regions: [],
  };
}

function nextSteps(kind: CauseKind, root: Service): string[] {
  switch (kind) {
    case 'UPSTREAM':
      return [`Work on ${root.name} first. The rest should recover on its own.`];
    case 'DNS':
      return [
        `Look up ${root.host} against two public resolvers.`,
        'Check that the domain and its nameservers have not expired or changed.',
      ];
    case 'TLS':
      return [`Renew the certificate for ${root.host}.`, 'Find out why auto-renewal did not run.'];
    case 'CONNECT':
      return ['Check that the process is running and listening on the right port.', 'Check recent firewall and load balancer changes.'];
    case 'OVERLOAD':
      return ['Check CPU, memory and connection pool usage.', 'Add capacity or shed load, then look for the slow query or traffic spike behind it.'];
    case 'APP_ERROR':
      return ['Roll back the most recent deploy if the timing matches.', 'Read the error logs from the minute it began.'];
    case 'CLIENT_ERROR':
      return ['Open the monitored URL. The route, auth rule or bot protection probably changed.'];
    case 'REGIONAL':
      return ['Check your CDN and DNS provider for an issue in that region.', 'Your servers are probably fine. Tell affected users before changing anything.'];
    case 'SHARED_HOST':
      return [`Check the machine or platform behind ${root.host}, not the individual apps.`];
    case 'MONITORING':
      return ['Open one of the affected sites yourself before waking anyone up.'];
    case 'SLOW_SERVER':
      return ['Look for a slow query, a growing memory footprint or a cold cache.'];
    case 'SLOW_NETWORK':
      return ['Check the DNS provider and TLS setup, and whether the CDN is being bypassed.'];
    case 'DEPLOY':
      return [`Roll ${root.name} back to the previous version.`];
    case 'CONTENT':
      return ['Open the page and look for an error message, an empty state or a login wall.', 'If the wording changed on purpose, update the text this monitor looks for.'];
    case 'MISSED':
      return ['Check that the scheduler is running and the machine is on.', 'Then look for a run that started and never finished.'];
    case 'JOB_FAILED':
      return ['Read the log of the last run.'];
  }
}

/** One sentence for the whole fleet at one moment. */
export function headline(
  fleet: Fleet,
  at: number,
  diagnoses: Map<string, Diagnosis>
): { tone: 'calm' | 'slow' | 'down'; text: string } {
  const byId = new Map(fleet.services.map((s) => [s.id, s]));
  const active = fleet.services.filter((s) => !s.paused);
  const failing = active.filter((s) => {
    const status = serviceStatus(s, at);
    return status === 'DOWN' || status === 'DEGRADED';
  });

  if (failing.length) {
    const roots = new Map<string, string[]>();
    for (const service of failing) {
      const rootId = diagnoses.get(service.id)?.rootId ?? service.id;
      const members = roots.get(rootId) ?? [];
      if (service.id !== rootId) members.push(service.id);
      roots.set(rootId, members);
    }
    const [[rootId, dragged]] = [...roots.entries()].sort((a, b) => b[1].length - a[1].length);
    const root = byId.get(rootId)!;
    const status = serviceStatus(root, at);
    const since = diagnoses.get(rootId)?.onset ?? troubleRun(root, at)?.onset;
    const lasted = since !== undefined && at - since >= MINUTE ? ` for ${formatDuration(at - since)}` : '';
    const tail = dragged.length === 1 ? byId.get(dragged[0])!.name : `${dragged.length} services`;
    let text: string;
    if (status === 'UP' && dragged.length) {
      text = `${root.name} is back, but ${tail} ${dragged.length === 1 ? 'has' : 'have'} not recovered yet`;
    } else {
      const word = status === 'DOWN' ? 'down' : 'degraded';
      text = lasted ? `${root.name} has been ${word}${lasted}` : `${root.name} just went ${word}`;
      if (dragged.length) text += `, taking ${tail} with it`;
    }
    const others = roots.size - 1;
    text += others > 0 ? `. ${others} other ${others === 1 ? 'service has' : 'services have'} separate problems.` : '.';
    return { tone: failing.some((s) => serviceStatus(s, at) === 'DOWN') ? 'down' : 'slow', text };
  }

  const partial = active.filter((s) => diagnoses.get(s.id)?.mode === 'partial');
  if (partial.length) {
    const { regions } = diagnoses.get(partial[0].id)!;
    const what = partial.length === 1 ? partial[0].name : `${partial.length} services`;
    return { tone: 'slow', text: `${joinNames(regions)} can't reach ${what}. Everywhere else is fine.` };
  }

  const slow = active.filter((s) => diagnoses.get(s.id)?.mode === 'slow');
  if (slow.length) {
    const regional = slow.filter((s) => diagnoses.get(s.id)!.hypotheses[0].kind === 'REGIONAL');
    if (slow.length > 1 && regional.length === slow.length) {
      const places = joinNames(diagnoses.get(regional[0].id)!.regions);
      return { tone: 'slow', text: `Everything is up, but ${places} is seeing slow responses from ${slow.length} services.` };
    }
    const worst = slow[0];
    const ratio = latencyShift(worst, at)?.ratio;
    const detail = ratio && ratio >= 1.5 ? `${ratio.toFixed(1)}x slower than usual` : 'slower than usual';
    return {
      tone: 'slow',
      text: slow.length === 1
        ? `Everything is up, but ${worst.name} is ${detail}.`
        : `Everything is up, but ${joinNames(slow.slice(0, 3).map((s) => s.name))} are slower than usual.`,
    };
  }

  const unknown = active.filter((s) => serviceStatus(s, at) === 'UNKNOWN');
  if (unknown.length === active.length && active.length) return { tone: 'calm', text: 'No checks have run in this period.' };
  return { tone: 'calm', text: active.length === 1 ? `${active[0].name} is healthy.` : `All ${active.length} services are healthy.` };
}
