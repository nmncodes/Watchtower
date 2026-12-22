'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTheme } from 'next-themes';
import { Loader2, Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WarRoom } from '@/components/war-room/war-room';
import type { WarRoomRange } from '@/components/war-room/use-fleet';
import { DAY, HOUR, MINUTE, type Fleet } from '@/lib/engine';
import { demoDeploys, demoFaults, simulateFleet } from '@/lib/engine/simulate';

export function DemoRoom() {
  const { resolvedTheme, setTheme } = useTheme();
  const [fleet, setFleet] = useState<Fleet | null>(null);
  const [range, setRange] = useState<WarRoomRange>('24h');

  useEffect(() => {
    // Let the page paint before spending a third of a second simulating a week.
    const timer = setTimeout(() => {
      const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
      setFleet(simulateFleet({ from: now - 10 * DAY, to: now, stepMs: 5 * MINUTE, faults: demoFaults(now), deploys: demoDeploys(now), noise: 0.0015 }));
    }, 30);
    return () => clearTimeout(timer);
  }, []);

  const dark = resolvedTheme === 'dark';

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="flex h-14 items-center justify-between border-b border-border px-4 sm:px-8">
        <Link href="/" className="font-semibold">Watchtower</Link>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={() => setTheme(dark ? 'light' : 'dark')} aria-label="Switch theme">
            {fleet && dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </Button>
          <Button asChild size="sm">
            <Link href="/auth/register">Watch your own sites</Link>
          </Button>
        </div>
      </header>
      {fleet ? (
        <WarRoom
          fleet={fleet}
          range={range}
          onRange={setRange}
          initialAt={fleet.now - 8.5 * HOUR}
          note={
            <p className="mt-3 max-w-xl text-sm text-muted-foreground">
              This shop is simulated, but nothing else is: the same engine reads your real monitors. Drag across the chart to move through time.
            </p>
          }
        />
      ) : (
        <div className="flex h-64 items-center justify-center">
          <Loader2 className="size-8 animate-spin text-muted-foreground" aria-label="Loading" />
        </div>
      )}
    </div>
  );
}
