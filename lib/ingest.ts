import { prisma } from "@/lib/prisma";
import { Prisma } from "@/lib/generated/prisma/client";
import type { CheckStatus } from "@/lib/generated/prisma/client";
import { CONFIRM_AFTER, WRITE_ONLY_ON_CHANGE } from "@/lib/config";
import { nextDue } from "@/lib/schedule";
import { addCheck, applyCheck, bucketStart, type Cells, type CheckSample, type ErrorKind } from "@/lib/engine";
import type { AggregatedCheckResult } from "@/lib/monitor-checker";

/**
 * The one place a check result becomes stored state. Cron, "Check now" and the
 * queue worker all come through here.
 *
 * Everything happens in a single transaction holding a lock on the monitor row,
 * so two checks of the same monitor can never interleave, and a redelivered
 * queue job is recognised by its timestamp and ignored.
 *
 * Cost of a healthy check: one bucket upsert and one monitor update.
 *
 * A status change also leaves a note on the incident (followUp) saying that
 * someone still has to be told. See lib/incidents.ts.
 */

export interface IngestOutcome {
  monitorId: string;
  userId: string;
  name: string;
  /** false when the check was a duplicate, arrived late, or the monitor is paused */
  applied: boolean;
  status: CheckStatus;
  statusChanged: boolean;
  openedIncidentId: string | null;
  resolvedIncidentIds: string[];
  checkId: string | null;
}

function describeJob(result: AggregatedCheckResult): string {
  return result.regionResults[0]?.errorType === "JOB_FAILED" ? "The job reported a failure." : "The job did not report in when it was due.";
}

export function toSample(result: AggregatedCheckResult, at: Date): CheckSample {
  return {
    at: at.getTime(),
    status: result.status,
    tlsExpiresAt: result.tlsExpiresAt ?? null,
    probes: result.regionResults.map((r) => ({
      region: r.region,
      status: r.status,
      ms: r.responseTime,
      code: r.code,
      error: r.errorType === "NONE" ? null : (r.errorType as ErrorKind),
      phases: r.phases ?? null,
    })),
  };
}

