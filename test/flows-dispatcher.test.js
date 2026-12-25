// Flows trigger dispatcher (2026-12-14, Claude): rankhub_event dispatch +
// durable schedule tick behind FLOWS_DISPATCHER (default OFF).
// Pure tests over the in-memory stores — no DB, no production data.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFlowStore } from '../src/flows/flow-store.js';
import { createDurableScheduler } from '../src/flows/scheduler.js';
import { createQueueWorker } from '../src/flows/queue-worker.js';
import { executeWorkflow } from '../src/flows/engine.js';
import {
  isFlowsDispatcherEnabled,
  mapCrmEventToFlowEvents,
  createFlowDispatcher,
  registerFlowsDispatcher,
  getFlowsDispatcher,
  clearFlowsDispatcher,
} from '../src/flows/dispatcher.js';
import { mountRankHubFlows } from '../src/routes/flows-plugin.js';

const SCOPE = { workspaceId: 1, projectId: 2, userId: 7 };
const OTHER_PROJECT = { workspaceId: 1, projectId: 99, userId: 7 };
const OTHER_WORKSPACE = { workspaceId: 9, projectId: 2, userId: 7 };

function eventGraph(eventKey, extraNodes = [], extraConnections = {}) {
  return {
    nodes: [
      { id: 't1', name: 'On Event', type: 'trigger.rankhub_event', parameters: { event_key: eventKey } },
      ...extraNodes,
    ],
    connections: { 'On Event': { main: [[...(extraNodes[0] ? [{ node: extraNodes[0].name, type: 'main', index: 0 }] : [])]] }, ...extraConnections },
  };
}

async function makeHarness(env = { RANKHUB_FLOWS: '1', FLOWS_DISPATCHER: '1' }, spineAdapters = null) {
  const store = createFlowStore({ inMemory: true });
  const scheduler = createDurableScheduler({ inMemory: true });
  const queueWorker = createQueueWorker({});
  const executions = [];
  const approvals = [];
  const runWorkflow = async ({ scope, workflow, input, triggerSource }) => {
    const result = await executeWorkflow({ workflow, input, scope, spineAdapters, env });
    const execution = await store.recordExecution(scope, {
      workflow_id: workflow.id,
      workflow_version: workflow.version_num,
      trigger_source: triggerSource,
      status: result.status,
      mode: result.mode,
      input,
      run_data: result.run_data,
      summary: {},
      duration_ms: result.duration_ms,
    });
    for (const ap of result.pending_approvals || []) {
      approvals.push(await store.createApproval(scope, {
        workflow_id: workflow.id, execution_id: execution.id,
        node_id: ap.node_id, node_name: ap.node_name, action_kind: ap.action_kind,
        title: ap.title, summary: ap.summary, draft_payload: ap.draft_payload,
      }));
    }
    executions.push(execution);
    return { execution, result };
  };
  const dispatcher = createFlowDispatcher({ store, scheduler, queueWorker, runWorkflow, env });
  return { store, scheduler, queueWorker, dispatcher, executions, approvals };
}

async function addFlow(store, scope, { name, eventKey, status = 'active', graph = null, cron = null }) {
  const { workflow } = await store.createWorkflow(scope, {
    name,
    status,
    trigger_kind: cron ? 'schedule' : 'rankhub_event',
    trigger_event_key: eventKey || null,
    schedule_cron: cron,
    graph: graph || (cron
      ? { nodes: [{ id: 't1', name: 'On Schedule', type: 'trigger.schedule', parameters: { cron } }], connections: {} }
      : eventGraph(eventKey)),
  });
  return workflow;
}

test('flag: FLOWS_DISPATCHER defaults off, only exact 1 enables', () => {
  assert.equal(isFlowsDispatcherEnabled({}), false);
  assert.equal(isFlowsDispatcherEnabled({ FLOWS_DISPATCHER: '0' }), false);
  assert.equal(isFlowsDispatcherEnabled({ FLOWS_DISPATCHER: '1' }), true);
});

