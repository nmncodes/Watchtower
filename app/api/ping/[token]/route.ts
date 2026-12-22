import { NextResponse } from "next/server";
import { receivePing, type Signal } from "@/lib/heartbeat";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * /api/ping/:token             the job finished
 * /api/ping/:token?s=start     the job began; the next ping records how long it took
 * /api/ping/:token?s=fail      the job failed
 * /api/ping/:token?code=$?     finished if 0, failed otherwise
 *
 * GET and POST both work, so a bare `curl` at the end of a crontab line is enough.
 */
async function handle(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const { searchParams } = new URL(req.url);

  const limit = await checkRateLimit(120, 60_000, "ping");
  if (!limit.success) return NextResponse.json({ error: "Too many pings" }, { status: 429 });

  const code = searchParams.get("code");
  const asked = searchParams.get("s");
  let signal: Signal = asked === "start" || asked === "fail" ? asked : "success";
  if (code !== null && code.trim() !== "0") signal = "fail";
  const ms = Number(searchParams.get("ms"));

  try {
    const outcome = await receivePing(token, signal, Number.isFinite(ms) && ms > 0 ? ms : null);
    if (outcome === null) return NextResponse.json({ error: "Unknown ping address" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Ping failed:", error);
    return NextResponse.json({ error: "Could not record the ping. Try again." }, { status: 500 });
  }
}

export { handle as GET, handle as POST };
