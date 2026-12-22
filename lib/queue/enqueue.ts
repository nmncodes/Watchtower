import { claimDue } from '@/lib/schedule';
import { getMonitorChecksQueue } from './queues';

const BATCH = 500;
const MAX_BATCHES = 40;

/**
 * Moves everything that is due onto the queue. The job id is the monitor's own,
 * so a monitor already waiting is not queued a second time: when workers fall
 * behind, the queue stops growing instead of filling with repeats.
 */
export async function enqueueDue(): Promise<number> {
  const queue = getMonitorChecksQueue();
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i += 1) {
    const due = await claimDue(BATCH);
    if (!due.length) break;
    await queue.addBulk(
      due.map((monitor) => ({
        name: 'scheduled-check',
        data: {
          monitorId: monitor.id,
          kind: monitor.kind,
          url: monitor.url,
          region: monitor.region,
          interval: monitor.interval,
          suspect: monitor.suspect,
          expectBody: monitor.expectBody,
          acceptStatus: monitor.acceptStatus,
        },
        opts: { jobId: `check-${monitor.id}`, removeOnComplete: true, removeOnFail: true },
      }))
    );
    total += due.length;
    if (due.length < BATCH) break;
  }
  return total;
}
