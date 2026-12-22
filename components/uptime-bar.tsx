import { format } from 'date-fns';
import { formatDuration } from '@/lib/engine/format';

export interface UptimeSlot {
  from: number;
  status: 'UP' | 'DEGRADED' | 'DOWN' | 'UNKNOWN';
  downMs: number;
}

const LOOK = {
  UP: { background: 'var(--signal-up)', opacity: 0.8 },
  DEGRADED: { background: 'var(--signal-slow)' },
  DOWN: { background: 'var(--signal-down)' },
  UNKNOWN: { background: 'var(--muted)' },
};

/** One bar per slice of time, coloured by the worst thing that happened in it. */
export function UptimeBar({ slots, height = 32, label, unit = 'time' }: { slots: UptimeSlot[]; height?: number; label: string; unit?: 'time' | 'day' }) {
  const describe = (slot: UptimeSlot) => {
    const when = format(slot.from, unit === 'day' ? 'd MMM yyyy' : 'd MMM, HH:mm');
    if (slot.status === 'UNKNOWN') return `${when}: not checked`;
    if (slot.status === 'DOWN') return `${when}: down for ${formatDuration(slot.downMs)}`;
    return `${when}: ${slot.status === 'UP' ? 'up' : 'degraded'}`;
  };
  return (
    <div className="flex gap-px" role="img" aria-label={label}>
      {slots.map((slot) => (
        <div key={slot.from} className="min-w-0 flex-1 rounded-[1px] hover:brightness-110" style={{ height, ...LOOK[slot.status] }} title={describe(slot)} />
      ))}
    </div>
  );
}
