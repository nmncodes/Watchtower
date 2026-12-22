import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALPHA, addCheck, addValue, applyCheck, applyEffects, availabilityBurn, budgetStatus, countAbove, countOf,
  DAY, evaluateBurn, formatDuration, formatUptime, HOUR, INITIAL_STATE, mergeInto, MINUTE, orderByDependency,
  quantile, quorumStatus, regrain, statusAt, summarize,
  type Bins, type Bucket, type CheckSample, type Health, type Interval, type MonitorState, type Service,
} from '../lib/engine';
import { backoffMs, diagnose, headline, pickScouts, postmortem, scoutsPerCheck, type Diagnosis } from '../lib/engine';
import { demoDeploys, demoFaults, rng, simulateFleet } from '../lib/engine/simulate';

const T0 = Date.UTC(2026, 0, 1);
const policy = { intervalMs: 15 * MINUTE, confirmAfter: 2 };

function sketchOf(values: number[]): Bins {
  const bins: Bins = {};
  for (const v of values) addValue(bins, v);
  return bins;
}

function run(statuses: (Health | null)[], start = T0, state: MonitorState = INITIAL_STATE) {
  const intervals: Interval[] = [];
  const effects: string[] = [];
  statuses.forEach((status, i) => {
    if (status === null) return;
    const result = applyCheck(state, { at: start + i * policy.intervalMs, status }, policy)!;
    state = result.state;
    applyEffects(intervals, result.effects);
    effects.push(...result.effects.map((e) => e.type));
  });
  return { state, intervals, effects };
}

describe('latency sketch', () => {
  const random = rng(1);
  const values = Array.from({ length: 20_000 }, () => 20 + Math.exp(4 + 1.4 * random() + 2 * random() ** 6));
  const sorted = [...values].sort((a, b) => a - b);

  it('keeps every quantile within the promised relative error', () => {
    const bins = sketchOf(values);
    for (const q of [0.01, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 0.999]) {
      const exact = sorted[Math.floor(q * (sorted.length - 1))];
      const error = Math.abs(quantile(bins, q)! - exact) / exact;
      assert.ok(error <= ALPHA + 1e-9, `q${q}: ${error}`);
    }
  });

  it('merges without losing anything, in any order', () => {
    const parts = [0, 1, 2, 3].map((k) => sketchOf(values.filter((_, i) => i % 4 === k)));
    const forward: Bins = {};
    const backward: Bins = {};
    parts.forEach((p) => mergeInto(forward, p));
    [...parts].reverse().forEach((p) => mergeInto(backward, p));
    assert.deepEqual(forward, sketchOf(values));
    assert.deepEqual(backward, forward);
  });

  it('ignores junk and answers null when empty', () => {
    assert.equal(quantile({}, 0.5), null);
    assert.equal(countOf(sketchOf([NaN, -5, Infinity])), 0);
  });

  it('counts slow requests', () => {
    assert.equal(countAbove(sketchOf([100, 200, 900, 1500]), 500), 2);
  });
});

describe('rollups', () => {
  const check = (at: number, ms: number, status: Health = 'UP'): CheckSample => ({
    at, status,
    probes: [{ region: 'USA', status, ms, code: status === 'DOWN' ? null : 200, error: status === 'DOWN' ? 'TIMEOUT' : null }],
  });

  it('compaction is lossless: 15 min -> hour -> day equals going straight to day', () => {
    const random = rng(3);
    const quarter: Bucket[] = Array.from({ length: 192 }, (_, i) => {
      const t = T0 + i * 15 * MINUTE;
      return { t, checks: 1, regions: addCheck({}, check(t, 50 + 900 * random(), random() < 0.1 ? 'DOWN' : 'UP')) };
    });
    assert.deepEqual(regrain(regrain(quarter, 'H1'), 'D1'), regrain(quarter, 'D1'));
    assert.equal(regrain(quarter, 'D1').length, 2);
  });

  it('keeps timeouts out of the latency percentiles', () => {
    const regions = addCheck(addCheck({}, check(T0, 80)), check(T0, 10_000, 'DOWN'));
    assert.equal(regions.USA.d, 1);
    assert.equal(countOf(regions.USA.b), 1);
    assert.equal(regions.USA.e?.TIMEOUT, 1);
  });
});

