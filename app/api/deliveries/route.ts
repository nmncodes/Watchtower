import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUserId } from "@/lib/session";

/** GET /api/deliveries — what was sent lately, and what did not get through */
export async function GET() {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const rows = await prisma.delivery.findMany({
    where: { channel: { userId } },
    orderBy: { createdAt: "desc" },
    take: 20,
    include: { channel: { select: { name: true, type: true } } },
  });
  return NextResponse.json(
    rows.map((d) => ({
      id: d.id,
      event: d.event,
      about: (d.payload as { monitorName?: string }).monitorName ?? "",
      channel: d.channel.name,
      status: d.status,
      attempts: d.attempts,
      lastError: d.lastError,
      nextAttemptAt: d.status === "PENDING" ? d.nextAttemptAt : null,
      createdAt: d.createdAt,
      sentAt: d.sentAt,
    }))
  );
}
