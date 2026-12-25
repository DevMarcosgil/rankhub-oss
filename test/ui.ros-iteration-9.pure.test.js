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
  const on = registerRosAllRoutes(app, { enabled: true, store: {
    createChangeOrder: async (order) => ({ ...order, id: 41 }),
  } });
  assert.equal(on.mounted, true);
  assert.ok(on.routes.length >= 46);

  const coHandler = app.handlers.get('POST /api/ros/v2/jobs/:id/change-orders');
  const ok = await coHandler(
    { params: { id: '44' }, body: { project: 22, description: 'Replace 2 sheets OSB', amount_cents: 24000 } },
    createMockReply()
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.change_order.id, 41);
  assert.equal(ok.change_order.project, 22);
});
