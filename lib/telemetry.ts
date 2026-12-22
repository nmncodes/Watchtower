import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/lib/generated/prisma/client";
import {
  bucketStart,
  DAY,
  GRAIN_MS,
  mergeCells,
  regrain,
  TIERS,
  type Bucket,
  type Cells,
  type Fleet,
  type Grain,
  type Service,
} from "@/lib/engine";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

/** History loaded ahead of the visible range, to know what "usual" looks like. */
const LEAD_MS = 3 * DAY;

export interface FleetQuery {
  userId: string;
  from: Date;
  to?: Date;
  grain?: Grain;
  /** restrict to these monitors */
  ids?: string[];
  /** skip the lead-in; used for incremental refreshes */
  withoutLead?: boolean;
}

/**
 * Reads a user's monitors into the shape the engine works on. Buckets from
 * every storage tier are folded into the requested grain, and the lead-in is
 * sent hourly because baselines do not need more detail than that.
 */
export async function loadFleet(query: FleetQuery): Promise<Fleet> {
  const to = query.to ?? new Date();
  const grain = query.grain ?? "M15";
  const viewFrom = bucketStart(query.from.getTime(), grain);
  const readFrom = query.withoutLead ? viewFrom : bucketStart(viewFrom - LEAD_MS, "H1");

  const monitors = await prisma.monitor.findMany({
    where: { userId: query.userId, ...(query.ids ? { id: { in: query.ids } } : {}) },
    orderBy: { createdAt: "asc" },
    include: { dependencies: { select: { id: true } } },
  });
  const ids = monitors.map((m) => m.id);

  const [rows, intervals, incidents, deploys] = await Promise.all([
    prisma.telemetryBucket.findMany({
      where: {
        monitorId: { in: ids },
        OR: (["M15", "H1", "D1"] as const).map((g) => ({
          grain: g,
          start: { gte: new Date(readFrom - (GRAIN_MS[g] - GRAIN_MS.M15)), lte: to },
        })),
      },
      orderBy: { start: "asc" },
    }),
    prisma.statusInterval.findMany({
      where: {
        monitorId: { in: ids },
        startedAt: { lte: to },
        // At least 60 days whatever the view: a 30-day error budget is needed at
        // every moment the War Room can scrub back to.
        OR: [{ endedAt: null }, { endedAt: { gte: new Date(Math.min(readFrom, to.getTime() - 60 * DAY)) } }],
      },
      orderBy: { startedAt: "asc" },
    }),
    prisma.incident.findMany({
      where: {
        monitorId: { in: ids },
        startedAt: { lte: to },
        OR: [{ resolvedAt: null }, { resolvedAt: { gte: new Date(viewFrom) } }],
      },
      orderBy: { startedAt: "asc" },
    }),
    prisma.deploy.findMany({
      where: { monitorId: { in: ids }, deployedAt: { gte: new Date(readFrom), lte: to } },
      orderBy: { deployedAt: "asc" },
    }),
  ]);
  const rowsOf = groupBy(rows, (r) => r.monitorId);
  const intervalsOf = groupBy(intervals, (i) => i.monitorId);

  const services: Service[] = monitors.map((m) => {
    const buckets: Bucket[] = (rowsOf.get(m.id) ?? []).map((r) => ({ t: r.start.getTime(), checks: r.checks, regions: r.regions as unknown as Cells }));
    return {
      id: m.id,
      kind: m.kind,
      name: m.name,
      url: m.url,
      host: m.kind === "HEARTBEAT" ? `job:${m.id}` : hostOf(m.url),
      intervalMs: m.interval * 1000,
      sloTarget: m.sloTarget,
      latencyObjectiveMs: m.latencyObjectiveMs,
      dependsOn: m.dependencies.map((d) => d.id),
      tlsExpiresAt: m.tlsExpiresAt?.getTime() ?? null,
      lastCheckAt: m.lastCheckAt?.getTime() ?? null,
      paused: m.status === "PAUSED",
      intervals: (intervalsOf.get(m.id) ?? []).map((i) => ({ status: i.status, from: i.startedAt.getTime(), to: i.endedAt?.getTime() ?? null })),
      buckets: [
        ...regrain(buckets.filter((b) => b.t < viewFrom), "H1"),
        ...regrain(buckets.filter((b) => b.t >= viewFrom), grain),
      ],
    };
  });

  return {
    now: to.getTime(),
    from: viewFrom,
    grain,
    services,
    incidents: incidents.map((i) => ({
      id: i.id,
      serviceId: i.monitorId,
      startedAt: i.startedAt.getTime(),
      resolvedAt: i.resolvedAt?.getTime() ?? null,
      summary: i.summary ?? "Incident",
    })),
    deploys: deploys.map((d) => ({ id: d.id, serviceId: d.monitorId, at: d.deployedAt.getTime(), version: d.version, url: d.url })),
  };
}

/**
 * Folds aged buckets into the next tier. Sketches merge exactly, so this loses
 * time resolution and nothing else. Each group is merged and deleted in one
 * transaction: a crash halfway leaves the data either old or new, never both.
 */
export async function compactTelemetry(now = new Date(), maxGroups = 200): Promise<number> {
  let compacted = 0;
  for (const tier of TIERS) {
    const cut = new Date(bucketStart(now.getTime() - tier.afterMs, tier.to));
    const aged = await prisma.telemetryBucket.findMany({
      where: { grain: tier.from, start: { lt: cut } },
      orderBy: { start: "asc" },
      take: 5000,
    });
    if (!aged.length) continue;

    const groups = new Map<string, typeof aged>();
    for (const row of aged) {
      const key = `${row.monitorId}|${bucketStart(row.start.getTime(), tier.to)}`;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }

    for (const [key, rows] of [...groups].slice(0, maxGroups)) {
      const [monitorId, start] = key.split("|");
      const target = { monitorId, grain: tier.to, start: new Date(Number(start)) };
      const merged = await prisma.$transaction(async (tx) => {
        const existing = await tx.telemetryBucket.findUnique({ where: { monitorId_grain_start: target } });
        const regions = structuredClone(existing?.regions ?? {}) as unknown as Cells;
        for (const row of rows) mergeCells(regions, row.regions as unknown as Cells);
        const json = regions as unknown as Prisma.InputJsonValue;
        const checks = rows.reduce((sum, r) => sum + r.checks, existing?.checks ?? 0);
        const { count } = await tx.telemetryBucket.deleteMany({
          where: { monitorId, grain: tier.from, start: { in: rows.map((r) => r.start) } },
        });
        // Another worker got here first; let its version stand.
        if (count !== rows.length) throw new Error("Bucket group changed during compaction");
        await tx.telemetryBucket.upsert({
          where: { monitorId_grain_start: target },
          create: { ...target, checks, regions: json },
          update: { checks, regions: json },
        });
        return true;
      }).catch((error: unknown) => {
        console.warn(`[telemetry] Skipped a bucket group: ${error instanceof Error ? error.message : error}`);
        return false;
      });
      if (merged) compacted += rows.length;
    }
  }
  return compacted;
}

export const RANGES = { "24h": DAY, "3d": 3 * DAY, "7d": 7 * DAY, "30d": 30 * DAY, "90d": 90 * DAY } as const;
export type RangeKey = keyof typeof RANGES;

export function parseRange(value: string | null, fallback: RangeKey = "24h"): RangeKey {
  return value && value in RANGES ? (value as RangeKey) : fallback;
}

export function grainFor(range: RangeKey): Grain {
  if (range === "24h" || range === "3d") return "M15";
  return range === "90d" ? "D1" : "H1";
}
