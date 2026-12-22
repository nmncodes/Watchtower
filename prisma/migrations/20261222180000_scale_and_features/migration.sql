-- Indexed scheduling, an alert outbox, heartbeats, deploys, API keys and shared
-- rate limits. Additive, and safe to run on a database kept in sync with
-- `prisma db push`: every statement checks before it creates.

-- CreateEnum
DO $$ BEGIN CREATE TYPE "MonitorKind" AS ENUM ('HTTP', 'HEARTBEAT'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterEnum
ALTER TYPE "ProbeErrorType" ADD VALUE IF NOT EXISTS 'CONTENT';
ALTER TYPE "ProbeErrorType" ADD VALUE IF NOT EXISTS 'MISSED';
ALTER TYPE "ProbeErrorType" ADD VALUE IF NOT EXISTS 'JOB_FAILED';
ALTER TYPE "NotificationChannelType" ADD VALUE IF NOT EXISTS 'SLACK';
ALTER TYPE "NotificationChannelType" ADD VALUE IF NOT EXISTS 'DISCORD';

-- AlterTable
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "kind" "MonitorKind" NOT NULL DEFAULT 'HTTP';
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "nextCheckAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "heartbeatToken" TEXT;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "graceSeconds" INTEGER NOT NULL DEFAULT 300;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "jobStartedAt" TIMESTAMP(3);
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "expectBody" TEXT;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "acceptStatus" INTEGER;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "suspect" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Incident" ADD COLUMN IF NOT EXISTS "followUp" TEXT;

-- Keep everyone on their current rhythm, and keep paused monitors out of the queue.
-- Times are stored in UTC, whatever time zone the server itself is set to.
UPDATE "Monitor" SET "nextCheckAt" = timezone('utc', now()) WHERE "status" <> 'PAUSED' AND "lastCheckAt" IS NULL;
UPDATE "Monitor" SET "nextCheckAt" = "lastCheckAt" + make_interval(secs => "interval") WHERE "status" <> 'PAUSED' AND "lastCheckAt" IS NOT NULL;
UPDATE "Monitor" SET "nextCheckAt" = NULL WHERE "status" = 'PAUSED';

-- CreateTable
CREATE TABLE IF NOT EXISTS "Delivery" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "Delivery_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "Deploy" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "monitorId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "url" TEXT,
    "deployedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Deploy_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ApiKey" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "ApiKey_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "RateLimit" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "resetAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateLimit_pkey" PRIMARY KEY ("key")
);

CREATE TABLE IF NOT EXISTS "SystemState" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SystemState_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Monitor_heartbeatToken_key" ON "Monitor"("heartbeatToken");
CREATE INDEX IF NOT EXISTS "Monitor_nextCheckAt_idx" ON "Monitor"("nextCheckAt");
CREATE INDEX IF NOT EXISTS "Incident_followUp_idx" ON "Incident"("followUp");
CREATE UNIQUE INDEX IF NOT EXISTS "Delivery_dedupeKey_key" ON "Delivery"("dedupeKey");
CREATE INDEX IF NOT EXISTS "Delivery_status_nextAttemptAt_idx" ON "Delivery"("status", "nextAttemptAt");
CREATE INDEX IF NOT EXISTS "Delivery_channelId_createdAt_idx" ON "Delivery"("channelId", "createdAt");
CREATE INDEX IF NOT EXISTS "Deploy_monitorId_deployedAt_idx" ON "Deploy"("monitorId", "deployedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "ApiKey_hash_key" ON "ApiKey"("hash");
CREATE INDEX IF NOT EXISTS "ApiKey_userId_idx" ON "ApiKey"("userId");
CREATE INDEX IF NOT EXISTS "RateLimit_resetAt_idx" ON "RateLimit"("resetAt");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "Delivery" ADD CONSTRAINT "Delivery_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "NotificationChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Deploy" ADD CONSTRAINT "Deploy_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "Deploy" ADD CONSTRAINT "Deploy_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
