import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUserId } from "@/lib/session";
import { postmortem, HOUR } from "@/lib/engine";
import { loadFleet } from "@/lib/telemetry";

/** GET /api/incidents/:id/postmortem — a Markdown first draft from recorded data */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const incident = await prisma.incident.findFirst({ where: { id, monitor: { userId } }, include: { monitor: true } });
    if (!incident) return NextResponse.json({ error: "Incident not found" }, { status: 404 });

    const end = incident.resolvedAt ?? new Date();
    const fleet = await loadFleet({
      userId,
      from: new Date(incident.startedAt.getTime() - 6 * HOUR),
      to: new Date(Math.min(Date.now(), end.getTime() + HOUR)),
    });
    const markdown = postmortem(fleet, {
      id: incident.id,
      serviceId: incident.monitorId,
      startedAt: incident.startedAt.getTime(),
      resolvedAt: incident.resolvedAt?.getTime() ?? null,
      summary: incident.summary ?? `${incident.monitor.name} incident`,
    });
    return new NextResponse(markdown, { headers: { "content-type": "text/markdown; charset=utf-8" } });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Failed to write the postmortem" }, { status: 500 });
  }
}
