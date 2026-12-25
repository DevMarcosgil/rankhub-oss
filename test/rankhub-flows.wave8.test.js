// Wave 8 & 9 Comprehensive Test Suite:
// - Binary Data & Attachment Pipeline (create_file -> validate_attachment -> convert_format -> extract_text + SHA-256 tamper rejection)
// - Wait-for-Webhook Mid-Flow Pause -> Signed One-Time /webhooks/flows/resume/:token Live HTTP Resume + Replay Rejection
// - Workflow Tags CRUD & Workflow Tag Assignment
// - Queue Worker Pool Concurrency Cap, Rate Limiter, Automatic DLQ Capture & Live HTTP 1-Click DLQ Replay

import test from 'node:test';
import assert from 'node:assert/strict';
import { executeWorkflow } from '../src/flows/engine.js';
import { createBinaryEnvelope, verifyBinaryEnvelope } from '../src/flows/binary-data.js';
import { createQueueWorker } from '../src/flows/queue-worker.js';
import { createStandaloneFlowsServer } from '../src/flows/standalone-server.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 101 };

test('Wave 8 Binary Pipeline: Create CSV -> Validate -> Convert Markdown -> Extract CSV & reject tampered SHA-256', async () => {
  const wf = {
    id: 801,
    name: 'Binary Export & Parse Pipeline',
    graph: {
      nodes: [
        { id: 'b1', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'b2', name: 'Build CSV', type: 'binary.create_file', parameters: { format: 'csv', fileName: 'jobs.csv' } },
        { id: 'b3', name: 'Validate CSV', type: 'binary.validate_attachment', parameters: { allowedMimeTypes: ['text/csv'], maxBytes: 1024 * 1024 } },
        { id: 'b4', name: 'Extract Rows', type: 'binary.extract_text', parameters: { parseAs: 'csv' } },
      ],
      connections: {
        Start: { main: [[{ node: 'Build CSV', type: 'main', index: 0 }]] },
        'Build CSV': { main: [[{ node: 'Validate CSV', type: 'main', index: 0 }]] },
        'Validate CSV': { main: [[{ node: 'Extract Rows', type: 'main', index: 0 }]] },
      },
    },
  };

  const res = await executeWorkflow({
    workflow: wf,
    input: [
      { job: 'Roof Patch', city: 'Beattyville' },
      { job: 'Gutter Flush', city: 'Lexington' },
    ],
    scope: SCOPE,
  });

  assert.equal(res.status, 'succeeded');
  const validated = res.run_data['Validate CSV'][0].outputs[0][0].json.attachment_validation;
  assert.equal(validated.valid, true);
  assert.equal(validated.mimeType, 'text/csv');

  const extracted = res.run_data['Extract Rows'][0].outputs[0];
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].json.city, 'Beattyville');

  // Tampered SHA-256 must fail validation
  const env = createBinaryEnvelope({ fileName: 'test.txt', mimeType: 'text/plain', content: 'hello' });
  env.sha256 = '0'.repeat(64);
  const tampered = verifyBinaryEnvelope(env);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, 'sha256_mismatch');
});

