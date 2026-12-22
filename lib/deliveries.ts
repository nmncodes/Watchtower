import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import { backoffMs, DAY } from "@/lib/engine";
import { sendToChannel, type NotificationPayload } from "@/lib/notifications";

/**
 * The outbox.
 *
 * An alert is written to the database in the same transaction as the thing it
 * announces, then sent. If the process dies in between, the row is still there
 * and the next sweep sends it. Each channel has its own row, so one broken
 * webhook retries alone instead of emailing everyone again.
 *
 * Delivery is at least once: dying after sending but before recording it means
 * a repeat. For an outage alert that is the right way round.
 */

const MAX_ATTEMPTS = 6;
const SEND_LEASE_MS = Number(process.env.DELIVERY_LEASE_MS ?? 60_000);

type Tx = Prisma.TransactionClient;

/** `key` names the occasion. The same occasion is never queued twice. */
export async function queueDeliveries(tx: Tx, userId: string, payload: NotificationPayload, key: string): Promise<number> {
  const channels = await tx.notificationChannel.findMany({ where: { userId, enabled: true }, select: { id: true } });
  if (!channels.length) return 0;
  const { count } = await tx.delivery.createMany({
    data: channels.map((channel) => ({
      channelId: channel.id,
      dedupeKey: `${key}:${channel.id}`,
      event: payload.event,
      payload: payload as unknown as Prisma.InputJsonValue,
    })),
    skipDuplicates: true,
  });
  return count;
}

interface Claimed {
  id: string;
  channelId: string;
  payload: NotificationPayload;
  attempts: number;
}

async function claim(limit: number, only?: string): Promise<Claimed[]> {
  const now = new Date();
  const until = new Date(now.getTime() + SEND_LEASE_MS);
  return prisma.$queryRaw<Claimed[]>`
    UPDATE "Delivery" AS d
    SET "attempts" = d."attempts" + 1, "nextAttemptAt" = ${until}
    FROM (
      SELECT "id" FROM "Delivery"
      WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
      ${only ? Prisma.sql`AND "id" = ${only}` : Prisma.empty}
      ORDER BY "nextAttemptAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) AS due
    WHERE d."id" = due."id"
    RETURNING d."id", d."channelId", d."payload", d."attempts"`;
}

/** The reason, in words someone can act on. */
function explain(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined) : undefined;
  const code = cause?.code ?? (error as { code?: string } | null)?.code ?? "";
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "That address could not be found. Check it for typos";
  if (code === "ECONNREFUSED" || code === "ECONNRESET") return "Nothing is accepting connections at that address";
  if (code === "EAUTH") return "The mail server refused the login. Check SMTP_USER and SMTP_PASS";
  if (error instanceof Error && error.name === "TimeoutError") return "It took too long to answer";
  if (message.startsWith("Blocked:")) return "That address is on a private network, so it is not allowed";
  return message.slice(0, 300);
}

async function send(delivery: Claimed): Promise<boolean> {
  const channel = await prisma.notificationChannel.findUnique({ where: { id: delivery.channelId } });
  if (!channel) return false;
  try {
    await sendToChannel(channel, delivery.payload);
    await prisma.delivery.update({ where: { id: delivery.id }, data: { status: "SENT", sentAt: new Date(), lastError: null } });
    return true;
  } catch (error) {
    const lastError = explain(error);
    const givenUp = delivery.attempts >= MAX_ATTEMPTS;
    await prisma.delivery.update({
      where: { id: delivery.id },
      data: givenUp
        ? { status: "FAILED", lastError }
        : { lastError, nextAttemptAt: new Date(Date.now() + backoffMs(delivery.attempts)) },
    });
    console.warn(`[deliveries] ${channel.type} "${channel.name}" attempt ${delivery.attempts} failed${givenUp ? ", giving up" : ""}: ${lastError}`);
    return false;
  }
}

/** Sends everything that is due. Safe to run from many processes at once. */
export async function flushDeliveries(deadline = Date.now() + 20_000): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  while (Date.now() < deadline) {
    const batch = await claim(10);
    if (!batch.length) break;
    const results = await Promise.all(batch.map(send));
    sent += results.filter(Boolean).length;
    failed += results.filter((ok) => !ok).length;
  }
  return { sent, failed };
}

/** Sends to one channel right now and reports what happened. */
export async function sendTest(channelId: string, payload: NotificationPayload): Promise<string | null> {
  const { id } = await prisma.delivery.create({
    data: { channelId, dedupeKey: `test:${randomUUID()}`, event: "TEST", payload: payload as unknown as Prisma.InputJsonValue },
  });
  const [claimed] = await claim(1, id);
  if (claimed && (await send(claimed))) return null;
  // A test should not keep trying behind the person's back.
  const row = await prisma.delivery.update({ where: { id }, data: { status: "FAILED" } });
  return row.lastError ?? "It could not be sent";
}

/** Old receipts and expired counters are of no use to anyone. */
export async function pruneHousekeeping(now = new Date()): Promise<void> {
  await prisma.delivery.deleteMany({ where: { status: { not: "PENDING" }, createdAt: { lt: new Date(now.getTime() - 30 * DAY) } } });
  await prisma.rateLimit.deleteMany({ where: { resetAt: { lt: now } } });
}
