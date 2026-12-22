/** What happens when things go wrong. Needs a local Postgres: pnpm test:db */
import './local-only';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { flushDeliveries, queueDeliveries, sendTest } from '../lib/deliveries';
import { DAY, HOUR, MINUTE } from '../lib/engine';
import { creditsRemaining, probesAvailable, resetProbeState } from '../lib/globalping';
import { newHeartbeatToken, receivePing } from '../lib/heartbeat';
import { systemHealth } from '../lib/health';
import { recoverFollowUps, warnAboutCertificate } from '../lib/incidents';
import { runDistributedCheck, runDueChecks } from '../lib/monitor-checker';
import { discordMessage, slackMessage, type NotificationPayload } from '../lib/notifications';
import { prisma } from '../lib/prisma';
import { consume } from '../lib/rate-limit';
import { claimDue, LEASE_MS } from '../lib/schedule';

// ── A site, a webhook receiver and a probe network, all of which can be broken ──
const site = { status: 200, body: 'Welcome to the shop', hits: 0 };
const hook = { status: 200, got: [] as { event: string; monitor: { name: string } }[] };
const probes = { remaining: 500, broken: false, badRegions: new Set<string>(), asked: [] as string[][] };
const measurements = new Map<string, { continent: string; country?: string }[]>();

const server = (port: number, handler: http.RequestListener) =>
  new Promise<http.Server>((resolve) => {
    const s = http.createServer(handler);
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
const bodyOf = (req: http.IncomingMessage) =>
  new Promise<string>((resolve) => {
    let text = '';
    req.on('data', (d) => (text += d)).on('end', () => resolve(text));
  });

let servers: http.Server[] = [];
let userId = '';
const SITE = 'http://127.0.0.1:4556/';
const HOOK = 'http://127.0.0.1:4557/';

before(async () => {
  servers = [
    await server(4556, (_req, res) => { site.hits += 1; res.statusCode = site.status; res.end(site.body); }),
    await server(4557, async (req, res) => {
      const body = JSON.parse(await bodyOf(req));
      if (hook.status === 200) hook.got.push(body);
      res.statusCode = hook.status;
      res.end();
    }),
    await server(4555, async (req, res) => {
      if (probes.broken) { res.statusCode = 503; res.end(); return; }
      if (req.method === 'POST') {
        const { locations } = JSON.parse(await bodyOf(req));
        const id = String(measurements.size + 1);
        measurements.set(id, locations);
        probes.asked.push(locations.map((l: { continent: string; country?: string }) => l.country ?? l.continent));
        probes.remaining -= locations.length;
        res.setHeader('x-ratelimit-remaining', String(Math.max(0, probes.remaining)));
        res.setHeader('x-ratelimit-reset', '3600');
        res.statusCode = probes.remaining < 0 ? 429 : 202;
        res.end(JSON.stringify({ id }));
        return;
      }
      const locations = measurements.get(req.url!.split('/').pop()!)!;
      // Deliberately out of order, as the real API may be
      const results = [...locations].reverse().map((l) => ({
        probe: { continent: l.continent, country: l.country ?? 'XX' },
        result: probes.badRegions.has(l.country ?? l.continent)
          ? { status: 'failed', rawOutput: 'connect ETIMEDOUT timeout' }
          : { status: 'finished', statusCode: site.status, timings: { total: 100, dns: 5, tcp: 20, tls: 30, firstByte: 40, download: 5 } },
      }));
      res.end(JSON.stringify({ status: 'finished', results }));
    }),
  ];
  userId = (await prisma.user.create({ data: { email: `rb-${process.pid}-${Date.now()}@example.test` } })).id;
});

after(async () => {
  await prisma.user.delete({ where: { id: userId } });
  await prisma.$disconnect();
  servers.forEach((s) => s.close());
});

beforeEach(async () => {
  await prisma.monitor.deleteMany({ where: { userId } });
  await prisma.notificationChannel.deleteMany({ where: { userId } });
  // Nobody else's rows may be claimed by these tests
  await prisma.monitor.updateMany({ where: { userId: { not: userId } }, data: { nextCheckAt: null } });
  Object.assign(site, { status: 200, body: 'Welcome to the shop', hits: 0 });
  Object.assign(hook, { status: 200, got: [] });
  Object.assign(probes, { remaining: 500, broken: false, badRegions: new Set(), asked: [] });
  resetProbeState();
});

const monitor = (extra = {}) =>
  prisma.monitor.create({ data: { userId, name: 'Shop', url: SITE, interval: 60, status: 'UP', ...extra } });
const channel = (extra = {}) =>
  prisma.notificationChannel.create({ data: { userId, type: 'WEBHOOK', name: 'hook', target: HOOK, ...extra } });
const makeDue = (id: string) => prisma.monitor.update({ where: { id }, data: { nextCheckAt: new Date(Date.now() - 1000) } });
const alert: NotificationPayload = { event: 'DOWN', monitorName: 'Shop', monitorUrl: SITE, httpCode: 503, responseTime: 10 };

describe('schedule', () => {
  it('never gives one monitor to two workers', async () => {
    await prisma.monitor.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({ userId, name: `m${i}`, url: SITE, status: 'UP' as const, nextCheckAt: new Date(Date.now() - 1000) })),
    });
    const claims = await Promise.all(Array.from({ length: 12 }, () => claimDue(60)));
    const ids = claims.flat().map((m) => m.id);
    assert.equal(ids.length, new Set(ids).size, 'something was claimed twice');
    while (true) {
      const more = await claimDue(200);
      if (!more.length) break;
      ids.push(...more.map((m) => m.id));
    }
    assert.equal(new Set(ids).size, 500);
  });

  it('gives work back when the worker holding it dies', async () => {
    const { id } = await monitor({ nextCheckAt: new Date(Date.now() - 1000) });
    assert.equal((await claimDue(10)).length, 1);
    assert.equal((await claimDue(10)).length, 0, 'still held');
    assert.equal((await claimDue(10, new Date(Date.now() + LEASE_MS + 1000)))[0].id, id);
  });

  it('leaves paused monitors alone', async () => {
    await monitor({ status: 'PAUSED', nextCheckAt: null });
    assert.equal((await claimDue(10)).length, 0);
  });

  it('asks a shared address once and answers everyone', async () => {
    for (let i = 0; i < 6; i += 1) await monitor({ name: `copy ${i}`, nextCheckAt: new Date(Date.now() - 1000) });
    const { checked } = await runDueChecks(20_000);
    assert.equal(checked, 6);
    assert.equal(probes.asked.length, 1);
    assert.equal(await prisma.monitor.count({ where: { userId, lastCheckAt: { not: null } } }), 6);
  });

  it('gives a site that says 429 the break it asked for', async () => {
    site.status = 429;
    const { id } = await monitor({ nextCheckAt: new Date(Date.now() - 1000), interval: 30 });
    await runDueChecks(20_000);
    const row = await prisma.monitor.findUniqueOrThrow({ where: { id } });
    assert.ok(row.nextCheckAt!.getTime() - Date.now() > 50_000);
  });
});

