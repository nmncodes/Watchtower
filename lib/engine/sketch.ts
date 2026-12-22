/**
 * A mergeable latency sketch with a relative-error guarantee (the DDSketch idea).
 *
 * Values land in logarithmically spaced bins: bin i covers (γ^(i-1), γ^i]. Any
 * quantile read back is within ±ALPHA of the true sample value, whether that
 * value is 40 ms or 9 s.
 *
 * The property the storage layer depends on: merging is just adding counts, so
 * merge(sketch(A), sketch(B)) === sketch(A ∪ B) exactly. Four 15-minute buckets
 * can be compacted into an hour, and hours into a day, with no loss. You cannot
 * do that with stored averages or stored p95s.
 */

export const ALPHA = 0.01;
const GAMMA = (1 + ALPHA) / (1 - ALPHA);
const LOG_GAMMA = Math.log(GAMMA);

/** Sparse bins: index -> count. Plain object so it round-trips through JSONB. */
export type Bins = Record<string, number>;

export function binIndex(value: number): number {
  return Math.ceil(Math.log(Math.max(1, value)) / LOG_GAMMA);
}

/** The value a bin reports: the point with equal relative error to both edges. */
export function binValue(index: number): number {
  return (2 * Math.pow(GAMMA, index)) / (GAMMA + 1);
}

export function addValue(bins: Bins, value: number, count = 1): void {
  if (!Number.isFinite(value) || value < 0) return;
  const key = String(binIndex(value));
  bins[key] = (bins[key] ?? 0) + count;
}

export function mergeInto(target: Bins, source: Bins): void {
  for (const key in source) target[key] = (target[key] ?? 0) + source[key];
}

export function countOf(bins: Bins): number {
  let total = 0;
  for (const key in bins) total += bins[key];
  return total;
}

export function quantile(bins: Bins, q: number): number | null {
  const indexes = Object.keys(bins).map(Number).sort((a, b) => a - b);
  const total = countOf(bins);
  if (total === 0) return null;

  const rank = Math.min(1, Math.max(0, q)) * (total - 1);
  let seen = 0;
  for (const index of indexes) {
    seen += bins[String(index)];
    if (seen > rank) return binValue(index);
  }
  return binValue(indexes[indexes.length - 1]);
}

/** How many samples were slower than `threshold` (exact to within one bin). */
export function countAbove(bins: Bins, threshold: number): number {
  const cut = binIndex(threshold);
  let above = 0;
  for (const key in bins) if (Number(key) > cut) above += bins[key];
  return above;
}
