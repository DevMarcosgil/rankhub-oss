// GTM Executors Phase 2, Lane A — the foundation-probes runner adapter.
// Mirrors src/gtm/waterfall.js's structure: load the registered runner
// row, pass the Phase 1 mode gate (canExecute from runners.js) BEFORE
// anything is recorded, execute, then record the run + evidence through
// runner-store's startRun/finishRun. The probe itself is pure
// (src/gtm/probes.js) and fixture-fed from the runner's stored config —
// no live DNS, no network. Config shape: see the INTEGRATION NOTE at
// the top of probes.js.
import { fail } from '../crm/store.js';
import { canExecute } from './runners.js';
import { runProbe, PROBE_TYPES } from './probes.js';
import * as store from './runner-store.js';

export const PROBE_RUNNER_KEY = 'foundation-probes';

export async function runProbeForRunner(s, { runnerId, confirm = false } = {}) {
  if (runnerId == null) fail(400, 'A runner id is required.');
  const runner = await store.runnerById(s, runnerId); // 404s out of scope
  if (runner.runnerKey !== PROBE_RUNNER_KEY) {
    fail(400, `Runner ${runnerId} is '${runner.runnerKey}', not '${PROBE_RUNNER_KEY}'.`);
  }

  // The Phase 1 mode gate, with its exact refusal wording: manual never
  // runs, assisted needs the owner tap (confirm). A refusal records
  // NOTHING — no gtm_runner_runs row is written before this point.
  const gate = canExecute(runner.mode, { confirm });
  if (!gate.ok) fail(400, gate.reason);

  const config = runner.config || {};
  const probeType = String(config.probeType || '');
  if (!PROBE_TYPES.includes(probeType)) {
    fail(400, `Unknown probe type '${probeType}'. Expected one of: ${PROBE_TYPES.join(', ')}.`);
  }

  const run = await store.startRun(s, { runnerId: runner.id });
  try {
    const result = runProbe(probeType, config);
    // The RUN completed either way; the probe verdict (pass/fail) is the
    // evidence, carried in detail — same convention as the waterfall,
    // whose misses are claim rows, not failed runs.
    const finished = await store.finishRun(s, run.id, {
      status: 'done',
      processed: 1,
      skippedDone: 0,
      costMicro: 0,
      detail: { probeType, ...(config.domain ? { domain: config.domain } : {}), result },
    });
    return { run: finished, result, runner };
  } catch (e) {
    await store.finishRun(s, run.id, { status: 'failed', detail: { probeType, error: String(e?.message || e).slice(0, 200) } }).catch(() => {});
    throw e;
  }
}
