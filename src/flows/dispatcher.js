// Flows Trigger Dispatcher (2026-12-14): the missing wiring between real
// RankHub domain events / the durable schedule table and published Flows.
//
// - Event dispatch: src/crm/events.js emitEvent() bridges its real business
//   events here (post-commit, fails open). Only flows in the SAME
//   (workspace_id, project_id) with status 'active' and a matching
//   rankhub_event trigger fire — drafts and paused flows never run.
// - Schedule tick: the worker-side job (dispatcher-job.js) and the plugin
//   share tickSchedules(); the durable scheduler's lease + next_run_at
//   advance is the double-fire guard (one slot fires once).
// - Everything sits behind FLOWS_DISPATCHER (default OFF). With the flag off
//   dispatchEvent/tickSchedules are no-ops and the CRM bridge never calls in.
// - Email/SMS nodes are untouched: they are draft nodes that pause for 1-tap
//   approval by construction, dispatcher or not. external_live stays locked
//   in the flow store exactly as before.

export const FLOWS_DISPATCHER_FLAG = 'FLOWS_DISPATCHER';

export function isFlowsDispatcherEnabled(env = process.env) {
  return String(env?.[FLOWS_DISPATCHER_FLAG] ?? '0') === '1';
}

// ---- process-wide registry -------------------------------------------------
// The flows plugin (web process) registers its dispatcher at mount time; the
// CRM event bridge resolves it through here so business modules never import
// the plugin. The worker process builds its own standalone dispatcher for
// the schedule tick (dispatcher-job.js) and does not rely on this registry.
let registeredDispatcher = null;

export function registerFlowsDispatcher(dispatcher) {
  registeredDispatcher = dispatcher || null;
  return registeredDispatcher;
}

export function getFlowsDispatcher() {
  return registeredDispatcher;
}

export function clearFlowsDispatcher() {
  registeredDispatcher = null;
}

// ---- CRM event mapping ------------------------------------------------------
// Keys on the left are the event types the app already emits through
// src/crm/events.js emitEvent() at real state changes; keys on the right are
// the rankhub_event keys the CRR automation pack declares. A mapping may
// depend on the payload (a call only counts as missed when its final status
// says so; a job only counts when it lands ON the named board status).
export function mapCrmEventToFlowEvents(type, payload = {}) {
  switch (String(type || '')) {
    case 'job.created':
      // A new field job IS a new lead for speed-to-lead purposes (R-09).
      return ['lead.created'];
    case 'call_details':
      return payload?.status === 'missed' ? ['call.missed'] : [];
    case 'proposal.sent':
      return ['bid.submitted'];
    case 'job.status':
      if (payload?.to === 'Scheduled') return ['job.scheduled'];
      if (payload?.to === 'Completed') return ['job.completed'];
      return [];
    case 'invoice':
      return payload?.status === 'paid' ? ['invoice.paid'] : [];
    case 'invoice_overdue':
      return ['invoice.overdue'];
    case 'new_review_received':
      return ['review.received'];
    default:
      return [];
  }
}

// Bridge called from src/crm/events.js emitEvent(). Fails open: any problem
// (no dispatcher, flag off, dispatcher error) leaves the business change
// exactly as it was — automations must never break the underlying write.
export function bridgeCrmEventToFlows(db, scope, type, who = {}, payload = {}) {
  try {
    const keys = mapCrmEventToFlowEvents(type, payload);
    if (!keys.length) return false;
    const dispatcher = getFlowsDispatcher();
    if (!dispatcher || !dispatcher.enabled) return false;
    const flowScope = { workspaceId: scope?.workspaceId, projectId: scope?.projectId, userId: scope?.userId ?? null };
    if (!flowScope.workspaceId || !flowScope.projectId) return false;
    const flowPayload = {
      ...(payload || {}),
      contact_id: who?.contactId ?? payload?.contact_id ?? null,
      job_id: who?.jobId ?? payload?.job_id ?? null,
      company_id: who?.companyId ?? payload?.company_id ?? null,
      crm_event_type: String(type),
    };
    const run = () => {
      for (const key of keys) {
        Promise.resolve(dispatcher.dispatchEvent(flowScope, key, flowPayload)).catch(() => {});
      }
    };
    // Same post-commit pattern as the CRM workflow kick: the event exists
    // only if the business change committed.
    if (db && typeof db.after === 'function') db.after(run);
    else run();
    return true;
  } catch {
    return false;
  }
}

// ---- graph helpers ----------------------------------------------------------
function parseGraph(workflow) {
  try {
    if (typeof workflow?.graph_json === 'string' && workflow.graph_json) return JSON.parse(workflow.graph_json);
    if (workflow?.graph && typeof workflow.graph === 'object') return workflow.graph;
  } catch { /* fall through */ }
  return { nodes: [], connections: {} };
}

export function workflowEventKey(workflow) {
  if (workflow?.trigger_event_key) return String(workflow.trigger_event_key);
  const graph = parseGraph(workflow);
  const node = (graph.nodes || []).find((n) => n.type === 'trigger.rankhub_event');
  return node?.parameters?.event_key ? String(node.parameters.event_key) : null;
}

