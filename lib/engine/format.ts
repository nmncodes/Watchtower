import { DAY, HOUR, MINUTE } from './types';

export function formatDuration(ms: number): string {
  if (ms < MINUTE) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} min`;
  if (ms < DAY) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.round((ms % HOUR) / MINUTE);
    if (minutes === 60) return `${hours + 1} h`;
    return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  const days = Math.floor(ms / DAY);
  const hours = Math.round((ms % DAY) / HOUR);
  if (hours === 24) return `${days + 1} d`;
  return hours ? `${days} d ${hours} h` : `${days} d`;
}

export function formatMs(ms: number | null): string {
  if (ms === null) return 'No data';
  if (ms >= 100_000) return formatDuration(ms);
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`;
}

/** Rounds down, so 99.996% is never shown as a perfect 100%. */
export function formatUptime(ratio: number | null): string {
  if (ratio === null) return 'No data';
  if (ratio >= 1) return '100%';
  const digits = ratio >= 0.99 ? 2 : 1;
  const factor = 10 ** (digits + 2);
  return `${(Math.floor(ratio * factor) / factor * 100).toFixed(digits)}%`;
}

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
