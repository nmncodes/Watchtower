import { NextResponse } from "next/server";
import { getCurrentUserId } from "@/lib/session";
import { grainFor, loadFleet, parseRange, RANGES } from "@/lib/telemetry";

/**
 * GET /api/fleet?range=24h|3d|7d — everything the War Room draws.
 *
 * With &since=<epoch ms> the response holds only buckets from that point on, so
 * a screen left open all day refreshes with a few KB instead of the whole view.
 */
export async function GET(req: Request) {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = new URL(req.url);
  const requested = parseRange(searchParams.get("range"));
  const range = requested === "30d" || requested === "90d" ? "7d" : requested;
  const now = Date.now();
  const since = Number(searchParams.get("since"));
  const incremental = Number.isFinite(since) && since > now - RANGES[range] && since <= now;

  try {
    const fleet = await loadFleet({
      userId,
      from: new Date(incremental ? since : now - RANGES[range]),
      to: new Date(now),
      grain: grainFor(range),
      withoutLead: incremental,
    });
    return NextResponse.json(fleet, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Failed to load the fleet" }, { status: 500 });
  }
}
