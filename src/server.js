// Web entry point. Production Compose runs jobs in the dedicated worker; the
// legacy shared-hosting scheduler remains available unless explicitly disabled.
import cron from 'node-cron';
import { config, assertProdConfig } from './config.js';
import { migrate, closePool, withAdvisoryLock } from './db.js';
import { bootstrap } from './bootstrap.js';
import os from 'node:os';
import { tick, recordHeartbeat } from './jobs.js';
import { scheduleJobs } from './worker.js';
import { buildApp } from './app.js';
import { sealLegacyConnections } from './seal-connections.js';

const missing = assertProdConfig();
if (missing.length && config.isProd()) {
  console.error(JSON.stringify({ level: 'fatal', msg: 'missing required env', missing }));
  process.exit(1);
}

let app;
let schedule;
let bootTimer;
let pending;
let stopping = false;
const shutdown = new AbortController();

async function runTick(reason) {
  if (pending || stopping) return;
  pending = (async () => {
    // Shared hosting runs the worker in this process: record its heartbeat so /healthz reports it
    // (the in-process schedule runs every minute; the external */5 cron wakes the process if Hostinger idles it).
    await recordHeartbeat(`web-${os.hostname()}-${process.pid}`, { scheduled: true }).catch(() => {});
    await scheduleJobs((level, msg) => app.log[level === 'error' ? 'error' : 'info'](msg));
    const summary = await tick({ budgetMs: 25000, signal: shutdown.signal, log: (level, msg) => app.log[level === 'error' ? 'error' : 'info'](msg) });
    app.log.info({ ...summary, reason }, 'jobs tick');
  })().catch((error) => app.log.error({ err: error }, 'jobs tick failed')).finally(() => { pending = null; });
  await pending;
}

async function stop() {
  if (stopping) return;
  stopping = true;
  shutdown.abort();
  schedule?.stop();
  clearTimeout(bootTimer);
  const force = setTimeout(() => process.exit(1), 45000);
  force.unref();
  try {
    await app?.close();
    if (pending) await pending;
    await closePool();
  } finally { clearTimeout(force); }
}

try {
  const migration = await migrate();
  // Shared hosting has no shell: seal any plaintext connector config in place (idempotent) when a key is set.
  if (process.env.CONNECTOR_ENCRYPTION_KEY) {
    const sealed = await withAdvisoryLock('seal-connections', () => sealLegacyConnections({ apply: true }));
    if (!sealed.acquired) throw new Error('Connector sealing lock unavailable');
  }
  const seeded = await withAdvisoryLock('bootstrap', () => bootstrap());
  if (!seeded.acquired) throw new Error('Owner bootstrap lock unavailable');
  app = await buildApp({ logger: true });
  app.log.info({ applied: migration.applied, total: migration.total }, 'migrations');
  for (const warning of migration.warnings || []) app.log.warn(warning);
  { const { checkStorageMarker } = await import('./field/storage-marker.js'); const mk = checkStorageMarker(config.fileStorageDir); app.log.info({ storage_kept: mk.kept, since: mk.since }, mk.message); }
  if (process.env.RUN_BACKGROUND_JOBS !== '0') {
    // Every minute by default (2026-10-04): queued work (Drive mirrors, reminders, imports) used to wait up to 15 min.
    // A tick with nothing due is a couple of cheap queries; runTick never overlaps itself. JOBS_TICK_CRON overrides.
    schedule = cron.schedule(process.env.JOBS_TICK_CRON || '* * * * *', () => runTick('cron'));
    bootTimer = setTimeout(() => runTick('boot'), 20000);
    bootTimer.unref();
  }
  await app.listen({ port: config.port, host: config.host });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch (error) {
  // Never accept traffic against a partially migrated or unbootstrapped database.
  console.error(JSON.stringify({ level: 'fatal', msg: 'startup failed', error: error.message }));
  process.exitCode = 1;
  await stop();
}
