'use client';

import { CopyField } from '@/components/copy-field';

export function pingUrl(token: string): string {
  return `${typeof window === 'undefined' ? '' : window.location.origin}/api/ping/${token}`;
}

/** How to connect a job, from the simplest line that works to one that also reports time and failure. */
export function HeartbeatSetup({ token }: { token: string }) {
  const url = pingUrl(token);
  return (
    <div className="space-y-4 text-sm">
      <div>
        <p className="mb-1.5">Add this to the end of your job:</p>
        <CopyField label="ping command" value={`curl -fsS -m 10 --retry 3 ${url}`} />
      </div>
      <div>
        <p className="mb-1.5">Or wrap it, to record how long it takes and whether it failed:</p>
        <CopyField
          multiline
          label="wrapped command"
          value={`curl -fsS -m 10 "${url}?s=start"; ./your-job.sh; curl -fsS -m 10 --retry 3 "${url}?code=$?"`}
        />
      </div>
      <p className="text-muted-foreground">Anyone with this address can report for the job, so treat it like a password.</p>
    </div>
  );
}

export function describeInterval(seconds: number): string {
  const units: [number, string][] = [[604_800, 'week'], [86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  for (const [size, name] of units) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return n === 1 ? `Every ${name}` : `Every ${n} ${name}s`;
    }
  }
  return `Every ${seconds} seconds`;
}

export const JOB_INTERVALS = [300, 900, 1_800, 3_600, 21_600, 43_200, 86_400, 604_800];
export const GRACE_PERIODS = [60, 300, 900, 1_800, 3_600, 10_800];
