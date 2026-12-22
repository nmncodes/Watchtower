/**
 * Runs against a real Postgres. Refuses anything that is not on this machine,
 * because it creates and deletes data.
 *
 *   DATABASE_URL=postgresql://postgres@localhost:5432/watchtower pnpm test:db
 */
import './local-only';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addCheck, bucketStart, collapse, DAY, MINUTE, quantile, summarize, type Cells } from '../lib/engine';
import { rng } from '../lib/engine/simulate';
import { evaluateObjectives, settleOpenedIncident, settleResolvedIncident } from '../lib/incidents';
import { ingestCheck } from '../lib/ingest';
import { matchProbesToRegions, readGlobalpingResult } from '../lib/monitor-checker';
import { prisma } from '../lib/prisma';
import { compactTelemetry, loadFleet } from '../lib/telemetry';

type Result = Parameters<typeof ingestCheck>[1];

const REGIONS = ['USA', 'Europe', 'India', 'Australia', 'Africa'];
const STEP = 5 * MINUTE;

function result(status: 'UP' | 'DOWN', opts: { ms?: number; error?: 'TIMEOUT' | 'HTTP' | 'CONNECT'; code?: number | null } = {}): Result {
  const { ms = 120, error = 'TIMEOUT', code = status === 'UP' ? 200 : null } = opts;
  return {
    status, responseTime: ms, code, retryAfterSeconds: null, redirectStatus: null, finalUrl: null,
    downVotes: status === 'DOWN' ? 5 : 0, degradedVotes: 0, upVotes: status === 'UP' ? 5 : 0, quorum: 3, totalRegions: 5,
    regionResults: REGIONS.map((region) => ({
      region, status, responseTime: ms, code, retryAfterSeconds: null, redirectStatus: null, finalUrl: null,
      errorType: status === 'UP' ? ('NONE' as const) : error, source: 'edge' as const,
    })),
  };
}

let userId = '';
const make = async (name: string, dependsOn: string[] = [], extra = {}) =>
  (await prisma.monitor.create({
    data: {
      userId, name, url: `https://${name}.test/`, interval: STEP / 1000, status: 'UP',
      dependencies: { connect: dependsOn.map((id) => ({ id })) }, ...extra,
    },
  })).id;

before(async () => {
  userId = (await prisma.user.create({ data: { email: `it-${process.pid}-${Date.now()}@example.test` } })).id;
});
after(async () => {
  await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
});

describe('ingest', () => {
  it('keeps uptime exact while storing almost nothing', async () => {
    const id = await make('steady');
    const start = Date.now() - 2 * DAY;
    for (let i = 0; i < 200; i += 1) {
      await ingestCheck(id, result(i >= 100 && i < 103 ? 'DOWN' : 'UP'), new Date(start + i * STEP));
    }
    const intervals = await prisma.statusInterval.findMany({ where: { monitorId: id }, orderBy: { startedAt: 'asc' } });
    assert.deepEqual(intervals.map((i) => i.status), ['UP', 'DOWN', 'UP']);
    const { downMs } = summarize(
      intervals.map((i) => ({ status: i.status, from: i.startedAt.getTime(), to: i.endedAt?.getTime() ?? null })),
      start, start + 200 * STEP
    );
    assert.equal(downMs, 15 * MINUTE);

    const incidents = await prisma.incident.findMany({ where: { monitorId: id } });
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].startedAt.getTime(), start + 100 * STEP);
    assert.equal(incidents[0].status, 'RESOLVED');
  });

  it('survives concurrent checks of the same monitor', async () => {
    const id = await make('contended');
    const start = bucketStart(Date.now() - DAY, 'M15');
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) => ingestCheck(id, result('UP'), new Date(start + i * 1000)))
    );
    const applied = outcomes.filter((o) => o?.applied).length;
    const [bucket] = await prisma.telemetryBucket.findMany({ where: { monitorId: id } });
    assert.ok(applied >= 1);
    assert.equal(bucket.checks, applied);
    assert.equal((bucket.regions as unknown as Cells).USA.n, applied);
    assert.equal(await prisma.statusInterval.count({ where: { monitorId: id, endedAt: null } }), 1);
  });

  it('ignores a redelivered job', async () => {
    const id = await make('redelivered');
    const at = new Date();
    assert.equal((await ingestCheck(id, result('UP'), at))!.applied, true);
    assert.equal((await ingestCheck(id, result('UP'), at))!.applied, false);
    assert.equal((await prisma.telemetryBucket.findFirst({ where: { monitorId: id } }))!.checks, 1);
  });

  it('does not wake a paused monitor when a late result arrives', async () => {
    const id = await make('paused', [], { status: 'PAUSED' });
    assert.equal((await ingestCheck(id, result('DOWN'), new Date()))!.applied, false);
    assert.equal((await prisma.monitor.findUnique({ where: { id } }))!.status, 'PAUSED');
  });
});

