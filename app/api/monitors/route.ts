import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createHeartbeatSchema, createMonitorSchema, type CreateMonitorInput } from "@/lib/validations";
import { deadlineAfter, newHeartbeatToken } from "@/lib/heartbeat";
import { getCurrentMonitorActor } from "@/lib/session";
import { checkMonitor } from "@/lib/monitor-checker";
import { Prisma } from "@/lib/generated/prisma/client";
import { ownsAllMonitors } from "@/lib/graph-utils";
import { loadStats } from "@/lib/monitor-stats";

const CREATE_DEDUPE_WINDOW_MS = Number(process.env.MONITOR_CREATE_DEDUPE_WINDOW_MS ?? "30000");

function normalizeMonitorUrl(input: string): string {
  const url = new URL(input);
  url.hash = "";
  return url.toString();
}

async function findRecentDuplicateMonitor(userId: string, input: CreateMonitorInput) {
  const safeWindow = Number.isFinite(CREATE_DEDUPE_WINDOW_MS)
    ? Math.max(1_000, CREATE_DEDUPE_WINDOW_MS)
    : 30_000;
  const windowStart = new Date(Date.now() - safeWindow);

  return prisma.monitor.findFirst({
    where: {
      userId,
      name: input.name,
      url: input.url,
      interval: input.interval,
      region: input.region,
      createdAt: { gte: windowStart },
    },
    orderBy: { createdAt: "asc" },
  });
}

// GET /api/monitors
export async function GET() {
  try {
    const actor = await getCurrentMonitorActor();
    if (!actor) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const monitors = await prisma.monitor.findMany({
      where: { userId: actor.userId },
      orderBy: { createdAt: "desc" },
      include: {
        checks: {
          orderBy: { createdAt: "desc" },
          take: 30,
          select: { status: true, responseTime: true, createdAt: true },
        },
        dependencies: { select: { id: true } },
      },
    });
    const stats = await loadStats(monitors);
    return NextResponse.json(monitors.map((m) => ({ ...m, stats: stats.get(m.id) })));
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Failed to fetch monitors" }, { status: 500 });
  }
}

// POST /api/monitors
export async function POST(request: Request) {
  try {
    const actor = await getCurrentMonitorActor();
    if (!actor) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();

    if (body?.kind === "HEARTBEAT") {
      const job = createHeartbeatSchema.safeParse(body);
      if (!job.success) {
        return NextResponse.json(
          { error: "Validation failed", details: job.error.flatten().fieldErrors },
          { status: 400 }
        );
      }
      const { dependencyIds, ...data } = job.data;
      if (!(await ownsAllMonitors(actor.userId, dependencyIds))) {
        return NextResponse.json({ error: "Unknown dependency" }, { status: 400 });
      }
      const heartbeat = await prisma.monitor.create({
        data: {
          ...data,
          url: "",
          userId: actor.userId,
          status: "UP",
          heartbeatToken: newHeartbeatToken(),
          // The first run gets a full interval before anyone worries.
          nextCheckAt: deadlineAfter(new Date(), data),
          dependencies: { connect: dependencyIds.map((id) => ({ id })) },
        },
      });
      return NextResponse.json(heartbeat, { status: 201 });
    }

    const parsed = createMonitorSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const monitorInput: CreateMonitorInput = {
      ...parsed.data,
      name: parsed.data.name.trim(),
      url: normalizeMonitorUrl(parsed.data.url),
    };

    const recentDuplicate = await findRecentDuplicateMonitor(actor.userId, monitorInput);
    if (recentDuplicate) {
      return NextResponse.json(recentDuplicate);
    }

    const { dependencyIds, ...prismaData } = monitorInput;
    if (!(await ownsAllMonitors(actor.userId, dependencyIds))) {
      return NextResponse.json({ error: "Unknown dependency" }, { status: 400 });
    }

    const monitor = await prisma.monitor.create({
      data: { 
        ...prismaData, 
        userId: actor.userId, 
        status: "UP",
        // Checked below, right away. This is the fallback if that is cut short.
        nextCheckAt: new Date(Date.now() + 60_000),
        dependencies: {
          connect: dependencyIds.map((id) => ({ id }))
        }
      },
    });

    // Run initial check immediately
    try {
      await checkMonitor(monitor.id);
    } catch (checkError) {
      console.error("Initial check failed for monitor:", monitor.id, checkError);
    }

    return NextResponse.json(monitor, { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === "P2003") {
        return NextResponse.json(
          { error: "Session is out of date. Please sign in again." },
          { status: 401 }
        );
      }
    }

    console.error("Create monitor error:", error);
    return NextResponse.json({ error: "Failed to create monitor" }, { status: 500 });
  }
}
