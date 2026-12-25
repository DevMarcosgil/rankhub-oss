// Wave 6 & 7 Live HTTP + Stress + Security Fuzz Test Suite:
// - Hosted Form Trigger (GET strict-CSP HTML, POST validation, workflow execution)
// - Respond to Webhook custom status & JSON body
// - Data Tables HTTP CRUD + CSV export
// - Variables HTTP CRUD + live $vars resolution
// - Insights Analytics HTTP endpoint
// - 500-item batch processing stress test & prototype-pollution fuzz test

import test from 'node:test';
import assert from 'node:assert/strict';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';
import { executeWorkflow } from '../src/flows/engine.js';
import { resolveParametersDeep } from '../src/flows/expressions.js';

test('Live HTTP Wave 5-6: Hosted Form Trigger, Respond-to-Webhook, Data Tables CSV, Variables, and Insights', async () => {
  const { server, csrfToken } = createStandaloneFlowsServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Set a project variable via HTTP
    const varRes = await fetch(`${base}/api/flows/variables`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ var_key: 'dispatch_team', var_value: 'Central KY Crew A' }),
    });
    assert.equal(varRes.status, 201);

    // 2. Create & publish a Form-triggered workflow that writes to a Data Table
    const wfCreate = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Public Inspection Intake Form',
        trigger_kind: 'form',
        graph: {
          nodes: [
            { id: 'f1', name: 'Form Trigger', type: 'trigger.form', parameters: {} },
            {
              id: 'f2',
              name: 'Save Intake Row',
              type: 'data.table_upsert',
              parameters: {
                table_key: 'form_intakes',
                row_key: '{{ $json.email }}',
                data: {
                  customer: '{{ $json.full_name }}',
                  email: '{{ $json.email }}',
                  assigned_team: '{{ $vars.dispatch_team }}',
                },
              },
            },
          ],
          connections: {
            'Form Trigger': { main: [[{ node: 'Save Intake Row', type: 'main', index: 0 }]] },
          },
        },
      }),
    });
    assert.equal(wfCreate.status, 201);
    const { workflow: formWf } = await wfCreate.json();

    // 3. Register Hosted Form Trigger
    const formReg = await fetch(`${base}/api/flows/forms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        workflow_id: formWf.id,
        form_slug: 'roof-inspection',
        title: 'Roof Inspection Request',
        fields: [
          { name: 'full_name', label: 'Full Name', type: 'text', required: true },
          { name: 'email', label: 'Email', type: 'email', required: true },
        ],
      }),
    });
    assert.equal(formReg.status, 201);

    // 4. GET public strict-CSP HTML form (no CSRF needed)
    const formHtmlRes = await fetch(`${base}/forms/flows/1/22/roof-inspection`);
    assert.equal(formHtmlRes.status, 200);
    const formHtml = await formHtmlRes.text();
    assert.ok(formHtml.includes('Roof Inspection Request'));
    assert.ok(!/<script\b[^>]*>[^<]+<\/script>/i.test(formHtml), 'Hosted form must have zero inline scripts');

    // 5. POST invalid submission -> 400 validation error
    const badPost = await fetch(`${base}/forms/flows/1/22/roof-inspection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Alex', email: 'not-an-email' }),
    });
    assert.equal(badPost.status, 400);

    // 6. POST valid submission -> 201 + writes to Data Table with $vars.dispatch_team
    const goodPost = await fetch(`${base}/forms/flows/1/22/roof-inspection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Alex Mercer', email: 'alex@bluegrasstest.example' }),
    });
    assert.equal(goodPost.status, 201);
    const postJson = await goodPost.json();
    assert.equal(postJson.status, 'succeeded');

    // 7. Query Data Table & export CSV via HTTP
    const rowsRes = await fetch(`${base}/api/flows/tables/form_intakes/rows`);
    const rowsJson = await rowsRes.json();
    assert.equal(rowsJson.rows.length, 1);
    assert.equal(rowsJson.rows[0].assigned_team, 'Central KY Crew A');

    const csvRes = await fetch(`${base}/api/flows/tables/form_intakes/export.csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('Alex Mercer'));

    // 8. Respond-to-Webhook custom HTTP status & body
    const whCreate = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Custom Webhook Echo',
        trigger_kind: 'webhook',
        graph: {
          nodes: [
            { id: 'w1', name: 'Hook', type: 'trigger.webhook', parameters: {} },
            {
              id: 'w2',
              name: 'Respond',
              type: 'logic.respond_to_webhook',
              parameters: {
                statusCode: 201,
                responseBody: { accepted: true, team: '{{ $vars.dispatch_team }}' },
              },
            },
          ],
          connections: {
            Hook: { main: [[{ node: 'Respond', type: 'main', index: 0 }]] },
          },
        },
      }),
    });
    const { workflow: whWf, webhook_token_once } = await whCreate.json();
    await fetch(`${base}/api/flows/${whWf.id}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({}),
    });
    const whCall = await fetch(`${base}/webhooks/flows/${webhook_token_once}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ping: 'ok' }),
    });
    assert.equal(whCall.status, 201);
    const whBody = await whCall.json();
    assert.equal(whBody.accepted, true);
    assert.equal(whBody.team, 'Central KY Crew A');

    // 9. Insights endpoint reflects executions
    const insRes = await fetch(`${base}/api/flows/insights`);
    assert.equal(insRes.status, 200);
    const insJson = await insRes.json();
    assert.ok(insJson.insights.total_executions >= 2);
    assert.equal(insJson.insights.success_rate_pct, 100);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Stress & Security Fuzz: 500-item batch pipeline + prototype pollution defenses', async () => {
  const items = Array.from({ length: 500 }, (_, i) => ({
    id: i + 1,
    region: i % 2 === 0 ? 'east' : 'west',
    amount: (i % 10) + 1,
  }));

  const wf = {
    id: 700,
    name: '500-Item Stress Pipeline',
    graph: {
      nodes: [
        { id: 's1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 's2', name: 'Summarize', type: 'logic.summarize', parameters: { groupBy: 'region', field: 'amount' } },
      ],
      connections: {
        Start: { main: [[{ node: 'Summarize', type: 'main', index: 0 }]] },
      },
    },
  };

  const t0 = Date.now();
  const res = await executeWorkflow({ workflow: wf, input: items, scope: { workspaceId: 1, projectId: 22 } });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 'succeeded');
  assert.ok(elapsed < 2000, `500-item pipeline took too long: ${elapsed}ms`);
  const summary = res.run_data['Summarize'][0].outputs[0];
  assert.equal(summary.length, 2);
  assert.equal(summary[0].json.count, 250);

  // Prototype pollution fuzz payloads must resolve safely to undefined/empty string
  const fuzzInputs = [
    '{{ $json.__proto__.polluted }}',
    '{{ $json.constructor.prototype.toString }}',
    '{{ $vars.__proto__ }}',
  ];
  for (const expr of fuzzInputs) {
    const val = resolveParametersDeep({ v: expr }, { json: { a: 1 }, vars: {}, nodes: {} }).v;
    assert.ok(val === '' || val === undefined || val === null, `Unexpected value for ${expr}: ${val}`);
  }
  assert.equal(({}).polluted, undefined);
});
