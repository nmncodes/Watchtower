import { z } from "zod";

// Monitor schemas

const httpUrl = z.string().url("Must be a valid URL").max(2000).refine((u) => /^https?:/i.test(u) , "Must start with http:// or https://");

export const createMonitorSchema = z.object({
  name: z.string().min(1 , "Name is required").max(100),
  url: httpUrl,
  interval: z.coerce.number().int().min(30 , "Min 30s").max(3600 , "Max 3600s").default(900) , 
  region: z.string().min(1).default("USA"),
  dependencyIds: z.array(z.string()).default([]),
});

const DAY_SECONDS = 86_400;

/** A cron job that reports in. It has no URL, and can be as rare as once a month. */
export const createHeartbeatSchema = z.object({
  kind: z.literal("HEARTBEAT"),
  name: z.string().min(1 , "Name is required").max(100),
  interval: z.coerce.number().int().min(60 , "At least 1 minute").max(31 * DAY_SECONDS , "At most 31 days"),
  graceSeconds: z.coerce.number().int().min(30 , "At least 30 seconds").max(DAY_SECONDS , "At most a day").default(300),
  dependencyIds: z.array(z.string()).default([]),
});

export const monitorStatusEnum = z.enum(["UP", "DOWN", "DEGRADED", "PAUSED"]);

export const updateMonitorSchema = createMonitorSchema.partial().extend({
  interval: z.coerce.number().int().min(30 , "Min 30s").max(31 * DAY_SECONDS , "At most 31 days").optional(),
  graceSeconds: z.coerce.number().int().min(30 , "At least 30 seconds").max(DAY_SECONDS , "At most a day").optional(),
  expectBody: z.string().trim().max(200).nullable().optional().transform((v) => (v === "" ? null : v)),
  acceptStatus: z.coerce.number().int().min(100 , "Not an HTTP status").max(599 , "Not an HTTP status").nullable().optional(),
  status: monitorStatusEnum.optional(),
  sloTarget: z.coerce.number().min(90 , "At least 90%").max(99.999 , "At most 99.999%").optional(),
  latencyObjectiveMs: z.coerce.number().int().min(50 , "At least 50 ms").max(30000 , "At most 30000 ms").nullable().optional(),
});

export type CreateMonitorInput = z.infer<typeof createMonitorSchema>;
export type UpdateMonitorInput = z.infer<typeof updateMonitorSchema>;

// Incident schemas

export const incidentStatusEnum = z.enum([
  "INVESTIGATING",
  "IDENTIFIED",
  "MONITORING",
  "RESOLVED",
]);

export const createIncidentSchema = z.object({
  monitorId: z.string().min(1, "Monitor is required"),
  summary: z.string().min(1, "Summary is required").max(500),
  status: incidentStatusEnum.default("INVESTIGATING"),
});

export const updateIncidentSchema = z.object({
  status: incidentStatusEnum.optional(),
  summary: z.string().max(500).optional(),
  resolvedAt: z.string().datetime().optional().nullable(),
});

export type CreateIncidentInput = z.infer<typeof createIncidentSchema>;
export type UpdateIncidentInput = z.infer<typeof updateIncidentSchema>;

// Status Page schemas 

export const createStatusPageSchema = z.object({
  title: z.string().min(1, "Title is required").max(100),
  slug: z
    .string()
    .min(1, "Slug is required")
    .max(60)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase alphanumeric with hyphens"),
  description: z.string().max(300).optional(),
  monitorIds: z.array(z.string()).default([]),
  isPublic: z.boolean().default(true),
});

export const updateStatusPageSchema = createStatusPageSchema.partial();

export type CreateStatusPageInput = z.infer<typeof createStatusPageSchema>;
export type UpdateStatusPageInput = z.infer<typeof updateStatusPageSchema>;

// Notification Channel schemas 

export const notificationChannelTypeEnum = z.enum(["EMAIL", "WEBHOOK", "SLACK", "DISCORD"]);

export const createNotificationChannelSchema = z.object({
  name: z.string().min(1, "Name is required").max(100),
  type: notificationChannelTypeEnum,
  target: z.string().min(1, "Target is required").max(500),
  enabled: z.boolean().default(true),
});

export const updateNotificationChannelSchema = createNotificationChannelSchema.partial();

export type CreateNotificationChannelInput = z.infer<typeof createNotificationChannelSchema>;
export type UpdateNotificationChannelInput = z.infer<typeof updateNotificationChannelSchema>;

// Deploys and API keys

export const createDeploySchema = z.object({
  monitor: z.string().min(1 , "Say which monitor was deployed: its name or id"),
  version: z.string().trim().min(1 , "Version is required").max(80),
  url: httpUrl.optional(),
});

export const createApiKeySchema = z.object({ name: z.string().trim().min(1 , "Name is required").max(60) });
