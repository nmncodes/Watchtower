import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentMonitorActor } from "@/lib/session";
import { sendTest } from "@/lib/deliveries";

// POST /api/notification-channels/:id/test — Send a test notification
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

    const channel = await prisma.notificationChannel.findFirst({
      where: { id, userId: actor.userId },
    });
    if (!channel) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const problem = await sendTest(channel.id, {
      monitorName: "Test monitor",
      monitorUrl: "https://example.com",
      event: "DOWN",
      httpCode: 503,
      responseTime: 5000,
      cause: "This is a test. Nothing is wrong.",
      nextSteps: ["If you can read this, alerts will reach you here."],
    });
    if (problem) return NextResponse.json({ error: problem }, { status: 502 });

    return NextResponse.json({ ok: true, message: "Test notification sent" });
  } catch (error) {
    console.error("Test notification failed:", error);
    return NextResponse.json(
      { error: "Failed to send test notification", details: String(error) },
      { status: 500 }
    );
  }
}
