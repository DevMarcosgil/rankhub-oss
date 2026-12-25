// Wave 5 & 6 Comprehensive Test Suite:
// - n8n 3.x Data Tables (CRUD, upsert, query filters, CSV export, tenant isolation)
// - Project Variables ($vars auto-injection into expressions)
// - Error Workflow automatic routing & infinite-loop guard
// - 15 new n8n 3.x core & AI nodes (loop_batches, remove_duplicates, sort, limit, date_time, summarize, crypto, respond_to_webhook, data.table_*, ai.summarize, ai.extract_json, ai.rag_search)

import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWorkflow } from '../src/flows/engine.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';
import { createDataTablesStore } from '../src/flows/data-tables.js';
import { createVariablesStore } from '../src/flows/variables.js';
import { runAiToolLoop } from '../src/flows/ai-tools.js';

const SCOPE_A = { workspaceId: 1, projectId: 22, userId: 101 };
const SCOPE_B = { workspaceId: 1, projectId: 99, userId: 202 };

test('Node Catalog registers all 45 n8n 3.x + RankHub nodes', () => {
  const catalog = listNodeCatalog();
  assert.equal(catalog.length, 52);
  const types = new Set(catalog.map((n) => n.type));
  for (const required of [
    'trigger.form',
    'logic.loop_batches',
    'logic.remove_duplicates',
    'logic.sort',
    'logic.limit',
    'logic.date_time',
    'logic.summarize',
    'logic.crypto',
    'logic.respond_to_webhook',
    'data.table_upsert',
    'data.table_query',
    'data.table_delete',
    'ai.summarize',
    'ai.extract_json',
    'ai.rag_search',
  ]) {
    assert.ok(types.has(required), `Missing node type: ${required}`);
  }
});

test('Wave 5 Data Tables: scoped upsert, filter query, delete, CSV export, and cross-project isolation', async () => {
  const dt = createDataTablesStore({ inMemory: true });
  await dt.createTable(SCOPE_A, { table_key: 'service_zones', display_name: 'Service Zones', columns: ['zip', 'tier'] });
  await dt.upsertRow(SCOPE_A, 'service_zones', { row_key: '41311', data: { zip: '41311', city: 'Beattyville', tier: 1 } });
  await dt.upsertRow(SCOPE_A, 'service_zones', { row_key: '40507', data: { zip: '40507', city: 'Lexington', tier: 2 } });
  // Update existing row_key
  await dt.upsertRow(SCOPE_A, 'service_zones', { row_key: '41311', data: { priority: 'home' } });

  const tier1 = await dt.queryRows(SCOPE_A, 'service_zones', { where: { tier: 1 } });
  assert.equal(tier1.length, 1);
  assert.equal(tier1[0].city, 'Beattyville');
  assert.equal(tier1[0].priority, 'home');

  // Project 99 cannot see Project 22's table
  const crossScope = await dt.queryRows(SCOPE_B, 'service_zones', {});
  assert.equal(crossScope.length, 0);

  const csv = await dt.exportCsv(SCOPE_A, 'service_zones');
  assert.ok(csv.includes('Beattyville'));
  assert.ok(csv.includes('Lexington'));

  const del = await dt.deleteRow(SCOPE_A, 'service_zones', { row_key: '40507' });
  assert.equal(del.deleted, 1);
});

