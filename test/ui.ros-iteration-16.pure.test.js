import test from 'node:test';
import assert from 'node:assert/strict';

import { registerRosAllRoutes } from '../src/ros/index.js';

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

test('Master registerRosAllRoutes stays Ship-Dark OFF by default and mounts all routes when enabled', async () => {
  const off = registerRosAllRoutes(createMockFastify(), { enabled: false });
  assert.equal(off.mounted, false);
  assert.equal(off.routes.length, 0);

  const app = createMockFastify();
  const on = registerRosAllRoutes(app, { enabled: true, store: { createQuickLead: async (p) => ({ ...p, id: 10 }) } });
  assert.equal(on.mounted, true);
  assert.ok(on.routes.length >= 54);

  const health = await app.handlers.get('GET /api/ros/v2/health')();
  assert.equal(health.ok, true);

  const leadRes = await app.handlers.get('POST /api/ros/v2/leads/quick')(
    { body: { project: 22, customer_name: 'Carl', phone: '859-555-0188', need: 'Chimney leak' } },
    createMockReply()
  );
  assert.equal(leadRes.ok, true);
  assert.equal(leadRes.lead.stage, 'needs_bid');
});
