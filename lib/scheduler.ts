import { QUEUE_ENABLED } from "@/lib/queue/connection";
import { runDueChecks } from "@/lib/monitor-checker";

/**
 * The built-in clock.
 *
 * Anywhere Watchtower runs as an ordinary server (your laptop, a VPS, Render)
 * it checks what is due by itself, with nothing to set up. Vercel freezes a
 * function between requests, so no timer survives there and something outside
 * has to call /api/cron.
 *
 * Safe alongside cron jobs and other servers: every monitor is claimed by one.
 */
const TICK_MS = 30_000;

const shared = globalThis as unknown as { watchtowerClock?: { timer: NodeJS.Timeout; startedAt: number } };

/** Why this process does not keep its own time and what to do instead, or null when it does. */
export const clockOff: string | null =
  process.env.NEXT_PHASE === "phase-production-build" ? "This is a build."
  : process.env.BUILT_IN_SCHEDULER === "false" ? "BUILT_IN_SCHEDULER is false, so a cron job has to call /api/cron every minute."
  // With the queue on, workers/scheduler.ts is the clock.
  : QUEUE_ENABLED ? "QUEUE_ENABLED is true, so the workers have to be running: pnpm worker:all-in-one."
  // `next dev` is a normal server even when VERCEL is set on your machine.
  : process.env.VERCEL && process.env.NODE_ENV === "production" ? "Set up a job on cron-job.org that calls /api/cron on this site every minute."
  : null;

/** Starts the clock once per process. Calling it again does nothing. */
export function ensureClock(): void {
  if (clockOff || shared.watchtowerClock) return;

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { checked, down, delivered } = await runDueChecks(60_000);
      if (checked) console.log(`[scheduler] Checked ${checked}, ${down} down${delivered ? `, sent ${delivered} alerts` : ""}`);
    } catch (error) {
      console.error("[scheduler] Could not run the checks, will try again:", error);
    } finally {
      busy = false;
    }
  };

  shared.watchtowerClock = { timer: setInterval(tick, TICK_MS), startedAt: Date.now() };
  console.log(`[scheduler] Running due checks every ${TICK_MS / 1000} s. No cron job needed.`);
  void tick();
}

/** Just started, so the first round may not have finished yet. */
export const clockIsWarmingUp = () =>
  shared.watchtowerClock !== undefined && Date.now() - shared.watchtowerClock.startedAt < 2 * 60_000;