test('mapping: CRM emitEvent types map to the CRR pack event keys', () => {
  assert.deepEqual(mapCrmEventToFlowEvents('call_details', { status: 'missed' }), ['call.missed']);
  assert.deepEqual(mapCrmEventToFlowEvents('call_details', { status: 'completed' }), []);
  assert.deepEqual(mapCrmEventToFlowEvents('proposal.sent', {}), ['bid.submitted']);
  assert.deepEqual(mapCrmEventToFlowEvents('job.status', { to: 'Scheduled' }), ['job.scheduled']);
  assert.deepEqual(mapCrmEventToFlowEvents('job.status', { to: 'Completed' }), ['job.completed']);
  assert.deepEqual(mapCrmEventToFlowEvents('job.status', { to: 'In Progress' }), []);
  assert.deepEqual(mapCrmEventToFlowEvents('invoice', { status: 'paid' }), ['invoice.paid']);
  assert.deepEqual(mapCrmEventToFlowEvents('invoice', { status: 'sent' }), []);
  assert.deepEqual(mapCrmEventToFlowEvents('invoice_overdue', {}), ['invoice.overdue']);
  assert.deepEqual(mapCrmEventToFlowEvents('new_review_received', {}), ['review.received']);
  assert.deepEqual(mapCrmEventToFlowEvents('contact_created', {}), []);
});

test('flag off: dispatchEvent is a no-op and records nothing', async () => {
  const h = await makeHarness({ RANKHUB_FLOWS: '1' }); // FLOWS_DISPATCHER unset
  await addFlow(h.store, SCOPE, { name: 'Paid Review', eventKey: 'invoice.paid' });
  const out = await h.dispatcher.dispatchEvent(SCOPE, 'invoice.paid', { document_id: 5 });
  assert.equal(out.dispatched, 0);
  assert.equal(out.reason, 'dispatcher_flag_off');
  assert.equal(h.executions.length, 0);
});

test('published-only: draft and paused flows never fire, active fires once', async () => {
  const h = await makeHarness();
  await addFlow(h.store, SCOPE, { name: 'Draft One', eventKey: 'invoice.paid', status: 'draft' });
  await addFlow(h.store, SCOPE, { name: 'Paused One', eventKey: 'invoice.paid', status: 'paused' });
  await addFlow(h.store, SCOPE, { name: 'Live One', eventKey: 'invoice.paid', status: 'active' });
  await addFlow(h.store, SCOPE, { name: 'Other Event', eventKey: 'job.completed', status: 'active' });
  const out = await h.dispatcher.dispatchEvent(SCOPE, 'invoice.paid', { document_id: 9 });
  assert.equal(out.dispatched, 1);
  assert.equal(h.executions.length, 1);
  assert.equal(h.executions[0].trigger_source, 'rankhub_event');
  assert.equal(JSON.parse(h.executions[0].input_json).event_key, 'invoice.paid');
});

test('project isolation: an event never fires a flow in another project or workspace', async () => {
  const h = await makeHarness();
  await addFlow(h.store, OTHER_PROJECT, { name: 'Other Project', eventKey: 'invoice.paid' });
  await addFlow(h.store, OTHER_WORKSPACE, { name: 'Other Workspace', eventKey: 'invoice.paid' });
  const out = await h.dispatcher.dispatchEvent(SCOPE, 'invoice.paid', {});
  assert.equal(out.dispatched, 0);
  assert.equal(h.executions.length, 0);
  const out2 = await h.dispatcher.dispatchEvent(OTHER_PROJECT, 'invoice.paid', {});
  assert.equal(out2.dispatched, 1);
  assert.equal(h.executions[0].project_id, 99);
});

test('schedule: sync + tick fires a published schedule flow exactly once per slot', async () => {
  const h = await makeHarness();
  const wf = await addFlow(h.store, SCOPE, { name: 'Morning Summary', cron: '0 12 * * *' });
  const synced = await h.dispatcher.syncScheduleForWorkflow(SCOPE, wf);
  assert.ok(synced && synced.next_run_at, 'schedule row created with a next run');
  const due = new Date(Date.parse(synced.next_run_at) + 60_000);
  const first = await h.dispatcher.tickSchedules({ now: due });
  assert.equal(first.triggered.length, 1);
  assert.equal(first.triggered[0].workflow_id, wf.id);
  assert.equal(h.executions.length, 1);
  assert.equal(h.executions[0].trigger_source, 'schedule');
  // Same instant again: next_run_at has advanced, so no double-fire.
  const second = await h.dispatcher.tickSchedules({ now: due });
  assert.equal(second.triggered.length, 0);
  assert.equal(h.executions.length, 1);
});

