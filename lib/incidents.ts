import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/lib/generated/prisma/client";
import { NOTIFY_ON_BURN } from "@/lib/config";
import { queueDeliveries } from "@/lib/deliveries";
import {
  budgetStatus,
  DAY,
  diagnose,
  evaluateBurn,
  formatDuration,
  HOUR,
  MINUTE,
  watchedUntil,
  type Diagnosis,
} from "@/lib/engine";
import { loadFleet } from "@/lib/telemetry";
import type { NotificationPayload } from "@/lib/notifications";

/** What gets stored on Incident.diagnosis. */
export type StoredDiagnosis = Diagnosis & {
  /** set when a dependency was to blame, so this incident alerted nobody */
  suppressedBy: string | null;
  rootName: string;
};

/**
 * Runs once an incident has been opened: works out the likely cause, writes it
 * to the incident, and decides whether anyone should be woken up. An outage
 * caused by a dependency that is itself being tracked stays quiet, so one
 * broken database is one alert, not one per service behind it.
 *
 * Call it after every check in the batch has been ingested. Diagnosing earlier
 * would blame a service for a dependency failure not yet recorded.
 *
 * The incident's followUp note is cleared and the alert queued in one
 * transaction. Until that commits, the note stands and recoverFollowUps() will
 * run this again.
 *
 * Returns what was queued, or null if nobody needed telling.
 */
export async function settleOpenedIncident(incidentId: string): Promise<NotificationPayload | null> {
  const incident = await prisma.incident.findUnique({ where: { id: incidentId }, include: { monitor: true } });
  if (!incident || incident.followUp !== "OPENED") return null;
  const { monitor } = incident;

  const now = new Date();
  const fleet = await loadFleet({
    userId: monitor.userId,
    from: new Date(Math.min(incident.startedAt.getTime(), now.getTime()) - 3 * HOUR),
    to: now,
  });
  const diagnosis = diagnose(fleet, monitor.id, monitor.lastCheckAt?.getTime() ?? now.getTime());
  const root = fleet.services.find((s) => s.id === diagnosis?.rootId);
  const blamed = root && root.id !== monitor.id ? root : null;
  const cause = diagnosis?.hypotheses[0];

  const stored: StoredDiagnosis | null = diagnosis && {
    ...diagnosis,
    suppressedBy: blamed?.id ?? null,
    rootName: root?.name ?? monitor.name,
  };

  const affected = (diagnosis?.blastRadius ?? [])
    .map((id) => fleet.services.find((s) => s.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const latest = await prisma.check.findFirst({ where: { monitorId: monitor.id }, orderBy: { createdAt: "desc" } });
  const payload: NotificationPayload = {
    event: "DOWN",
    monitorName: monitor.name,
    monitorUrl: monitor.url,
    httpCode: latest?.code ?? null,
    responseTime: latest?.responseTime ?? 0,
    cause: cause?.title,
    evidence: cause?.evidence.filter((e) => e.weight > 0).slice(0, 3).map((e) => e.text),
    nextSteps: diagnosis?.nextSteps,
    affected,
  };

  return prisma.$transaction(async (tx) => {
    // Whoever clears the note sends the alert. A second worker finds nothing to do.
    const { count } = await tx.incident.updateMany({ where: { id: incidentId, followUp: "OPENED" }, data: { followUp: null } });
    if (!count) return null;
    await tx.incident.update({
    where: { id: incidentId },
    data: {
      ...(stored ? { diagnosis: stored as unknown as Prisma.InputJsonValue } : {}),
      ...(cause
        ? {
            timeline: {
              create: {
                status: "INVESTIGATING",
                message:
                  `Likely cause: ${cause.title}. ` +
                  cause.evidence.filter((e) => e.weight > 0).slice(0, 2).map((e) => `${e.text}.`).join(" ") +
                  (blamed ? ` No separate alert was sent; follow the incident on ${blamed.name}.` : ""),
              },
            },
          }
        : {}),
    },
  });

    if (blamed) return null;
    await queueDeliveries(tx, monitor.userId, payload, `down:${incidentId}`);
    return payload;
  });
}

/** Recovery is announced only if the outage was. */
export async function settleResolvedIncident(incidentId: string): Promise<NotificationPayload | null> {
  const incident = await prisma.incident.findUnique({ where: { id: incidentId }, include: { monitor: true } });
  if (!incident || incident.followUp !== "RESOLVED") return null;

  const { monitor } = incident;
  const quiet = Boolean((incident.diagnosis as unknown as StoredDiagnosis | null)?.suppressedBy);
  const latest = await prisma.check.findFirst({ where: { monitorId: monitor.id }, orderBy: { createdAt: "desc" } });
  const payload: NotificationPayload = {
    event: "RECOVERY",
    monitorName: monitor.name,
    monitorUrl: monitor.url,
    httpCode: latest?.code ?? null,
    responseTime: latest?.responseTime ?? 0,
    duration: incident.resolvedAt ? formatDuration(incident.resolvedAt.getTime() - incident.startedAt.getTime()) : undefined,
  };
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.incident.updateMany({ where: { id: incidentId, followUp: "RESOLVED" }, data: { followUp: null } });
    if (!count || quiet) return null;
    await queueDeliveries(tx, monitor.userId, payload, `recovery:${incidentId}`);
    return payload;
  });
}

const LEFT_BEHIND_MS = Number(process.env.FOLLOW_UP_GRACE_MS ?? 2 * MINUTE);

