import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { updateMonitorSchema } from "@/lib/validations";
import { getCurrentMonitorActor } from "@/lib/session";
import { detectCycle, ownsAllMonitors } from "@/lib/graph-utils";
import { deadlineAfter } from "@/lib/heartbeat";
import type { Prisma } from "@/lib/generated/prisma/client";

// GET /api/monitors/:id
export async function GET( req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { searchParams } = new URL(req.url);
  const range = searchParams.get("range") || "24h";

  const actor = await getCurrentMonitorActor();
  if (!actor) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Compute date cutoff based on range
  const now = new Date();
  const cutoff = new Date(now);
  if (range === "7d") {
    cutoff.setDate(cutoff.getDate() - 7);
  } else if (range === "30d") {
    cutoff.setDate(cutoff.getDate() - 30);
  } else {
    cutoff.setHours(cutoff.getHours() - 24);
  }

  try {
    const monitor = await prisma.monitor.findFirst({
      where: { id, userId: actor.userId },
      include: {
        checks: {
          where: { createdAt: { gte: cutoff } },
          orderBy: { createdAt: "desc" },
          take: 500,
          include: {
            regionResults: {
              select: {
                region: true,
                status: true,
                responseTime: true,
                code: true,
                redirectStatus: true,
                finalUrl: true,
                errorType: true,
                createdAt: true,
              },
              orderBy: { region: "asc" },
            },
          },
        },
        incidents: { orderBy: { startedAt: "desc" }, take: 10, include: { timeline: true } },
        dependencies: { select: { id: true, name: true, status: true } },
      },
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    return NextResponse.json(monitor);
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Failed to fetch monitor" }, { status: 500 });
  }
}

// PATCH /api/monitors/:id
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const actor = await getCurrentMonitorActor();
  if (!actor) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const parsed = updateMonitorSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const existing = await prisma.monitor.findFirst({
      where: { id, userId: actor.userId },
      select: { id: true, kind: true, status: true, interval: true, graceSeconds: true, lastCheckAt: true },
    });

    if (!existing) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    const { dependencyIds, ...updateData } = parsed.data;
    if (existing.kind === "HTTP" && updateData.interval && updateData.interval > 3600) {
      return NextResponse.json({ error: "Websites are checked at least once an hour" }, { status: 400 });
    }

    // Pausing takes it off the schedule. Resuming, or a new rhythm, puts it back.
    const schedule: Prisma.MonitorUpdateInput = {};
    const now = new Date();
    if (updateData.status === "PAUSED") {
      schedule.nextCheckAt = null;
    } else {
      const resuming = existing.status === "PAUSED" && updateData.status !== undefined;
      const retimed = updateData.interval !== undefined || updateData.graceSeconds !== undefined;
      const running = existing.status !== "PAUSED" || resuming;
      if (running && (resuming || retimed || updateData.url)) {
        const timing = { interval: updateData.interval ?? existing.interval, graceSeconds: updateData.graceSeconds ?? existing.graceSeconds };
        schedule.nextCheckAt =
          existing.kind === "HTTP" ? now : deadlineAfter(resuming ? now : (existing.lastCheckAt ?? now), timing);
      }
    }

    if (dependencyIds) {
      if (!(await ownsAllMonitors(actor.userId, dependencyIds))) {
        return NextResponse.json({ error: "Unknown dependency" }, { status: 400 });
      }
      const hasCycle = await detectCycle(id, dependencyIds);
      if (hasCycle) {
        return NextResponse.json({ error: "Circular dependency detected" }, { status: 400 });
      }
    }

    const monitor = await prisma.monitor.update({ 
      where: { id }, 
      data: {
        ...updateData,
        ...schedule,
        ...(dependencyIds && {
          dependencies: {
            set: dependencyIds.map((depId) => ({ id: depId }))
          }
        })
      }
    });

    return NextResponse.json(monitor);
  } catch (error: any) {
    console.error(error);
    if (error?.code === "P2025") {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }
    return NextResponse.json({ error: "Failed to update monitor" }, { status: 500 });
  }
}

// DELETE /api/monitors/:id
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const actor = await getCurrentMonitorActor();
  if (!actor) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const existing = await prisma.monitor.findFirst({
      where: { id, userId: actor.userId },
      select: { id: true },
    });

    if (!existing) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    await prisma.monitor.delete({ where: { id } });
    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    console.error(error);
    if (error?.code === "P2025") {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }
    return NextResponse.json({ error: "Failed to delete monitor" }, { status: 500 });
  }
}