test('schedule regression (Dec 15): a due row survives the sync-then-tick cycle and fires', async () => {
  // Production bug: the worker tick ran syncAllSchedules() before
  // tickSchedules(), and upsertSchedule recomputed next_run_at from now on
  // every sync — at due+1s the sync rolled the row to the next day and the
  // due-check never saw it. Flows 2754/2747 never fired on 2026-12-15.
  const h = await makeHarness();
  const wf = await addFlow(h.store, SCOPE, { name: 'Morning Summary', cron: '0 12 * * *' });

  // Row synced at 11:59:59Z -> next run due 12:00:00Z.
  const created = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 12 * * *', now: new Date('2026-12-15T11:59:59.000Z'),
  });
  assert.equal(created.next_run_at, '2026-12-15T12:00:00.000Z');

  // The fatal sync at due+1s (exactly what syncAllSchedules did on Dec 15):
  // it must NOT roll the due row forward.
  const resynced = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 12 * * *', now: new Date('2026-12-15T12:00:01.000Z'),
  });
  assert.equal(resynced.next_run_at, '2026-12-15T12:00:00.000Z', 'sync preserved the due next_run_at');

  // And the dispatcher-level sync (the production entry point) must also
  // leave the due row alone.
  const viaDispatcher = await h.dispatcher.syncScheduleForWorkflow(SCOPE, wf);
  assert.equal(viaDispatcher.next_run_at, '2026-12-15T12:00:00.000Z', 'dispatcher sync preserved the due row');

  // The tick at due+1s fires it exactly once and records a schedule execution.
  const fired = await h.dispatcher.tickSchedules({ now: new Date('2026-12-15T12:00:01.000Z') });
  assert.equal(fired.triggered.length, 1);
  assert.equal(fired.triggered[0].workflow_id, wf.id);
  assert.equal(h.executions.length, 1);
  assert.equal(h.executions[0].trigger_source, 'schedule');

  // No double-fire on a repeat tick at the same instant.
  const again = await h.dispatcher.tickSchedules({ now: new Date('2026-12-15T12:00:01.000Z') });
  assert.equal(again.triggered.length, 0);
  assert.equal(h.executions.length, 1);
});

test('schedule: a cron expression change still recomputes next_run_at', async () => {
  const h = await makeHarness();
  const wf = await addFlow(h.store, SCOPE, { name: 'Rescheduled', cron: '0 12 * * *' });
  const created = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 12 * * *', now: new Date('2026-12-15T11:59:59.000Z'),
  });
  assert.equal(created.next_run_at, '2026-12-15T12:00:00.000Z');
  // Cron changes while the old slot is already due: recompute from now,
  // do not preserve the stale due time.
  const changed = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 13 * * *', now: new Date('2026-12-15T12:00:01.000Z'),
  });
  assert.equal(changed.next_run_at, '2026-12-15T13:00:00.000Z');
  assert.equal(changed.cron_expr, '0 13 * * *');
});

test('schedule: a not-yet-due row keeps its next_run_at across syncs', async () => {
  const h = await makeHarness();
  const wf = await addFlow(h.store, SCOPE, { name: 'Stable', cron: '0 12 * * *' });
  const created = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 12 * * *', now: new Date('2026-12-15T11:00:00.000Z'),
  });
  assert.equal(created.next_run_at, '2026-12-15T12:00:00.000Z');
  const resynced = await h.scheduler.upsertSchedule(SCOPE, {
    workflow_id: wf.id, cron_expr: '0 12 * * *', now: new Date('2026-12-15T11:30:00.000Z'),
  });
  assert.equal(resynced.next_run_at, '2026-12-15T12:00:00.000Z');
});

test('schedule: draft schedule flows do not fire on tick', async () => {
  const h = await makeHarness();
  const wf = await addFlow(h.store, SCOPE, { name: 'Draft Summary', cron: '0 12 * * *', status: 'draft' });
  const synced = await h.dispatcher.syncScheduleForWorkflow(SCOPE, wf);
  assert.equal(synced, null, 'draft flows get no schedule row');
  const out = await h.dispatcher.tickSchedules({ now: new Date(Date.now() + 48 * 3600_000) });
  assert.equal(out.triggered.length, 0);
  assert.equal(h.executions.length, 0);
});

