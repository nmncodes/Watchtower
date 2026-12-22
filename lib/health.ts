import { prisma } from "@/lib/prisma";
import { STATE, readState } from "@/lib/system-state";
import { MINUTE } from "@/lib/engine";
import { clockIsWarmingUp, clockOff, ensureClock } from "@/lib/scheduler";

export interface SystemHealth {
  ok: boolean;
  /** what is wrong, in words; empty when all is well */
  problems: string[];
  databaseMs: number;
  schedulerRanAt: string | null;
  overdue: number;
  oldestOverdueMinutes: number;
  alertsWaiting: number;
  alertsFailed24h: number;
}

const SCHEDULER_SILENT_MS = 15 * MINUTE;
const OVERDUE_MS = 10 * MINUTE;

/** Who watches the watcher? Point a second, unrelated monitor at /api/health?deep=1. */
export async function systemHealth(now = new Date()): Promise<SystemHealth> {
  ensureClock();
  const started = performance.now();
  await prisma.$queryRaw`SELECT 1`;
  const databaseMs = Math.round(performance.now() - started);

  const [scheduler, late, watched, alertsWaiting, alertsFailed24h] = await Promise.all([
    readState<{ ranAt: string }>(STATE.scheduler),
    prisma.monitor.aggregate({ where: { nextCheckAt: { lt: new Date(now.getTime() - OVERDUE_MS) } }, _count: true, _min: { nextCheckAt: true } }),
    prisma.monitor.count({ where: { nextCheckAt: { not: null } } }),
    prisma.delivery.count({ where: { status: "PENDING", createdAt: { lt: new Date(now.getTime() - 5 * MINUTE) } } }),
    prisma.delivery.count({ where: { status: "FAILED", event: { not: "TEST" }, createdAt: { gte: new Date(now.getTime() - 24 * 60 * MINUTE) } } }),
  ]);

  const oldest = late._min.nextCheckAt;
  const oldestOverdueMinutes = oldest ? Math.round((now.getTime() - oldest.getTime()) / MINUTE) : 0;
  const silentFor = scheduler ? now.getTime() - scheduler.updatedAt.getTime() : Infinity;

  const problems: string[] = [];
  const stopped = watched > 0 && silentFor > SCHEDULER_SILENT_MS;
  if (clockIsWarmingUp()) {
    // The first round is still catching up. Give it a moment before complaining.
  } else if (stopped) {
    problems.push(
      clockOff
        ? `Nothing is running the checks. ${clockOff}`
        : "Checks have stopped. The server log says why, on the lines that start with [scheduler]."
    );
  } else if (late._count > 0) problems.push(`Checks are running late: ${late._count} are more than 10 minutes overdue.`);
  if (alertsWaiting > 0) problems.push(`${alertsWaiting} ${alertsWaiting === 1 ? "alert has" : "alerts have"} been waiting more than 5 minutes to be delivered.`);

  return {
    ok: problems.length === 0,
    problems,
    databaseMs,
    schedulerRanAt: scheduler?.value.ranAt ?? null,
    overdue: late._count,
    oldestOverdueMinutes,
    alertsWaiting,
    alertsFailed24h,
  };
}
