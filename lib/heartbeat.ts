import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { ingestCheck, type IngestOutcome } from "@/lib/ingest";
import type { AggregatedCheckResult } from "@/lib/monitor-checker";
import type { ProbeErrorType } from "@/lib/generated/prisma/client";

/**
 * Heartbeats turn the question around. Instead of asking a site whether it is
 * up, a scheduled job tells Watchtower that it ran, and silence is the alarm.
 *
 * They share everything with ordinary checks: the same schedule index (due
 * means "late"), the same timeline, incidents, diagnosis and error budget.
 */

/** Label under which a job's own runs are stored, where a site would have regions. */
export const JOB_REGION = "Job";

export const newHeartbeatToken = () => randomBytes(18).toString("base64url");

export function deadlineAfter(at: Date, monitor: { interval: number; graceSeconds: number }): Date {
  return new Date(at.getTime() + (monitor.interval + monitor.graceSeconds) * 1000);
}

function asResult(errorType: ProbeErrorType, ms: number): AggregatedCheckResult {
  const down = errorType !== "NONE";
  const status = down ? ("DOWN" as const) : ("UP" as const);
  return {
    status,
    responseTime: ms,
    code: null,
    retryAfterSeconds: null,
    redirectStatus: null,
    finalUrl: null,
    downVotes: down ? 1 : 0,
    degradedVotes: 0,
    upVotes: down ? 0 : 1,
    quorum: 1,
    totalRegions: 1,
    regionResults: [
      { region: JOB_REGION, status, responseTime: ms, code: null, retryAfterSeconds: null, redirectStatus: null, finalUrl: null, errorType, source: "edge" },
    ],
  };
}

export type Signal = "start" | "success" | "fail";

/** Records a ping. Returns null if the token is unknown. */
export async function receivePing(token: string, signal: Signal, reportedMs: number | null): Promise<IngestOutcome | "started" | "paused" | null> {
  const monitor = await prisma.monitor.findUnique({ where: { heartbeatToken: token } });
  if (!monitor) return null;
  if (monitor.status === "PAUSED") return "paused";

  const at = new Date();
  if (signal === "start") {
    await prisma.monitor.update({ where: { id: monitor.id }, data: { jobStartedAt: at } });
    return "started";
  }
  const measured = monitor.jobStartedAt ? at.getTime() - monitor.jobStartedAt.getTime() : null;
  const ms = Math.max(0, Math.round(reportedMs ?? measured ?? 0));
  const outcome = await ingestCheck(monitor.id, asResult(signal === "fail" ? "JOB_FAILED" : "NONE", ms), at, deadlineAfter(at, monitor));
  if (monitor.jobStartedAt) await prisma.monitor.update({ where: { id: monitor.id }, data: { jobStartedAt: null } });
  return outcome;
}

/** Called when a heartbeat's deadline comes off the schedule: nothing arrived in time. */
export async function recordMissedHeartbeat(monitorId: string): Promise<IngestOutcome | null> {
  const monitor = await prisma.monitor.findUnique({ where: { id: monitorId } });
  if (!monitor || monitor.status === "PAUSED") return null;
  const at = new Date();
  // A ping may have landed between the claim and now.
  if (monitor.lastCheckAt && deadlineAfter(monitor.lastCheckAt, monitor) > at) return null;
  return ingestCheck(monitorId, asResult("MISSED", 0), at, new Date(at.getTime() + monitor.interval * 1000));
}