/**
 * Finishes work a dead process left behind: incidents recorded but never
 * diagnosed or announced. The delay leaves live workers alone.
 */
export async function recoverFollowUps(olderThanMs = LEFT_BEHIND_MS): Promise<number> {
  const owed = await prisma.incidentUpdate.findMany({
    where: { incident: { followUp: { not: null } }, createdAt: { lt: new Date(Date.now() - olderThanMs) } },
    select: { incidentId: true, incident: { select: { followUp: true } } },
    distinct: ["incidentId"],
    take: 50,
  });
  for (const { incidentId, incident } of owed) {
    if (incident.followUp === "OPENED") await settleOpenedIncident(incidentId);
    else await settleResolvedIncident(incidentId);
  }
  if (owed.length) console.warn(`[incidents] Finished ${owed.length} left behind by a stopped worker`);
  return owed.length;
}

const CERTIFICATE_WARNINGS = [14, 7, 3, 1];

/** One warning at each threshold for each certificate. The delivery key keeps it to one. */
export async function warnAboutCertificate(monitor: { id: string; userId: string; name: string; url: string; tlsExpiresAt: Date | null }, now = new Date()) {
  if (!monitor.tlsExpiresAt) return;
  const left = monitor.tlsExpiresAt.getTime() - now.getTime();
  const threshold = CERTIFICATE_WARNINGS.filter((days) => left <= days * DAY).pop();
  if (threshold === undefined || left <= 0) return;
  await prisma.$transaction((tx) =>
    queueDeliveries(
      tx,
      monitor.userId,
      {
        event: "CERTIFICATE",
        monitorName: monitor.name,
        monitorUrl: monitor.url,
        httpCode: null,
        responseTime: 0,
        cause: `Its certificate expires in ${formatDuration(left)}`,
        nextSteps: ["Renew it now. Every visitor will see a security warning once it expires.", "Check why automatic renewal has not run."],
      },
      `certificate:${monitor.id}:${monitor.tlsExpiresAt!.toISOString().slice(0, 10)}:${threshold}`
    )
  );
}

/**
 * Opens and closes burn alerts for one monitor. Skips the database reads
 * entirely for the common case: no recent downtime and no latency objective.
 */
export async function evaluateObjectives(monitorId: string, now = new Date()): Promise<void> {
  const monitor = await prisma.monitor.findUnique({
    where: { id: monitorId },
    include: {
      burnAlerts: { where: { resolvedAt: null } },
      incidents: { where: { status: { not: "RESOLVED" } }, select: { id: true }, take: 1 },
    },
  });
  if (!monitor) return;
  await warnAboutCertificate(monitor, now);

  if (!monitor.latencyObjectiveMs && !monitor.burnAlerts.length) {
    const recentTrouble = await prisma.statusInterval.count({
      where: { monitorId, status: "DOWN", OR: [{ endedAt: null }, { endedAt: { gte: new Date(now.getTime() - 3 * DAY) } }] },
    });
    if (!recentTrouble) return;
  }

  const fleet = await loadFleet({ userId: monitor.userId, ids: [monitorId], from: new Date(now.getTime() - 3 * DAY), to: now, withoutLead: true });
  const service = fleet.services[0];
  if (!service) return;
  const until = watchedUntil(service, now.getTime());
  const firing = evaluateBurn({
    intervals: service.intervals,
    buckets: service.buckets,
    target: monitor.sloTarget,
    latencyObjectiveMs: monitor.latencyObjectiveMs,
    intervalMs: service.intervalMs,
    now: now.getTime(),
    watchedUntil: until,
  });

  for (const alert of firing) {
    const kind = alert.kind === "availability" ? "AVAILABILITY" : "LATENCY";
    const open = monitor.burnAlerts.find((a) => a.kind === kind);
    if (open) {
      await prisma.burnAlert.update({ where: { id: open.id }, data: { burnRate: alert.burnRate, policy: alert.policy.id } });
      continue;
    }
    const created = await prisma.burnAlert.create({ data: { monitorId, kind, policy: alert.policy.id, burnRate: alert.burnRate, startedAt: now } });

    // An open incident already told them. Don't say it twice.
    if (!NOTIFY_ON_BURN || monitor.incidents.length || alert.policy.severity !== "page") continue;
    const budget = budgetStatus(service.intervals, monitor.sloTarget, now.getTime(), until);
    const payload: NotificationPayload = {
        event: "BURN",
        monitorName: monitor.name,
        monitorUrl: monitor.url,
        httpCode: null,
        responseTime: 0,
        cause:
          kind === "LATENCY"
            ? `Too many requests are slower than ${monitor.latencyObjectiveMs} ms`
            : `Error budget is being spent ${alert.burnRate.toFixed(1)}x too fast`,
        evidence: kind === "AVAILABILITY" ? [`${Math.max(0, Math.round(budget.remaining * 100))}% of the 30-day budget is left`] : undefined,
    };
    await prisma.$transaction((tx) => queueDeliveries(tx, monitor.userId, payload, `burn:${created.id}`));
  }

  const stale = monitor.burnAlerts.filter((a) => !firing.some((f) => (f.kind === "availability" ? "AVAILABILITY" : "LATENCY") === a.kind));
  if (stale.length) {
    await prisma.burnAlert.updateMany({ where: { id: { in: stale.map((a) => a.id) } }, data: { resolvedAt: now } });
  }
}