describe('timeline', () => {
  it('writes an interval only when the status changes', () => {
    const { intervals } = run(['UP', 'UP', 'UP', 'DOWN', 'DOWN', 'UP', 'UP']);
    assert.deepEqual(intervals.map((i) => i.status), ['UP', 'DOWN', 'UP']);
  });

  it('measures uptime in time, not rows', () => {
    // 96 checks a day for 10 days, one 45-minute outage
    const statuses: Health[] = Array.from({ length: 960 }, (_, i) => (i >= 500 && i < 503 ? 'DOWN' : 'UP'));
    const { intervals } = run(statuses);
    const end = T0 + 960 * policy.intervalMs;
    const summary = summarize(intervals, T0, end);
    assert.equal(summary.downMs, 45 * MINUTE);
    assert.equal(formatUptime(summary.ratio), '99.68%');
  });

  it('opens an incident after two failures, dated from the first', () => {
    const state = run(['UP', 'DOWN']).state;
    assert.equal(state.incidentOpen, false);
    const confirmed = applyCheck(state, { at: T0 + 2 * policy.intervalMs, status: 'DOWN' }, policy)!;
    assert.deepEqual(confirmed.effects, [{ type: 'incident.open', startedAt: T0 + policy.intervalMs }]);
  });

  it('does not open an incident for a single failure, and opens only one for a long outage', () => {
    assert.ok(!run(['UP', 'DOWN', 'UP']).effects.includes('incident.open'));
    const { effects } = run(['UP', 'DOWN', 'DOWN', 'DOWN', 'DOWN', 'UP']);
    assert.equal(effects.filter((e) => e === 'incident.open').length, 1);
    assert.equal(effects.filter((e) => e === 'incident.resolve').length, 1);
  });

  it('marks silence as unknown instead of claiming uptime', () => {
    const { intervals } = run(['UP', 'UP', ...Array(20).fill(null), 'UP']);
    assert.deepEqual(intervals.map((i) => i.status), ['UP', 'UNKNOWN', 'UP']);
    const summary = summarize(intervals, T0, T0 + 22 * policy.intervalMs);
    assert.equal(summary.unknownMs, 20 * policy.intervalMs);
    assert.equal(summary.ratio, 1);
  });

  it('does not treat failures on either side of a blind spot as consecutive', () => {
    assert.ok(!run(['UP', 'DOWN', ...Array(20).fill(null), 'DOWN']).effects.includes('incident.open'));
  });

  it('ignores duplicates and late arrivals', () => {
    const { state } = run(['UP', 'UP']);
    assert.equal(applyCheck(state, { at: state.lastCheckAt!, status: 'DOWN' }, policy), null);
    assert.equal(applyCheck(state, { at: T0 - 1, status: 'DOWN' }, policy), null);
  });

  it('never overlaps, and never leaves a hole (random histories)', () => {
    const random = rng(11);
    for (let trial = 0; trial < 300; trial += 1) {
      const statuses = Array.from({ length: 80 }, (): Health | null => {
        const r = random();
        return r < 0.25 ? null : r < 0.7 ? 'UP' : r < 0.85 ? 'DEGRADED' : 'DOWN';
      });
      const { intervals } = run(statuses);
      for (let i = 1; i < intervals.length; i += 1) assert.equal(intervals[i - 1].to, intervals[i].from);
      assert.equal(intervals.filter((i) => i.to === null).length, intervals.length ? 1 : 0);
    }
  });

  it('answers what the status was at any moment', () => {
    const { intervals } = run(['UP', 'DOWN', 'DOWN', 'UP']);
    assert.equal(statusAt(intervals, T0 + 20 * MINUTE), 'DOWN');
    assert.equal(statusAt(intervals, T0 - 1), 'UNKNOWN');
  });
});

