import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../lib/queue/connection';
import { QUEUE_NAMES, getIncidentQueue } from '../lib/queue/queues';
import type { CheckResultJob } from '../lib/queue/queues';
import { ingestCheck } from '../lib/ingest';
import { recordMissedHeartbeat } from '../lib/heartbeat';
import { compactTelemetry } from '../lib/telemetry';
import { onShutdown } from './lifecycle';

const incidentQueue = getIncidentQueue();

/**
 * Lets the rest of a scheduling round land first, so a service is not blamed
 * for a dependency whose own failure is still in the queue behind it.
 */
const SETTLE_DELAY_MS = 15_000;

const worker = new Worker<CheckResultJob>(
  QUEUE_NAMES.CHECK_RESULTS_PERSISTENCE,
  async (job: Job<CheckResultJob>) => {
    const { monitorId, timestamp, result, due } = job.data;
    const outcome = result
      ? await ingestCheck(monitorId, result, new Date(timestamp), due ? new Date(due) : undefined)
      : await recordMissedHeartbeat(monitorId);

    if (!outcome?.applied) {
      console.log(`[persistence-worker] Ignored a duplicate, late or paused check for ${monitorId}`);
      return;
    }

    await incidentQueue.add(
      'settle',
      {
        monitorId,
        openedIncidentId: outcome.openedIncidentId,
        resolvedIncidentIds: outcome.resolvedIncidentIds,
      },
      {
        jobId: `settle-${monitorId}-${new Date(timestamp).getTime()}`,
        delay: outcome.openedIncidentId ? SETTLE_DELAY_MS : 0,
      }
    );
    console.log(`[persistence-worker] ${outcome.name}: ${outcome.status}${outcome.statusChanged ? ' (changed)' : ''}`);
  },
  {
    connection: createRedisConnection(),
    concurrency: 10,
  }
);

worker.on('failed', (job, err) => {
  console.error(`[persistence-worker] Job ${job?.id} failed:`, err.message);
});

const compact = () =>
  compactTelemetry()
    .then((rows) => rows && console.log(`[persistence-worker] Compacted ${rows} buckets`))
    .catch((err) => console.error('[persistence-worker] Compaction failed:', err));
const compaction = setInterval(compact, 60 * 60 * 1000);
void compact();

console.log('[persistence-worker] Started, waiting for jobs...');

onShutdown('persistence-worker', () => {
  clearInterval(compaction);
  return worker.close();
});
