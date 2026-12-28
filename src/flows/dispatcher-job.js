// Worker-side Flows schedule tick (2026-12-14). Production runs jobs in a
// dedicated worker process where the flows HTTP plugin is never mounted, so
// this module builds its own standalone dispatcher from the MariaDB pool —
// same stores, same scheduler, same engine, real spine adapters — and
// registers a deduped per-minute tick job on src/jobs.js, the exact pattern
// the CRM bulk-job tick uses. worker.js scheduleJobs() calls
// ensureFlowsScheduleJobs() on every scheduler pass; with FLOWS_DISPATCHER
// off (the default) both entry points return immediately and enqueue nothing.
//
// The durable scheduler's lease + next_run_at advance is the double-fire
// guard, and tickSchedules() re-checks status='active' before every run, so
// a flow unpublished after its schedule row was written can never fire.

import { getPool } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { createFlowStore } from './flow-store.js';
import { createDurableScheduler } from './scheduler.js';
import { createQueueWorker } from './queue-worker.js';
import { createDataTablesStore } from './data-tables.js';
import { createVariablesStore } from './variables.js';
import { createCustomNodesStore } from './custom-nodes.js';
import { createRankHubSpineAdapters } from './rankhub-adapters.js';
import { executeWorkflow } from './engine.js';
import { createGoogleSheetsAdapter } from './google-sheets.js';
import { resolveExternalHttpAdapter } from './external-http.js';
import { createCredentialStore } from './credentials.js';
import { createFlowDispatcher, isFlowsDispatcherEnabled } from './dispatcher.js';

export const FLOWS_SCHEDULE_JOB = 'flows_schedule_tick';

export function buildStandaloneDispatcher({ pool = null, env = process.env, log = () => {} } = {}) {
  const realPool = pool || getPool();
  if (!realPool) {
    const err = new Error('flows_dispatcher_job_requires_mysql_pool');
    err.code = 'FLOW_DISPATCHER_POOL_REQUIRED';
    throw err;
  }
  const store = createFlowStore({ pool: realPool });
  const scheduler = createDurableScheduler({ pool: realPool });
  const queueWorker = createQueueWorker({ maxConcurrency: 4, rateLimitPerMinute: 120 });
  const dataTablesStore = createDataTablesStore({ pool: realPool });
  const variablesStore = createVariablesStore({ pool: realPool });
  const customNodesStore = createCustomNodesStore({ pool: realPool });
  const spineAdapters = createRankHubSpineAdapters({ pool: realPool });
  // G-21: scheduled/dispatcher runs get the same production external adapter
  // + sealed credential store as the web plugin (adapter exists only while
  // FLOWS_EXTERNAL_LIVE_ENABLED=1; before G-21 the dispatcher passed neither,
  // so dispatched flows could never call out live or resolve vault auth).
  const externalHttpAdapter = resolveExternalHttpAdapter({ env });
  const credentialStore = createCredentialStore({ pool: realPool, env });

  async function runWorkflow({ scope, workflow, input, triggerSource }) {
    const result = await executeWorkflow({
      workflow,
      input,
      scope,
      spineAdapters,
      externalHttpAdapter,
      credentialStore,
      googleSheetsAdapter: createGoogleSheetsAdapter(),
      subWorkflowResolver: (s, childId) => store.getWorkflow(s, childId),
      dataTablesStore,
      variablesStore,
      customNodesStore,
      env,
    });
    const execution = await store.recordExecution(scope, {
      workflow_id: workflow.id,
      workflow_version: workflow.version_num,
      trigger_source: triggerSource,
      status: result.status,
      mode: result.mode,
      input,
      run_data: result.run_data,
      summary: { steps_executed: result.steps_executed, paused_at_node_name: result.paused_at_node_name || null },
      error_node_id: result.error_node_id,
      error_message: result.error_message,
      duration_ms: result.duration_ms,
    });
    for (const ap of result.pending_approvals || []) {
      await store.createApproval(scope, {
        workflow_id: workflow.id,
        execution_id: execution.id,
        node_id: ap.node_id,
        node_name: ap.node_name,
        action_kind: ap.action_kind,
        title: ap.title,
        summary: ap.summary,
        draft_payload: ap.draft_payload,
      });
    }
    if (result.status === 'failed') {
      queueWorker.recordDlq(scope, {
        workflow_id: workflow.id,
        execution_id: execution.id,
        error_message: result.error_message || 'execution_failed',
        payload: input,
      });
    }
    return { execution, result };
  }

  const dispatcher = createFlowDispatcher({ store, scheduler, queueWorker, runWorkflow, env, log });

  // The schedule table only holds rows for flows synced at publish time (web
  // process) — a flow published while the dispatcher was off, or restored
  // from a snapshot, has none. Sync from the workflow rows themselves so the
  // tick is self-healing: active + schedule-triggered + a cron expression.
  async function syncAllSchedules() {
    // System scan across scopes (worker scheduler pass): every row is then
    // synced strictly under its own (workspace_id, project_id) scope.
    const [rows] = await realPool.query(
      `SELECT * FROM va_flow_workflows
       WHERE workspace_id > 0 AND project_id > 0
         AND status = 'active' AND (trigger_kind = 'schedule' OR schedule_cron IS NOT NULL)`
    );
    let synced = 0;
    for (const row of rows || []) {
      const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: null };
      const rec = await dispatcher.syncScheduleForWorkflow(scope, row);
      if (rec) synced += 1;
    }
    return synced;
  }

  return { dispatcher, syncAllSchedules, store, scheduler };
}

registerJob(FLOWS_SCHEDULE_JOB, async (job, { log = () => {} } = {}) => {
  if (!isFlowsDispatcherEnabled(process.env)) return { done: true, result: { skipped: 'flag off' } };
  const { dispatcher, syncAllSchedules } = buildStandaloneDispatcher({ log });
  // Tick BEFORE sync (belt-and-braces with the scheduler's preserve rule):
  // due rows fire first; the sync that follows can then only create rows
  // for newly published flows or advance already-fired ones — it can never
  // roll a due row past its slot before the due-check sees it.
  const { triggered } = await dispatcher.tickSchedules({ now: new Date() });
  const synced = await syncAllSchedules();
  return { done: true, result: { synced, triggered_count: triggered.length } };
});

export async function ensureFlowsScheduleJobs() {
  if (!isFlowsDispatcherEnabled(process.env)) return false;
  const minute = Math.floor(Date.now() / 60000);
  await enqueue(FLOWS_SCHEDULE_JOB, { key: `flows-sched:${minute}` }, { dedupe: true });
  return true;
}