export function workflowCron(workflow) {
  if (workflow?.schedule_cron) return String(workflow.schedule_cron);
  const graph = parseGraph(workflow);
  const node = (graph.nodes || []).find((n) => n.type === 'trigger.schedule');
  return node?.parameters?.cron ? String(node.parameters.cron) : null;
}

export function isEventTriggered(workflow) {
  if (workflow?.trigger_kind === 'rankhub_event') return true;
  const graph = parseGraph(workflow);
  return (graph.nodes || []).some((n) => n.type === 'trigger.rankhub_event');
}

export function isScheduleTriggered(workflow) {
  if (workflow?.trigger_kind === 'schedule') return true;
  const graph = parseGraph(workflow);
  return (graph.nodes || []).some((n) => n.type === 'trigger.schedule');
}

// ---- dispatcher -------------------------------------------------------------
export function createFlowDispatcher({
  store,
  scheduler = null,
  queueWorker = null,
  runWorkflow,
  eventBus = null,
  env = process.env,
  log = () => {},
} = {}) {
  if (!store || typeof runWorkflow !== 'function') {
    const err = new Error('flow_dispatcher_requires_store_and_runner');
    err.code = 'FLOW_DISPATCHER_CONFIG_REQUIRED';
    throw err;
  }
  const enabled = isFlowsDispatcherEnabled(env);

  async function dispatchEvent(scope, eventKey, payload = {}) {
    if (!enabled) return { dispatched: 0, reason: 'dispatcher_flag_off', results: [] };
    if (!scope?.workspaceId || !scope?.projectId) return { dispatched: 0, reason: 'scope_required', results: [] };
    const workflows = await store.listWorkflows(scope);
    const matches = workflows.filter((wf) =>
      wf.status === 'active' && isEventTriggered(wf) && workflowEventKey(wf) === String(eventKey));
    const results = [];
    for (const wf of matches) {
      const input = { ...(payload || {}), event_key: String(eventKey) };
      const job = { scope, workflow: wf, input, triggerSource: 'rankhub_event' };
      const out = queueWorker && typeof queueWorker.enqueue === 'function'
        ? await queueWorker.enqueue({ scope, workflowId: wf.id, payload: input, run: () => runWorkflow(job) })
        : await runWorkflow(job);
      const execution = out?.execution || null;
      results.push({ workflow_id: wf.id, execution_id: execution?.id ?? null, status: execution?.status ?? null });
      log('info', `flows dispatcher: event ${eventKey} -> flow ${wf.id} (execution ${execution?.id ?? 'n/a'}, ${execution?.status ?? 'unknown'})`);
      if (eventBus && typeof eventBus.emit === 'function') {
        eventBus.emit(scope, 'dispatcher.event', {
          event_key: String(eventKey),
          workflow_id: wf.id,
          execution_id: execution?.id ?? null,
          status: execution?.status ?? null,
        });
      }
    }
    return { dispatched: results.length, results };
  }

  async function syncScheduleForWorkflow(scope, workflow) {
    if (!enabled || !scheduler || !workflow) return null;
    if (workflow.status !== 'active' || !isScheduleTriggered(workflow)) return null;
    const cron = workflowCron(workflow);
    if (!cron) return null;
    return scheduler.upsertSchedule(scope, {
      workflow_id: workflow.id,
      cron_expr: cron,
      timezone: workflow.timezone || 'America/New_York',
      enabled: true,
    });
  }

  async function disableScheduleForWorkflow(scope, workflow) {
    if (!enabled || !scheduler || !workflow) return null;
    if (!isScheduleTriggered(workflow)) return null;
    const cron = workflowCron(workflow);
    if (!cron) return null;
    return scheduler.upsertSchedule(scope, {
      workflow_id: workflow.id,
      cron_expr: cron,
      timezone: workflow.timezone || 'America/New_York',
      enabled: false,
    });
  }

  async function tickSchedules({ now = new Date() } = {}) {
    if (!enabled) return { triggered: [], reason: 'dispatcher_flag_off' };
    if (!scheduler) return { triggered: [], reason: 'scheduler_not_configured' };
    const triggered = await scheduler.tickDueSchedules({
      now,
      onTrigger: async (schedRow) => {
        const rowScope = { workspaceId: schedRow.workspace_id, projectId: schedRow.project_id, userId: null };
        const wf = await store.getWorkflow(rowScope, schedRow.workflow_id);
        if (!wf || wf.status !== 'active') return null;
        const out = await runWorkflow({
          scope: rowScope,
          workflow: wf,
          input: { scheduled_at: now.toISOString(), cron_expr: schedRow.cron_expr },
          triggerSource: 'schedule',
        });
        log('info', `flows dispatcher: schedule ${schedRow.cron_expr} -> flow ${wf.id} (execution ${out?.execution?.id ?? 'n/a'})`);
        if (eventBus && typeof eventBus.emit === 'function') {
          eventBus.emit(rowScope, 'dispatcher.schedule', {
            workflow_id: wf.id,
            execution_id: out?.execution?.id ?? null,
            cron_expr: schedRow.cron_expr,
          });
        }
        return out;
      },
    });
    return { triggered };
  }

  return { enabled, dispatchEvent, syncScheduleForWorkflow, disableScheduleForWorkflow, tickSchedules };
}
