import test from 'node:test';
import assert from 'node:assert/strict';
import { mountRankHubFlows } from '../src/routes/flows-plugin.js';
import { parseCronNextRun } from '../src/flows/scheduler.js';
import { diffWorkflowGraphs } from '../src/flows/versions.js';
import { maskSecretValue } from '../src/flows/crm-bridge.js';
import { executeWorkflow } from '../src/flows/engine.js';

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
      let statusCode = 200;
      let payload = null;
      const reply = {
        code(c) {
          statusCode = c;
          return reply;
        },
        send(d) {
          payload = d;
          return reply;
        },
      };
      await match.handler({ body, params, query, headers, packScope: scope }, reply);
      return { statusCode, body: payload };
    },
  };
}

const SCOPE_P22 = { workspaceId: 1, projectId: 22, userId: 101, projectName: 'Bluegrass Test Services LLC' };

test('Wave 2 Versions: automatic snapshots, structural node diffs, and 1-click version restore', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  const created = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    body: {
      name: 'Versioned Flow',
      graph: {
        nodes: [{ id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} }],
        connections: {},
      },
    },
  });
  const wfId = created.body.workflow.id;

  await app.inject({
    method: 'PATCH',
    url: '/api/flows/:id',
    params: { id: wfId },
    scope: SCOPE_P22,
    body: {
      graph: {
        nodes: [
          { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
          { id: 'n2', name: 'Set Tag', type: 'logic.set', parameters: { fields: { tag: 'v2' } } },
        ],
        connections: { Start: { main: [[{ node: 'Set Tag', type: 'main', index: 0 }]] } },
      },
    },
  });

  const diffRes = await app.inject({
    method: 'GET',
    url: '/api/flows/:id/diff',
    params: { id: wfId },
    query: { from: '1', to: '2' },
    scope: SCOPE_P22,
  });
  assert.equal(diffRes.statusCode, 200);
  assert.equal(diffRes.body.diff.has_changes, true);
  assert.equal(diffRes.body.diff.added_nodes.length, 1);
  assert.equal(diffRes.body.diff.connections_changed, true);

  const restored = await app.inject({
    method: 'POST',
    url: '/api/flows/:id/versions/:versionNum/restore',
    params: { id: wfId, versionNum: '1' },
    scope: SCOPE_P22,
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.body.restored_from_version, 1);
  assert.equal(JSON.parse(restored.body.workflow.graph_json).nodes.length, 1);

  const sameDiff = diffWorkflowGraphs(restored.body.workflow.graph_json, restored.body.workflow.graph_json);
  assert.equal(sameDiff.has_changes, false);
});

test('Wave 2 Durable Scheduler: cron parser and due-schedule tick execution', async () => {
  const next = parseCronNextRun('*/15 * * * *', new Date('2026-12-11T10:02:00.000Z'));
  assert.equal(next.toISOString(), '2026-12-11T10:15:00.000Z');

  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  const created = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    body: { template_key: 'daily-unpaid-invoice-nudge' },
  });
  const wfId = created.body.workflow.id;
  await app.inject({ method: 'POST', url: '/api/flows/:id/publish', params: { id: wfId }, scope: SCOPE_P22 });

  const schedRes = await app.inject({
    method: 'POST',
    url: '/api/flows/:id/schedule',
    params: { id: wfId },
    scope: SCOPE_P22,
    body: { cron_expr: '@hourly' },
  });
  assert.equal(schedRes.statusCode, 200);

  // Advance clock 2 hours so schedule is due
  const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();
  const tickRes = await app.inject({
    method: 'POST',
    url: '/api/flows/schedules/tick',
    scope: SCOPE_P22,
    body: { now_iso: futureIso },
  });
  assert.equal(tickRes.statusCode, 200);
  assert.equal(tickRes.body.triggered_count, 1);
  assert.equal(tickRes.body.triggered[0].workflow_id, wfId);
});

