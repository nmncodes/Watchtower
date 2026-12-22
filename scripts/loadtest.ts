/**
 * pnpm loadtest [monitors]     local Postgres only
 *
 * How long does it take to find out what is due, as the number of monitors
 * grows? Compares reading every monitor (v1) with claiming from the index.
 */
import '../tests/local-only';
import { prisma } from '../lib/prisma';
import { claimDue } from '../lib/schedule';

const MAX = Number(process.argv[2] ?? 100_000);
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function time(run: () => Promise<unknown>, rounds = 5) {
  const taken: number[] = [];
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now();
    await run();
    taken.push(performance.now() - start);
  }
  return median(taken);
}

async function main() {
  await prisma.user.deleteMany({ where: { email: 'load@watchtower.local' } });
  const { id: userId } = await prisma.user.create({ data: { email: 'load@watchtower.local' } });
  console.log('\nFinding 50 due monitors\n\n  monitors      v1: read them all      v2: claim from index');
  let made = 0;
  for (const size of [1_000, 10_000, 100_000, 1_000_000].filter((n) => n <= MAX)) {
    // Only a sliver is due at any moment, as in real life
    await prisma.$executeRaw`
      INSERT INTO "Monitor" ("id", "userId", "name", "url", "status", "interval", "lastCheckAt", "nextCheckAt")
      SELECT 'load-' || i, ${userId}, 'Load ' || i, 'https://load-' || i || '.example/', 'UP', 900,
             now() at time zone 'utc', now() at time zone 'utc' + ((i % 900) + 60) * interval '1 second'
      FROM generate_series(${made + 1}::int, ${size}::int) AS i`;
    made = size;
    await prisma.$executeRaw`ANALYZE "Monitor"`;
    const v1 = await time(async () => {
      const all = await prisma.monitor.findMany({ where: { status: { not: 'PAUSED' } }, include: { dependencies: { select: { id: true } } } });
      return all.filter((m) => !m.lastCheckAt || Date.now() - m.lastCheckAt.getTime() >= m.interval * 1000);
    }, size > 10_000 ? 3 : 5);
    const v2 = await time(async () => {
      await prisma.$executeRaw`UPDATE "Monitor" SET "nextCheckAt" = now() at time zone 'utc' - interval '1 second' WHERE "id" IN (SELECT 'load-' || g FROM generate_series(1, 50) g)`;
      const start = performance.now();
      const got = await claimDue(50);
      if (got.length !== 50) throw new Error(`claimed ${got.length}`);
      return performance.now() - start;
    });
    console.log(`  ${String(size).padStart(8)}   ${`${v1.toFixed(0)} ms`.padStart(20)}   ${`${v2.toFixed(1)} ms`.padStart(22)}`);
  }
  await prisma.user.delete({ where: { id: userId } });
  console.log('\n  (v2 includes making 50 monitors due before each claim)\n');
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
