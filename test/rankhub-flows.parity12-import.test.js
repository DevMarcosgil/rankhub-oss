// Flows Parity Waves 1+2 — importer integrity (Wave 1) fixtures.
// Fixture shapes are real n8n export shapes for the node types involved
// (parameter structures as documented in the 2026-12-24 parity audit §1/§3:
// the library's stored graphs preserve these parameter shapes; credential
// bindings and workflow settings are the parts the old importer destroyed,
// so their n8n-export shapes are reconstructed from the n8n export format).
import test from 'node:test';
import assert from 'node:assert/strict';
import { importN8nWorkflowJson } from '../src/flows/n8n-interop.js';

function nodeByName(imported, name) {
  const n = imported.graph.nodes.find((x) => x.name === name);
  assert.ok(n, `node ${name} exists`);
  return n;
}

test('Wave 1.1: registry-existing n8n types remap instead of becoming placeholders', () => {
  const imported = importN8nWorkflowJson({
    name: 'Remap Kitchen Sink',
    nodes: [
      { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      { id: '2', name: 'Split Contacts', type: 'n8n-nodes-base.splitOut', typeVersion: 1, position: [200, 0], parameters: { fieldToSplitOut: 'contacts' } },
      { id: '3', name: 'Roll Up', type: 'n8n-nodes-base.aggregate', typeVersion: 1, position: [400, 0], parameters: { aggregate: 'aggregateAllItemData', destinationField: 'rolled' } },
      { id: '4', name: 'Save Row', type: 'n8n-nodes-base.dataTable', typeVersion: 1, position: [600, 0], parameters: { operation: 'insert', dataTableId: 'leads_table', columns: { mappingMode: 'defineBelow', value: { email: '={{ $json.email }}' } } } },
      { id: '5', name: 'Read Rows', type: 'n8n-nodes-base.dataTable', typeVersion: 1, position: [800, 0], parameters: { operation: 'get', dataTableId: 'leads_table' } },
      { id: '6', name: 'Extract Text', type: 'n8n-nodes-base.extractFromFile', typeVersion: 1, position: [1000, 0], parameters: { operation: 'textFromFile', binaryPropertyName: 'attachment' } },
      { id: '7', name: 'To CSV', type: 'n8n-nodes-base.convertToFile', typeVersion: 1, position: [1200, 0], parameters: { operation: 'toCsv', binaryPropertyName: 'attachment' } },
      { id: '8', name: 'Run Child', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1, position: [1400, 0], parameters: { source: 'database', workflowId: { __rl: true, value: 42, mode: 'list', cachedResultName: 'Child Flow' }, mode: 'once' } },
      { id: '9', name: 'Summarize Items', type: 'n8n-nodes-base.itemLists', typeVersion: 3, position: [1600, 0], parameters: { operation: 'summarize', fieldsToSummarize: { values: [{ field: 'amount', aggregation: 'sum' }] } } },
      { id: '10', name: 'Split Items', type: 'n8n-nodes-base.itemLists', typeVersion: 3, position: [1800, 0], parameters: { operation: 'splitOut', fieldToSplitOut: 'lines' } },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  assert.equal(nodeByName(imported, 'Split Contacts').type, 'logic.split_out');
  assert.equal(nodeByName(imported, 'Split Contacts').parameters.field, 'contacts');
  assert.equal(nodeByName(imported, 'Roll Up').type, 'logic.aggregate');
  assert.equal(nodeByName(imported, 'Roll Up').parameters.destination_field, 'rolled');
  assert.equal(nodeByName(imported, 'Save Row').type, 'data.table_upsert');
  assert.equal(nodeByName(imported, 'Save Row').parameters.table_key, 'leads_table');
  assert.equal(nodeByName(imported, 'Read Rows').type, 'data.table_query');
  assert.equal(nodeByName(imported, 'Read Rows').parameters.table_key, 'leads_table');
  assert.equal(nodeByName(imported, 'Extract Text').type, 'binary.extract_text');
  assert.equal(nodeByName(imported, 'Extract Text').parameters.binaryPropertyName, 'attachment');
  assert.equal(nodeByName(imported, 'To CSV').type, 'binary.convert_format');
  assert.equal(nodeByName(imported, 'To CSV').parameters.targetFormat, 'csv');
  assert.equal(nodeByName(imported, 'Run Child').type, 'logic.execute_workflow');
  assert.equal(String(nodeByName(imported, 'Run Child').parameters.workflow_id), '42');
  assert.equal(nodeByName(imported, 'Summarize Items').type, 'logic.summarize');
  assert.equal(nodeByName(imported, 'Split Items').type, 'logic.split_out');
  assert.equal(nodeByName(imported, 'Split Items').parameters.field, 'lines');

  // None of the remapped nodes may be flagged unsupported / disabled placeholders
  const remappedNames = ['Split Contacts', 'Roll Up', 'Save Row', 'Read Rows', 'Extract Text', 'To CSV', 'Run Child', 'Summarize Items', 'Split Items'];
  for (const name of remappedNames) {
    assert.equal(nodeByName(imported, name).disabled, false, `${name} not disabled`);
  }
  assert.equal(imported.unsupported_nodes.length, 0);
});

test('Wave 1.2: credential references are preserved as named placeholders (never values)', () => {
  const imported = importN8nWorkflowJson({
    name: 'Credentialed HTTP',
    nodes: [
      { id: '1', name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], parameters: { path: 'inbound' } },
      {
        id: '2', name: 'Call CRM', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [200, 0],
        parameters: {
          method: 'GET',
          url: 'https://crm.example.test/api/contacts',
          authentication: 'genericCredentialType',
          genericAuth: { type: 'httpHeaderAuth' },
          options: {},
        },
        credentials: { httpHeaderAuth: { id: 'cred_abc123', name: 'CRM API Key' } },
      },
      {
        id: '3', name: 'Basic Call', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [400, 0],
        parameters: {
          method: 'POST',
          url: 'https://legacy.example.test/submit',
          authentication: 'genericCredentialType',
          genericAuth: { type: 'httpBasicAuth' },
        },
        credentials: { httpBasicAuth: { id: 'cred_def456', name: 'Legacy Login' } },
      },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const httpNode = nodeByName(imported, 'Call CRM');
  assert.deepEqual(httpNode.credential_refs, [{ type: 'httpHeaderAuth', id: 'cred_abc123', name: 'CRM API Key' }]);
  assert.deepEqual(httpNode.parameters.auth, { kind: 'header', credential_ref: 'CRM API Key' });

  const basicNode = nodeByName(imported, 'Basic Call');
  assert.deepEqual(basicNode.credential_refs, [{ type: 'httpBasicAuth', id: 'cred_def456', name: 'Legacy Login' }]);
  assert.deepEqual(basicNode.parameters.auth, { kind: 'basic', credential_ref: 'Legacy Login' });

  // A node without credentials carries an empty refs list, and no secret-like
  // material appears anywhere in the imported record.
  assert.deepEqual(nodeByName(imported, 'Hook').credential_refs, []);
  assert.doesNotMatch(JSON.stringify(imported), /api_key|password|secret/i);
});

test('Wave 1.2: workflow settings survive import — errorWorkflow, timezone, graph.settings for the engine', () => {
  const imported = importN8nWorkflowJson({
    name: 'Error Routed',
    nodes: [
      { id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    ],
    connections: {},
    settings: { executionOrder: 'v1', errorWorkflow: 'wf_error_handler_7', timezone: 'America/New_York', saveExecutionProgress: true },
  });

  assert.equal(imported.settings.errorWorkflow, 'wf_error_handler_7');
  assert.equal(imported.settings.timezone, 'America/New_York');
  // The engine reads graph.settings.errorWorkflow — the preserved setting must be reachable there.
  assert.equal(imported.graph.settings.errorWorkflow, 'wf_error_handler_7');
});

test('Wave 1.2: an unmapped trigger is preserved in settings instead of vanishing', () => {
  const imported = importN8nWorkflowJson({
    name: 'Gmail Triggered',
    nodes: [
      { id: '1', name: 'On Mail', type: 'n8n-nodes-base.gmailTrigger', typeVersion: 1, position: [0, 0], parameters: { pollTimes: { item: [{ mode: 'everyMinute' }] } } },
      { id: '2', name: 'Tag', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [200, 0], parameters: { assignments: { assignments: [{ id: 'a', name: 'seen', type: 'boolean', value: true }] } } },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  assert.equal(imported.trigger_kind, 'manual');
  assert.deepEqual(imported.settings.original_trigger, {
    node_id: '1',
    name: 'On Mail',
    original_n8n_type: 'n8n-nodes-base.gmailTrigger',
  });
});

test('Wave 1.2: Execute Workflow Trigger imports as a callable entry, not a placeholder', () => {
  const imported = importN8nWorkflowJson({
    name: 'Child Flow',
    nodes: [
      { id: '1', name: 'When Called', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1, position: [0, 0], parameters: { inputSource: 'passthrough' } },
      { id: '2', name: 'Work', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [200, 0], parameters: { assignments: { assignments: [{ id: 'a', name: 'done', type: 'boolean', value: true }] } } },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const trigger = nodeByName(imported, 'When Called');
  assert.equal(trigger.type, 'trigger.manual');
  assert.equal(trigger.disabled, false);
  assert.equal(imported.settings.callable_as_subworkflow, true);
  assert.equal(imported.unsupported_nodes.length, 0);
});

test('Wave 1.3: legacy Set shapes translate (v2 values groups + v3 raw jsonOutput)', () => {
  const imported = importN8nWorkflowJson({
    name: 'Legacy Sets',
    nodes: [
      {
        id: '1', name: 'Old Set', type: 'n8n-nodes-base.set', typeVersion: 2, position: [0, 0],
        parameters: {
          values: {
            string: [{ name: 'city', value: 'Lexington' }],
            number: [{ name: 'amount', value: 500 }],
            boolean: [{ name: 'vip', value: true }],
          },
          includeOutputData: true,
          options: {},
        },
      },
      {
        id: '2', name: 'Raw Set', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [200, 0],
        parameters: { mode: 'raw', jsonOutput: '{"region":"ky","priority":2}', includeOtherFields: true },
      },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const oldSet = nodeByName(imported, 'Old Set');
  assert.deepEqual(oldSet.parameters.fields, { city: 'Lexington', amount: 500, vip: true });
  assert.equal(oldSet.parameters.keep_only_set, false);

  const rawSet = nodeByName(imported, 'Raw Set');
  assert.deepEqual(rawSet.parameters.fields, { region: 'ky', priority: 2 });
});

test('Wave 1.2/2.1: multi-condition IF imports whole (v2 array + v1 grouped shapes)', () => {
  const imported = importN8nWorkflowJson({
    name: 'Branchy',
    nodes: [
      {
        id: '1', name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [0, 0],
        parameters: {
          conditions: {
            options: { caseSensitive: true },
            conditions: [
              { id: 'c1', leftValue: '={{ $json.amount }}', rightValue: 100, operator: { type: 'number', operation: 'gt' } },
              { id: 'c2', leftValue: '={{ $json.status }}', rightValue: 'paid', operator: { type: 'string', operation: 'equals' } },
              { id: 'c3', leftValue: '={{ $json.vip }}', operator: { type: 'boolean', operation: 'true', singleValue: true } },
            ],
            combinator: 'and',
          },
          options: {},
        },
      },
      {
        id: '2', name: 'Old Check', type: 'n8n-nodes-base.if', typeVersion: 1, position: [200, 0],
        parameters: {
          conditions: {
            string: [{ value1: '={{ $json.city }}', operation: 'contains', value2: 'Lex' }],
            number: [{ value1: '={{ $json.amount }}', operation: 'larger', value2: 50 }],
          },
          combineOperation: 'any',
        },
      },
      {
        id: '3', name: 'Keep Paid', type: 'n8n-nodes-base.filter', typeVersion: 2, position: [400, 0],
        parameters: {
          conditions: {
            options: {},
            conditions: [
              { id: 'f1', leftValue: '={{ $json.status }}', rightValue: 'paid', operator: { type: 'string', operation: 'equals' } },
              { id: 'f2', leftValue: '={{ $json.amount }}', rightValue: 0, operator: { type: 'number', operation: 'gt' } },
            ],
            combinator: 'and',
          },
          options: {},
        },
      },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const check = nodeByName(imported, 'Check');
  assert.equal(check.parameters.conditions.length, 3);
  assert.equal(check.parameters.combinator, 'and');
  assert.deepEqual(check.parameters.conditions[0], { field: '{{ $json.amount }}', operator: 'gt', value: 100, type: 'number' });
  assert.deepEqual(check.parameters.conditions[2], { field: '{{ $json.vip }}', operator: 'is_true', value: undefined, type: 'boolean' });
  // Legacy single-condition mirror stays for older consumers
  assert.equal(check.parameters.field, '{{ $json.amount }}');
  assert.equal(check.parameters.operator, 'gt');
  assert.equal(check.parameters.value, 100);

  const oldCheck = nodeByName(imported, 'Old Check');
  assert.equal(oldCheck.parameters.conditions.length, 2);
  assert.equal(oldCheck.parameters.combinator, 'or');
  assert.deepEqual(
    oldCheck.parameters.conditions.find((c) => c.type === 'number'),
    { field: '{{ $json.amount }}', operator: 'gt', value: 50, type: 'number' }
  );
  assert.deepEqual(
    oldCheck.parameters.conditions.find((c) => c.type === 'string'),
    { field: '{{ $json.city }}', operator: 'contains', value: 'Lex', type: 'string' }
  );

  const filter = nodeByName(imported, 'Keep Paid');
  assert.equal(filter.type, 'logic.filter');
  assert.equal(filter.parameters.conditions.length, 2);
  assert.equal(filter.parameters.combinator, 'and');
});

test('Wave 2.1: Switch rules import with their full condition groups', () => {
  const imported = importN8nWorkflowJson({
    name: 'Router',
    nodes: [
      {
        id: '1', name: 'Route', type: 'n8n-nodes-base.switch', typeVersion: 3.2, position: [0, 0],
        parameters: {
          rules: {
            values: [
              {
                conditions: {
                  options: {},
                  conditions: [{ id: 's1', leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }],
                  combinator: 'and',
                },
                outputKey: 'gold',
                renameOutput: true,
              },
              {
                conditions: {
                  options: {},
                  conditions: [{ id: 's2', leftValue: '={{ $json.amount }}', rightValue: 1000, operator: { type: 'number', operation: 'gt' } }],
                  combinator: 'and',
                },
                outputKey: 'big',
                renameOutput: true,
              },
            ],
          },
          fallbackOutput: 'extra',
          options: {},
        },
      },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const route = nodeByName(imported, 'Route');
  assert.equal(route.type, 'logic.switch');
  assert.equal(route.parameters.rules.length, 2);
  assert.equal(route.parameters.rules[0].conditions.length, 1);
  assert.equal(route.parameters.rules[0].conditions[0].field, '{{ $json.tier }}');
  assert.equal(route.parameters.rules[0].output_name, 'gold');
  assert.equal(route.parameters.rules[1].conditions[0].operator, 'gt');
});

test('Wave 2.4: Wait resume modes translate (interval, specific date, webhook)', () => {
  const imported = importN8nWorkflowJson({
    name: 'Waits',
    nodes: [
      { id: '1', name: 'Wait 2h', type: 'n8n-nodes-base.wait', typeVersion: 1.1, position: [0, 0], parameters: { resume: 'timeInterval', amount: 2, unit: 'hours' } },
      { id: '2', name: 'Wait Date', type: 'n8n-nodes-base.wait', typeVersion: 1.1, position: [200, 0], parameters: { resume: 'specificTime', dateTime: '2027-01-05T15:00:00.000Z' } },
      { id: '3', name: 'Wait Hook', type: 'n8n-nodes-base.wait', typeVersion: 1.1, position: [400, 0], parameters: { resume: 'webhook', options: {} } },
      { id: '4', name: 'Wait Legacy', type: 'n8n-nodes-base.wait', typeVersion: 1, position: [600, 0], parameters: { amount: 30, unit: 'minutes' } },
    ],
    connections: {},
    settings: { executionOrder: 'v1' },
  });

  const w1 = nodeByName(imported, 'Wait 2h');
  assert.equal(w1.type, 'logic.wait');
  assert.equal(w1.parameters.delay_minutes, 120);

  const w2 = nodeByName(imported, 'Wait Date');
  assert.equal(w2.type, 'logic.wait');
  assert.equal(w2.parameters.resume_at, '2027-01-05T15:00:00.000Z');

  const w3 = nodeByName(imported, 'Wait Hook');
  assert.equal(w3.type, 'logic.wait_webhook');

  const w4 = nodeByName(imported, 'Wait Legacy');
  assert.equal(w4.type, 'logic.wait');
  assert.equal(w4.parameters.delay_minutes, 30);
});
