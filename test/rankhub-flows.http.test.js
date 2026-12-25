import test from 'node:test';
import assert from 'node:assert/strict';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';
import { sealCredentialPayload, unsealCredentialPayload } from '../src/flows/credentials.js';

test('Live HTTP E2E: /flows strict-CSP HTML, /static/* assets, CSRF enforcement, AES-256-GCM credentials, Split/Transform/Aggregate, and Sub-Workflows', async () => {
  // 1. Verify AES-256-GCM round-trip encryption directly
  const sealed = sealCredentialPayload({ api_key: 'live_key_998877' }, { FLOWS_VAULT_KEY: 'test-master-key' });
  assert.doesNotMatch(sealed, /live_key_998877/);
  const unsealed = unsealCredentialPayload(sealed, { FLOWS_VAULT_KEY: 'test-master-key' });
  assert.equal(unsealed.api_key, 'live_key_998877');

  // 2. Boot real HTTP server on an ephemeral localhost port
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  assert.equal(mounted.routeCount, 83);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 3. GET /flows returns strict-CSP HTML with meta csrf-token and zero inline script/onclick
    const htmlRes = await fetch(`${base}/flows`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    const html = await htmlRes.text();
    assert.match(html, new RegExp(`meta name="csrf-token" content="${csrfToken}"`));
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    assert.doesNotMatch(html, /\bon(click|change|submit|input)=/i);

    // 4. Static assets served cleanly under /static/
    const cssRes = await fetch(`${base}/static/rankhub-flows.css`);
    assert.equal(cssRes.status, 200);
    const jsRes = await fetch(`${base}/static/rankhub-flows.js`);
    assert.equal(jsRes.status, 200);

    // 5. Mutating POST without X-CSRF-Token is rejected 403
    const noCsrf = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Should Fail' }),
    });
    assert.equal(noCsrf.status, 403);

    const authHeaders = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken };

    // 6. Credentials API seals secret and only returns masked preview
    const credCreate = await fetch(`${base}/api/flows/credentials`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Twilio Prod', provider_kind: 'twilio', payload: { token: 'tw_secret_123456' } }),
    });
    assert.equal(credCreate.status, 201);
    const credJson = await credCreate.json();
    assert.equal(credJson.credential.masked_preview, '***3456');
    assert.doesNotMatch(JSON.stringify(credJson), /tw_secret_123456/);

    // 7. Create Child Sub-Workflow (Split Out -> Transform Sort Desc Limit 2 -> Aggregate Sum)
    const childCreate = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Line Items Top-2 Sum Subflow',
        trigger_kind: 'manual',
        graph: {
          nodes: [
            { id: 'c1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: 'c2', name: 'Split Lines', type: 'logic.split_out', parameters: { field: 'lines' } },
            { id: 'c3', name: 'Top 2 By Qty', type: 'logic.transform', parameters: { sort_by: 'qty', order: 'desc', limit: 2 } },
            { id: 'c4', name: 'Sum Qty', type: 'logic.aggregate', parameters: { destination_field: 'top_lines', sum_field: 'qty' } },
          ],
          connections: {
            Start: { main: [[{ node: 'Split Lines', type: 'main', index: 0 }]] },
            'Split Lines': { main: [[{ node: 'Top 2 By Qty', type: 'main', index: 0 }]] },
            'Top 2 By Qty': { main: [[{ node: 'Sum Qty', type: 'main', index: 0 }]] },
          },
        },
      }),
    });
    assert.equal(childCreate.status, 201);
    const childWf = (await childCreate.json()).workflow;

    // 8. Create Parent Workflow that calls Child Sub-Workflow via logic.execute_workflow
    const parentCreate = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: 'Parent Intake Calling Subflow',
        trigger_kind: 'manual',
        graph: {
          nodes: [
            { id: 'p1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: 'p2', name: 'Run Child', type: 'logic.execute_workflow', parameters: { workflow_id: childWf.id } },
          ],
          connections: {
            Start: { main: [[{ node: 'Run Child', type: 'main', index: 0 }]] },
          },
        },
      }),
    });
    assert.equal(parentCreate.status, 201);
    const parentWf = (await parentCreate.json()).workflow;

    // 9. Execute Parent Workflow over live HTTP
    const runRes = await fetch(`${base}/api/flows/${parentWf.id}/test-run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        input: {
          lines: [
            { sku: 'ridge_cap', qty: 3 },
            { sku: 'shingles', qty: 24 },
            { sku: 'underlayment', qty: 10 },
          ],
        },
      }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.execution.status, 'succeeded');
    const childOut = runJson.run_data['Run Child'][0].outputs[0][0].json.subworkflow_result.run_data['Sum Qty'][0].outputs[0][0].json;
    assert.equal(childOut.count, 2);
    assert.equal(childOut.qty_sum, 34); // 24 + 10 = 34 (top 2)
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