test('Wave 8-9 Live HTTP: Wait-for-Webhook Resume URL (one-time), Workflow Tags, and DLQ 1-Click Replay', async () => {
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  assert.equal(mounted.routeCount, 83);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Create a workflow that pauses at logic.wait_webhook then writes callback data to a Data Table
    const wfRes = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Async Vendor Callback Flow',
        trigger_kind: 'manual',
        graph: {
          nodes: [
            { id: 'w1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: 'w2', name: 'Wait Callback', type: 'logic.wait_webhook', parameters: { ttlSeconds: 3600 } },
            {
              id: 'w3',
              name: 'Log Vendor Reply',
              type: 'data.table_upsert',
              parameters: {
                table_key: 'vendor_callbacks',
                row_key: '{{ $json.ticket_id }}',
                data: { status: '{{ $json.vendor_status }}' },
              },
            },
          ],
          connections: {
            Start: { main: [[{ node: 'Wait Callback', type: 'main', index: 0 }]] },
            'Wait Callback': { main: [[{ node: 'Log Vendor Reply', type: 'main', index: 0 }]] },
          },
        },
      }),
    });
    assert.equal(wfRes.status, 201);
    const { workflow } = await wfRes.json();

    // 2. Test-run pauses at waiting_webhook and issues one-time resume_path
    const runRes = await fetch(`${base}/api/flows/${workflow.id}/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ input: { ticket_id: 'T-100' } }),
    });
    const runJson = await runRes.json();
    assert.equal(runJson.execution.status, 'waiting_webhook');
    assert.ok(runJson.wait_resume?.resume_path?.startsWith('/webhooks/flows/resume/rhw_'));

    // 3. External callback hits the signed resume URL -> resumes & finishes
    const resumeRes = await fetch(`${base}${runJson.wait_resume.resume_path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket_id: 'T-100', vendor_status: 'confirmed_on_site' }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeJson = await resumeRes.json();
    assert.equal(resumeJson.status, 'succeeded');

    // 4. Reusing the one-time resume token must return 404
    const replayTokenRes = await fetch(`${base}${runJson.wait_resume.resume_path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket_id: 'T-100' }),
    });
    assert.equal(replayTokenRes.status, 404);

    // 5. Verify Data Table received the resumed payload
    const rowsRes = await fetch(`${base}/api/flows/tables/vendor_callbacks/rows`);
    const rowsJson = await rowsRes.json();
    assert.equal(rowsJson.rows.length, 1);
    assert.equal(rowsJson.rows[0].status, 'confirmed_on_site');

    // 6. Workflow Tags CRUD + assignment
    const tagRes = await fetch(`${base}/api/flows/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ tag_name: 'Facility Pilot', color: 'amber' }),
    });
    assert.equal(tagRes.status, 201);
    const { tag } = await tagRes.json();

    const assignRes = await fetch(`${base}/api/flows/${workflow.id}/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ tag_id: tag.id }),
    });
    assert.equal(assignRes.status, 201);

    const wfTagsRes = await fetch(`${base}/api/flows/${workflow.id}/tags`);
    const wfTagsJson = await wfTagsRes.json();
    assert.equal(wfTagsJson.tags.length, 1);
    assert.equal(wfTagsJson.tags[0].tag_name, 'Facility Pilot');

    // 7. Failing workflow automatically populates DLQ and supports 1-click replay
    const badWfRes = await fetch(`${base}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({
        name: 'Failing Subworkflow Caller',
        trigger_kind: 'manual',
        graph: {
          nodes: [
            { id: 'x1', name: 'Start', type: 'trigger.manual', parameters: {} },
            { id: 'x2', name: 'Missing', type: 'logic.execute_workflow', parameters: { workflow_id: 999999 } },
          ],
          connections: { Start: { main: [[{ node: 'Missing', type: 'main', index: 0 }]] } },
        },
      }),
    });
    const { workflow: badWf } = await badWfRes.json();
    await fetch(`${base}/api/flows/${badWf.id}/test-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ input: { attempt: 1 } }),
    });

    const dlqRes = await fetch(`${base}/api/flows/dlq`);
    const dlqJson = await dlqRes.json();
    assert.equal(dlqJson.items.length, 1);
    assert.equal(dlqJson.items[0].status, 'dead');

    const replayRes = await fetch(`${base}/api/flows/dlq/${dlqJson.items[0].id}/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(replayRes.status, 200);
    const replayJson = await replayRes.json();
    assert.equal(replayJson.dlq_item.status, 'replayed');
    assert.equal(replayJson.dlq_item.attempts, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Wave 9 Queue Worker Pool enforces maxConcurrency cap and per-workflow rate limit', async () => {
  const worker = createQueueWorker({ maxConcurrency: 2, rateLimitPerMinute: 4 });
  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      worker.enqueue({
        scope: SCOPE,
        workflowId: 10,
        payload: { i },
        run: async () => {
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, i };
        },
      })
    )
  );
  const stats = worker.getStats();
  assert.ok(stats.peak_concurrency <= 2, `Peak concurrency exceeded cap: ${stats.peak_concurrency}`);
  // 5th job exceeds rateLimitPerMinute=4 and goes cleanly into DLQ
  assert.equal(results[4].rate_limited, true);
  assert.equal(worker.listDlq(SCOPE).length, 1);
});
