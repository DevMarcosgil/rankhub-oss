// Wave 10 & 11 Comprehensive Test Suite:
// - RBAC Permission Guard (owner vs operator vs viewer 403 enforcement)
// - Immutable Audit Log + Execution Retention Pruner (preserves active waiting runs)
// - Sandboxed Declarative Custom Node SDK (blocks arbitrary JS, runs valid declarative manifest end-to-end)
// - Workflow Graph Linter (catches cycles, dangling edges, orphan nodes, and non-null unit_price_cents guardrail)
// - Scoped Live Event Bus (/api/flows/events/recent) over live HTTP

import test from 'node:test';
import assert from 'node:assert/strict';
import { hasFlowPermission } from '../src/flows/rbac.js';
import { createAuditAndPruneStore } from '../src/flows/audit-and-prune.js';
import { lintWorkflowGraph } from '../src/flows/linter.js';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';

test('Wave 10 RBAC enforces granular permissions across owner, operator, and viewer roles', () => {
  assert.equal(hasFlowPermission({ role: 'owner' }, 'flows.credentials.write'), true);
  assert.equal(hasFlowPermission({ role: 'operator' }, 'flows.write'), true);
  assert.equal(hasFlowPermission({ role: 'operator' }, 'flows.credentials.write'), false);
  assert.equal(hasFlowPermission({ role: 'viewer' }, 'flows.read'), true);
  assert.equal(hasFlowPermission({ role: 'viewer' }, 'flows.publish'), false);
});

test('Wave 10 Retention Pruner removes stale finished executions while protecting active waiting runs', () => {
  const store = createAuditAndPruneStore({ inMemory: true });
  const now = new Date('2026-12-11T12:00:00.000Z').getTime();
  const oldIso = '2026-10-01T12:00:00.000Z';
  const freshIso = '2026-12-10T12:00:00.000Z';

  const report = store.pruneExecutionList(
    [
      { id: 1, workflow_id: 10, status: 'succeeded', started_at: freshIso },
      { id: 2, workflow_id: 10, status: 'waiting_approval', started_at: oldIso },
      { id: 3, workflow_id: 10, status: 'waiting_webhook', started_at: oldIso },
      { id: 4, workflow_id: 10, status: 'succeeded', started_at: oldIso },
    ],
    { maxAgeDays: 30, keepMinPerWorkflow: 1, nowMs: now }
  );

  assert.equal(report.pruned_count, 1);
  assert.deepEqual(report.pruned_ids, [4]);
  assert.equal(report.kept_count, 3);
});

test('Wave 11 Graph Linter catches non-null estimate price guardrail, dangling targets, orphans, and cycles', () => {
  const badGraph = {
    nodes: [
      { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'n2', name: 'Bad Estimate', type: 'rankhub.estimate_draft', parameters: { unit_price_cents: 50000 } },
      { id: 'n3', name: 'Orphan Step', type: 'logic.set', parameters: {} },
    ],
    connections: {
      Start: { main: [[{ node: 'Bad Estimate', type: 'main', index: 0 }, { node: 'GhostNode', type: 'main', index: 0 }]] },
      'Bad Estimate': { main: [[{ node: 'Start', type: 'main', index: 0 }]] },
    },
  };

  const report = lintWorkflowGraph(badGraph);
  assert.equal(report.ok, false);
  const errCodes = new Set(report.errors.map((e) => e.code));
  const warnCodes = new Set(report.warnings.map((w) => w.code));
  assert.ok(errCodes.has('guardrail_invented_price'), 'Must block invented unit_price_cents');
  assert.ok(errCodes.has('dangling_target'), 'Must catch edge to GhostNode');
  assert.ok(warnCodes.has('orphan_node'), 'Must flag unreachable Orphan Step');
  assert.ok(warnCodes.has('cycle_detected'), 'Must detect Start <-> Bad Estimate cycle');
});

test('Wave 10-11 Live HTTP: Custom Node SDK execution, RBAC 403 for viewer, Audit Log, Linter, and Event Bus', async () => {
  // 1. Viewer server rejects credential sealing with 403
  const viewerSrv = createStandaloneFlowsServer({
    scope: { workspaceId: 1, projectId: 22, userId: 555, role: 'viewer', projectName: 'Bluegrass Test Services LLC' },
  });
  await new Promise((r) => viewerSrv.server.listen(0, '127.0.0.1', r));
  const vPort = viewerSrv.server.address().port;
  try {
    const res403 = await fetch(`http://127.0.0.1:${vPort}/api/flows/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': viewerSrv.csrfToken },
      body: JSON.stringify({ name: 'Should Fail', secret: 'abc' }),
    });
    assert.equal(res403.status, 403);
  } finally {
    await new Promise((r) => viewerSrv.server.close(r));
  }

  // 2. Owner server exercises Custom Node SDK, Audit Log, Linter, and Live Event Feed
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  assert.equal(mounted.routeCount, 83);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Reject unsafe JS custom node manifest
    const badCustom = await fetch(`${base}/api/flows/custom-nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ node_type: 'custom.evil', label: 'Evil', code: 'process.exit(1)', output_template: {} }),
    });
    assert.equal(badCustom.status, 400);

    // Register valid declarative custom node
    const goodCustom = await fetch(`${base}/api/flows/custom-nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        node_type: 'custom.ky_lead_tagger',
        label: 'KY Lead Tagger',
        description: 'Tags Central KY leads deterministically',
        output_template: { market: 'Central KY', lead_label: 'Lead: {{ $json.customer }}' },
      }),
    });
    assert.equal(goodCustom.status, 201);

    // Create & execute workflow using custom.ky_lead_tagger
    const wfRes = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Custom Node Pipeline',
        graph: {
          nodes: [
            { id: 'c1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: 'c2', name: 'Tag Lead', type: 'custom.ky_lead_tagger', parameters: {} },
          ],
          connections: { Start: { main: [[{ node: 'Tag Lead', type: 'main', index: 0 }]] } },
        },
      }),
    });
    const { workflow } = await wfRes.json();

    // Lint workflow (must recognize custom.ky_lead_tagger as valid!)
    const lintRes = await fetch(`${base}/api/flows/${workflow.id}/lint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({}),
    });
    const lintJson = await lintRes.json();
    assert.equal(lintJson.lint.ok, true);

    // Execute workflow & check output + Event Bus + Audit Log
    const runRes = await fetch(`${base}/api/flows/${workflow.id}/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ input: { customer: 'Lee County Schools' } }),
    });
    const runJson = await runRes.json();
    assert.equal(runJson.execution.status, 'succeeded');
    assert.equal(runJson.run_data['Tag Lead'][0].outputs[0][0].json.lead_label, 'Lead: Lee County Schools');

    const eventsRes = await fetch(`${base}/api/flows/events/recent`);
    const eventsJson = await eventsRes.json();
    assert.ok(eventsJson.events.some((e) => e.type === 'execution.completed'));

    const auditRes = await fetch(`${base}/api/flows/audit`);
    const auditJson = await auditRes.json();
    assert.ok(auditJson.entries.some((a) => a.action === 'custom_node.register'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
