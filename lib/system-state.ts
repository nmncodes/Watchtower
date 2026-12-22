import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/lib/generated/prisma/client";

/** Small facts every server process has to agree on. */
export async function readState<T>(key: string): Promise<{ value: T; updatedAt: Date } | null> {
  const row = await prisma.systemState.findUnique({ where: { key } });
  return row && { value: row.value as T, updatedAt: row.updatedAt };
}

export async function writeState(key: string, value: Prisma.InputJsonValue): Promise<void> {
  await prisma.systemState.upsert({ where: { key }, create: { key, value }, update: { value } });
}

export const STATE = { scheduler: "scheduler", probes: "probes" } as const;
