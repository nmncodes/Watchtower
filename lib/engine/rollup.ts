import { addValue, mergeInto, type Bins } from './sketch';
import { DAY, HOUR, MINUTE, PHASE_NAMES, type CheckSample, type ErrorKind } from './types';

/**
 * Rollups are how Watchtower keeps full fidelity without keeping every row.
 *
 * One bucket = one monitor over one slice of time, holding a cell per region.
 * Buckets move through tiers as they age, and because sketches merge exactly,
 * nothing is lost on the way down:
 *
 *   M15 (15 min, 7 days)  ->  H1 (1 hour, 35 days)  ->  D1 (1 day, forever)
 */

export type Grain = 'M15' | 'H1' | 'D1';

export const GRAIN_MS: Record<Grain, number> = { M15: 15 * MINUTE, H1: HOUR, D1: DAY };

/** Age at which a bucket is folded into the next tier. */
export const TIERS: { from: Grain; to: Grain; afterMs: number }[] = [
  { from: 'M15', to: 'H1', afterMs: 7 * DAY },
  { from: 'H1', to: 'D1', afterMs: 35 * DAY },
];

/** Keys are short because this is stored as JSONB, once per region per bucket. */
export interface Cell {
  /** probes */ n: number;
  /** up */ u: number;
  /** degraded */ g: number;
  /** down */ d: number;
  /** latency sketch of probes that got a usable answer */ b: Bins;
  /** errors by kind */ e?: Partial<Record<ErrorKind, number>>;
  /** non-2xx/3xx status codes */ c?: Record<string, number>;
  /** summed phase timings, in PHASE_NAMES order */ p?: number[];
  /** probes that contributed phase timings */ pn?: number;
}

export type Cells = Record<string, Cell>;

export interface Bucket {
  /** bucket start, epoch ms */
  t: number;
  checks: number;
  regions: Cells;
}

export function bucketStart(at: number, grain: Grain): number {
  return Math.floor(at / GRAIN_MS[grain]) * GRAIN_MS[grain];
}

export function emptyCell(): Cell {
  return { n: 0, u: 0, g: 0, d: 0, b: {} };
}

/** Fold one check into a bucket's cells. Mutates and returns `regions`. */
export function addCheck(regions: Cells, check: CheckSample): Cells {
  for (const probe of check.probes) {
    const cell = (regions[probe.region] ??= emptyCell());
    cell.n += 1;
    if (probe.status === 'UP') cell.u += 1;
    else if (probe.status === 'DEGRADED') cell.g += 1;
    else cell.d += 1;

    // A failed probe's duration is not a latency. A 10 s timeout or a 3 ms
    // connection refusal would both drag the percentiles somewhere false.
    // Zero means nobody measured it, such as a job that only says it finished.
    if (probe.status !== 'DOWN' && probe.ms > 0) addValue(cell.b, probe.ms);

    if (probe.error) {
      cell.e ??= {};
      cell.e[probe.error] = (cell.e[probe.error] ?? 0) + 1;
    }
    if (probe.code !== null && probe.code >= 400) {
      cell.c ??= {};
      cell.c[probe.code] = (cell.c[probe.code] ?? 0) + 1;
    }
    if (probe.phases && probe.status !== 'DOWN') {
      cell.p ??= [0, 0, 0, 0, 0];
      PHASE_NAMES.forEach((name, i) => (cell.p![i] += probe.phases![name]));
      cell.pn = (cell.pn ?? 0) + 1;
    }
  }
  return regions;
}

export function mergeCell(target: Cell, source: Cell): void {
  target.n += source.n;
  target.u += source.u;
  target.g += source.g;
  target.d += source.d;
  mergeInto(target.b, source.b);
  if (source.e) {
    target.e ??= {};
    for (const [kind, count] of Object.entries(source.e)) {
      const key = kind as ErrorKind;
      target.e[key] = (target.e[key] ?? 0) + (count ?? 0);
    }
  }
  if (source.c) {
    target.c ??= {};
    for (const [code, count] of Object.entries(source.c)) target.c[code] = (target.c[code] ?? 0) + count;
  }
  if (source.p) {
    target.p ??= [0, 0, 0, 0, 0];
    source.p.forEach((sum, i) => (target.p![i] += sum));
    target.pn = (target.pn ?? 0) + (source.pn ?? 0);
  }
}

export function mergeCells(target: Cells, source: Cells): Cells {
  for (const region in source) mergeCell((target[region] ??= emptyCell()), source[region]);
  return target;
}

/** Re-bucket to a coarser (or equal) grain. Input order does not matter. */
export function regrain(buckets: Bucket[], grain: Grain): Bucket[] {
  const out = new Map<number, Bucket>();
  for (const bucket of buckets) {
    const t = bucketStart(bucket.t, grain);
    let target = out.get(t);
    if (!target) out.set(t, (target = { t, checks: 0, regions: {} }));
    target.checks += bucket.checks;
    mergeCells(target.regions, bucket.regions);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

/** Every region and bucket in [from, to) collapsed into one cell. */
export function collapse(
  buckets: Bucket[],
  from: number,
  to: number,
  region?: string
): Cell {
  const total = emptyCell();
  for (const bucket of buckets) {
    if (bucket.t < from || bucket.t >= to) continue;
    if (region !== undefined) {
      if (bucket.regions[region]) mergeCell(total, bucket.regions[region]);
    } else {
      for (const name in bucket.regions) mergeCell(total, bucket.regions[name]);
    }
  }
  return total;
}
