-- Telemetry engine: rollup buckets, status timeline, burn alerts, objectives.
--
-- Purely additive, and safe to run on a database that was kept in sync with
-- `prisma db push`: every statement checks before it creates.

-- Schema drift: Monitor.dependencies was added to schema.prisma without a
-- migration, so databases built from migrations alone never got this table.
CREATE TABLE IF NOT EXISTS "_MonitorDependencies" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,
    CONSTRAINT "_MonitorDependencies_AB_pkey" PRIMARY KEY ("A", "B")
);
CREATE INDEX IF NOT EXISTS "_MonitorDependencies_B_index" ON "_MonitorDependencies"("B");
DO $$ BEGIN
  ALTER TABLE "_MonitorDependencies" ADD CONSTRAINT "_MonitorDependencies_A_fkey" FOREIGN KEY ("A") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "_MonitorDependencies" ADD CONSTRAINT "_MonitorDependencies_B_fkey" FOREIGN KEY ("B") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Same drift: these defaults changed in schema.prisma only.
ALTER TABLE "Monitor" ALTER COLUMN "interval" SET DEFAULT 900;
ALTER TABLE "Monitor" ALTER COLUMN "region" SET DEFAULT 'USA';

-- CreateEnum
DO $$ BEGIN CREATE TYPE "BucketGrain" AS ENUM ('M15', 'H1', 'D1'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "TimelineStatus" AS ENUM ('UP', 'DEGRADED', 'DOWN', 'UNKNOWN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "BurnKind" AS ENUM ('AVAILABILITY', 'LATENCY'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterTable
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "consecutiveDown" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "downSince" TIMESTAMP(3);
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "sloTarget" DOUBLE PRECISION NOT NULL DEFAULT 99.9;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "latencyObjectiveMs" INTEGER;
ALTER TABLE "Monitor" ADD COLUMN IF NOT EXISTS "tlsExpiresAt" TIMESTAMP(3);
ALTER TABLE "Incident" ADD COLUMN IF NOT EXISTS "diagnosis" JSONB;

-- CreateTable
CREATE TABLE IF NOT EXISTS "TelemetryBucket" (
    "monitorId" TEXT NOT NULL,
    "grain" "BucketGrain" NOT NULL,
    "start" TIMESTAMP(3) NOT NULL,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "regions" JSONB NOT NULL,

    CONSTRAINT "TelemetryBucket_pkey" PRIMARY KEY ("monitorId", "grain", "start")
);

CREATE TABLE IF NOT EXISTS "StatusInterval" (
    "id" TEXT NOT NULL,
    "monitorId" TEXT NOT NULL,
    "status" "TimelineStatus" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "StatusInterval_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "BurnAlert" (
    "id" TEXT NOT NULL,
    "monitorId" TEXT NOT NULL,
    "kind" "BurnKind" NOT NULL,
    "policy" TEXT NOT NULL,
    "burnRate" DOUBLE PRECISION NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "BurnAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "TelemetryBucket_grain_start_idx" ON "TelemetryBucket"("grain", "start");
CREATE UNIQUE INDEX IF NOT EXISTS "StatusInterval_monitorId_startedAt_key" ON "StatusInterval"("monitorId", "startedAt");
CREATE INDEX IF NOT EXISTS "StatusInterval_monitorId_endedAt_idx" ON "StatusInterval"("monitorId", "endedAt");
CREATE INDEX IF NOT EXISTS "BurnAlert_monitorId_resolvedAt_idx" ON "BurnAlert"("monitorId", "resolvedAt");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "TelemetryBucket" ADD CONSTRAINT "TelemetryBucket_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "StatusInterval" ADD CONSTRAINT "StatusInterval_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "BurnAlert" ADD CONSTRAINT "BurnAlert_monitorId_fkey" FOREIGN KEY ("monitorId") REFERENCES "Monitor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