test('Wave 5 Project Variables auto-inject into {{ $vars.* }} inside workflow execution', async () => {
  const varsStore = createVariablesStore({ inMemory: true });
  await varsStore.setVariable(SCOPE_A, { var_key: 'company_name', var_value: 'Bluegrass Test Services LLC' });
  await varsStore.setVariable(SCOPE_A, { var_key: 'sla_hours', var_value: '4' });

  const wf = {
    id: 501,
    name: 'Vars Test Flow',
    graph: {
      nodes: [
        { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
        {
          id: 'n2',
          name: 'Format Greeting',
          type: 'logic.set',
          parameters: {
            fields: {
              banner: 'Welcome to {{ $vars.company_name }} (SLA {{ $vars.sla_hours }}h)',
            },
          },
        },
      ],
      connections: {
        Start: { main: [[{ node: 'Format Greeting', type: 'main', index: 0 }]] },
      },
    },
  };

  const res = await executeWorkflow({ workflow: wf, input: { lead: 'Jane' }, scope: SCOPE_A, variablesStore: varsStore });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.run_data['Format Greeting'][0].outputs[0][0].json.banner, 'Welcome to Bluegrass Test Services LLC (SLA 4h)');
});

test('Wave 5 Error Workflow automatically fires on uncaught failure without infinite recursion', async () => {
  const dt = createDataTablesStore({ inMemory: true });
  const errorWf = {
    id: 999,
    name: 'Global Error Logger',
    graph: {
      nodes: [
        { id: 'e1', name: 'Error Trigger', type: 'logic.error_trigger', parameters: {} },
        {
          id: 'e2',
          name: 'Log Failure',
          type: 'data.table_upsert',
          parameters: {
            table_key: 'error_log',
            row_key: 'err_1',
          },
        },
      ],
      connections: {
        'Error Trigger': { main: [[{ node: 'Log Failure', type: 'main', index: 0 }]] },
      },
    },
  };

  const failingWf = {
    id: 502,
    name: 'Subworkflow Caller That Fails',
    error_workflow_id: 999,
    graph: {
      nodes: [
        { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'n2', name: 'Missing Child', type: 'logic.execute_workflow', parameters: { workflow_id: 77777 } },
      ],
      connections: {
        Start: { main: [[{ node: 'Missing Child', type: 'main', index: 0 }]] },
      },
    },
  };

  const res = await executeWorkflow({
    workflow: failingWf,
    input: { test: true },
    scope: SCOPE_A,
    dataTablesStore: dt,
    subWorkflowResolver: async (_scope, id) => (Number(id) === 999 ? errorWf : null),
  });

  assert.equal(res.status, 'failed');
  assert.ok(res.error_workflow_result);
  assert.equal(res.error_workflow_result.status, 'succeeded');
  const logged = await dt.queryRows(SCOPE_A, 'error_log', {});
  assert.equal(logged.length, 1);
  assert.equal(logged[0].failed_workflow_id, 502);
  assert.match(logged[0].error_message, /subworkflow_not_found:77777/);
});

