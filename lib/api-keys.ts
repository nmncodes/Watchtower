import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";

const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

/** The full key exists only in this return value. The database keeps its hash. */
export async function createApiKey(userId: string, name: string) {
  const key = `wt_${randomBytes(24).toString("base64url")}`;
  const row = await prisma.apiKey.create({ data: { userId, name, hash: hashOf(key), prefix: key.slice(0, 8) } });
  return { id: row.id, name: row.name, prefix: row.prefix, createdAt: row.createdAt, key };
}

export async function userFromApiKey(req: Request): Promise<string | null> {
  const key = req.headers.get("authorization")?.match(/^Bearer (wt_[\w-]+)$/)?.[1];
  if (!key) return null;
  const row = await prisma.apiKey.findUnique({ where: { hash: hashOf(key) } });
  if (!row) return null;
  await prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
  return row.userId;
}
