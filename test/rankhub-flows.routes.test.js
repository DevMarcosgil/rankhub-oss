import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountRankHubFlows } from '../src/routes/flows-plugin.js';
import { createFlowStore } from '../src/flows/flow-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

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
const SCOPE_OTHER_WS = { workspaceId: 99, projectId: 22, userId: 202 };

test('Flag-OFF gating registers ZERO routes; Flag-ON registers all 88 routes', () => {
  const offApp = createMiniApp();
  const offRes = mountRankHubFlows(offApp, { inMemory: true, env: { RANKHUB_FLOWS: '0' } });
  assert.equal(offRes.mounted, false);
  assert.equal(offRes.routeCount, 0);
  assert.equal(offApp.routes.length, 0);

  const onApp = createMiniApp();
  const onRes = mountRankHubFlows(onApp, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });
  assert.equal(onRes.mounted, true);
  assert.equal(onRes.routeCount, 88);
  assert.equal(onApp.routes.length, 88);
});

test('Pool contract: createFlowStore refuses null pool unless inMemory is explicitly enabled', async () => {
  assert.throws(() => createFlowStore({ pool: null }), /flow_store_requires_mysql_pool/);
  const sqlCalls = [];
  const fakePool = {
    async query(sql, params) {
      sqlCalls.push({ sql, params });
      if (/^INSERT INTO va_flow_workflows/i.test(sql.trim())) return [{ insertId: 42 }];
      if (/^SELECT[\s\S]*FROM va_flow_workflows/i.test(sql.trim())) {
        return [[{ id: 42, workspace_id: 1, project_id: 22, name: 'SQL Flow', status: 'draft' }]];
      }
      return [[]];
    },
  };
  const sqlStore = createFlowStore({ pool: fakePool });
  assert.equal(sqlStore.isInMemory, false);
  const res = await sqlStore.createWorkflow(SCOPE_P22, { name: 'SQL Flow', trigger_kind: 'manual' });
  assert.equal(res.workflow.id, 42);
  assert.ok(sqlCalls.some((c) => c.sql.includes('INSERT INTO va_flow_workflows')));
});

test('Routes enforce 401 auth, Project 22 isolation, webhook SHA-256 verification, and 1-tap approval resume', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  const unauth = await app.inject({ method: 'GET', url: '/api/flows', scope: null });
  assert.equal(unauth.statusCode, 401);

  const created = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    body: { template_key: 'roofing-lead-to-draft-estimate' },
  });
  assert.equal(created.statusCode, 201);
  const wfId = created.body.workflow.id;

  const crossWs = await app.inject({
    method: 'GET',
    url: '/api/flows/:id',
    params: { id: wfId },
    scope: SCOPE_OTHER_WS,
  });
  assert.equal(crossWs.statusCode, 404);

  const runRes = await app.inject({
    method: 'POST',
    url: '/api/flows/:id/test-run',
    params: { id: wfId },
    scope: SCOPE_P22,
    body: { input: { customer_name: 'Jordan Lee', phone: '859-555-0199', email: 'jordan@example.com' } },
  });
  assert.equal(runRes.statusCode, 200);
  assert.equal(runRes.body.execution.status, 'waiting_approval');
  assert.equal(runRes.body.approvals.length, 1);

  const decideRes = await app.inject({
    method: 'POST',
    url: '/api/flows/approvals/:approvalId/decide',
    params: { approvalId: runRes.body.approvals[0].id },
    scope: SCOPE_P22,
    body: { decision: 'approve', note: 'Approved in Today' },
  });
  assert.equal(decideRes.statusCode, 200);
  assert.equal(decideRes.body.approval.status, 'approved');
  assert.equal(decideRes.body.resumed_execution.status, 'succeeded');

  const whCreated = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    body: { template_key: 'webhook-lead-intake-triage' },
  });
  const token = whCreated.body.webhook_token_once;
  assert.ok(token && token.startsWith('rhf_'));

  const whDraft = await app.inject({ method: 'POST', url: '/webhooks/flows/:token', params: { token }, body: { name: 'Sam', phone: '859-555-0123' } });
  assert.equal(whDraft.statusCode, 404);

  await app.inject({
    method: 'POST',
    url: '/api/flows/:id/publish',
    params: { id: whCreated.body.workflow.id },
    scope: SCOPE_P22,
  });

  const whLive = await app.inject({ method: 'POST', url: '/webhooks/flows/:token', params: { token }, body: { name: 'Sam', phone: '859-555-0123' } });
  assert.equal(whLive.statusCode, 202);
  assert.equal(whLive.body.status, 'succeeded');
});

