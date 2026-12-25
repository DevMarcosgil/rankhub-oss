import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWorkflow } from '../src/flows/engine.js';
import { replayExecutionFromNode } from '../src/flows/replay-from-node.js';
import { exportProjectSnapshot, restoreProjectSnapshot, REDACTED_MARKER } from '../src/flows/backup-restore.js';
import { createFlowStore } from '../src/flows/flow-store.js';
import { createVariablesStore } from '../src/flows/variables.js';
import { createTagsStore } from '../src/flows/tags.js';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';

test('Wave 14 Replay-from-Node preserves upstream $node outputs and re-runs only downstream subgraph', async () => {
  const workflow = {
    id: 1,
    name: 'Replay Test',
    graph: {
      nodes: [
        { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'n2', name: 'Enrich Upstream', type: 'logic.set', parameters: { fields: { tag: 'UPSTREAM_CAPTURED' } } },
        { id: 'n3', name: 'Format Output', type: 'logic.set', parameters: { fields: { combined: '{{ $node["Enrich Upstream"].json.tag }}:{{ $json.note }}' } } },
      ],
      connections: {
        Start: { main: [[{ node: 'Enrich Upstream', type: 'main', index: 0 }]] },
        'Enrich Upstream': { main: [[{ node: 'Format Output', type: 'main', index: 0 }]] },
      },
    },
  };

  const firstRun = await executeWorkflow({ workflow, input: { note: 'v1' }, env: { RANKHUB_FLOWS: '1' } });
  assert.equal(firstRun.status, 'succeeded');
  assert.equal(firstRun.run_data['Format Output'][0].outputs[0][0].json.combined, 'UPSTREAM_CAPTURED:v1');

  const replay = await replayExecutionFromNode({
    workflow,
    priorExecution: { id: 42, run_data: firstRun.run_data },
    targetNodeName: 'Format Output',
    overrideInput: { note: 'v2_override' },
    env: { RANKHUB_FLOWS: '1' },
  });

  assert.equal(replay.replayed_from, 'Format Output');
  assert.ok(replay.upstream_preserved.includes('Enrich Upstream'));
  assert.equal(replay.result.status, 'succeeded');
  assert.equal(replay.result.run_data['Format Output'][0].outputs[0][0].json.combined, 'UPSTREAM_CAPTURED:v2_override');
});

test('Wave 14 Snapshot Export redacts secrets, verifies SHA-256 integrity, and restores Ship Dark', async () => {
  const scopeA = { workspaceId: 1, projectId: 22, userId: 10 };
  const scopeB = { workspaceId: 2, projectId: 99, userId: 20 };

  const store = createFlowStore({ inMemory: true });
  const variablesStore = createVariablesStore({ inMemory: true });
  const tagsStore = createTagsStore({ inMemory: true });

  await store.createWorkflow(scopeA, {
    name: 'Facility Dispatch',
    status: 'published',
    external_live_enabled: true,
    graph: { nodes: [{ id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} }], connections: {} },
  });
  await variablesStore.setVariable(scopeA, { var_key: 'region_name', var_value: 'Central KY' });
  await variablesStore.setVariable(scopeA, { var_key: 'webhook_api_key', var_value: 'super-secret-123' });
  await tagsStore.createTag(scopeA, { tag_name: 'production', color: 'emerald' });

  const snapshot = await exportProjectSnapshot({ scope: scopeA, store, variablesStore, tagsStore });
  assert.equal(snapshot.counts.workflows, 1);
  assert.equal(snapshot.counts.redacted_variables, 1);

  const secretVar = snapshot.variables.find((v) => v.var_key === 'webhook_api_key');
  assert.equal(secretVar.var_value, REDACTED_MARKER);

  await assert.rejects(
    () => restoreProjectSnapshot({
      scope: scopeB,
      snapshot: { ...snapshot, checksum_sha256: 'deadbeef' },
      dryRun: true,
      store,
      variablesStore,
      tagsStore,
    }),
    /snapshot_checksum_mismatch/,
  );

  const dryPlan = await restoreProjectSnapshot({ scope: scopeB, snapshot, dryRun: true, store, variablesStore, tagsStore });
  assert.deepEqual(dryPlan.workflows.created, ['Facility Dispatch']);
  assert.deepEqual(dryPlan.variables.skipped_redacted, ['webhook_api_key']);
  assert.equal((await store.listWorkflows(scopeB)).length, 0);

  const applyPlan = await restoreProjectSnapshot({ scope: scopeB, snapshot, dryRun: false, store, variablesStore, tagsStore });
  assert.equal(applyPlan.dry_run, false);
  const restoredWfs = await store.listWorkflows(scopeB);
  assert.equal(restoredWfs.length, 1);
  assert.equal(restoredWfs[0].status, 'draft');
  assert.equal(Boolean(restoredWfs[0].external_live_enabled), false);
});

test('Wave 14 Live HTTP: 12-Blueprint Marketplace, Replay-from-Node, Snapshot Export/Restore, and Prometheus Metrics', async () => {
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  assert.equal(mounted.routeCount, 83);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const authHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };

  try {
    // 1. Marketplace lists all 12 blueprints & supports filtering
    const mpRes = await fetch(`${base}/api/flows/marketplace`);
    assert.equal(mpRes.status, 200);
    const mp = await mpRes.json();
    assert.equal(mp.total, 12);

    const filteredRes = await fetch(`${base}/api/flows/marketplace?trade_pack=facility_maintenance`);
    const filtered = await filteredRes.json();
    assert.ok(filtered.total >= 1);

    // 2. 1-Click Install a Wave 14 marketplace blueprint
    const instRes = await fetch(`${base}/api/flows/marketplace/hmac-crm-webhook-sync/install`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Installed HMAC Sync' }),
    });
    assert.equal(instRes.status, 201);
    const inst = await instRes.json();
    const wfId = inst.workflow.id;

    // 3. Execute workflow and replay from Normalize Fields
    const runRes = await fetch(`${base}/api/flows/${wfId}/test-run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ input: { name: '  Jane Doe ', email: 'JANE@EXAMPLE.COM' } }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    const execId = runJson.execution.id;

    const replayRes = await fetch(`${base}/api/flows/${wfId}/executions/${execId}/replay-from-node`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ target_node: 'Normalize Fields', override_input: { name: '  John Smith ', email: 'JOHN@EXAMPLE.COM' } }),
    });
    assert.equal(replayRes.status, 200);
    const replayJson = await replayRes.json();
    assert.equal(replayJson.replay.replayed_from, 'Normalize Fields');
    assert.equal(replayJson.replay.result.status, 'succeeded');

    // 4. Snapshot Export & Dry-Run Restore
    const expRes = await fetch(`${base}/api/flows/backup/export`);
    assert.equal(expRes.status, 200);
    const exp = await expRes.json();
    assert.ok(exp.snapshot.checksum_sha256);

    const dryRes = await fetch(`${base}/api/flows/backup/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ snapshot: exp.snapshot, dry_run: true }),
    });
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json();
    assert.equal(dry.plan.dry_run, true);

    // 5. Prometheus Metrics Exposition
    const metRes = await fetch(`${base}/api/flows/metrics`);
    assert.equal(metRes.status, 200);
    const metText = await metRes.text();
    assert.match(metText, /rankhub_flows_workflows_total/);
    assert.match(metText, /rankhub_flows_executions_total/);
    assert.match(metText, /rankhub_flows_dlq_depth/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
