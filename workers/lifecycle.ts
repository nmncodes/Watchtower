/**
 * One orderly shutdown for the whole process.
 *
 * Each worker used to exit the process as soon as it had closed itself. Running
 * together, the first to finish killed the others in the middle of a job.
 */
const closers: { name: string; close: () => Promise<unknown> }[] = [];
let stopping = false;

const FORCE_AFTER_MS = 25_000;

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[workers] ${signal}: finishing current jobs`);
  // Platforms send SIGKILL after about 30 s. Leave on our own terms before that.
  setTimeout(() => {
    console.error('[workers] Jobs did not finish in time. They will be picked up again.');
    process.exit(1);
  }, FORCE_AFTER_MS).unref();

  const results = await Promise.allSettled(closers.map(({ close }) => close()));
  results.forEach((r, i) => {
    if (r.status === 'rejected') console.error(`[${closers[i].name}] Did not close cleanly:`, r.reason);
  });
  process.exit(0);
}

export function onShutdown(name: string, close: () => Promise<unknown>) {
  if (!closers.length) {
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  }
  closers.push({ name, close });
}

export const isStopping = () => stopping;
