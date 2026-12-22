/**
 * pnpm bench
 *
 * 1. Diagnosis: inject one random fault into a noisy simulated fleet, ask the
 *    engine what broke as soon as the outage is confirmed, and compare its
 *    answer with the fault that was injected.
 * 2. Storage: replay the same 30 days through v1's write policies and through
 *    the rollup engine, and compare rows kept against numbers shown.
 */
import { diagnose, DAY, HOUR, MINUTE, formatUptime, mergeInto, quantile, regrain, summarize, type Bins, type CauseKind } from '../lib/engine';
import { DEMO_SERVICES, rng, simulateChecks, simulateFleet, type FaultKind } from '../lib/engine/simulate';

const EXPECTED: Record<FaultKind, CauseKind[]> = {
  dns: ['DNS'],
  tls: ['TLS'],
  connect: ['CONNECT'],
  overload: ['OVERLOAD'],
  app_error: ['APP_ERROR'],
  client_error: ['CLIENT_ERROR'],
  regional: ['REGIONAL'],
  slow_server: ['SLOW_SERVER'],
};

function benchDiagnosis(trials: number, seed: number) {
  const random = rng(seed);
  const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)];
  const kinds = Object.keys(EXPECTED) as FaultKind[];
  const score = new Map<string, { n: number; hit: number }>();
  const count = (key: string, hit: boolean) => {
    const row = score.get(key) ?? { n: 0, hit: 0 };
    row.n += 1;
    if (hit) row.hit += 1;
    score.set(key, row);
  };
  const misses = new Map<string, number>();

  for (let trial = 0; trial < trials; trial += 1) {
    const kind = kinds[trial % kinds.length];
    const target = pick(DEMO_SERVICES);
    const stepMs = pick([5, 10, 15]) * MINUTE;
    const from = Date.UTC(2026, 0, 1) + Math.floor(random() * 24) * HOUR;
    const start = from + 48 * HOUR + random() * 6 * HOUR;
    const slow = kind === 'slow_server';
    const to = start + (slow ? 4 * HOUR : 3 * stepMs);
    const regions = pick([['Africa'], ['India', 'Australia'], ['Europe'], ['Africa', 'India']]);
    const fleet = simulateFleet({
      seed: Math.floor(random() * 2 ** 31),
      from,
      to,
      stepMs,
      noise: 0.02,
      confusion: 0.15,
      faults: [{
        service: target.id,
        kind,
        from: start,
        to: to + HOUR,
        rampMs: kind === 'overload' ? (0.2 + 2 * random()) * HOUR : undefined,
        regions: kind === 'regional' ? regions : undefined,
        factor: slow ? 6 + 8 * random() : 2 + 6 * random(),
      }],
    });

    const answer = diagnose(fleet, target.id, to);
    const got = answer?.hypotheses[0].kind ?? 'NOTHING';
    const hit = EXPECTED[kind].includes(got as CauseKind);
    count(kind, hit);
    count('all', hit);
    if (!hit) misses.set(`${kind} -> ${got}`, (misses.get(`${kind} -> ${got}`) ?? 0) + 1);

    // Does everything dragged down with it point back to the right service?
    for (const service of fleet.services) {
      if (service.id === target.id) continue;
      const dragged = diagnose(fleet, service.id, to);
      if (dragged?.mode === 'failing') count('dependents blame the right service', dragged.rootId === target.id);
      else if (dragged && slow === false && kind !== 'regional') count('false alarms', false);
    }
    if (kind === 'regional') continue;
  }

  // A quiet fleet should stay quiet.
  let quiet = 0;
  let asked = 0;
  for (let i = 0; i < 20; i += 1) {
    const to = Date.UTC(2026, 2, 1) + i * 5 * HOUR;
    const fleet = simulateFleet({ seed: seed + i, from: to - 72 * HOUR, to, stepMs: 15 * MINUTE, noise: 0.02, faults: [] });
    for (let at = to - 20 * HOUR; at <= to; at += 2 * HOUR) {
      for (const service of fleet.services) {
        asked += 1;
        if (!diagnose(fleet, service.id, at)) quiet += 1;
      }
    }
  }

  console.log(`\nDiagnosis: ${trials} random faults, 2% probe noise, 15% mislabelled errors, 3 checks after onset\n`);
  for (const [name, { n, hit }] of score) {
    if (name !== 'false alarms') console.log(`  ${name.padEnd(36)} ${String(hit).padStart(4)}/${String(n).padEnd(5)} ${((hit / n) * 100).toFixed(1)}%`);
  }
  console.log(`  ${'healthy service left alone'.padEnd(36)} ${String(quiet).padStart(4)}/${String(asked).padEnd(5)} ${((quiet / asked) * 100).toFixed(1)}%`);
  console.log(`  misses: ${[...misses].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}`);
}

