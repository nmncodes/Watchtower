'use client';

import { memo, useEffect, useRef } from 'react';
import { binValue, GRAIN_MS, mergeInto, quantile, regrain, type Bins, type Bucket, type Grain, type Service } from '@/lib/engine';

export interface Scale {
  min: number;
  max: number;
  ticks: number[];
}

/** One scale for every strip, so heights can be compared between services. */
export function fleetScale(everything: Service[]): Scale {
  // Jobs run for minutes. On one scale with websites they would flatten them.
  const sites = everything.filter((s) => s.kind !== 'HEARTBEAT');
  const services = sites.length ? sites : everything;
  const all: Bins = {};
  for (const service of services) {
    for (const bucket of service.buckets) {
      for (const region in bucket.regions) mergeInto(all, bucket.regions[region].b);
    }
  }
  const min = (quantile(all, 0.002) ?? 50) / 1.15;
  const max = Math.max((quantile(all, 0.9995) ?? 1000) * 1.1, min * 8);
  const ticks = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000].filter((t) => t > min * 1.3 && t < max / 1.15);
  const middle = ticks.length > 2 ? [ticks[0], ticks[ticks.length - 1]] : ticks;
  return { min, max, ticks: middle };
}

const ROW = 2;

export function yOf(ms: number, height: number, scale: Scale): number {
  const low = Math.log(scale.min);
  const share = (Math.log(Math.min(scale.max, Math.max(scale.min, ms))) - low) / (Math.log(scale.max) - low);
  return height - 5 - share * (height - 10);
}

/** Per region, the point above which a response is outside its own normal range. */
function ceilings(buckets: Bucket[]): Record<string, number> {
  const all: Record<string, Bins> = {};
  for (const bucket of buckets) {
    for (const region in bucket.regions) {
      mergeInto((all[region] ??= {}), bucket.regions[region].b);
    }
  }
  return Object.fromEntries(
    Object.entries(all).map(([region, bins]) => {
      const q1 = quantile(bins, 0.25) ?? 0;
      const q3 = quantile(bins, 0.75) ?? 0;
      return [region, Math.max(q3 + 1.5 * (q3 - q1), 1.4 * (quantile(bins, 0.5) ?? 0))];
    })
  );
}

interface StripProps {
  service: Service;
  from: number;
  to: number;
  grain: Grain;
  height: number;
  scale: Scale;
  /** moments something was deployed to this service */
  deploys?: number[];
  /** changes when the theme does, to force a repaint with new colours */
  theme: string;
}

/**
 * One service's response times as a strip chart. Every region is measured
 * separately, so each one draws its own line of ink: nearest at the bottom,
 * furthest at the top. A line that jumps is a region in trouble. All of them
 * lifting together is the server.
 */
export const Strip = memo(function Strip({ service, from, to, grain, height, scale, deploys, theme }: StripProps) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;

    const paint = () => {
      const width = canvas.clientWidth;
      if (!width) return;
      const ratio = Math.min(3, window.devicePixelRatio || 1);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      ctx.clearRect(0, 0, width, height);

      const style = getComputedStyle(canvas);
      const ink = style.getPropertyValue('--foreground').trim();
      const slow = style.getPropertyValue('--signal-slow').trim();
      const down = style.getPropertyValue('--signal-down').trim();
      const line = style.getPropertyValue('--border').trim();
      const x = (t: number) => ((t - from) / (to - from)) * width;

      ctx.fillStyle = line;
      for (const tick of scale.ticks) ctx.fillRect(0, Math.round(yOf(tick, height, scale)), width, 1);

      // What state it was in, from the exact timeline rather than the buckets
      for (const interval of service.intervals) {
        const left = Math.max(0, x(interval.from));
        const right = Math.min(width, x(interval.to ?? to));
        if (right <= 0 || left >= width || interval.status === 'UP') continue;
        const w = Math.max(2, right - left);
        if (interval.status === 'UNKNOWN') {
          ctx.save();
          ctx.beginPath();
          ctx.rect(left, 0, w, height);
          ctx.clip();
          ctx.strokeStyle = line;
          ctx.lineWidth = 1;
          for (let i = left - height; i < left + w; i += 6) {
            ctx.beginPath();
            ctx.moveTo(i, height);
            ctx.lineTo(i + height, 0);
            ctx.stroke();
          }
          ctx.restore();
          continue;
        }
        ctx.fillStyle = interval.status === 'DOWN' ? down : slow;
        ctx.globalAlpha = interval.status === 'DOWN' ? 0.85 : 0.28;
        ctx.fillRect(left, 0, w, height);
        ctx.globalAlpha = 1;
      }

      const visible = regrain(service.buckets.filter((b) => b.t >= from - GRAIN_MS[grain] && b.t <= to), grain);
      const limit = ceilings(service.buckets);
      const column = Math.max(1, x(from + GRAIN_MS[grain]));
      const rows = Math.ceil(height / ROW);

      for (const bucket of visible) {
        const left = x(bucket.t);
        const normal = new Float32Array(rows);
        const raised = new Float32Array(rows);
        let peak = 0;
        let failed = 0;
        let probes = 0;
        for (const region in bucket.regions) {
          const cell = bucket.regions[region];
          failed += cell.d;
          probes += cell.n;
          for (const key in cell.b) {
            const value = binValue(Number(key));
            const row = Math.min(rows - 1, Math.max(0, Math.floor(yOf(value, height, scale) / ROW)));
            const target = value > limit[region] ? raised : normal;
            target[row] += cell.b[key];
            peak = Math.max(peak, target[row]);
          }
        }
        const drawColumn = (values: Float32Array, color: string, floor: number) => {
          ctx.fillStyle = color;
          for (let r = 0; r < rows; r += 1) {
            if (!values[r]) continue;
            ctx.globalAlpha = floor + (1 - floor) * Math.sqrt(values[r] / peak);
            ctx.fillRect(left, r * ROW, column + 0.4, ROW);
          }
          ctx.globalAlpha = 1;
        };
        drawColumn(normal, ink, 0.12);
        drawColumn(raised, slow, 0.45);

        // A few failing probes, not enough to be called down
        if (failed && failed < probes) {
          const h = Math.max(3, (failed / probes) * 16);
          ctx.fillStyle = down;
          ctx.fillRect(left, height - h, Math.max(2, column - 0.5), h);
        }
      }

      ctx.fillStyle = ink;
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1;
      for (const moment of deploys ?? []) {
        const left = Math.round(x(moment)) + 0.5;
        if (left < 0 || left > width) continue;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(left, 6);
        ctx.lineTo(left, height);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(left - 4, 0);
        ctx.lineTo(left + 4, 0);
        ctx.lineTo(left, 7);
        ctx.fill();
      }
    };

    paint();
    // The theme class lands on <html> after this effect, so look again next frame.
    const frame = requestAnimationFrame(paint);
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [service, from, to, grain, height, scale, deploys, theme]);

  return <canvas ref={ref} className="block w-full" style={{ height }} aria-hidden="true" />;
});
