'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { Card } from '@/components/ui/card';

interface DeliveryRow {
  id: string;
  event: string;
  about: string;
  channel: string;
  status: 'PENDING' | 'SENT' | 'FAILED';
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
}

const EVENT: Record<string, string> = { DOWN: 'is down', RECOVERY: 'is back up', BURN: 'is using up its error budget', CERTIFICATE: 'has a certificate expiring', TEST: 'test message' };

function outcome(row: DeliveryRow): string {
  if (row.status === 'SENT') return row.attempts > 1 ? `Delivered on try ${row.attempts}` : 'Delivered';
  if (row.status === 'FAILED') return `Not delivered${row.lastError ? `. ${row.lastError}` : ''}`;
  const when = row.nextAttemptAt && new Date(row.nextAttemptAt) > new Date() ? formatDistanceToNow(new Date(row.nextAttemptAt), { addSuffix: true }) : 'shortly';
  return row.attempts ? `Will try again ${when}${row.lastError ? `. ${row.lastError}` : ''}` : 'Sending';
}

/** `refresh` changes when something was just sent. */
export function DeliveryLog({ refresh }: { refresh: number }) {
  const [rows, setRows] = useState<DeliveryRow[]>([]);
  const load = useCallback(() => {
    fetch('/api/deliveries').then((r) => (r.ok ? r.json() : [])).then(setRows).catch(() => undefined);
  }, []);
  useEffect(load, [load, refresh]);

  if (!rows.length) return null;
  return (
    <Card className="p-6">
      <h2 className="text-lg font-semibold">Recent alerts</h2>
      <ul className="divide-y divide-border text-sm">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5">
            <span className="min-w-0"><span className="font-medium">{row.about}</span> {EVENT[row.event] ?? row.event.toLowerCase()} <span className="text-muted-foreground">to {row.channel}</span></span>
            <span className="text-muted-foreground">{formatDistanceToNow(new Date(row.createdAt), { addSuffix: true })}</span>
            <span className="basis-full break-words" style={{ color: row.status === 'FAILED' ? 'var(--signal-down)' : row.status === 'SENT' ? 'var(--muted-foreground)' : 'var(--signal-slow-text)' }}>{outcome(row)}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
