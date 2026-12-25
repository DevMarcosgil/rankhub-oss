import test from 'node:test';
import assert from 'node:assert/strict';

import { registerRosFullSuiteRoutes } from '../src/ros/ros-full-suite-plugin.js';

function createMockFastify() {
  const handlers = new Map();
  return {
    handlers,
    get(path, fn) { handlers.set(`GET ${path}`, fn); },
    post(path, fn) { handlers.set(`POST ${path}`, fn); },
  };
}

function createMockReply() {
  return {
    statusCode: 200,
    body: null,
    code(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
}

test('Full-Suite Fastify plugin stays Ship-Dark OFF by default and mounts all 23 routes when enabled', async () => {
  const offApp = createMockFastify();
  const offRes = registerRosFullSuiteRoutes(offApp, { enabled: false });
  assert.equal(offRes.mounted, false);
  assert.equal(offRes.routes.length, 0);

  const onApp = createMockFastify();
  const onRes = registerRosFullSuiteRoutes(onApp, { enabled: true, store: { recordPayment: async (p) => ({ ...p, id: p.invoice_id }) } });
  assert.equal(onRes.mounted, true);
  assert.equal(onRes.routes.length, 23);
  assert.deepEqual([...onApp.handlers.keys()].sort(), [...onRes.routes].sort());
  const statusHandler = onApp.handlers.get('POST /api/ros/v2/jobs/:id/status');
  const missingStore = createMockReply();
  await statusHandler({ params:{id:'7'},body:{project:22,status:'Scheduled'} },missingStore);
  assert.equal(missingStore.statusCode,503);
  assert.equal(missingStore.body.ok,false);

  // Smoke-test POST /api/ros/v2/payments/record with Project 22
  const payHandler = onApp.handlers.get('POST /api/ros/v2/payments/record');
  const okReply = createMockReply();
  const okResult = await payHandler({ body: { invoice_id: 10, project: 22, amount_cents: 50000, method: 'check' } }, okReply);
  assert.equal(okResult.ok, true);
  assert.equal(okResult.payment.project, 22);

  // Smoke-test invalid payment rejected with 400
  const badReply = createMockReply();
  await payHandler({ body: { invoice_id: 10, project: 22, amount_cents: 0, method: 'check' } }, badReply);
  assert.equal(badReply.statusCode, 400);
  assert.equal(badReply.body.ok, false);

  // Smoke-test GET /api/ros/v2/today
  const todayHandler = onApp.handlers.get('GET /api/ros/v2/today');
  const today = await todayHandler({ query: { project: '22' } });
  assert.equal(today.project_id, 22);
  assert.equal(today.kpis.length, 4);
});