test('Wave 2 Reusable AI Agents (publish/archive/restore/run) & Command Bar Assistant', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  const ag = await app.inject({
    method: 'POST',
    url: '/api/flows/agents',
    scope: SCOPE_P22,
    body: { name: 'Storm Triage Agent', system_prompt: 'Flag active roof leaks for immediate review.' },
  });
  assert.equal(ag.statusCode, 201);
  const agentId = ag.body.agent.id;

  const pub = await app.inject({ method: 'POST', url: '/api/flows/agents/:agentId/publish', params: { agentId }, scope: SCOPE_P22 });
  assert.equal(pub.body.agent.status, 'active');

  const run = await app.inject({
    method: 'POST',
    url: '/api/flows/agents/:agentId/run',
    params: { agentId },
    scope: SCOPE_P22,
    body: { input: { message: 'Active roof leak after hail storm!' } },
  });
  assert.equal(run.body.result.mode, 'dark_deterministic');
  assert.equal(run.body.result.decision, 'escalate_urgent');

  const arch = await app.inject({ method: 'POST', url: '/api/flows/agents/:agentId/archive', params: { agentId }, scope: SCOPE_P22 });
  assert.equal(arch.body.agent.status, 'archived');

  const listActive = await app.inject({ method: 'GET', url: '/api/flows/agents', scope: SCOPE_P22 });
  assert.equal(listActive.body.agents.length, 0);

  const rest = await app.inject({ method: 'POST', url: '/api/flows/agents/:agentId/restore', params: { agentId }, scope: SCOPE_P22 });
  assert.equal(rest.body.agent.status, 'draft');

  const assist = await app.inject({
    method: 'POST',
    url: '/api/flows/assistant',
    scope: SCOPE_P22,
    body: { prompt: 'route roofing storm leads to draft estimate' },
  });
  assert.equal(assist.statusCode, 200);
  assert.ok(assist.body.assistant.draft_workflow.graph.nodes.length >= 3);
  assert.ok(assist.body.assistant.matched_templates.length >= 1);
});

test('Wave 2 Confidence-Gated HITL Approval, CRM Bridge & Vault Secret Masking', async () => {
  assert.equal(maskSecretValue('sk_live_secret_9876'), '***9876');

  const crmCalls = [];
  const wf = {
    id: 50,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.webhook', parameters: {} },
        { id: 'c1', name: 'Classify', type: 'ai.structured_classifier', parameters: { categories: ['urgent', 'estimate', 'routine'] } },
        { id: 'g1', name: 'Gate', type: 'logic.confidence_gate', parameters: { min_confidence: 0.85 } },
        { id: 'v1', name: 'Check Vault', type: 'rankhub.vault_credential_resolve', parameters: { credential_key: 'twilio_token' } },
        { id: 'crm1', name: 'CRM Seq', type: 'rankhub.crm_trigger_workflow', parameters: { crm_workflow_key: 'lead_nurture_v1' } },
      ],
      connections: {
        Start: { main: [[{ node: 'Classify', type: 'main', index: 0 }]] },
        Classify: { main: [[{ node: 'Gate', type: 'main', index: 0 }]] },
        Gate: { main: [[{ node: 'Check Vault', type: 'main', index: 0 }]] },
        'Check Vault': { main: [[{ node: 'CRM Seq', type: 'main', index: 0 }]] },
      },
    },
  };

  const spineAdapters = {
    triggerCrmWorkflow: async (_scope, params) => {
      crmCalls.push(params);
      return { bridge: 'src/crm/workflows.js', mode: 'live_bridged', ok: true };
    },
    resolveSealedCredential: async () => ({
      resolved: true,
      masked_preview: maskSecretValue('super_secret_token_4321'),
      source: 'src/vault.js',
    }),
  };

  // High-confidence estimate request auto-continues without pausing owner
  const autoRes = await executeWorkflow({
    workflow: wf,
    input: { note: 'Need a quote to replace gutters on garage' },
    scope: SCOPE_P22,
    spineAdapters,
  });
  assert.equal(autoRes.status, 'succeeded');
  assert.equal(crmCalls.length, 1);
  assert.equal(autoRes.run_data['Check Vault'][0].outputs[0][0].json.vault_check.masked_preview, '***4321');
  assert.doesNotMatch(JSON.stringify(autoRes.run_data), /super_secret_token_4321/);

  // Low-confidence vague request pauses for 1-tap owner approval
  const pauseRes = await executeWorkflow({
    workflow: wf,
    input: { note: 'Hello please call me back' },
    scope: SCOPE_P22,
    spineAdapters,
  });
  assert.equal(pauseRes.status, 'waiting_approval');
  assert.equal(pauseRes.pending_approvals.length, 1);
});
