// Wave 12 & 13 Comprehensive Test Suite:
// - Multi-Environment Promotion (dev -> staging -> prod), Linter Gate Blocking, and 1-Click Rollback
// - OpenAPI 3.1 Spec Live HTTP Endpoint
// - Headless CLI Runner (bin/rankhub-flows-cli.mjs: openapi, lint, run)
// - Timing-Safe HMAC-SHA256 Webhook Signature Verification & Replay Window Defense
// - Execution Trace Diff Comparator over Live HTTP

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signWebhookPayload, verifyWebhookSignature } from '../src/flows/webhook-security.js';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';

test('Wave 13 Timing-Safe HMAC-SHA256 Webhook Verifier accepts valid signatures and blocks tampering or replay', () => {
  const secret = 'whsec_test_999';
  const rawBody = JSON.stringify({ event: 'lead.created', id: 42 });
  const nowSec = 1765450000;
  const { timestamp, signature } = signWebhookPayload({ secret, rawBody, timestampSec: nowSec });

  const ok = verifyWebhookSignature({ secret, rawBody, signatureHeader: signature, timestampHeader: timestamp, nowSec: nowSec + 10 });
  assert.equal(ok.valid, true);

  const tampered = verifyWebhookSignature({ secret, rawBody: rawBody + ' ', signatureHeader: signature, timestampHeader: timestamp, nowSec: nowSec + 10 });
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, 'signature_mismatch');

  const expired = verifyWebhookSignature({ secret, rawBody, signatureHeader: signature, timestampHeader: timestamp, nowSec: nowSec + 600 });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'timestamp_outside_replay_window');
});

test('Wave 12 Headless CLI Runner executes openapi, lint, and run commands cleanly', async () => {
  const openapiOut = execFileSync(process.execPath, ['bin/rankhub-flows-cli.mjs', 'openapi'], { encoding: 'utf8' });
  const spec = JSON.parse(openapiOut);
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/api/flows/openapi.json']);

  const tmpFile = path.join(os.tmpdir(), `rh_cli_test_${Date.now()}.json`);
  const sampleWf = {
    nodes: [
      { id: 'n1', name: 'Start', type: 'trigger.manual', parameters: {} },
      { id: 'n2', name: 'Set Greeting', type: 'logic.set', parameters: { fields: { hi: 'hello {{ $json.name }}' } } },
    ],
    connections: { Start: { main: [[{ node: 'Set Greeting', type: 'main', index: 0 }]] } },
  };
  await fs.writeFile(tmpFile, JSON.stringify(sampleWf), 'utf8');
  try {
    const lintOut = execFileSync(process.execPath, ['bin/rankhub-flows-cli.mjs', 'lint', tmpFile], { encoding: 'utf8' });
    assert.equal(JSON.parse(lintOut).ok, true);

    const runOut = execFileSync(process.execPath, ['bin/rankhub-flows-cli.mjs', 'run', tmpFile], { encoding: 'utf8' });
    assert.equal(JSON.parse(runOut).status, 'succeeded');
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});

test('Wave 12-13 Live HTTP: Multi-Environment Promotion, Linter Gate, Rollback, OpenAPI 3.1, and Execution Diff', async () => {
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  assert.equal(mounted.routeCount, 83);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. OpenAPI 3.1 live endpoint
    const specRes = await fetch(`${base}/api/flows/openapi.json`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.equal(spec.openapi, '3.1.0');

    // 2. Bad workflow with non-null unit_price_cents is blocked from staging promotion
    const badRes = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Bad Estimate Flow',
        graph: {
          nodes: [
            { id: '1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: '2', name: 'Estimate', type: 'rankhub.estimate_draft', parameters: { unit_price_cents: 9900 } },
          ],
          connections: { Start: { main: [[{ node: 'Estimate', type: 'main', index: 0 }]] } },
        },
      }),
    });
    const { workflow: badWf } = await badRes.json();
    const blockedPromo = await fetch(`${base}/api/flows/${badWf.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ environment: 'staging' }),
    });
    assert.equal(blockedPromo.status, 400);
    const blockedJson = await blockedPromo.json();
    assert.equal(blockedJson.error, 'promotion_blocked_by_linter');

    // 3. Valid workflow promotes cleanly to staging -> prod, edits, rolls back, and diffs two executions
    const goodRes = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Clean Promotion Flow',
        graph: {
          nodes: [
            { id: '1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: '2', name: 'Tag', type: 'logic.set', parameters: { fields: { ver: 'v1' } } },
          ],
          connections: { Start: { main: [[{ node: 'Tag', type: 'main', index: 0 }]] } },
        },
      }),
    });
    const { workflow: goodWf } = await goodRes.json();

    const promo1 = await fetch(`${base}/api/flows/${goodWf.id}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ environment: 'prod', release_notes: 'Initial prod release' }),
    });
    assert.equal(promo1.status, 201);
    const { release: rel1 } = await promo1.json();
    assert.equal(rel1.release_num, 1);

    // Run 1 (v1)
    const run1 = await (await fetch(`${base}/api/flows/${goodWf.id}/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ input: { x: 1 } }),
    })).json();

    // Mutate to v2 & Run 2
    await fetch(`${base}/api/flows/${goodWf.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        graph: {
          nodes: [
            { id: '1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: '2', name: 'Tag', type: 'logic.set', parameters: { fields: { ver: 'v2' } } },
          ],
          connections: { Start: { main: [[{ node: 'Tag', type: 'main', index: 0 }]] } },
        },
      }),
    });
    const run2 = await (await fetch(`${base}/api/flows/${goodWf.id}/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ input: { x: 1 } }),
    })).json();

    // Diff executions -> Tag node changed!
    const diffRes = await fetch(`${base}/api/flows/${goodWf.id}/executions/diff?a=${run1.execution.id}&b=${run2.execution.id}`);
    assert.equal(diffRes.status, 200);
    const diffJson = await diffRes.json();
    assert.ok(diffJson.diff.changed_nodes.includes('Tag'));

    // Rollback to prod release #1
    const rbRes = await fetch(`${base}/api/flows/${goodWf.id}/releases/${rel1.id}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(rbRes.status, 200);
    const rbJson = await rbRes.json();
    assert.equal(rbJson.rolled_back_to.id, rel1.id);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
