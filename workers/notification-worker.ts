import { Worker } from 'bullmq';
import { createRedisConnection } from '../lib/queue/connection';
import { QUEUE_NAMES } from '../lib/queue/queues';
import type { NotificationJob } from '../lib/queue/queues';
import { flushDeliveries } from '../lib/deliveries';
import { onShutdown } from './lifecycle';

/**
 * Empties the outbox. A queue job wakes it for new messages; the timer picks up
 * retries, and anything whose wake-up call was lost.
 */
let running: Promise<void> | null = null;

function flush(): Promise<void> {
  running ??= flushDeliveries()
    .then(({ sent, failed }) => {
      if (sent || failed) console.log(`[notification-worker] Sent ${sent}, will retry ${failed}`);
    })
    .catch((err) => console.error('[notification-worker] Could not read the outbox:', err))
    .finally(() => {
      running = null;
    });
  return running;
}

const worker = new Worker<NotificationJob>(QUEUE_NAMES.NOTIFICATIONS, flush, {
  connection: createRedisConnection(),
  concurrency: 1,
});
const timer = setInterval(flush, 15_000);
void flush();

worker.on('error', (err) => console.error('[notification-worker] Worker error:', err));

console.log('[notification-worker] Started, waiting for jobs...');

onShutdown('notification-worker', async () => {
  clearInterval(timer);
  await worker.close();
  await running;
});
