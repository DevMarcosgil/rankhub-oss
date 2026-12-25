import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateExpressionString, resolveParametersDeep } from '../src/flows/expressions.js';
import { executeWorkflow, assertRankHubFlowsEnabled } from '../src/flows/engine.js';
import { importN8nWorkflowJson, exportToN8nWorkflowJson } from '../src/flows/n8n-interop.js';
import { STARTER_FLOW_TEMPLATES } from '../src/flows/templates.js';

const SCOPE_P22 = { workspaceId: 1, projectId: 22, userId: 7, projectName: 'Bluegrass Test Services LLC' };

test('Ship Dark: assertRankHubFlowsEnabled fails closed when RANKHUB_FLOWS is unset or 0', () => {
  assert.throws(() => assertRankHubFlowsEnabled({}), /rankhub_flows_disabled/);
  assert.throws(() => assertRankHubFlowsEnabled({ RANKHUB_FLOWS: '0' }), /rankhub_flows_disabled/);
  assert.doesNotThrow(() => assertRankHubFlowsEnabled({ RANKHUB_FLOWS: '1' }));
});

test('Expression engine resolves $json, $node, $vars, pipes, and blocks prototype pollution', () => {
  const ctx = {
    json: { customer: { name: '  Alex Rivera  ' }, total_cents: 12500 },
    nodes: { 'Fetch Lead': [{ json: { phone: '859-555-0100' } }] },
    vars: { office_phone: '(555) 010-0100' },
    nowIso: '2026-12-11T10:00:00.000Z',
  };

  assert.equal(evaluateExpressionString('{{ $json.customer.name | trim | upper }}', ctx), 'ALEX RIVERA');
  assert.equal(evaluateExpressionString('{{ $json.total_cents | currency_cents }}', ctx), '$125.00');
  assert.equal(evaluateExpressionString('{{ $json.missing | default("Fallback") }}', ctx), 'Fallback');
  assert.equal(evaluateExpressionString('Call {{ $node["Fetch Lead"].json.phone }} or {{ $vars.office_phone }}', ctx), 'Call 859-555-0100 or (555) 010-0100');
  assert.equal(evaluateExpressionString('{{ $json.__proto__.polluted }}', ctx), undefined);

  const resolved = resolveParametersDeep({ nested: { val: '{{ $json.total_cents }}' } }, ctx);
  assert.equal(resolved.nested.val, 12500); // Preserves native number type for single expressions
});

test('DAG engine executes IF branching, Set transforms, and Facility card-only needs_bid router', async () => {
  const tpl = STARTER_FLOW_TEMPLATES.find((t) => t.template_key === 'facility-issue-card-only-router');
  assert.ok(tpl);

  // Non-safety issue routes to False branch -> Create Needs-Bid Job
  const routineRes = await executeWorkflow({
    workflow: { id: 10, graph: tpl.graph, external_live_enabled: 0 },
    input: { severity: 'routine', summary: 'Loose gutter bracket on east side', location_note: 'East fascia' },
    scope: SCOPE_P22,
    env: { RANKHUB_FLOWS: '1' },
  });
  assert.equal(routineRes.status, 'succeeded');
  assert.equal(routineRes.run_data['Create Needs-Bid Job'][0].outputs[0][0].json.stage, 'needs_bid');
  assert.equal(routineRes.run_data['Create Needs-Bid Job'][0].outputs[0][0].json.card_only_enforced, true);
  assert.equal(routineRes.run_data['Flag Coordinator Approval (Safety)'], undefined);

  // Safety issue routes to True branch -> pauses for Law 6 owner approval
  const safetyRes = await executeWorkflow({
    workflow: { id: 10, graph: tpl.graph, external_live_enabled: 0 },
    input: { severity: 'safety', summary: 'Exposed exterior junction box' },
    scope: SCOPE_P22,
    env: { RANKHUB_FLOWS: '1' },
  });
  assert.equal(safetyRes.status, 'waiting_approval');
  assert.equal(safetyRes.pending_approvals.length, 1);
  assert.equal(safetyRes.pending_approvals[0].action_kind, 'facility_safety_escalation');
});