test('adapters live: rankhub.* nodes hit the spine, email node still pauses for approval and never sends', async () => {
  const calls = [];
  const spineAdapters = {
    async upsertContact(scope, params) { calls.push(['upsertContact', scope.projectId, params]); return { spine: 'crm_contacts', mode: 'live_db', contact_id: 42 }; },
  };
  const h = await makeHarness({ RANKHUB_FLOWS: '1', FLOWS_DISPATCHER: '1' }, spineAdapters);
  const graph = eventGraph('call.missed', [
    { id: 'n2', name: 'Upsert Contact', type: 'rankhub.contact_upsert', parameters: { full_name: 'Caller', phone: '555-0100' } },
    { id: 'n3', name: 'Draft Email', type: 'external.email_draft', parameters: { to: 'owner@example.com', subject: 'Missed call', body: 'Call back.' } },
  ], { 'Upsert Contact': { main: [[{ node: 'Draft Email', type: 'main', index: 0 }]] } });
  await addFlow(h.store, SCOPE, { name: 'Missed Call Flow', eventKey: 'call.missed', graph });
  const out = await h.dispatcher.dispatchEvent(SCOPE, 'call.missed', { phone: '555-0100' });
  assert.equal(out.dispatched, 1);
  assert.equal(calls.length, 1, 'spine adapter executed against (fake) live data');
  assert.equal(h.executions[0].status, 'waiting_approval');
  assert.equal(h.approvals.length, 1);
  assert.equal(h.approvals[0].action_kind, 'email_draft');
  assert.equal(JSON.parse(h.approvals[0].draft_payload_json).live_send_attempted, false);
});

function createMiniApp() {
  const routes = [];
  const register = (method, routePath, handler) => routes.push({ method, path: routePath, handler });
  return {
    routes,
    get: (p, h) => register('GET', p, h),
    post: (p, h) => register('POST', p, h),
    patch: (p, h) => register('PATCH', p, h),
    delete: (p, h) => register('DELETE', p, h),
    async inject({ method, url, body = {}, params = {}, query = {}, headers = {}, scope = null }) {
      const match = routes.find((r) => r.method === method && r.path === url);
      if (!match) return { statusCode: 404, body: { ok: false, error: 'route_not_found' } };
      let statusCode = 200; let payload = null;
      const reply = { code(c) { statusCode = c; return reply; }, send(d) { payload = d; return reply; } };
      await match.handler({ body, params, query, headers, packScope: scope }, reply);
      return { statusCode, body: payload };
    },
  };
}

test('plugin: mount registers a dispatcher only when FLOWS_DISPATCHER=1, and it dispatches', async () => {
  clearFlowsDispatcher();
  const appOff = createMiniApp();
  mountRankHubFlows(appOff, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  assert.equal(getFlowsDispatcher(), null, 'flag off: nothing registered');

  const app = createMiniApp();
  const mounted = mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1', FLOWS_DISPATCHER: '1' } });
  assert.ok(mounted.dispatcher, 'mount returns the dispatcher');
  assert.equal(getFlowsDispatcher(), mounted.dispatcher, 'dispatcher registered for the CRM bridge');

  const created = await app.inject({
    method: 'POST', url: '/api/flows', scope: SCOPE,
    body: { name: 'Review Thanks', trigger_kind: 'rankhub_event', trigger_event_key: 'review.received', graph: eventGraph('review.received') },
  });
  const wfId = created.body.workflow.id;
  await app.inject({ method: 'POST', url: '/api/flows/:id/publish', params: { id: wfId }, scope: SCOPE });

  const out = await mounted.dispatcher.dispatchEvent(SCOPE, 'review.received', { review_id: 3 });
  assert.equal(out.dispatched, 1);
  const execs = await app.inject({ method: 'GET', url: '/api/flows/:id/executions', params: { id: wfId }, scope: SCOPE });
  assert.equal(execs.body.executions.length, 1);
  assert.equal(execs.body.executions[0].trigger_source, 'rankhub_event');
  clearFlowsDispatcher();
});