export async function ingestCheck(
  monitorId: string,
  result: AggregatedCheckResult,
  at: Date,
  /** when it is next due, if not simply one interval from now */
  due?: Date
): Promise<IngestOutcome | null> {
  const sample = toSample(result, at);

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Monitor" WHERE "id" = ${monitorId} FOR UPDATE`;

      const monitor = await tx.monitor.findUnique({
        where: { id: monitorId },
        include: {
          intervals: { where: { endedAt: null }, orderBy: { startedAt: "desc" }, take: 1 },
          incidents: { where: { status: { not: "RESOLVED" } }, orderBy: { startedAt: "desc" } },
        },
      });
      if (!monitor) return null;

      const outcome: IngestOutcome = {
        monitorId,
        userId: monitor.userId,
        name: monitor.name,
        applied: false,
        status: result.status,
        statusChanged: false,
        openedIncidentId: null,
        resolvedIncidentIds: [],
        checkId: null,
      };
      if (monitor.status === "PAUSED") return outcome;

      const current = monitor.intervals[0];
      const step = applyCheck(
        {
          current: current ? { status: current.status, from: current.startedAt.getTime() } : null,
          lastCheckAt: monitor.lastCheckAt?.getTime() ?? null,
          consecutiveDown: monitor.consecutiveDown,
          downSince: monitor.downSince?.getTime() ?? null,
          incidentOpen: monitor.incidents.length > 0,
        },
        sample,
        // A job that says it failed has failed. There is nothing to confirm.
        { intervalMs: monitor.interval * 1000, confirmAfter: monitor.kind === "HEARTBEAT" ? 1 : CONFIRM_AFTER }
      );
      if (!step) return outcome;

      outcome.applied = true;
      outcome.statusChanged = step.statusChanged;
      const votes = `${result.downVotes} of ${result.totalRegions} ${result.totalRegions === 1 ? "location" : "regions"}`;

      for (const effect of step.effects) {
        switch (effect.type) {
          case "interval.close":
            if (current) {
              await tx.statusInterval.update({ where: { id: current.id }, data: { endedAt: new Date(effect.at) } });
            }
            break;
          case "interval.gap":
            await tx.statusInterval.create({
              data: { monitorId, status: "UNKNOWN", startedAt: new Date(effect.from), endedAt: new Date(effect.to) },
            });
            break;
          case "interval.open":
            await tx.statusInterval.create({
              data: { monitorId, status: effect.status, startedAt: new Date(effect.at) },
            });
            break;
          case "incident.open": {
            const incident = await tx.incident.create({
              data: {
                monitorId,
                summary: `${monitor.name} is down`,
                status: "INVESTIGATING",
                startedAt: new Date(effect.startedAt),
                followUp: "OPENED",
                timeline: {
                  create: {
                    status: "INVESTIGATING",
                    message:
                      monitor.kind === "HEARTBEAT"
                        ? describeJob(result)
                        : `Down from ${votes} (HTTP ${result.code ?? "no response"}), ${CONFIRM_AFTER} checks in a row.`,
                  },
                },
              },
            });
            outcome.openedIncidentId = incident.id;
            break;
          }
          case "incident.resolve":
            for (const incident of monitor.incidents) {
              await tx.incident.update({
                where: { id: incident.id },
                data: {
                  status: "RESOLVED",
                  resolvedAt: new Date(effect.at),
                  followUp: "RESOLVED",
                  timeline: {
                    create: {
                      status: "RESOLVED",
                      message: monitor.kind === "HEARTBEAT" ? "The job reported in again." : `Back up from ${result.upVotes} of ${result.totalRegions} ${result.totalRegions === 1 ? "location" : "regions"} (HTTP ${result.code ?? "n/a"}, ${result.responseTime} ms average).`,
                    },
                  },
                },
              });
              outcome.resolvedIncidentIds.push(incident.id);
            }
            break;
        }
      }

      const key = { monitorId, grain: "M15" as const, start: new Date(bucketStart(sample.at, "M15")) };
      const existing = await tx.telemetryBucket.findUnique({ where: { monitorId_grain_start: key } });
      const regions = addCheck((existing?.regions ?? {}) as unknown as Cells, sample) as unknown as Prisma.InputJsonValue;
      await tx.telemetryBucket.upsert({
        where: { monitorId_grain_start: key },
        create: { ...key, checks: 1, regions },
        update: { checks: { increment: 1 }, regions },
      });

      await tx.monitor.update({
        where: { id: monitorId },
        data: {
          status: result.status,
          lastCheckAt: at,
          nextCheckAt: due ?? nextDue(at, monitor.interval),
          suspect: result.status !== "UP" || result.downVotes > 0,
          consecutiveDown: step.state.consecutiveDown,
          downSince: step.state.downSince === null ? null : new Date(step.state.downSince),
          ...(sample.tlsExpiresAt ? { tlsExpiresAt: new Date(sample.tlsExpiresAt) } : {}),
        },
      });

      if (!WRITE_ONLY_ON_CHANGE || step.statusChanged || result.status === "DOWN") {
        const check = await tx.check.create({
          data: {
            monitorId,
            createdAt: at,
            status: result.status,
            responseTime: result.responseTime,
            code: result.code,
            redirectStatus: result.redirectStatus,
            finalUrl: result.finalUrl,
            regionResults: {
              create: result.regionResults.map((r) => ({
                region: r.region,
                status: r.status,
                responseTime: r.responseTime,
                code: r.code,
                redirectStatus: r.redirectStatus,
                finalUrl: r.finalUrl,
                errorType: r.errorType,
                createdAt: at,
              })),
            },
          },
          select: { id: true },
        });
        outcome.checkId = check.id;
      }

      return outcome;
    },
    { timeout: 15_000, maxWait: 10_000 }
  );
}
