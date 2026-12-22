import { headers } from "next/headers";
import { prisma } from "@/lib/prisma";

export interface RateLimitResult {
  success: boolean;
  remaining: number;
}

/**
 * Fixed-window counter in Postgres, so the limit holds across every server
 * process. An in-memory counter resets on each serverless instance, which on
 * Vercel means it barely limits anything.
 *
 * One atomic statement: concurrent requests cannot both read the old count. If
 * the database is unreachable the request is let through, since whatever comes
 * next will fail on its own.
 */
export async function consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
  const now = new Date();
  const resetAt = new Date(now.getTime() + windowMs);
  try {
    const [row] = await prisma.$queryRaw<{ count: number }[]>`
      INSERT INTO "RateLimit" ("key", "count", "resetAt") VALUES (${key}, 1, ${resetAt})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "RateLimit"."resetAt" <= ${now} THEN 1 ELSE "RateLimit"."count" + 1 END,
        "resetAt" = CASE WHEN "RateLimit"."resetAt" <= ${now} THEN ${resetAt} ELSE "RateLimit"."resetAt" END
      RETURNING "count"`;
    return { success: row.count <= limit, remaining: Math.max(0, limit - row.count) };
  } catch (error) {
    console.error("[rate-limit] Could not count, letting the request through:", error);
    return { success: true, remaining: limit };
  }
}

/** Rate limit by caller address. */
export async function checkRateLimit(limit = 60, windowMs = 60_000, identifier?: string): Promise<RateLimitResult> {
  const headerStore = await headers();
  const ip = headerStore.get("x-forwarded-for")?.split(",")[0].trim() || headerStore.get("x-real-ip") || "unknown";
  return consume(identifier ? `${identifier}-${ip}` : ip, limit, windowMs);
}