test('Wave 5 & 6 Data Pipeline: Remove Duplicates -> Sort -> Limit -> Summarize -> Crypto -> Date/Time -> AI Extract & RAG', async () => {
  const dt = createDataTablesStore({ inMemory: true });
  await dt.upsertRow(SCOPE_A, 'kb_docs', { row_key: 'doc1', data: { title: 'TPO Flat Roof Repair', body: 'Commercial TPO membrane seam repair checklist.' } });
  await dt.upsertRow(SCOPE_A, 'kb_docs', { row_key: 'doc2', data: { title: 'Gutter Cleaning', body: 'Standard residential gutter flushing.' } });

  const wf = {
    id: 503,
    name: 'Full Data & AI Pipeline',
    graph: {
      nodes: [
        { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'n2', name: 'Dedup', type: 'logic.remove_duplicates', parameters: { field: 'email' } },
        { id: 'n3', name: 'Sort Score', type: 'logic.sort', parameters: { field: 'score', direction: 'desc' } },
        { id: 'n4', name: 'Top 2', type: 'logic.limit', parameters: { maxItems: 2 } },
        { id: 'n5', name: 'Hash Email', type: 'logic.crypto', parameters: { action: 'sha256', value: '{{ $json.email }}', outputField: 'email_hash' } },
        { id: 'n6', name: 'Followup Date', type: 'logic.date_time', parameters: { date: '2026-12-11T10:00:00.000Z', addDays: 2, outputField: 'followup_at' } },
        { id: 'n7', name: 'Batch 1', type: 'logic.loop_batches', parameters: { batchSize: 1 } },
      ],
      connections: {
        Start: { main: [[{ node: 'Dedup', type: 'main', index: 0 }]] },
        Dedup: { main: [[{ node: 'Sort Score', type: 'main', index: 0 }]] },
        'Sort Score': { main: [[{ node: 'Top 2', type: 'main', index: 0 }]] },
        'Top 2': { main: [[{ node: 'Hash Email', type: 'main', index: 0 }]] },
        'Hash Email': { main: [[{ node: 'Followup Date', type: 'main', index: 0 }]] },
        'Followup Date': { main: [[{ node: 'Batch 1', type: 'main', index: 0 }]] },
      },
    },
  };

  const res = await executeWorkflow({
    workflow: wf,
    input: [
      { email: 'a@test.com', score: 50 },
      { email: 'b@test.com', score: 95 },
      { email: 'a@test.com', score: 50 },
      { email: 'c@test.com', score: 80 },
    ],
    scope: SCOPE_A,
    dataTablesStore: dt,
  });

  assert.equal(res.status, 'succeeded');
  const top2 = res.run_data['Followup Date'][0].outputs[0];
  assert.equal(top2.length, 2);
  assert.equal(top2[0].json.email, 'b@test.com');
  assert.equal(top2[0].json.email_hash.length, 64);
  assert.equal(top2[0].json.followup_at, '2026-12-13T10:00:00.000Z');
  assert.equal(res.run_data['Batch 1'][0].outputs[0].length, 2);

  // Test AI Extract, Summarize & RAG Search nodes
  const aiWf = {
    id: 504,
    name: 'AI Extract + RAG',
    graph: {
      nodes: [
        { id: 'a1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'a2', name: 'Extract', type: 'ai.extract_json', parameters: { fields: ['email', 'phone', 'urgency'] } },
        { id: 'a3', name: 'Summarize', type: 'ai.summarize', parameters: { maxSentences: 1 } },
        { id: 'a4', name: 'RAG', type: 'ai.rag_search', parameters: { table_key: 'kb_docs', query: 'commercial TPO membrane repair', topK: 1 } },
      ],
      connections: {
        Start: { main: [[{ node: 'Extract', type: 'main', index: 0 }]] },
        Extract: { main: [[{ node: 'Summarize', type: 'main', index: 0 }]] },
        Summarize: { main: [[{ node: 'RAG', type: 'main', index: 0 }]] },
      },
    },
  };

  const aiRes = await executeWorkflow({
    workflow: aiWf,
    input: { text: 'Emergency active leak on flat roof! Contact ops@bluegrasstest.example or 859-555-0199 today. Need inspection ASAP.' },
    scope: SCOPE_A,
    dataTablesStore: dt,
  });
  assert.equal(aiRes.status, 'succeeded');
  const finalJson = aiRes.run_data['RAG'][0].outputs[0][0].json;
  assert.equal(finalJson.extracted.email, 'ops@bluegrasstest.example');
  assert.equal(finalJson.extracted.urgency, 'high');
  assert.equal(finalJson.rag_matches.length, 1);
  assert.equal(finalJson.rag_matches[0].doc.title, 'TPO Flat Roof Repair');

  // Test AI Tool-Calling loop in Ship Dark mode
  const toolLoop = await runAiToolLoop({
    prompt: 'Check lookup_zone for Beattyville',
    tools: ['lookup_zone'],
    toolExecutors: { lookup_zone: async () => ({ zone: 'home', sla_hours: 4 }) },
  });
  assert.equal(toolLoop.mode, 'ship_dark_dry_run');
  assert.equal(toolLoop.tool_calls.length, 1);
  assert.equal(toolLoop.tool_calls[0].result.zone, 'home');
});
