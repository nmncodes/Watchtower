/** Imported first by every test and script that writes. It must never meet a real database. */
const host = new URL(process.env.DATABASE_URL ?? 'postgresql://none').hostname;
if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
  throw new Error(`Refusing to run: DATABASE_URL points at ${host}, not a local database.`);
}
process.env.MONITOR_ALLOW_PRIVATE_TARGETS = 'true';
process.env.GLOBALPING_API_URL ??= 'http://127.0.0.1:4555/v1';
process.env.GLOBALPING_ENABLED ??= 'true';
process.env.MONITOR_REGION_FAILURE_RETRY_DELAY_MS = '10';
process.env.BUILT_IN_SCHEDULER = 'false';
