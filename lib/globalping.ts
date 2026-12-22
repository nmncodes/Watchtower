import { STATE, readState, writeState } from "@/lib/system-state";
import { probeDemandPerHour } from "@/lib/schedule";
import { HOUR, MINUTE, scoutsPerCheck, type ProbeBudget } from "@/lib/engine";

/**
 * Everything about the probe network that is not the probe itself: how many
 * credits are left, and whether it is answering at all.
 */

export const GLOBALPING_ENABLED = process.env.GLOBALPING_ENABLED !== "false";
const TOKEN = process.env.GLOBALPING_API_TOKEN?.trim() || null;
const API = process.env.GLOBALPING_API_URL?.trim() || "https://api.globalping.io/v1";

/** Failures in a row before it is left alone, and for how long. */
const TRIP_AFTER = 3;
const COOL_OFF_MS = 2 * MINUTE;

interface ProbeState {
  remaining: number | null;
  resetAt: number | null;
  failures: number;
  openUntil: number;
  checksPerHour: number;
}

const FRESH: ProbeState = { remaining: null, resetAt: null, failures: 0, openUntil: 0, checksPerHour: 0 };
let state: ProbeState = { ...FRESH };
let loadedAt = 0;
let dirty = false;

/** Call once per batch. Serverless instances start knowing nothing, so ask the database. */
export async function loadProbeState(now = Date.now()): Promise<void> {
  if (!GLOBALPING_ENABLED || now - loadedAt < 30_000) return;
  loadedAt = now;
  const [stored, checksPerHour] = await Promise.all([
    readState<ProbeState>(STATE.probes).catch(() => null),
    probeDemandPerHour().catch(() => state.checksPerHour),
  ]);
  // Another process may have spent credits since; the lower number is the true one.
  if (stored?.value) {
    const theirs = stored.value;
    const sameWindow = Math.abs((theirs.resetAt ?? 0) - (state.resetAt ?? 0)) < MINUTE;
    state = {
      ...theirs,
      remaining:
        sameWindow && state.remaining !== null && theirs.remaining !== null
          ? Math.min(state.remaining, theirs.remaining)
          : theirs.remaining,
    };
  }
  state.checksPerHour = checksPerHour;
  if (state.resetAt !== null && state.resetAt <= now) {
    state.remaining = null;
    state.resetAt = null;
  }
}

export async function saveProbeState(): Promise<void> {
  if (!dirty) return;
  dirty = false;
  await writeState(STATE.probes, { ...state }).catch((error) => console.warn("[probes] Could not save state:", error));
}

export const probesAvailable = (now = Date.now()) => GLOBALPING_ENABLED && now >= state.openUntil;

export function scoutCount(regions: number, now = Date.now()): number {
  const budget: ProbeBudget = { remaining: state.remaining, resetAt: state.resetAt };
  return scoutsPerCheck({ budget, regions, checksPerHour: Math.max(1, state.checksPerHour), now });
}

export const creditsRemaining = () => state.remaining;

function recordFailure() {
  dirty = true;
  state.failures += 1;
  if (state.failures >= TRIP_AFTER) {
    state.openUntil = Date.now() + COOL_OFF_MS;
    state.failures = 0;
    console.warn(`[probes] Globalping is not answering. Checking from here for ${COOL_OFF_MS / 1000} s.`);
  }
}

/** A Globalping request with a timeout, credit tracking and a circuit breaker. */
export async function globalping(path: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response | null> {
  if (!probesAvailable()) return null;
  try {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { ...init.headers, ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });

    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    if (remaining !== null && Number.isFinite(Number(remaining))) {
      state.remaining = Number(remaining);
      state.resetAt = Date.now() + (reset !== null && Number.isFinite(Number(reset)) ? Number(reset) * 1000 : HOUR);
      dirty = true;
    }
    if (res.status === 429) {
      state.remaining = 0;
      dirty = true;
      return null;
    }
    // 4xx is about our request, not about whether the network is healthy.
    if (res.status >= 500) recordFailure();
    else if (state.failures) {
      state.failures = 0;
      dirty = true;
    }
    return res.ok ? res : null;
  } catch {
    recordFailure();
    return null;
  }
}

/** Tests only. */
export function resetProbeState(next: Partial<ProbeState> = {}) {
  state = { ...FRESH, ...next };
  loadedAt = Date.now();
  dirty = false;
}
