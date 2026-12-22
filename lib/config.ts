/**
 * Skips raw Check rows while nothing is changing. Uptime and latency no longer
 * depend on those rows (see lib/ingest.ts), so this is now purely a choice about
 * how much raw detail to keep.
 */
export const WRITE_ONLY_ON_CHANGE =
  process.env.MONITOR_WRITE_ONLY_ON_CHANGE === "true";

/** Failed checks in a row before an outage becomes an incident. */
export const CONFIRM_AFTER = Math.max(
  1,
  Number(process.env.MONITOR_DOWN_ALERT_CONSECUTIVE_CHECKS ?? "2") || 2
);

/** Also notify when an error budget is burning too fast. Off by default. */
export const NOTIFY_ON_BURN = process.env.SLO_BURN_ALERTS === "true";

/** Local development only: lets monitors point at localhost and private IPs. */
export const ALLOW_PRIVATE_TARGETS =
  process.env.MONITOR_ALLOW_PRIVATE_TARGETS === "true" &&
  process.env.NODE_ENV !== "production";
