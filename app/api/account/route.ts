import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getCurrentUserId } from "@/lib/session";
import { consume } from "@/lib/rate-limit";

const passwordSchema = z.object({
  current: z.string().default(""),
  next: z.string().min(8, "Use at least 8 characters").max(72, "Use at most 72 characters"),
});

/** PATCH /api/account — change password */
export async function PATCH(req: Request) {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await consume(`password-${userId}`, 5, 15 * 60_000)).success) {
    return NextResponse.json({ error: "Too many tries. Wait 15 minutes." }, { status: 429 });
  }

  const parsed = passwordSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } });
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // People who signed up with Google have no password yet, so there is none to check.
  if (user.password && !(await bcrypt.compare(parsed.data.current, user.password))) {
    return NextResponse.json({ error: "That is not your current password" }, { status: 400 });
  }
  await prisma.user.update({ where: { id: userId }, data: { password: await bcrypt.hash(parsed.data.next, 12) } });
  return NextResponse.json({ ok: true });
}

/** DELETE /api/account — body must repeat the account's email address */
export async function DELETE(req: Request) {
  const userId = await getCurrentUserId();
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { email } = ((await req.json().catch(() => null)) ?? {}) as { email?: string };
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (email?.trim().toLowerCase() !== user.email.toLowerCase()) {
    return NextResponse.json({ error: "Type your email address exactly to confirm" }, { status: 400 });
  }
  await prisma.user.delete({ where: { id: userId } });
  return NextResponse.json({ ok: true });
}