describe('error budget', () => {
  const now = T0 + 30 * DAY;
  const outage = (minutes: number, endedAgo: number): Interval[] => [
    { status: 'UP', from: T0, to: now - endedAgo - minutes * MINUTE },
    { status: 'DOWN', from: now - endedAgo - minutes * MINUTE, to: now - endedAgo },
    { status: 'UP', from: now - endedAgo, to: null },
  ];

  it('99.9% over 30 days allows 43.2 minutes', () => {
    const status = budgetStatus(outage(21.6, 5 * DAY), 99.9, now);
    assert.ok(Math.abs(status.allowedMs - 43.2 * MINUTE) < 1);
    assert.ok(Math.abs(status.remaining - 0.5) < 1e-6);
    assert.equal(status.exhaustsAt, null);
  });

  it('burning the whole window at exactly the allowed rate is 1x', () => {
    assert.ok(Math.abs(availabilityBurn(outage(43.2, 0), 99.9, now, 30 * DAY) - 1) < 1e-6);
  });

  it('pages for an outage in progress and goes quiet once it is over', () => {
    const base = { buckets: [], target: 99.9, latencyObjectiveMs: null, intervalMs: 5 * MINUTE, now };
    const burning: Interval[] = [
      { status: 'UP', from: T0, to: now - 20 * MINUTE },
      { status: 'DOWN', from: now - 20 * MINUTE, to: null },
    ];
    assert.equal(evaluateBurn({ ...base, intervals: burning })[0]?.policy.id, 'fast');
    assert.equal(evaluateBurn({ ...base, intervals: outage(20, 8 * HOUR) }).length, 0);
  });

  it('catches a site that is up but too slow', () => {
    const buckets: Bucket[] = Array.from({ length: 24 }, (_, i) => {
      const t = now - (24 - i) * 15 * MINUTE;
      return {
        t, checks: 1,
        regions: addCheck({}, { at: t, status: 'UP', probes: [{ region: 'USA', status: 'UP', ms: 2400, code: 200, error: null }] }),
      };
    });
    const alerts = evaluateBurn({
      intervals: [{ status: 'UP', from: T0, to: null }], buckets, target: 99.9, latencyObjectiveMs: 800, intervalMs: 15 * MINUTE, now,
    });
    assert.equal(alerts[0]?.kind, 'latency');
  });
});

describe('fleet', () => {
  const service = (id: string, dependsOn: string[] = []): Service => ({
    id, name: id, url: '', host: id, intervalMs: MINUTE, sloTarget: 99.9, latencyObjectiveMs: null, dependsOn,
    tlsExpiresAt: null, lastCheckAt: null, paused: false, intervals: [], buckets: [],
  });

  it('lists dependencies before dependents and survives a cycle', () => {
    const order = orderByDependency([service('web', ['api']), service('api', ['db']), service('db')]);
    assert.deepEqual(order.map((o) => [o.service.id, o.depth]), [['db', 0], ['api', 1], ['web', 2]]);
    assert.equal(orderByDependency([service('a', ['b']), service('b', ['a'])]).length, 2);
  });

  it('needs three of five regions to agree before calling it down', () => {
    assert.equal(quorumStatus(['DOWN', 'DOWN', 'UP', 'UP', 'UP']), 'UP');
    assert.equal(quorumStatus(['DOWN', 'DOWN', 'DOWN', 'UP', 'UP']), 'DOWN');
    assert.equal(quorumStatus(['DOWN', 'DEGRADED', 'DEGRADED', 'UP', 'UP']), 'DEGRADED');
  });
});

describe('formatting', () => {
  it('never rounds an outage away', () => {
    assert.equal(formatUptime(0.99999), '99.99%');
    assert.equal(formatUptime(1), '100%');
    assert.equal(formatUptime(null), 'No data');
  });
  it('reads like a person wrote it', () => {
    assert.equal(formatDuration(59 * MINUTE), '59 min');
    assert.equal(formatDuration(90 * MINUTE), '1 h 30 min');
    assert.equal(formatDuration(DAY + 5 * HOUR), '1 d 5 h');
  });
});

describe('diagnosis, on the week shown at /demo', () => {
  const now = Date.UTC(2026, 11, 22, 10);
  const fleet = simulateFleet({ from: now - 10 * DAY, to: now, stepMs: 5 * MINUTE, faults: demoFaults(now) });
  const readAt = (at: number) => {
    const found = new Map<string, Diagnosis>();
    for (const s of fleet.services) {
      const d = diagnose(fleet, s.id, at);
      if (d) found.set(s.id, d);
    }
    return { found, line: headline(fleet, at, found).text };
  };

  it('blames the database, not the storefront', () => {
    const { found, line } = readAt(now - 8.5 * HOUR);
    assert.equal(found.get('storefront')!.rootId, 'orders-db');
    assert.equal(found.get('orders-db')!.hypotheses[0].kind, 'OVERLOAD');
    assert.equal(line, 'Orders database has been down for 30 min, taking 2 services with it.');
  });

  it('sees a slow memory leak that never causes an outage, even half a day in', () => {
    const { found } = readAt(now - 2 * DAY - 4 * HOUR);
    assert.equal(found.get('search')!.hypotheses[0].kind, 'SLOW_SERVER');
  });

  it('knows one region from a global problem', () => {
    const { found, line } = readAt(now - 3 * DAY - 12 * HOUR);
    assert.deepEqual(found.get('docs')!.regions, ['Australia']);
    assert.match(line, /Australia/);
  });

  it('says nothing when nothing is wrong', () => {
    const { found, line } = readAt(now - 3 * HOUR);
    assert.equal(found.size, 0);
    assert.equal(line, 'All 8 services are healthy.');
  });

  it('writes a postmortem that names the cause and the impact', () => {
    const incident = fleet.incidents.find((i) => i.serviceId === 'storefront')!;
    const text = postmortem(fleet, incident);
    assert.match(text, /Orders database is failing, and Storefront depends on it/);
    assert.match(text, /30-day error budget/);
  });
});

