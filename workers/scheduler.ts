import { enqueueDue } from '../lib/queue/enqueue';
import { finishUp } from '../lib/monitor-checker';
import { onShutdown } from './lifecycle';

/** Cheap to ask, because only monitors that are due are read. */
const TICK_MS = 10_000;

let current: Promise<void> | null = null;

async function tick() {
  try {
    const queued = await enqueueDue();
    if (queued) console.log(`[scheduler] Queued ${queued} due monitors`);
    await finishUp(Date.now() + TICK_MS);
  } catch (error) {
    console.error('[scheduler] Failed to run schedule:', error);
  }
}

function run() {
  // A slow round is not a reason to start a second one alongside it.
  current ??= tick().finally(() => {
    current = null;
  });
}

console.log(`[scheduler] Started internal clock (checking every ${TICK_MS / 1000}s)...`);
run();
const interval = setInterval(run, TICK_MS);

onShutdown('scheduler', async () => {
  clearInterval(interval);
  await current;
});
