import { prisma } from "@/lib/prisma";
import type { MonitorKind, MonitorStatus } from "@/lib/generated/prisma/client";

/**
 * Who is due, and who gets to check them.
 *
 * Due monitors come off an index in the order they fell due, so the cost
 * depends on how many are due and not on how many exist. Rows another worker is
 * already claiming are skipped rather than waited for, so any number of cron
 * calls and schedulers can run at once without checking anything twice.
 *
 * A claim just moves nextCheckAt forward by the lease. Finishing the check
 * moves it to the real next time. If the worker dies, nobody has to clean up:
 * the lease passes and the monitor is due again.
 */
export interface DueMonitor {
  id: string;
  kind: MonitorKind;
  url: string;
  region: string;
  interval: number;
  status: MonitorStatus;
  suspect: boolean;
  expectBody: string | null;
  acceptStatus: number | null;
  lastCheckAt: Date | null;
}

export const LEASE_MS = Number(process.env.CHECK_LEASE_MS ?? 120_000);

export async function claimDue(limit: number, now = new Date()): Promise<DueMonitor[]> {
  const until = new Date(now.getTime() + LEASE_MS);
  return prisma.$queryRaw<DueMonitor[]>`
    UPDATE "Monitor" AS m
    SET "nextCheckAt" = ${until}
    FROM (
      SELECT "id" FROM "Monitor"
      WHERE "nextCheckAt" <= ${now}
      ORDER BY "nextCheckAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) AS due
    WHERE m."id" = due."id"
    RETURNING m."id", m."kind", m."url", m."region", m."interval", m."status", m."suspect",
              m."expectBody", m."acceptStatus", m."lastCheckAt"`;
}

/** Checks per hour across distinct active URLs; what the probe planner budgets for. */
export async function probeDemandPerHour(): Promise<number> {
  const [row] = await prisma.$queryRaw<{ demand: number | null }[]>`
    SELECT SUM(per_hour)::float8 AS demand FROM (
      SELECT MAX(3600.0 / GREATEST("interval", 30)) AS per_hour
      FROM "Monitor" WHERE "nextCheckAt" IS NOT NULL AND "kind" = 'HTTP' GROUP BY "url"
    ) AS urls`;
  return row?.demand ?? 0;
}

/** Spreads monitors created together, so they do not all fall due in the same second. */
export function nextDue(at: Date, intervalSeconds: number, random: () => number = Math.random): Date {
  const jitter = Math.min(15, intervalSeconds * 0.05) * random();
  return new Date(at.getTime() + (intervalSeconds + jitter) * 1000);
}