describe('a database outage behind two services', () => {
  it('sends one alert, naming the cause and everything it took down', async () => {
    const db = await make('db');
    const api = await make('api', [db]);
    const web = await make('web', [api]);
    const bystander = await make('bystander');
    const start = Date.now() - 6 * 60 * MINUTE;
    const opened = new Map<string, string>();

    for (let i = 0; i <= 70; i += 1) {
      const at = (offset: number) => new Date(start + i * STEP + offset);
      const run = async (id: string, down: boolean, offset: number, error: Parameters<typeof result>[1]) => {
        const outcome = await ingestCheck(id, down ? result('DOWN', error) : result('UP'), at(offset));
        if (outcome?.openedIncidentId) opened.set(id, outcome.openedIncidentId);
      };
      // web is checked first in each round, so it is ingested before its cause
      await run(web, i >= 67, 0, { error: 'HTTP', code: 502 });
      await run(api, i >= 67, 1000, { error: 'HTTP', code: 502 });
      await run(db, i >= 67, 2000, { error: 'TIMEOUT' });
      await run(bystander, false, 3000, {});
    }
    assert.deepEqual([...opened.keys()].sort(), [api, db, web].sort());

    const fromWeb = await settleOpenedIncident(opened.get(web)!);
    const fromApi = await settleOpenedIncident(opened.get(api)!);
    const fromDb = await settleOpenedIncident(opened.get(db)!);
    assert.equal(fromWeb, null);
    assert.equal(fromApi, null);
    assert.equal(fromDb!.event, 'DOWN');
    assert.deepEqual([...fromDb!.affected!].sort(), ['api', 'web']);
    assert.equal(await settleOpenedIncident(opened.get(db)!), null, 'a retry must not alert twice');

    const recovered = await ingestCheck(web, result('UP'), new Date());
    assert.equal(await settleResolvedIncident(recovered!.resolvedIncidentIds[0]), null, 'no recovery for an alert never sent');
    const dbBack = await ingestCheck(db, result('UP'), new Date());
    assert.equal((await settleResolvedIncident(dbBack!.resolvedIncidentIds[0]))!.event, 'RECOVERY');

    await evaluateObjectives(db);
    assert.equal(await prisma.burnAlert.count({ where: { monitorId: db, kind: 'AVAILABILITY', resolvedAt: null } }), 1);
    await evaluateObjectives(bystander);
    assert.equal(await prisma.burnAlert.count({ where: { monitorId: bystander } }), 0);
  });
});

describe('compaction', () => {
  it('shrinks old buckets without changing a single answer', async () => {
    const id = await make('aged');
    const random = rng(9);
    const start = Date.now() - 40 * DAY;
    const rows = Array.from({ length: 1500 }, (_, i) => ({
      t: bucketStart(start + i * 15 * MINUTE, 'M15'), ms: Math.round(60 + 900 * random() ** 3),
    }));
    await prisma.telemetryBucket.createMany({
      data: rows.map(({ t, ms }) => ({
        monitorId: id, grain: 'M15' as const, start: new Date(t), checks: 1,
        regions: addCheck({}, { at: t, status: 'UP', probes: [{ region: 'USA', status: 'UP', ms, code: 200, error: null }] }) as object,
      })),
    });
    const read = async () => {
      const all = await prisma.telemetryBucket.findMany({ where: { monitorId: id } });
      const cell = collapse(all.map((r) => ({ t: r.start.getTime(), checks: r.checks, regions: r.regions as unknown as Cells })), 0, Infinity);
      return { rows: all.length, n: cell.n, p50: quantile(cell.b, 0.5), p99: quantile(cell.b, 0.99) };
    };
    const beforeCompaction = await read();
    while (await compactTelemetry()) { /* until nothing is left to fold */ }
    const afterCompaction = await read();
    assert.deepEqual({ ...afterCompaction, rows: 0 }, { ...beforeCompaction, rows: 0 });
    assert.ok(afterCompaction.rows < 400, `${beforeCompaction.rows} -> ${afterCompaction.rows}`);
    assert.equal(await compactTelemetry(), 0);

    const fleet = await loadFleet({ userId, ids: [id], from: new Date(start - DAY), grain: 'D1', withoutLead: true });
    assert.equal(collapse(fleet.services[0].buckets, 0, Infinity).n, 1500);
  });
});

describe('Globalping results', () => {
  const probe = (continent: string, country: string, total: number) => ({
    probe: { continent, country }, result: { status: 'finished', statusCode: 200, timings: { total, dns: 1, tcp: 2, tls: 3, firstByte: 4, download: 5 } },
  });

  it('matches regions by where the probe was, not by position', () => {
    const shuffled = [probe('AF', 'ZA', 3), probe('AS', 'IN', 2), probe('NA', 'US', 1)];
    const matched = matchProbesToRegions(['USA', 'Europe', 'India', 'Africa'], shuffled);
    assert.deepEqual(matched.map((m) => [m.region, m.item.result!.timings!.total]), [['USA', 1], ['India', 2], ['Africa', 3]]);
  });

  it('tells a broken target from a broken probe', () => {
    const read = (r: object) => readGlobalpingResult('USA', { result: r }, 'https://x.test/');
    assert.equal(read({ status: 'offline' }), null);
    assert.equal(read({ status: 'failed', failureSource: 'internal' }), null);
    assert.equal(read({ status: 'failed', rawOutput: 'getaddrinfo ENOTFOUND x.test' })!.errorType, 'DNS');
    assert.equal(read({ status: 'failed', rawOutput: 'connect ECONNREFUSED 1.2.3.4:443' })!.errorType, 'CONNECT');
    assert.equal(read({ status: 'finished', statusCode: 200, tls: { authorized: false, error: 'CERT_HAS_EXPIRED' } })!.errorType, 'TLS');
    assert.equal(read(probe('NA', 'US', 20).result)!.phases!.ttfb, 4);
  });
});