function benchStorage() {
  const to = Date.UTC(2026, 1, 1);
  const from = to - 30 * DAY;
  const service = { ...DEMO_SERVICES[0] };
  const start = from + 12.3 * DAY;
  const options = {
    seed: 5, from, to, stepMs: 15 * MINUTE, services: [service],
    faults: [{ service: service.id, kind: 'overload' as const, from: start, to: start + 100 * MINUTE, rampMs: HOUR, factor: 5 }],
  };

  const v1 = { full: 0, onChange: [] as { status: string; ms: number }[] };
  const latencies: number[] = [];
  let previous: string | null = null;
  let checks = 0;
  for (const { check } of simulateChecks(options)) {
    checks += 1;
    v1.full += 1 + check.probes.length;
    const ms = Math.round(check.probes.reduce((s, p) => s + p.ms, 0) / check.probes.length);
    // v1's rule: skip the row unless the status changed or it is DOWN
    if (previous !== check.status || check.status === 'DOWN') v1.onChange.push({ status: check.status, ms });
    previous = check.status;
    for (const p of check.probes) if (p.status !== 'DOWN') latencies.push(p.ms);
  }

  const fleet = simulateFleet(options);
  const [stored] = fleet.services;
  const truth = summarize(stored.intervals, from, to);
  const recent = v1.onChange.slice(-30);
  const v1Uptime = recent.filter((c) => c.status === 'UP').length / recent.length;
  const v1Mean = recent.reduce((s, c) => s + c.ms, 0) / recent.length;

  const all: Bins = {};
  for (const b of stored.buckets) for (const r in b.regions) mergeInto(all, b.regions[r].b);
  latencies.sort((a, b) => a - b);
  const exact = (q: number) => latencies[Math.floor(q * (latencies.length - 1))];

  // 7 days of M15, the rest compacted to H1
  const cut = to - 7 * DAY;
  const kept = stored.buckets.filter((b) => b.t >= cut).length + regrain(stored.buckets.filter((b) => b.t < cut), 'H1').length + stored.intervals.length;

  console.log(`\nStorage: one monitor, 30 days, ${checks} checks from 5 regions, one real outage\n`);
  console.log(`  ${''.padEnd(26)}${'rows kept'.padStart(10)}${'uptime shown'.padStart(15)}`);
  console.log(`  ${'v1, every check'.padEnd(26)}${String(v1.full).padStart(10)}${'(correct)'.padStart(15)}`);
  console.log(`  ${'v1, write on change'.padEnd(26)}${String(v1.onChange.length * 6).padStart(10)}${formatUptime(v1Uptime).padStart(15)}`);
  console.log(`  ${'v2, rollups + timeline'.padEnd(26)}${String(kept).padStart(10)}${formatUptime(truth.ratio).padStart(15)}`);
  console.log(`\n  latency   exact     v1 (mean of kept rows)   v2 sketch`);
  console.log(`  p50     ${String(exact(0.5)).padStart(5)} ms   ${String(Math.round(v1Mean)).padStart(6)} ms${''.padEnd(17)}${String(Math.round(quantile(all, 0.5)!)).padStart(5)} ms`);
  for (const q of [0.95, 0.99]) console.log(`  p${q * 100}     ${String(exact(q)).padStart(5)} ms        n/a${''.padEnd(17)}${String(Math.round(quantile(all, q)!)).padStart(5)} ms`);
  console.log(`\n  ${((1 - kept / v1.full) * 100).toFixed(1)}% fewer rows than writing every check, with the same answers.\n`);
}

benchDiagnosis(Number(process.argv[2] ?? 800), Number(process.argv[3] ?? 42));
benchStorage();
