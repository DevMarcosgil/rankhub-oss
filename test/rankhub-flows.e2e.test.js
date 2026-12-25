import test from 'node:test';
import assert from 'node:assert/strict';
import { importN8nWorkflowJson } from '../src/flows/n8n-interop.js';
import { executeWorkflow } from '../src/flows/engine.js';
import { createRankHubSpineAdapters } from '../src/flows/rankhub-adapters.js';
import { mountRankHubFlows } from '../src/routes/flows-plugin.js';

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

test('E2E n8n v3 Importer translates Set v3 assignments, IF v2 conditions, LangChain TextClassifier & Agent, and keeps Slack dark', async () => {
  const communityN8nV3 = {
    name: 'Community n8n v3 AI Triage',
    nodes: [
      { id: '1', name: 'Webhook', type: 'n8n-nodes-base.webhook', position: [80, 140], parameters: { path: 'intake' } },
      {
        id: '2',
        name: 'Normalize v3',
        type: 'n8n-nodes-base.set',
        position: [280, 140],
        parameters: {
          assignments: {
            assignments: [
              { name: 'clean_name', value: '={{ $json.name | trim }}' },
              { name: 'note', value: '={{ $json.message }}' },
            ],
          },
        },
      },
      {
        id: '3',
        name: 'AI Classifier',
        type: '@n8n/n8n-nodes-langchain.textClassifier',
        position: [480, 140],
        parameters: {
          inputText: '={{ $json.note }}',
          categories: { categories: [{ category: 'urgent' }, { category: 'estimate' }, { category: 'routine' }] },
        },
      },
      {
        id: '4',
        name: 'Is Urgent?',
        type: 'n8n-nodes-base.if',
        position: [680, 140],
        parameters: {
          conditions: {
            conditions: [{ leftValue: '={{ $json.classification }}', operator: { operation: 'equals' }, rightValue: 'urgent' }],
          },
        },
      },
      {
        id: '5',
        name: 'Slack Alert',
        type: 'n8n-nodes-base.slack',
        position: [900, 80],
        parameters: { url: 'https://hooks.slack.invalid/services/T00/B00/XXX' },
      },
      {
        id: '6',
        name: 'LangChain Agent',
        type: '@n8n/n8n-nodes-langchain.agent',
        position: [900, 220],
        parameters: { options: { systemMessage: 'Summarize routine inquiry' } },
      },
    ],
    connections: {
      Webhook: { main: [[{ node: 'Normalize v3', type: 'main', index: 0 }]] },
      'Normalize v3': { main: [[{ node: 'AI Classifier', type: 'main', index: 0 }]] },
      'AI Classifier': { main: [[{ node: 'Is Urgent?', type: 'main', index: 0 }]] },
      'Is Urgent?': {
        main: [
          [{ node: 'Slack Alert', type: 'main', index: 0 }],
          [{ node: 'LangChain Agent', type: 'main', index: 0 }],
        ],
      },
    },
  };

  const imported = importN8nWorkflowJson(communityN8nV3);
  assert.equal(imported.unsupported_nodes.length, 0);
  assert.equal(imported.status, 'draft');
  assert.equal(imported.external_live_enabled, 0);

  // Urgent storm leak routes to Slack Alert (which stays dark_dry_run_blocked!)
  const urgentRes = await executeWorkflow({
    workflow: { id: 99, graph: imported.graph, external_live_enabled: 0 },
    input: { name: '  Casey Brooks  ', message: 'Emergency roof leak during storm!' },
    scope: SCOPE_P22,
  });
  assert.equal(urgentRes.status, 'succeeded');
  assert.equal(urgentRes.run_data['Normalize v3'][0].outputs[0][0].json.clean_name, 'Casey Brooks');
  assert.equal(urgentRes.run_data['AI Classifier'][0].outputs[0][0].json.classification, 'urgent');
  assert.equal(urgentRes.run_data['Slack Alert'][0].outputs[0][0].json.webhook_out_status, 'dark_dry_run_blocked');
  assert.equal(urgentRes.run_data['Slack Alert'][0].outputs[0][0].json.live_call_made, false);

  // Routine inquiry routes to LangChain Agent (dark_deterministic)
  const routineRes = await executeWorkflow({
    workflow: { id: 99, graph: imported.graph, external_live_enabled: 0 },
    input: { name: 'Taylor', message: 'Checking hours for next Tuesday' },
    scope: SCOPE_P22,
  });
  assert.equal(routineRes.status, 'succeeded');
  assert.equal(routineRes.run_data['LangChain Agent'][0].outputs[0][0].json.agent_result.mode, 'dark_deterministic');
});

