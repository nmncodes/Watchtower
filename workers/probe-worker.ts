import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../lib/queue/connection';
import { QUEUE_NAMES, getPersistenceQueue } from '../lib/queue/queues';
import type { CheckRequestJob, CheckResultJob } from '../lib/queue/queues';
import { checkOptions, dueAfter, runDistributedCheck } from '../lib/monitor-checker';
import { loadProbeState, saveProbeState } from '../lib/globalping';
import { onShutdown } from './lifecycle';

const persistenceQueue = getPersistenceQueue();

const worker = new Worker<CheckRequestJob>(
  QUEUE_NAMES.MONITOR_CHECKS,
  async (job: Job<CheckRequestJob>) => {
    const { monitorId, kind, url, region, interval } = job.data;
    if (kind === 'HEARTBEAT') {
      // Nothing to ask: its deadline passed. Persistence decides what that means.
      await persistenceQueue.add('missed-heartbeat', { monitorId, timestamp: new Date().toISOString(), result: null });
      return;
    }

    await loadProbeState();
    const result = await runDistributedCheck(url, region, checkOptions(job.data));
    await saveProbeState();

    // Only persistence hears about it here. The incident worker is told once
    // the result is committed, so it can never act on state not yet written.
    const at = new Date();
    const resultJob: CheckResultJob = {
      monitorId,
      timestamp: at.toISOString(),
      result,
      due: dueAfter(result, interval, at)?.toISOString(),
    };
    await persistenceQueue.add('persist-result', resultJob);
    console.log(`[probe-worker] ${url}: ${result.status} (${result.upVotes}/${result.totalRegions} up)`);
  },
  {
    connection: createRedisConnection(),
    concurrency: Number(process.env.MONITOR_MAX_CONCURRENT_CHECKS ?? '10'),
  }
);

worker.on('failed', (job, err) => {
  console.error(`[probe-worker] Job ${job?.id} failed:`, err.message);
});

worker.on('error', (err) => {
  console.error('[probe-worker] Worker error:', err);
});

console.log('[probe-worker] Started, waiting for jobs...');

onShutdown('probe-worker', () => worker.close());