describe('probe planner', () => {
  const plan = (monitors: number, remaining: number | null = 500) =>
    scoutsPerCheck({ budget: { remaining, resetAt: T0 + HOUR }, regions: 5, checksPerHour: monitors * 4, now: T0 });

  it('uses every region while credits allow, then fewer, then none', () => {
    assert.equal(plan(10), 5);
    assert.equal(plan(50), 2);
    assert.equal(plan(100), 1);
    assert.equal(plan(400), 0);
  });

  it('never plans to spend the reserve kept for real problems', () => {
    for (let monitors = 1; monitors <= 1000; monitors += 1) {
      assert.ok(plan(monitors) * monitors * 4 <= 400 + 1e-9, `${monitors} monitors`);
    }
  });

  it('checks everywhere when the balance is unknown', () => assert.equal(plan(5000, null), 5));

  it('gives every region its turn', () => {
    const regions = ['a', 'b', 'c', 'd', 'e'];
    for (const count of [1, 2, 3, 4]) {
      const seen = new Set(Array.from({ length: 5 }, (_, turn) => pickScouts(regions, count, turn)).flat());
      assert.equal(seen.size, 5, `${count} at a time`);
    }
  });

  it('backs off further each time, and never all at once', () => {
    const waits = [1, 2, 3, 4, 5, 9].map((n) => backoffMs(n, () => 0.5));
    assert.deepEqual([...waits].sort((a, b) => a - b), waits);
    assert.notEqual(backoffMs(1, () => 0), backoffMs(1, () => 1));
  });
});

describe('deploys and jobs', () => {
  const now = Date.UTC(2026, 11, 22, 10);
  const fleet = simulateFleet({ from: now - 10 * DAY, to: now, stepMs: 5 * MINUTE, faults: demoFaults(now), deploys: demoDeploys(now) });

  it('names the version that broke it, and the one to go back to', () => {
    const d = diagnose(fleet, 'auth', now - 2 * DAY - 25 * HOUR - 12 * MINUTE)!;
    assert.equal(d.hypotheses[0].kind, 'DEPLOY');
    assert.match(d.hypotheses[0].title, /v3\.8\.0/);
    assert.match(d.nextSteps[0], /v3\.7\.4/);
  });

  it('does not blame a deploy for a DNS failure', () => {
    const at = now - DAY - 6 * HOUR - 40 * MINUTE;
    const innocent = { ...fleet, deploys: [{ id: 'x', serviceId: 'session-cache', at: at - 25 * MINUTE, version: 'v9' }] };
    assert.equal(diagnose(innocent, 'session-cache', at)!.hypotheses[0].kind, 'DNS');
  });

  it('tells a job that never ran from one that failed', () => {
    const job = (error: 'MISSED' | 'JOB_FAILED'): Service => ({
      id: 'etl', kind: 'HEARTBEAT', name: 'Nightly ETL', url: '', host: 'job:etl', intervalMs: HOUR, sloTarget: 99, latencyObjectiveMs: null,
      dependsOn: [], tlsExpiresAt: null, lastCheckAt: T0 + 5 * HOUR, paused: false,
      intervals: [{ status: 'UP', from: T0, to: T0 + 5 * HOUR }, { status: 'DOWN', from: T0 + 5 * HOUR, to: null }],
      buckets: [0, 1, 2, 3, 4, 5].map((h) => ({
        t: T0 + h * HOUR, checks: 1,
        regions: addCheck({}, { at: T0 + h * HOUR, status: h === 5 ? 'DOWN' : 'UP', probes: [{ region: 'Job', status: h === 5 ? 'DOWN' : 'UP', ms: 40_000, code: null, error: h === 5 ? error : null }] }),
      })),
    });
    const ask = (error: 'MISSED' | 'JOB_FAILED') =>
      diagnose({ now: T0 + 6 * HOUR, from: T0, grain: 'M15', services: [job(error)], incidents: [] }, 'etl', T0 + 5.5 * HOUR)!.hypotheses[0].kind;
    assert.equal(ask('MISSED'), 'MISSED');
    assert.equal(ask('JOB_FAILED'), 'JOB_FAILED');
  });
});