test('Ship Dark: external HTTP node never fires live requests by default and Estimate Draft never invents prices', async () => {
  let liveCalled = false;
  const wf = {
    id: 11,
    external_live_enabled: 0,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'e1', name: 'Draft Est', type: 'rankhub.estimate_draft', parameters: { title: 'Roof Repair' } },
        { id: 'h1', name: 'Call API', type: 'external.http_request', parameters: { method: 'POST', url: 'https://example.invalid/hook' } },
      ],
      connections: {
        Start: { main: [[{ node: 'Draft Est', type: 'main', index: 0 }]] },
        'Draft Est': { main: [[{ node: 'Call API', type: 'main', index: 0 }]] },
      },
    },
  };

  const res = await executeWorkflow({
    workflow: wf,
    input: { lead: 'Sample' },
    scope: SCOPE_P22,
    externalHttpAdapter: async () => {
      liveCalled = true;
      return { status: 200 };
    },
    env: { RANKHUB_FLOWS: '1', FLOWS_EXTERNAL_LIVE_ENABLED: '0' },
  });

  assert.equal(res.status, 'succeeded');
  assert.equal(res.mode, 'dry_run');
  assert.equal(liveCalled, false);
  const estOut = res.run_data['Draft Est'][0].outputs[0][0].json;
  assert.equal(estOut.unit_price_cents, null);
  const httpOut = res.run_data['Call API'][0].outputs[0][0].json;
  assert.equal(httpOut.external_status, 'dark_dry_run_blocked');
  assert.equal(httpOut.live_call_made, false);
});

test('DAG engine supports pinData, cycle maxSteps guard, and approval resume', async () => {
  const wf = {
    id: 12,
    graph: {
      nodes: [
        { id: 't1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'a1', name: 'Approve Step', type: 'logic.human_approval', parameters: { title: 'Approve action' } },
        { id: 's1', name: 'Finish Set', type: 'logic.set', parameters: { fields: { done: true } } },
      ],
      connections: {
        Start: { main: [[{ node: 'Approve Step', type: 'main', index: 0 }]] },
        'Approve Step': { main: [[{ node: 'Finish Set', type: 'main', index: 0 }]] },
      },
    },
  };

  const paused = await executeWorkflow({
    workflow: wf,
    pinData: { Start: [{ json: { pinned_flag: 'yes' } }] },
    scope: SCOPE_P22,
  });
  assert.equal(paused.status, 'waiting_approval');
  assert.equal(paused.run_data.Start[0].status, 'pinned');

  const resumed = await executeWorkflow({
    workflow: wf,
    input: [{ json: { pinned_flag: 'yes' } }],
    scope: SCOPE_P22,
    resumeFromNodeName: 'Approve Step',
    priorRunData: paused.run_data,
    approvedResume: true,
  });
  assert.equal(resumed.status, 'succeeded');
  assert.equal(resumed.run_data['Finish Set'][0].outputs[0][0].json.done, true);

  // Cycle guard
  const cyclicWf = {
    id: 13,
    graph: {
      nodes: [
        { id: 'a', name: 'A', type: 'logic.set', parameters: { fields: { x: 1 } } },
        { id: 'b', name: 'B', type: 'logic.set', parameters: { fields: { y: 2 } } },
      ],
      connections: {
        A: { main: [[{ node: 'B', type: 'main', index: 0 }]] },
        B: { main: [[{ node: 'A', type: 'main', index: 0 }]] },
      },
    },
  };
  const cycRes = await executeWorkflow({ workflow: cyclicWf, maxSteps: 10 });
  assert.equal(cycRes.status, 'failed');
  assert.match(cycRes.error_message, /max_steps_exceeded_10/);
});

test('n8n JSON importer maps standard nodes, flags unsupported nodes honestly, and round-trips export', () => {
  const sampleN8n = {
    name: 'Inbound Lead Sync',
    nodes: [
      { id: '1', name: 'Webhook', type: 'n8n-nodes-base.webhook', position: [100, 100], parameters: { path: 'leads' } },
      { id: '2', name: 'Normalize', type: 'n8n-nodes-base.set', position: [300, 100], parameters: { fields: { full_name: '={{ $json.name }}' } } },
      { id: '3', name: 'Custom CRM', type: 'n8n-nodes-community.unknownCrm', position: [500, 100], parameters: {} },
    ],
    connections: {
      Webhook: { main: [[{ node: 'Normalize', type: 'main', index: 0 }]] },
      Normalize: { main: [[{ node: 'Custom CRM', type: 'main', index: 0 }]] },
    },
  };

  const imported = importN8nWorkflowJson(sampleN8n);
  assert.equal(imported.status, 'draft');
  assert.equal(imported.trigger_kind, 'webhook');
  assert.equal(imported.external_live_enabled, 0);
  assert.equal(imported.graph.nodes[0].type, 'trigger.webhook');
  assert.equal(imported.graph.nodes[1].parameters.fields.full_name, '{{ $json.name }}');
  assert.equal(imported.unsupported_nodes.length, 1);
  assert.equal(imported.unsupported_nodes[0].status, 'manual_review_required');
  assert.equal(imported.graph.nodes[2].disabled, true);

  const exported = exportToN8nWorkflowJson(imported);
  assert.equal(exported.active, false);
  assert.equal(exported.nodes[0].type, 'n8n-nodes-base.webhook');
  assert.equal(exported.nodes[1].type, 'n8n-nodes-base.set');
});
