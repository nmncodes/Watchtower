import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUserId } from "@/lib/session";
import {
  budgetStatus,
  collapse,
  diagnose,
  latencyShift,
  quantile,
  countOf,
  regrain,
  serviceStatus,
  summarize,
  usualCell,
  watchedUntil,
  PHASE_NAMES,
  HOUR,
} from "@/lib/engine";
import { grainFor, loadFleet, parseRange, RANGES } from "@/lib/telemetry";
import { uptimeSlots } from "@/lib/monitor-stats";

/** GET /api/monitors/:id/telemetry?range=24h|7d|30d|90d */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const range = parseRange(new URL(req.url).searchParams.get("range"));
  const now = Date.now();
  const from = now - RANGES[range];

  try {
    const monitor = await prisma.monitor.findFirst({ where: { id, userId }, select: { id: true } });
    if (!monitor) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });

    // The diagnosis needs its neighbours; the charts need only this monitor.
    const [own, recent, alerts] = await Promise.all([
      loadFleet({ userId, ids: [id], from: new Date(from), grain: grainFor(range), withoutLead: true }),
      loadFleet({ userId, from: new Date(now - 6 * HOUR) }),
      prisma.burnAlert.findMany({ where: { monitorId: id, resolvedAt: null } }),
    ]);
    const service = own.services[0];
    const until = watchedUntil(service, now);
    const total = collapse(service.buckets, 0, Infinity);
    const nearby = recent.services.find((s) => s.id === id)!;
    const recentWindow = Math.max(HOUR, 4 * service.intervalMs);
    const regionNames = [...new Set(service.buckets.flatMap((b) => Object.keys(b.regions)))].sort();

    return NextResponse.json({
      range,
      uptime: summarize(service.intervals, from, now, until),
      slots: uptimeSlots(service.intervals, from, now, range === "24h" ? 96 : range === "7d" ? 84 : 90, until),
      latency: {
        p50: quantile(total.b, 0.5),
        p95: quantile(total.b, 0.95),
        p99: quantile(total.b, 0.99),
        samples: countOf(total.b),
      },
      series: regrain(service.buckets, grainFor(range)).map((bucket) => {
        const cell = collapse([bucket], bucket.t, bucket.t + 1);
        return { t: bucket.t, p50: quantile(cell.b, 0.5), p95: quantile(cell.b, 0.95), failed: cell.d, probes: cell.n };
      }),
      regions: regionNames.map((name) => {
        const cell = collapse(nearby.buckets, now - recentWindow, now + 1, name);
        const shift = latencyShift(nearby, now, name);
        return {
          name,
          probes: cell.n,
          failed: cell.d,
          p50: quantile(cell.b, 0.5),
          usual: quantile(usualCell(nearby, now - recentWindow, name).b, 0.5),
          slow: shift?.significant ?? false,
        };
      }),
      phases: total.pn ? PHASE_NAMES.map((name, i) => ({ name, ms: Math.round(total.p![i] / total.pn!) })) : null,
      budget: service.intervals.length ? budgetStatus(service.intervals, service.sloTarget, now, until) : null,
      latencyObjectiveMs: service.latencyObjectiveMs,
      tlsExpiresAt: service.tlsExpiresAt,
      status: serviceStatus(service, now),
      diagnosis: diagnose(recent, id, now),
      deploys: (own.deploys ?? []).slice(-8).reverse(),
      names: Object.fromEntries(recent.services.map((s) => [s.id, s.name])),
      alerts: alerts.map((a) => ({ kind: a.kind, policy: a.policy, burnRate: a.burnRate, startedAt: a.startedAt })),
    });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Failed to load telemetry" }, { status: 500 });
  }
}
