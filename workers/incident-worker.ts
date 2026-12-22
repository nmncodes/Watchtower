import { Worker, Job } from 'bullmq';
import { createRedisConnection } from '../lib/queue/connection';
import { QUEUE_NAMES, getNotificationsQueue } from '../lib/queue/queues';
import type { IncidentJob } from '../lib/queue/queues';
import { evaluateObjectives, settleOpenedIncident, settleResolvedIncident } from '../lib/incidents';
import { onShutdown } from './lifecycle';

const notificationsQueue = getNotificationsQueue();

const worker = new Worker<IncidentJob>(
  QUEUE_NAMES.CHECK_RESULTS_INCIDENT,
  async (job: Job<IncidentJob>) => {
    const { monitorId, openedIncidentId, resolvedIncidentIds } = job.data;

    if (openedIncidentId) {
      const sent = await settleOpenedIncident(openedIncidentId);
      if (sent) console.log(`[incident-worker] ${sent.monitorName} is down: ${sent.cause ?? 'cause unknown'}`);
    }
    for (const id of resolvedIncidentIds) await settleResolvedIncident(id);
    await evaluateObjectives(monitorId);
    // Wake the sender. If this is lost, its own timer finds the message anyway.
    await notificationsQueue.add('wake', {}, { jobId: 'wake', delay: 200, removeOnComplete: true, removeOnFail: true });
  },
  {
    connection: createRedisConnection(),
    concurrency: 5,
  }
);

worker.on('failed', (job, err) => {
  console.error(`[incident-worker] Job ${job?.id} failed:`, err.message);
});

console.log('[incident-worker] Started, waiting for jobs...');

onShutdown('incident-worker', () => worker.close());
