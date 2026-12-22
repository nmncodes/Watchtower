/**
 * Next.js instrumentation entrypoint. Runs once when the server starts.
 */
export async function onRequestError() {
  // required export — no-op
}

export async function register() {
  // The condition has to be exactly this for Next to leave the import out of
  // the edge bundle, where Prisma cannot run.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { ensureClock } = await import("./lib/scheduler");
    ensureClock();
  }
}
