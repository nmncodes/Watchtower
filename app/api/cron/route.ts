import { NextResponse } from "next/server";
import { finishUp, runDueChecks } from "@/lib/monitor-checker";
import { checkRateLimit } from "@/lib/rate-limit";
import { timingSafeEqual } from "crypto";
import { compactTelemetry } from "@/lib/telemetry";
import { flushDeliveries } from "@/lib/deliveries";
import { QUEUE_ENABLED, enqueueDue } from "@/lib/queue";

function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const CRON_SECRET = process.env.CRON_SECRET;

/** Vercel stops the function after this many seconds. */
export const maxDuration = 60;

/** cron-job.org gives up after 30 s, so be done before that. */
const TIME_BUDGET_MS = Number(process.env.CRON_TIME_BUDGET_MS ?? "25000");

/**
 * GET /api/cron — Called by an external scheduler (Vercel Cron, GitHub Actions, etc.)
 *
 * When QUEUE_ENABLED=true: enqueues due monitors to BullMQ and returns immediately.
 * When QUEUE_ENABLED=false: works through due monitors until done or out of time.
 * Overlapping calls share the work, so more monitors just means more calls.
 */
export async function GET(req: Request) {
  const diagnostics = {
    vercelId: req.headers.get("x-vercel-id") || "unknown",
    vercelRegion: req.headers.get("x-vercel-region") || "unknown",
    cfRay: req.headers.get("cf-ray") || "unknown",
    cfIpCountry: req.headers.get("cf-ipcountry") || "unknown",
    cfConnectingIp: req.headers.get("cf-connecting-ip") || "unknown",
    xForwardedFor: req.headers.get("x-forwarded-for") || "unknown",
    xRealIp: req.headers.get("x-real-ip") || "unknown",
  };

  console.log("Cron request diagnostics:", diagnostics);

  // Verify auth if CRON_SECRET is set
  if (CRON_SECRET) {
    const url = new URL(req.url);
    const secret =
      url.searchParams.get("secret") ??
      req.headers.get("authorization")?.replace("Bearer ", "");
    if (!secret || !safeCompare(secret, CRON_SECRET)) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      );
    }
  }

  // Fetch the public IP of this serverless function
  let runnerIp = "unknown";
  try {
    const ipRes = await fetch("https://ifconfig.me/ip");
    runnerIp = (await ipRes.text()).trim();
  } catch (err) {
    console.error("Failed to fetch runner IP", err);
  }

  const rateLimit = await checkRateLimit(30, 60_000, "cron");
  if (!rateLimit.success) {
    return NextResponse.json(
      { error: "Too many requests", runnerIp, diagnostics },
      { status: 429 }
    );
  }

  // Cheap when there is nothing old enough to fold, which is most of the time.
  await compactTelemetry().catch((error) => console.error("Compaction failed:", error));

  try {
    if (QUEUE_ENABLED) {
      const enqueued = await enqueueDue();
      await finishUp(Date.now() + 5_000);
      // In case the workers are down, alerts already written still go out.
      await flushDeliveries(Date.now() + 5_000);
      return NextResponse.json({ mode: "queue", enqueued, runnerIp, diagnostics });
    }
    const summary = await runDueChecks(TIME_BUDGET_MS);
    return NextResponse.json({ mode: "sync", ...summary, runnerIp, diagnostics });
  } catch (error) {
    console.error("Cron check failed:", error);
    return NextResponse.json({ error: "Cron check failed", runnerIp, diagnostics }, { status: 500 });
  }
}
