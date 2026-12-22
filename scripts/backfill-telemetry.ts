/**
 * pnpm backfill            show what would be written
 * pnpm backfill --write    write it
 *
 * Rebuilds the status timeline and latency buckets from existing Check rows, so
 * past uptime becomes correct too. This works even for history recorded with
 * MONITOR_WRITE_ONLY_ON_CHANGE, because the rows it did keep are exactly the
 * status changes. Existing rows are only read. Safe to run more than once.
 */
import 'dotenv/config';
import { prisma } from '../lib/prisma';
import type { Prisma } from '../lib/generated/prisma/client';
import { addCheck, bucketStart, formatUptime, summarize, type Bucket, type ErrorKind, type Interval } from '../lib/engine';

const write = process.argv.includes('--write');

async function main() {
  const monitors = await prisma.monitor.findMany({ orderBy: { createdAt: 'asc' } });
  console.log(`${monitors.length} monitors. ${write ? 'Writing.' : 'Dry run: add --write to save.'}\n`);

  for (const monitor of monitors) {
    const [first, firstBucket] = await Promise.all([
      prisma.statusInterval.findFirst({ where: { monitorId: monitor.id }, orderBy: { startedAt: 'asc' } }),
      prisma.telemetryBucket.findFirst({ where: { monitorId: monitor.id }, orderBy: { start: 'asc' } }),
    ]);
    // Live data wins. Only fill in what came before it.
    const cutoff = first?.startedAt ?? new Date();
    const checks = await prisma.check.findMany({
      where: { monitorId: monitor.id, createdAt: { lt: cutoff } },
      orderBy: { createdAt: 'asc' },
      include: { regionResults: true },
    });
    if (!checks.length) {
      console.log(`  ${monitor.name}: nothing to backfill`);
      continue;
    }

    const intervals: Interval[] = [];
    const buckets = new Map<number, Bucket>();
    for (const check of checks) {
      const at = check.createdAt.getTime();
      const last = intervals[intervals.length - 1];
      if (!last || last.status !== check.status) {
        if (last) last.to = at;
        intervals.push({ status: check.status, from: at, to: null });
      }

      const t = bucketStart(at, 'M15');
      if (firstBucket && t >= firstBucket.start.getTime()) continue;
      const bucket = buckets.get(t) ?? { t, checks: 0, regions: {} };
      bucket.checks += 1;
      addCheck(bucket.regions, {
        at,
        status: check.status,
        probes: check.regionResults.map((r) => ({
          region: r.region,
          status: r.status,
          ms: r.responseTime,
          code: r.code,
          error: r.errorType === 'NONE' ? null : (r.errorType as ErrorKind),
        })),
      });
      buckets.set(t, bucket);
    }
    const last = intervals[intervals.length - 1];
    if (first) last.to = cutoff.getTime();

    const end = monitor.lastCheckAt?.getTime() ?? last.from;
    const fixed = summarize(intervals, checks[0].createdAt.getTime(), first ? cutoff.getTime() : end).ratio;
    const naive = checks.filter((c) => c.status === 'UP').length / checks.length;
    console.log(`  ${monitor.name}: ${checks.length} rows, uptime was shown as ${formatUptime(naive)}, really ${formatUptime(fixed)}`);

    if (!write) continue;
    await prisma.$transaction([
      prisma.statusInterval.createMany({
        data: intervals.map((i) => ({
          monitorId: monitor.id, status: i.status, startedAt: new Date(i.from), endedAt: i.to === null ? null : new Date(i.to),
        })),
        skipDuplicates: true,
      }),
      prisma.telemetryBucket.createMany({
        data: [...buckets.values()].map((b) => ({
          monitorId: monitor.id, grain: 'M15' as const, start: new Date(b.t), checks: b.checks, regions: b.regions as unknown as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      }),
    ]);
  }
  console.log(write ? '\nDone.' : '\nNothing was written.');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