test('n8n 3.x Parity: Idempotency-Key, Evaluations (/eval-runs), .n8np bundles, and MCP tool manifest', async () => {
  const app = createMiniApp();
  mountRankHubFlows(app, { inMemory: true, env: { RANKHUB_FLOWS: '1' } });

  const first = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    headers: { 'Idempotency-Key': 'ci-retry-key-001' },
    body: { template_key: 'facility-issue-card-only-router' },
  });
  const second = await app.inject({
    method: 'POST',
    url: '/api/flows',
    scope: SCOPE_P22,
    headers: { 'Idempotency-Key': 'ci-retry-key-001' },
    body: { template_key: 'facility-issue-card-only-router' },
  });
  assert.equal(first.body.workflow.id, second.body.workflow.id);
  assert.equal(second.body.idempotent_replay, true);

  const evalRes = await app.inject({
    method: 'POST',
    url: '/api/flows/:id/eval-runs',
    params: { id: first.body.workflow.id },
    scope: SCOPE_P22,
    body: {
      dataset: [
        { id: 'routine_case', input: { severity: 'routine', summary: 'Loose downspout' }, expected_status: 'succeeded', expected_node: 'Create Needs-Bid Job', expected_fields: { stage: 'needs_bid' } },
        { id: 'safety_case', input: { severity: 'safety', summary: 'Exposed wire' }, expected_status: 'waiting_approval' },
      ],
    },
  });
  assert.equal(evalRes.statusCode, 200);
  assert.equal(evalRes.body.evaluation.total_cases, 2);
  assert.equal(evalRes.body.evaluation.pass_rate_pct, 100);

  await app.inject({ method: 'POST', url: '/api/flows/:id/publish', params: { id: first.body.workflow.id }, scope: SCOPE_P22 });
  const mcpOn = await app.inject({ method: 'GET', url: '/api/flows/mcp-tools', scope: SCOPE_P22 });
  assert.equal(mcpOn.body.tools.length, 1);

  const exported = await app.inject({ method: 'GET', url: '/api/flows/bundle/export', scope: SCOPE_P22 });
  assert.equal(exported.body.bundle.format, 'n8np');
  assert.equal(exported.body.bundle.workflows.length, 1);

  const reimported = await app.inject({
    method: 'POST',
    url: '/api/flows/bundle/import',
    scope: SCOPE_P22,
    body: { bundle: exported.body.bundle },
  });
  assert.equal(reimported.statusCode, 201);
  assert.equal(reimported.body.imported_count, 1);
});

test('Static guardrails: strict CSP, X-CSRF-Token on client writes, MariaDB bare ENGINE=InnoDB DDL (725+726), zero WSG references', async () => {
  const ejsText = await fs.readFile(path.join(ROOT, 'views/flows/index.ejs'), 'utf8');
  assert.doesNotMatch(ejsText, /<script(?![^>]*\bsrc=)/i, 'Inline <script> is forbidden by strict CSP');
  assert.doesNotMatch(ejsText, /\bon(click|change|submit|input)=/i, 'Inline event handlers are forbidden by strict CSP');
  assert.match(ejsText, /\/static\/rankhub-flows\.js/);
  assert.match(ejsText, /\/static\/rankhub-flows\.css/);
  assert.doesNotMatch(ejsText, /\/public\//);

  const clientJs = await fs.readFile(path.join(ROOT, 'public/rankhub-flows.js'), 'utf8');
  assert.match(clientJs, /X-CSRF-Token/);
  assert.match(clientJs, /credentials:\s*'same-origin'/);

  for (const mig of ['migrations/725_rankhub_flows_engine.sql', 'migrations/726_rankhub_flows_wave2.sql', 'migrations/727_rankhub_flows_wave5.sql', 'migrations/728_rankhub_flows_wave8.sql', 'migrations/729_rankhub_flows_wave10.sql', 'migrations/730_rankhub_flows_wave12.sql']) {
    const sqlRaw = await fs.readFile(path.join(ROOT, mig), 'utf8');
    const sqlDdlOnly = sqlRaw.replace(/^--.*$/gm, '');
    assert.doesNotMatch(sqlDdlOnly, /\bDEFAULT\s+CHARSET\b/i);
    assert.doesNotMatch(sqlDdlOnly, /\bCOLLATE\b/i);
    assert.doesNotMatch(sqlDdlOnly, /\bDROP\s+TABLE\b/i);
    assert.match(sqlDdlOnly, /ENGINE=InnoDB;/);
  }

  const allFiles = [
    'migrations/725_rankhub_flows_engine.sql',
    'migrations/726_rankhub_flows_wave2.sql',
    'src/flows/expressions.js',
    'src/flows/node-registry.js',
    'src/flows/engine.js',
    'src/flows/evaluations.js',
    'src/flows/n8n-interop.js',
    'src/flows/templates.js',
    'src/flows/flow-store.js',
    'src/flows/versions.js',
    'src/flows/scheduler.js',
    'src/flows/agents.js',
    'src/flows/crm-bridge.js',
    'src/flows/credentials.js',
    'src/flows/rankhub-adapters.js',
    'src/flows/standalone-server.js',
    'src/routes/flows-plugin.js',
    'views/flows/index.ejs',
    'public/rankhub-flows.css',
    'public/rankhub-flows.js',
  ];
  for (const rel of allFiles) {
    const content = await fs.readFile(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /Legacy Services Group|\bWSG\b/i, `Found forbidden WSG reference in ${rel}`);
    assert.doesNotMatch(content, /acmeroofing.example/i, `Found frozen domain reference in ${rel}`);
  }
});
