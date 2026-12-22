import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { userFromApiKey } from "@/lib/api-keys";
import { consume } from "@/lib/rate-limit";
import { createDeploySchema } from "@/lib/validations";

/**
 * POST /api/deploys   Authorization: Bearer wt_...
 * { "monitor": "Orders API", "version": "v2.14.0", "url": "https://github.com/..." }
 *
 * Called from CI. If the service breaks soon after, the diagnosis names the version.
 */
export async function POST(req: Request) {
  const userId = await userFromApiKey(req);
  if (!userId) return NextResponse.json({ error: "Missing or unknown API key" }, { status: 401 });

  const limit = await consume(`deploys-${userId}`, 60, 60_000);
  if (!limit.success) return NextResponse.json({ error: "Too many requests" }, { status: 429 });

  const parsed = createDeploySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Validation failed", details: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const { monitor: wanted, version, url } = parsed.data;
  const matches = await prisma.monitor.findMany({
    where: { userId, OR: [{ id: wanted }, { name: { equals: wanted, mode: "insensitive" } }] },
    select: { id: true, name: true },
    take: 2,
  });
  if (!matches.length) return NextResponse.json({ error: `You have no monitor called "${wanted}"` }, { status: 404 });
  if (matches.length > 1) return NextResponse.json({ error: `More than one monitor is called "${wanted}". Use its id.` }, { status: 409 });

  const deploy = await prisma.deploy.create({ data: { userId, monitorId: matches[0].id, version, url } });
  return NextResponse.json({ id: deploy.id, monitor: matches[0].name, version, deployedAt: deploy.deployedAt }, { status: 201 });
}
