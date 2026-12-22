import { prisma } from "@/lib/prisma";
import {
  budgetStatus,
  bucketStart,
  collapse,
  DAY,
  maxSilence,
  quantile,
  regrain,
  statusAt,
  summarize,
  HOUR,
  type Bucket,
  type Cells,
  type Interval,
} from "@/lib/engine";

export interface MonitorStats {
  /** share of watched time not DOWN over 30 days; null if never watched */
  uptime30d: number | null;
  /** 1 = untouched, 0 = used up */
  budgetRemaining: number | null;
  p50: number | null;
  p95: number | null;
  /** hourly p50 over the last 24 hours, null where nothing answered */
  spark: (number | null)[];
}

type MonitorRow = { id: string; interval: number; sloTarget: number; lastCheckAt: Date | null };

export function watchedUntilOf(monitor: MonitorRow, now: number): number {
  if (!monitor.lastCheckAt) return now;
  return Math.min(now, monitor.lastCheckAt.getTime() + maxSilence(monitor.interval * 1000));
}

export async function loadIntervals(ids: string[], from: Date): Promise<Map<string, Interval[]>> {
  const rows = await prisma.statusInterval.findMany({
    where: { monitorId: { in: ids }, OR: [{ endedAt: null }, { endedAt: { gte: from } }] },
    orderBy: { startedAt: "asc" },
  });
  const byMonitor = new Map<string, Interval[]>(ids.map((id) => [id, []]));
  for (const row of rows) {
    byMonitor.get(row.monitorId)!.push({
      status: row.status,
      from: row.startedAt.getTime(),
      to: row.endedAt?.getTime() ?? null,
    });
  }
  return byMonitor;
}

/** The numbers shown beside each monitor in lists. */
export async function loadStats(monitors: MonitorRow[]): Promise<Map<string, MonitorStats>> {
  const now = Date.now();
  const ids = monitors.map((m) => m.id);
  const sparkFrom = bucketStart(now, "H1") - 23 * HOUR;
  const [intervals, rows] = await Promise.all([
    loadIntervals(ids, new Date(now - 30 * DAY)),
    prisma.telemetryBucket.findMany({
      where: { monitorId: { in: ids }, grain: "M15", start: { gte: new Date(sparkFrom) } },
    }),
  ]);

  const buckets = new Map<string, Bucket[]>(ids.map((id) => [id, []]));
  for (const row of rows) {
    buckets.get(row.monitorId)!.push({ t: row.start.getTime(), checks: row.checks, regions: row.regions as unknown as Cells });
  }

  return new Map(
    monitors.map((monitor) => {
      const own = intervals.get(monitor.id)!;
      const until = watchedUntilOf(monitor, now);
      const hourly = regrain(buckets.get(monitor.id)!, "H1");
      const day = collapse(hourly, sparkFrom, now + 1);
      return [
        monitor.id,
        {
          uptime30d: summarize(own, now - 30 * DAY, now, until).ratio,
          budgetRemaining: own.length ? budgetStatus(own, monitor.sloTarget, now, until).remaining : null,
          p50: quantile(day.b, 0.5),
          p95: quantile(day.b, 0.95),
          spark: Array.from({ length: 24 }, (_, i) => {
            const t = sparkFrom + i * HOUR;
            return quantile(collapse(hourly, t, t + 1).b, 0.5);
          }),
        },
      ];
    })
  );
}

export interface DaySlot {
  from: number;
  status: "UP" | "DEGRADED" | "DOWN" | "UNKNOWN";
  downMs: number;
}

/** Splits a window into equal slots, each showing the worst thing that happened in it. */
export function uptimeSlots(intervals: Interval[], from: number, to: number, count: number, until: number): DaySlot[] {
  const width = (to - from) / count;
  return Array.from({ length: count }, (_, i) => {
    const start = from + i * width;
    const slot = summarize(intervals, start, start + width, until);
    const status =
      slot.downMs > 0 ? "DOWN"
      : slot.degradedMs > 0 ? "DEGRADED"
      : slot.upMs > 0 ? "UP"
      : statusAt(intervals, start, until) === "UP" ? "UP"
      : "UNKNOWN";
    return { from: start, status, downMs: slot.downMs };
  });
}
