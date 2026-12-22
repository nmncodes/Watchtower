'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Fleet } from '@/lib/engine';

export type WarRoomRange = '24h' | '3d' | '7d';

export const RANGE_MS: Record<WarRoomRange, number> = {
  '24h': 24 * 3_600_000,
  '3d': 72 * 3_600_000,
  '7d': 168 * 3_600_000,
};

const REFRESH_MS = 30_000;

/** Folds an incremental response into what is already on screen. */
export function mergeFleet(current: Fleet, update: Fleet, viewMs: number): Fleet {
  const existing = new Map(current.services.map((s) => [s.id, s]));
  return {
    ...update,
    from: Math.max(current.from, update.now - viewMs),
    services: update.services.map((service) => {
      const before = existing.get(service.id);
      if (!before) return service;
      return { ...service, buckets: [...before.buckets.filter((b) => b.t < update.from), ...service.buckets] };
    }),
    incidents: [
      ...current.incidents.filter((i) => !update.incidents.some((u) => u.id === i.id)),
      ...update.incidents,
    ].sort((a, b) => a.startedAt - b.startedAt),
    deploys: [
      ...(current.deploys ?? []).filter((d) => !update.deploys?.some((u) => u.id === d.id)),
      ...(update.deploys ?? []),
    ].sort((a, b) => a.at - b.at),
  };
}

/** Live data: one full load per range, then small top-ups while the tab is visible. */
export function useFleet(range: WarRoomRange) {
  const [fleet, setFleet] = useState<Fleet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<Fleet | null>(null);

  const load = useCallback(
    async (incremental: boolean, signal: AbortSignal) => {
      const current = incremental ? latest.current : null;
      const lastBucket = current?.services.reduce((max, s) => Math.max(max, s.buckets[s.buckets.length - 1]?.t ?? 0), 0);
      const since = lastBucket ? `&since=${lastBucket}` : '';
      try {
        const res = await fetch(`/api/fleet?range=${range}${since}`, { signal });
        if (!res.ok) throw new Error(res.status === 401 ? 'Your session has expired. Sign in again.' : 'Could not load your services.');
        const update = (await res.json()) as Fleet;
        const next = current && since ? mergeFleet(current, update, RANGE_MS[range]) : update;
        latest.current = next;
        setFleet(next);
        setError(null);
      } catch (cause) {
        if (signal.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Could not load your services.');
      }
    },
    [range]
  );

  useEffect(() => {
    const controller = new AbortController();
    latest.current = null;
    void load(false, controller.signal);
    const timer = setInterval(() => {
      if (!document.hidden) void load(latest.current !== null, controller.signal);
    }, REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  return { fleet, error };
}