describe('probe network', () => {
  it('sends scouts when credits are short, and everyone the moment a scout sees trouble', async () => {
    resetProbeState({ remaining: 300, resetAt: Date.now() + HOUR, checksPerHour: 200 });
    probes.remaining = 300;
    const calm = await runDistributedCheck(SITE, 'USA');
    assert.equal(calm.status, 'UP');
    assert.equal(probes.asked.flat().length, 1);

    site.status = 500;
    const bad = await runDistributedCheck(SITE, 'USA');
    assert.equal(bad.status, 'DOWN');
    assert.equal(bad.totalRegions, 5, 'bad news rests on a full quorum');
  });

  it('keeps one lost region from looking like an outage', async () => {
    probes.badRegions = new Set(['IN']);
    const result = await runDistributedCheck(SITE, 'USA');
    assert.equal(result.status, 'UP');
    assert.equal(result.downVotes, 1);
    assert.equal(result.regionResults.find((r) => r.status === 'DOWN')!.region, 'India');
  });

  it('stops waiting on a network that is down, and keeps checking from here', async () => {
    probes.broken = true;
    for (let i = 0; i < 3; i += 1) assert.equal((await runDistributedCheck(SITE, 'USA')).regionResults[0].region, 'Local');
    assert.equal(probesAvailable(), false);
    const started = Date.now();
    assert.equal((await runDistributedCheck(SITE, 'USA')).status, 'UP');
    assert.ok(Date.now() - started < 500);
  });

  it('keeps working with no credits at all', async () => {
    resetProbeState({ remaining: 0, resetAt: Date.now() + HOUR, checksPerHour: 10 });
    assert.equal((await runDistributedCheck(SITE, 'USA')).status, 'UP');
    assert.equal(creditsRemaining(), 0);
    assert.equal(probes.asked.length, 0);
  });
});

