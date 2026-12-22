'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useFleet, type WarRoomRange } from '@/components/war-room/use-fleet';
import { WarRoom } from '@/components/war-room/war-room';

export default function WarRoomPage() {
  const [range, setRange] = useState<WarRoomRange>('24h');
  const { fleet, error } = useFleet(range);

  if (!fleet) {
    return (
      <div className="flex h-64 items-center justify-center text-muted-foreground">
        {error ? <p role="alert">{error}</p> : <Loader2 className="size-8 animate-spin" aria-label="Loading" />}
      </div>
    );
  }

  return (
    <>
      {error && (
        <p role="alert" className="border-b border-border bg-muted px-4 py-2 text-sm sm:px-8">
          {error} Showing the last data received.
        </p>
      )}
      <WarRoom fleet={fleet} range={range} onRange={setRange} monitorLinks />
    </>
  );
}