test('E2E Production Spine Adapters enforce parameterized SQL, workspace/project scope, and null unit_price_cents', async () => {
  assert.throws(() => createRankHubSpineAdapters({ pool: null }), /rankhub_spine_adapters_require_mysql_pool/);

  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/^SELECT (?:kv_value|v AS kv_value)/i.test(sql.trim())) return [[{ kv_value: 'bluegrass_ok' }]];
      return [{ insertId: 77 }];
    },
  };

  const adapters = createRankHubSpineAdapters({
    pool: fakePool,
    vault: { getSecret: async () => 'sk_secret_value_8899' },
  });

  const c = await adapters.upsertContact(SCOPE_P22, { full_name: 'Pat Morgan', phone: '859-555-0144' });
  assert.equal(c.contact_id, 77);

  const est = await adapters.createEstimateDraft(SCOPE_P22, { title: 'Shingle Patch', unit_price_cents: '9999' });
  assert.equal(est.unit_price_cents, null); // Non-integer never invented

  const kv = await adapters.kvOp(SCOPE_P22, { op: 'get', key: 'pilot_flag' });
  assert.equal(kv.value, 'bluegrass_ok');

  const secret = await adapters.resolveSealedCredential(SCOPE_P22, { credential_key: 'api_key' });
  assert.equal(secret.resolved, true);
  assert.equal(secret.masked_preview, '***8899');

  // Verify every SQL query passed workspaceId=1 and projectId=22 as bound parameters
  assert.ok(queries.length >= 3);
  for (const q of queries) {
    assert.ok(q.params.includes(1) && q.params.includes(22), `Missing workspace/project scope in SQL: ${q.sql}`);
  }
});

test('E2E Full Owner Lifecycle: Assistant Draft -> Save -> Eval -> Publish -> Webhook -> Confidence Pause -> 1-Tap Approve -> Resume', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  // 1. Assistant drafts flow from plain English
  const assist = await app.inject({
    method: 'POST',
    url: '/api/flows/assistant',
    scope: SCOPE_P22,
    body: { prompt: 'qualify incoming webhook leads and pause low-confidence ones' },
  });
  assert.equal(assist.statusCode, 200);
  const draft = assist.body.assistant.draft_workflow;

  // 2. Save Assistant draft
  const saved = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    body: draft,
  });
  assert.equal(saved.statusCode, 201);
  const wfId = saved.body.workflow.id;
  const whToken = saved.body.webhook_token_once;
  assert.ok(whToken);

  // 3. Run Evaluations before publishing
  const evalRun = await app.inject({
    method: 'POST',
    url: '/api/flows/:id/eval-runs',
    params: { id: wfId },
    scope: SCOPE_P22,
    body: {
      dataset: [
        { id: 'estimate_auto', input: { name: 'Alex', phone: '859-555-0101', note: 'Need roof estimate' }, expected_status: 'succeeded' },
        { id: 'vague_pause', input: { name: 'Sam', phone: '859-555-0102', note: 'Call me' }, expected_status: 'waiting_approval' },
      ],
    },
  });
  assert.equal(evalRun.body.evaluation.pass_rate_pct, 100);

  // 4. Publish flow -> verify it appears in MCP tool manifest
  await app.inject({ method: 'POST', url: '/api/flows/:id/publish', params: { id: wfId }, scope: SCOPE_P22 });
  const mcp = await app.inject({ method: 'GET', url: '/api/flows/mcp-tools', scope: SCOPE_P22 });
  assert.equal(mcp.body.tools.length, 1);

  // 5. Fire signed webhook with vague payload -> pauses at Confidence Gate
  const wh = await app.inject({
    method: 'POST',
    url: '/webhooks/flows/:token',
    params: { token: whToken },
    body: { name: 'Sam', phone: '859-555-0102', note: 'Please call me' },
  });
  assert.equal(wh.statusCode, 202);
  assert.equal(wh.body.status, 'waiting_approval');

  // 6. Owner approves in 1 tap -> deterministic resume completes Upsert Contact
  const pending = await app.inject({ method: 'GET', url: '/api/flows/approvals', scope: SCOPE_P22 });
  assert.equal(pending.body.approvals.length, 1);

  const approved = await app.inject({
    method: 'POST',
    url: '/api/flows/approvals/:approvalId/decide',
    params: { approvalId: pending.body.approvals[0].id },
    scope: SCOPE_P22,
    body: { decision: 'approve', note: 'Looks good' },
  });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.body.resumed_execution.status, 'succeeded');
});