describe('content checks', () => {
  it('catches a page that says 200 but shows the wrong thing', async () => {
    site.body = '<h1>Error establishing a database connection</h1>';
    const result = await runDistributedCheck(SITE, 'USA', { expectBody: 'Welcome' });
    assert.equal(result.status, 'DOWN');
    assert.equal(result.regionResults[0].errorType, 'CONTENT');
    assert.equal((await runDistributedCheck(SITE, 'USA', { expectBody: 'database' })).status, 'UP');
  });

  it('accepts a status that is normal for this address', async () => {
    site.status = 401;
    assert.equal((await runDistributedCheck(SITE, 'USA')).status, 'DEGRADED');
    assert.equal((await runDistributedCheck(SITE, 'USA', { acceptStatus: 401 })).status, 'UP');
  });
});

describe('alerts', () => {
  it('retries a broken channel without repeating itself to the working one', async () => {
    await channel({ name: 'broken', target: 'http://127.0.0.1:1/' });
    await channel({ name: 'working' });
    await prisma.$transaction((tx) => queueDeliveries(tx, userId, alert, 'occasion-1'));
    assert.deepEqual(await flushDeliveries(), { sent: 1, failed: 1 });
    await prisma.delivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date() } });
    assert.deepEqual(await flushDeliveries(), { sent: 0, failed: 1 });
    assert.equal(hook.got.length, 1);
    const row = await prisma.delivery.findFirstOrThrow({ where: { channel: { name: 'broken' } } });
    assert.equal(row.attempts, 2);
    assert.ok(row.lastError && row.nextAttemptAt > new Date());
  });

  it('gives up after six tries and says why', async () => {
    hook.status = 500;
    await channel();
    await prisma.$transaction((tx) => queueDeliveries(tx, userId, alert, 'occasion-2'));
    for (let i = 0; i < 7; i += 1) {
      await prisma.delivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date() } });
      await flushDeliveries();
    }
    const row = await prisma.delivery.findFirstOrThrow({ where: { channel: { userId } } });
    assert.equal(row.status, 'FAILED');
    assert.equal(row.attempts, 6);
    assert.match(row.lastError!, /500/);
  });

  it('queues an occasion once however often it is reported', async () => {
    await channel();
    for (let i = 0; i < 3; i += 1) await prisma.$transaction((tx) => queueDeliveries(tx, userId, alert, 'occasion-3'));
    assert.equal(await prisma.delivery.count({ where: { channel: { userId } } }), 1);
  });

  it('sends each message once when many senders run together', async () => {
    await channel();
    for (let i = 0; i < 40; i += 1) await prisma.$transaction((tx) => queueDeliveries(tx, userId, alert, `crowd-${i}`));
    await Promise.all(Array.from({ length: 6 }, () => flushDeliveries()));
    assert.equal(hook.got.length, 40);
  });

  it('finishes an incident whose worker died before telling anyone', async () => {
    await channel();
    const { id } = await monitor();
    const incident = await prisma.incident.create({
      data: { monitorId: id, summary: 'Shop is down', followUp: 'OPENED', timeline: { create: { status: 'INVESTIGATING', message: 'x', createdAt: new Date(Date.now() - 5 * MINUTE) } } },
    });
    assert.equal(await recoverFollowUps(), 1);
    assert.equal(await recoverFollowUps(), 0);
    await flushDeliveries();
    assert.equal(hook.got.length, 1);
    assert.equal((await prisma.incident.findUniqueOrThrow({ where: { id: incident.id } })).followUp, null);
  });

  it('tests one channel only, and reports the real problem', async () => {
    const good = await channel();
    const bad = await channel({ name: 'bad', target: 'http://127.0.0.1:1/' });
    assert.equal(await sendTest(good.id, alert), null);
    assert.equal(hook.got.length, 1);
    assert.ok(await sendTest(bad.id, alert));
    assert.equal(await prisma.delivery.count({ where: { status: 'PENDING', channel: { userId } } }), 0);
  });

  it('does not let a monitor name ping a whole workspace', () => {
    const hostile = { ...alert, monitorName: '<!channel> @everyone' };
    assert.ok(!JSON.stringify(slackMessage(hostile)).includes('<!channel>'));
    assert.deepEqual(discordMessage(hostile).allowed_mentions, { parse: [] });
  });

  it('warns once at each stage of a certificate running out', async () => {
    await channel();
    const m = await monitor({ tlsExpiresAt: new Date(Date.now() + 10 * DAY) });
    await warnAboutCertificate(m);
    await warnAboutCertificate(m);
    assert.equal(await prisma.delivery.count({ where: { channel: { userId } } }), 1);
    await warnAboutCertificate(m, new Date(Date.now() + 4 * DAY));
    assert.equal(await prisma.delivery.count({ where: { channel: { userId } } }), 2);
    await warnAboutCertificate({ ...m, tlsExpiresAt: new Date(Date.now() + 80 * DAY) });
    assert.equal(await prisma.delivery.count({ where: { channel: { userId } } }), 2);
  });
});

