import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPackF } from '../src/proposals/mount-pack-f.js';

function createTestRouter() {
  const routes = new Map();
  const app = {
    get: (p, h) => routes.set(`GET ${p}`, h),
    post: (p, h) => routes.set(`POST ${p}`, h),
  };
  async function invoke(method, path, { scope = null, body = {}, params = {} } = {}) {
    const h = routes.get(`${method} ${path}`);
    assert.ok(h);
    let statusCode = 200;
    let payload = null;
    const reply = { code(c) { statusCode = c; return this; }, send(p) { payload = p; return p; } };
    await h({ _scope: scope, body, params }, reply);
    return { statusCode, payload };
  }
  return { app, invoke };
}

test('Pack F routes enforce 401 unauthenticated, 403 money.view on pricing, and 404 cross-workspace', async () => {
  const { app, invoke } = createTestRouter();
  mountPackF(app, { getScope: (req) => req._scope });

  assert.equal((await invoke('GET', '/api/proposals/covers/catalog', { scope: null })).statusCode, 401);
  assert.equal((await invoke('POST', '/api/proposals/covers/price', {
    scope: { workspaceId: 1, projectId: 1, canMoney: false },
    body: { lines: [] },
  })).statusCode, 403);

  const created = await invoke('POST', '/api/proposals/covers/create', {
    scope: { workspaceId: 1, projectId: 1, canMoney: true },
    body: { customer: 'Client A', address: '123 Main' },
  });
  assert.equal(created.statusCode, 201);
  assert.equal((await invoke('GET', '/api/proposals/covers/:id', {
    scope: { workspaceId: 2, projectId: 1, canMoney: true },
    params: { id: created.payload.id },
  })).statusCode, 404);
});
