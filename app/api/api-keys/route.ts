import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUserId } from "@/lib/session";
import { createApiKey } from "@/lib/api-keys";
import { createApiKeySchema } from "@/lib/validations";

const MAX_KEYS = 20;

export async function GET() {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const keys = await prisma.apiKey.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true, name: true, prefix: true, createdAt: true, lastUsedAt: true },
  });
  return NextResponse.json(keys);
}

export async function POST(req: Request) {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = createApiKeySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Give the key a name" }, { status: 400 });
  if ((await prisma.apiKey.count({ where: { userId } })) >= MAX_KEYS) {
    return NextResponse.json({ error: `You can have ${MAX_KEYS} keys. Delete one first.` }, { status: 400 });
  }
  return NextResponse.json(await createApiKey(userId, parsed.data.name), { status: 201 });
}
