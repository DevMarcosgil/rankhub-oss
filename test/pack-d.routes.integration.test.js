import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPackD } from '../src/launch/mount-pack-d.js';

function createTestRouter() {
  const routes = new Map();
  const app = {
    get: (path, handler) => routes.set(`GET ${path}`, handler),
    post: (path, handler) => routes.set(`POST ${path}`, handler),
  };
  async function invoke(method, path, { scope = null, body = {}, params = {}, query = {} } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `Route ${method} ${path} must be registered`);
    let statusCode = 200;
    let payload = null;
    const reply = {
      code(c) { statusCode = c; return this; },
      send(p) { payload = p; return p; },
    };
    await handler({ _scope: scope, body, params, query }, reply);
    return { statusCode, payload };
  }
  return { app, invoke };
}

test('Route integration: unauthenticated returns 401, money.view returns 403, cross-workspace returns 404', async () => {
  const { app, invoke } = createTestRouter();
  mountPackD(app, { getScope: (req) => req._scope });

  // 1. Unauthenticated auth-gated route -> 401
  const unauth = await invoke('GET', '/api/launch/plans', { scope: null });
  assert.equal(unauth.statusCode, 401);

  // 2. Money-touching routes without money.view -> 403
  const noMoneyLedger = await invoke('GET', '/api/launch/ai-cost-ledger', {
    scope: { workspaceId: 10, projectId: 1, canMoney: false, planCode: 'pro' },
  });
  assert.equal(noMoneyLedger.statusCode, 403);

  const noMoneyRebill = await invoke('POST', '/api/launch/rebill/draft', {
    scope: { workspaceId: 10, projectId: 1, canMoney: false },
    body: { usageCents: 500 },
  });
  assert.equal(noMoneyRebill.statusCode, 403);

  // 3. Money-touching route WITH money.view -> 200
  const okLedger = await invoke('GET', '/api/launch/ai-cost-ledger', {
    scope: { workspaceId: 10, projectId: 1, canMoney: true, planCode: 'pro' },
  });
  assert.equal(okLedger.statusCode, 200);
  assert.equal(okLedger.payload.proof.all_caps_fired, true);

  // 4. Platform super-admin without platform role -> 403
  const noSuper = await invoke('GET', '/api/platform/super-admin/workspaces', {
    scope: { workspaceId: 10, projectId: 1, canMoney: true, isPlatformAdmin: false },
  });
  assert.equal(noSuper.statusCode, 403);

  // 5. Cross-workspace tenant isolation -> 404
  const created = await invoke('POST', '/api/launch/zettle/notes', {
    scope: { workspaceId: 10, projectId: 1, canMoney: true },
    body: { title: 'Private Note', bodyText: 'Workspace 10 only' },
  });
  assert.equal(created.statusCode, 201);

  const crossRead = await invoke('GET', '/api/launch/zettle/notes/:id', {
    scope: { workspaceId: 99, projectId: 1, canMoney: true },
    params: { id: created.payload.id },
  });
  assert.equal(crossRead.statusCode, 404);

  const ownRead = await invoke('GET', '/api/launch/zettle/notes/:id', {
    scope: { workspaceId: 10, projectId: 1, canMoney: true },
    params: { id: created.payload.id },
  });
  assert.equal(ownRead.statusCode, 200);
  assert.equal(ownRead.payload.title, 'Private Note');
});
