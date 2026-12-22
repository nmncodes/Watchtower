import { NextResponse } from "next/server";
import { getCurrentUserId } from "@/lib/session";
import { systemHealth } from "@/lib/health";

/** GET /api/system — the details, for people who are signed in */
export async function GET() {
  if (!(await getCurrentUserId())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await systemHealth());
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Could not read system health" }, { status: 500 });
  }
}
