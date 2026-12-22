import { NextResponse } from "next/server";
import { systemHealth } from "@/lib/health";

export const dynamic = "force-dynamic";

const local = process.env.NODE_ENV === "development";

/**
 * GET /api/health          is the process up? Never touches the database.
 * GET /api/health?deep=1   is Watchtower doing its job? 503 if checks or alerts are stuck.
 *
 * The deep answer to a stranger is only yes or no. On your own machine it also says why.
 */
export async function GET(req: Request) {
  if (!new URL(req.url).searchParams.has("deep")) return NextResponse.json({ status: "alive" });
  try {
    const health = await systemHealth();
    return NextResponse.json({ status: health.ok ? "healthy" : "unhealthy", ...(local && health) }, { status: health.ok ? 200 : 503 });
  } catch (error) {
    console.error("Health check failed:", error);
    return NextResponse.json({ status: "unhealthy", ...(local && { error: String(error) }) }, { status: 503 });
  }
}
