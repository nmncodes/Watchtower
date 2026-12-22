/**
 * pnpm seed:demo [email]
 *
 * Fills a LOCAL database with the simulated fleet, through the same shapes the
 * live ingest writes. Sign in with the printed credentials to see the War Room
 * on real rows. Refuses to run against anything but localhost.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { prisma } from '../lib/prisma';
import type { Prisma } from '../lib/generated/prisma/client';
import { DAY, diagnose, MINUTE } from '../lib/engine';
import { addCheck } from '../lib/engine';
import { demoDeploys, demoFaults, simulateFleet } from '../lib/engine/simulate';
import { newHeartbeatToken } from '../lib/heartbeat';

const host = new URL(process.env.DATABASE_URL ?? 'postgresql://none').hostname;
if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
  console.error(`Refusing to seed ${host}. Point DATABASE_URL at a local Postgres.`);
  process.exit(1);
}

const email = process.argv[2] ?? 'demo@watchtower.local';
const password = 'watchtower-demo';

async function main() {
  await prisma.user.deleteMany({ where: { email } });
  const user = await prisma.user.create({ data: { email, name: 'Demo', password: await bcrypt.hash(password, 10) } });

  const now = Date.now();
  const fleet = simulateFleet({ from: now - 7 * DAY + 20 * MINUTE, to: now, stepMs: 5 * MINUTE, faults: demoFaults(now), deploys: demoDeploys(now) });
  const ids = new Map<string, string>();

  for (const s of fleet.services) {
    const last = s.intervals[s.intervals.length - 1];
    const monitor = await prisma.monitor.create({
      data: {
        userId: user.id, name: s.name, url: s.url, interval: s.intervalMs / 1000, region: 'USA',
        status: last.status === 'UNKNOWN' ? 'UP' : last.status, lastCheckAt: new Date(s.lastCheckAt!),
        // These addresses do not exist, so never actually check them
        nextCheckAt: new Date(now + 30 * DAY), latencyObjectiveMs: s.latencyObjectiveMs, tlsExpiresAt: new Date(now + 60 * DAY), createdAt: new Date(fleet.from),
        dependencies: { connect: s.dependsOn.map((id) => ({ id: ids.get(id)! })) },
        intervals: { create: s.intervals.map((i) => ({ status: i.status, startedAt: new Date(i.from), endedAt: i.to === null ? null : new Date(i.to) })) },
      },
    });
    ids.set(s.id, monitor.id);
    await prisma.telemetryBucket.createMany({
      data: s.buckets.map((b) => ({
        monitorId: monitor.id, grain: 'M15' as const, start: new Date(b.t), checks: b.checks, regions: b.regions as unknown as Prisma.InputJsonValue,
      })),
    });
  }

  await prisma.deploy.createMany({
    data: demoDeploys(now).map((d) => ({ userId: user.id, monitorId: ids.get(d.serviceId)!, version: d.version, deployedAt: new Date(d.at) })),
  });

  // A nightly job that has quietly been getting slower
  const etl = await prisma.monitor.create({
    data: {
      userId: user.id, kind: 'HEARTBEAT', name: 'Hourly sales ETL', url: '', interval: 3600, graceSeconds: 900, heartbeatToken: newHeartbeatToken(),
      status: 'UP', lastCheckAt: new Date(now - 20 * MINUTE), nextCheckAt: new Date(now + 55 * MINUTE), sloTarget: 99, createdAt: new Date(fleet.from),
      dependencies: { connect: [{ id: ids.get('orders-db')! }] },
      intervals: { create: [{ status: 'UP', startedAt: new Date(fleet.from) }] },
    },
  });
  await prisma.telemetryBucket.createMany({
    data: Array.from({ length: 160 }, (_, i) => {
      const at = Math.floor((now - 20 * MINUTE - i * 60 * MINUTE) / (15 * MINUTE)) * 15 * MINUTE;
      const ms = 95_000 + 20_000 * Math.sin(i * 1.7) + Math.max(0, 40 - i) * 2_000;
      return {
        monitorId: etl.id, grain: 'M15' as const, start: new Date(at), checks: 1,
        regions: addCheck({}, { at, status: 'UP', probes: [{ region: 'Job', status: 'UP', ms, code: null, error: null }] }) as unknown as Prisma.InputJsonValue,
      };
    }),
  });

  for (const incident of fleet.incidents) {
    const found = diagnose(fleet, incident.serviceId, (incident.resolvedAt ?? now) - 1);
    const rootId = found ? ids.get(found.rootId)! : null;
    await prisma.incident.create({
      data: {
        monitorId: ids.get(incident.serviceId)!, summary: incident.summary, status: incident.resolvedAt ? 'RESOLVED' : 'INVESTIGATING',
        startedAt: new Date(incident.startedAt), resolvedAt: incident.resolvedAt ? new Date(incident.resolvedAt) : null,
        ...(found
          ? {
              diagnosis: {
                ...found, serviceId: ids.get(found.serviceId), rootId, blastRadius: found.blastRadius.map((id) => ids.get(id)),
                suppressedBy: found.rootId === incident.serviceId ? null : rootId,
                rootName: fleet.services.find((s) => s.id === found.rootId)!.name,
              } as unknown as Prisma.InputJsonValue,
            }
          : {}),
        timeline: {
          create: [
            { status: 'INVESTIGATING', message: 'Down from 5 of 5 regions, 2 checks in a row.', createdAt: new Date(incident.startedAt + 5 * MINUTE) },
            ...(found ? [{ status: 'INVESTIGATING' as const, message: `Likely cause: ${found.hypotheses[0].title}.`, createdAt: new Date(incident.startedAt + 5 * MINUTE + 1000) }] : []),
            ...(incident.resolvedAt ? [{ status: 'RESOLVED' as const, message: 'Back up from 5 of 5 regions.', createdAt: new Date(incident.resolvedAt) }] : []),
          ],
        },
      },
    });
  }

  await prisma.statusPage.create({
    data: { userId: user.id, slug: 'lantern', title: 'Lantern status', description: 'Live status of the Lantern ticket shop', monitorIds: [...ids.values()] },
  });
  console.log(`Seeded ${fleet.services.length} services and ${fleet.incidents.length} incidents.\nSign in as ${email} with password ${password}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