describe('cron jobs', () => {
  const job = (extra = {}) => monitor({ kind: 'HEARTBEAT', name: 'Nightly ETL', url: '', interval: 3600, graceSeconds: 300, heartbeatToken: newHeartbeatToken(), nextCheckAt: new Date(Date.now() + HOUR), ...extra });

  it('says nothing while the job keeps reporting in', async () => {
    const m = await job();
    await receivePing(m.heartbeatToken!, 'success', null);
    await runDueChecks(20_000);
    assert.equal((await prisma.monitor.findUniqueOrThrow({ where: { id: m.id } })).status, 'UP');
  });

  it('raises the alarm when a ping is late, and stands down when it arrives', async () => {
    await channel();
    const m = await job();
    await receivePing(m.heartbeatToken!, 'success', null);
    await prisma.monitor.update({ where: { id: m.id }, data: { lastCheckAt: new Date(Date.now() - 2 * HOUR) } });
    await makeDue(m.id);
    await runDueChecks(20_000);
    assert.equal(hook.got[0].event, 'DOWN');
    const incident = await prisma.incident.findFirstOrThrow({ where: { monitorId: m.id } });
    assert.equal((incident.diagnosis as { hypotheses: { kind: string }[] }).hypotheses[0].kind, 'MISSED');

    await receivePing(m.heartbeatToken!, 'success', null);
    await runDueChecks(20_000);
    await recoverFollowUps(-1000);
    await flushDeliveries();
    assert.equal(hook.got.at(-1)!.event, 'RECOVERY');
  });

  it('reports a failure at once, and times a job from start to finish', async () => {
    const m = await job();
    await receivePing(m.heartbeatToken!, 'start', null);
    await new Promise((r) => setTimeout(r, 120));
    await receivePing(m.heartbeatToken!, 'success', null);
    const [bucket] = await prisma.telemetryBucket.findMany({ where: { monitorId: m.id } });
    assert.ok(Object.keys((bucket.regions as { Job: { b: object } }).Job.b).map(Number)[0] > 200, 'about 120 ms');
    const failed = await receivePing(m.heartbeatToken!, 'fail', null);
    assert.ok(typeof failed === 'object' && failed?.openedIncidentId);
  });

  it('ignores a made-up address', async () => assert.equal(await receivePing('nope', 'success', null), null));
});

describe('limits and health', () => {
  it('counts exactly, even when requests arrive together', async () => {
    const key = `t-${Math.random()}`;
    const results = await Promise.all(Array.from({ length: 50 }, () => consume(key, 10, 60_000)));
    assert.equal(results.filter((r) => r.success).length, 10);
    assert.equal((await consume(`${key}-short`, 1, 1)).success, true);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await consume(`${key}-short`, 1, 1)).success, true, 'a new window starts clean');
  });

  it('notices when nobody is running the checks', async () => {
    await monitor({ nextCheckAt: new Date(Date.now() - HOUR) });
    await prisma.systemState.upsert({
      where: { key: 'scheduler' }, create: { key: 'scheduler', value: { ranAt: 'x' } }, update: { value: { ranAt: 'x' } },
    });
    await prisma.$executeRaw`UPDATE "SystemState" SET "updatedAt" = now() at time zone 'utc' - interval '1 hour' WHERE key = 'scheduler'`;
    const sick = await systemHealth();
    assert.equal(sick.ok, false);
    assert.match(sick.problems[0], /Nothing is running the checks/);
    await runDueChecks(20_000);
    assert.equal((await systemHealth()).ok, true);
  });
});
