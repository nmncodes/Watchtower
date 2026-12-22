import { NextResponse } from "next/server";
import { checkMonitor } from "@/lib/monitor-checker";
import { prisma } from "@/lib/prisma";
import { getCurrentMonitorActor } from "@/lib/session";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  QUEUE_ENABLED,
  getMonitorChecksQueue,
} from "@/lib/queue";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const actor = await getCurrentMonitorActor();
    if (!actor) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Role-based Rate Limiting on "Check Now":
    // ADMIN has unlimited manual checks.
    // Regular users are rate-limited to 1 check every 15 minutes (900,000 ms).
    if (actor.role !== "ADMIN") {
      const rateLimit = await checkRateLimit(1, 15 * 60_000, `manual-check-${actor.userId}`);
      if (!rateLimit.success) {
        return NextResponse.json(
          { error: "Rate limit exceeded. Regular users can trigger a manual check once every 15 minutes." },
          { status: 429 }
        );
      }
    }

    const monitor = await prisma.monitor.findFirst({
      where: { id, userId: actor.userId },
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    if (monitor.kind === "HEARTBEAT") {
      return NextResponse.json({ error: "A cron job reports in by itself. There is nothing to check." }, { status: 400 });
    }

    // ── Queue path: enqueue and return 202 ──
    if (QUEUE_ENABLED) {

      const queue = getMonitorChecksQueue();
      await queue.add('manual-check', {
        monitorId: monitor.id,
        kind: monitor.kind,
        url: monitor.url,
        region: monitor.region,
        interval: monitor.interval,
        suspect: true,
        expectBody: monitor.expectBody,
        acceptStatus: monitor.acceptStatus,
      }, {
        removeOnComplete: true,
        removeOnFail: true,
      });

      return NextResponse.json(
        { message: "Check enqueued", monitorId: monitor.id },
        { status: 202 }
      );
    }

    // ── Legacy synchronous path ──
    const result = await checkMonitor(id);
    if (!result) {
      return NextResponse.json(
        { error: "Monitor not found or paused" },
        { status: 404 }
      );
    }
    return NextResponse.json(result);
  } catch (error) {
    console.error("Manual check failed:", error);
    return NextResponse.json({ error: "Check failed" }, { status: 500 });
  }
}
