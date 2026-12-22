/**
 * pnpm chaos [seconds]     local Postgres only
 *
 * Runs three checkers at once against sites that keep going down and coming
 * back, and kills a random checker with SIGKILL about once a second. Then
 * counts: was every outage announced? Was every recovery? Is history intact?
 */
import '../tests/local-only';
import { fork, type ChildProcess } from 'node:child_process';
import http from 'node:http';

Object.assign(process.env, {
  GLOBALPING_ENABLED: 'false', CHECK_LEASE_MS: '1500', DELIVERY_LEASE_MS: '1500', FOLLOW_UP_GRACE_MS: '1500',
});

const SITES = 12;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function checker() {
  const { runDueChecks } = await import('../lib/monitor-checker');
  for (;;) {
    await runDueChecks(3_000).catch(() => undefined);
    await sleep(50);
  }
}

async function main(seconds: number) {
  const { prisma } = await import('../lib/prisma');
  const { runDueChecks } = await import('../lib/monitor-checker');
  await prisma.user.deleteMany({ where: { email: 'chaos@watchtower.local' } });
  await prisma.monitor.updateMany({ data: { nextCheckAt: null } });
  const { id: userId } = await prisma.user.create({ data: { email: 'chaos@watchtower.local' } });

  const down = new Set<number>();
  const got = new Map<string, number>();
  const site = http.createServer((req, res) => {
    res.statusCode = down.has(Number(req.url!.slice(2))) ? 500 : 200;
    res.end('ok');
  }).listen(4570, '127.0.0.1');
  const hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      // The receiver is flaky too
      if (Math.random() < 0.2) { res.statusCode = 503; res.end(); return; }
      const { event, monitor } = JSON.parse(body);
      got.set(`${event} ${monitor.name}`, (got.get(`${event} ${monitor.name}`) ?? 0) + 1);
      res.end();
    });
  }).listen(4571, '127.0.0.1');

  await prisma.notificationChannel.create({ data: { userId, type: 'WEBHOOK', name: 'hook', target: 'http://127.0.0.1:4571/' } });
  for (let i = 0; i < SITES; i += 1) {
    await prisma.monitor.create({ data: { userId, name: `site-${i}`, url: `http://127.0.0.1:4570/s${i}`, interval: 1, status: 'UP' } });
  }

  const start = () => fork(__filename, ['--checker'], { execArgv: process.execArgv, env: process.env, stdio: 'ignore' });
  const crew: ChildProcess[] = [start(), start(), start()];
  let kills = 0;
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await sleep(500 + Math.random() * 900);
    const victim = Math.floor(Math.random() * crew.length);
    crew[victim].kill('SIGKILL');
    crew[victim] = start();
    kills += 1;
    const n = Math.floor(Math.random() * SITES);
    if (down.has(n)) down.delete(n);
    else down.add(n);
  }
  crew.forEach((c) => c.kill('SIGKILL'));
  down.clear();

  // One ordinary checker, allowed to finish
  for (let i = 0; i < 12; i += 1) {
    await sleep(1000);
    await prisma.delivery.updateMany({ where: { status: 'PENDING' }, data: { nextAttemptAt: new Date() } });
    await runDueChecks(4_000);
  }

  const incidents = await prisma.incident.findMany({ where: { monitor: { userId } }, include: { monitor: { select: { name: true } } } });
  const deliveries = await prisma.delivery.findMany({ where: { channel: { userId } } });
  const sentFor = (kind: string, id: string) => deliveries.filter((d) => d.dedupeKey.startsWith(`${kind}:${id}:`) && d.status === 'SENT').length;
  const silent = incidents.filter((i) => sentFor('down', i.id) !== 1);
  const unresolved = incidents.filter((i) => sentFor('recovery', i.id) !== 1);
  const owed = incidents.filter((i) => i.followUp !== null);
  const received = [...got.values()].reduce((a, b) => a + b, 0);
  const holes = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (
      SELECT "endedAt", lead("startedAt") OVER (PARTITION BY "monitorId" ORDER BY "startedAt") AS next
      FROM "StatusInterval" WHERE "monitorId" IN (SELECT "id" FROM "Monitor" WHERE "userId" = ${userId})
    ) t WHERE next IS NOT NULL AND "endedAt" IS DISTINCT FROM next`;

  console.log(`\n  checkers killed with SIGKILL     ${kills}`);
  console.log(`  outages recorded                 ${incidents.length}`);
  console.log(`  outages nobody was told about    ${silent.length}`);
  console.log(`  recoveries nobody was told about ${unresolved.length}`);
  console.log(`  unfinished incidents             ${owed.length}`);
  console.log(`  gaps or overlaps in history      ${holes[0].n}`);
  console.log(`  repeated messages                ${received - deliveries.filter((d) => d.status === 'SENT').length} of ${received}\n`);

  await prisma.user.delete({ where: { id: userId } });
  site.close();
  hook.close();
  const failed = silent.length + unresolved.length + owed.length + holes[0].n > 0 || !incidents.length;
  process.exit(failed ? 1 : 0);
}

if (process.argv[2] === '--checker') void checker();
else void main(Number(process.argv[2] ?? 45));
