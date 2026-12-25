// Pack D persistence fixes (Phase 1 verification FAILs #6, #11, #15, #23):
// Work Log, Learn catalog, and MCP tokens/servers must live in the migration
// 683/684/686 tables — not in per-process memory — and /trust must show the
// real migration state from schema_migrations. Runs against the test DB only.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { mountPackD } = await import('../src/launch/mount-pack-d.js');
const { q, closePool } = await import('../src/db.js');

const WS = { workspaceId: 42, projectId: 22, userId: 7, canMoney: true, planCode: 'pro', userLabel: 'Owner' };
const OTHER_WS = { workspaceId: 43, projectId: 22, userId: 8, canMoney: true, planCode: 'pro', userLabel: 'Intruder' };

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
    const headers = {};
    const reply = {
      code(c) { statusCode = c; return this; },
      header(k, v) { headers[String(k).toLowerCase()] = v; return this; },
      send(p) { payload = p; return p; },
    };
    await handler({ _scope: scope, body, params, query }, reply);
    return { statusCode, payload, headers };
  }
  return { app, invoke };
}

function mount() {
  const router = createTestRouter();
  mountPackD(router.app, {
    getScope: (req) => req._scope,
    getHealthState: async () => ({ ok: true, db_connected: true }),
  });
  return router;
}

beforeEach(async () => {
  if (ok) await resetTables();
});

after(async () => {
  if (ok) await closePool().catch(() => {});
});

test('#6 Work Log persists to va_work_log and survives a fresh mounter (no memory store)', { skip: !ok }, async () => {
  const first = mount();
  const created = await first.invoke('POST', '/api/launch/contractor-onboarding', {
    scope: WS,
    body: { trade: 'roofing' },
  });
  assert.equal(created.statusCode, 201);

  const rows = await q('SELECT * FROM va_work_log WHERE workspace_id = ?', [WS.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].category, 'onboarding');

  // A brand-new mounter instance (fresh in-memory state, like an app restart)
  // must still see the entry — proof it came from the database.
  const second = mount();
  const log = await second.invoke('GET', '/api/launch/work-log', { scope: WS });
  assert.equal(log.statusCode, 200);
  assert.equal(log.payload.entries.length, 1);
  assert.equal(log.payload.entries[0].category, 'onboarding');
  assert.equal(log.payload.entries[0].append_only, true);
  assert.ok(log.payload.entries[0].id >= 1);

  // Actor filter + tenant isolation.
  const filtered = await second.invoke('GET', '/api/launch/work-log', { scope: WS, query: { actor: 'Owner' } });
  assert.equal(filtered.payload.entries.length, 1);
  const noMatch = await second.invoke('GET', '/api/launch/work-log', { scope: WS, query: { actor: 'Nobody' } });
  assert.equal(noMatch.payload.entries.length, 0);
  const cross = await second.invoke('GET', '/api/launch/work-log', { scope: OTHER_WS });
  assert.equal(cross.payload.entries.length, 0);
});

test('#6 Work Log one-tap export returns JSON and CSV of the persisted entries', { skip: !ok }, async () => {
  const router = mount();
  await router.invoke('POST', '/api/launch/contractor-onboarding', { scope: WS, body: { trade: 'roofing' } });

  const json = await router.invoke('GET', '/api/launch/work-log/export', { scope: WS });
  assert.equal(json.statusCode, 200);
  assert.equal(json.payload.count, 1);
  assert.equal(json.payload.entries[0].category, 'onboarding');

  const csv = await router.invoke('GET', '/api/launch/work-log/export', { scope: WS, query: { format: 'csv' } });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /work-log-export\.csv/);
  assert.ok(csv.payload.startsWith('id,created_at,actor_type,actor_label,category,summary_text'));
  assert.match(csv.payload, /onboarding/);
});

test('#11 Learn ingest stores to va_learn_catalog_items, shelf reads it back, re-ingest is idempotent', { skip: !ok }, async () => {
  const router = mount();
  const batch = {
    items: [
      { external_key: 'wb-1', title: 'Lesson 1', sort_order: 1 },
      { external_key: 'wb-1', title: 'Lesson 1', sort_order: 1 },
      { external_key: 'emp-1', source_kind: 'empresario_pdf', title: 'Empresario 1', sort_order: 2 },
    ],
  };
  const ingested = await router.invoke('POST', '/api/launch/learn/ingest', { scope: WS, body: batch });
  assert.equal(ingested.statusCode, 200);
  assert.equal(ingested.payload.ingested_count, 2);

  const rows = await q('SELECT * FROM va_learn_catalog_items WHERE workspace_id = ? ORDER BY sort_order ASC', [WS.workspaceId]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].source_kind, 'empresario_pdf');

  const shelf = await router.invoke('GET', '/api/launch/learn/shelf', { scope: WS });
  assert.equal(shelf.statusCode, 200);
  assert.equal(shelf.payload.items.length, 2);
  assert.equal(shelf.payload.items[0].external_key, 'wb-1');

  // Re-ingesting the same batch updates in place — no duplicates.
  const again = await router.invoke('POST', '/api/launch/learn/ingest', { scope: WS, body: batch });
  assert.equal(again.payload.ingested_count, 2);
  const afterRows = await q('SELECT * FROM va_learn_catalog_items WHERE workspace_id = ?', [WS.workspaceId]);
  assert.equal(afterRows.length, 2);

  const cross = await router.invoke('GET', '/api/launch/learn/shelf', { scope: OTHER_WS });
  assert.equal(cross.payload.items.length, 0);
});

test('#15 MCP token issuance persists (hash only), revocation route works and is logged', { skip: !ok }, async () => {
  const router = mount();
  const issued = await router.invoke('POST', '/api/launch/mcp/tokens', {
    scope: WS,
    body: { label: 'Claude', scopes: ['jobs:read'] },
  });
  assert.equal(issued.statusCode, 201);
  assert.match(issued.payload.raw_token, /^va_mcp_/);
  assert.equal(issued.payload.record.revoked, false);
  assert.equal(issued.payload.record.token_hash, undefined);
  const tokenId = issued.payload.record.id;
  assert.ok(tokenId >= 1);

  // Only the SHA-256 hash is in the table — never the raw token.
  const rows = await q('SELECT * FROM va_mcp_tokens WHERE workspace_id = ?', [WS.workspaceId]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].token_hash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(rows[0]).includes(issued.payload.raw_token));

  const listed = await router.invoke('GET', '/api/launch/mcp/tokens', { scope: WS });
  assert.equal(listed.payload.tokens.length, 1);
  assert.equal(listed.payload.tokens[0].token_hash, undefined);

  // Cross-workspace revocation is a 404, not a leak.
  const cross = await router.invoke('POST', '/api/launch/mcp/tokens/:id/revoke', {
    scope: OTHER_WS,
    params: { id: tokenId },
  });
  assert.equal(cross.statusCode, 404);

  const revoked = await router.invoke('POST', '/api/launch/mcp/tokens/:id/revoke', {
    scope: WS,
    params: { id: tokenId },
  });
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.payload.record.revoked, true);
  const dbRow = await q('SELECT revoked FROM va_mcp_tokens WHERE id = ?', [tokenId]);
  assert.equal(Number(dbRow[0].revoked), 1);

  // Revoking twice is idempotent; a missing token 404s.
  const again = await router.invoke('POST', '/api/launch/mcp/tokens/:id/revoke', {
    scope: WS,
    params: { id: tokenId },
  });
  assert.equal(again.statusCode, 200);
  const missing = await router.invoke('POST', '/api/launch/mcp/tokens/:id/revoke', {
    scope: WS,
    params: { id: 99999 },
  });
  assert.equal(missing.statusCode, 404);

  // Issuance and revocation both landed in the persisted Work Log.
  const log = await router.invoke('GET', '/api/launch/work-log', { scope: WS });
  const categories = log.payload.entries.map((e) => e.category);
  assert.ok(categories.includes('mcp_token_issued'));
  assert.ok(categories.includes('mcp_token_revoked'));
});

test('#15 External MCP server registration stores per workspace, ships dark, validates input', { skip: !ok }, async () => {
  const router = mount();
  const created = await router.invoke('POST', '/api/launch/mcp/servers', {
    scope: WS,
    body: { server_name: 'Claude Tools', endpoint_url: 'https://mcp.example.com/sse', scopes: ['jobs:read'] },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.payload.record.live_enabled, false);
  assert.equal(created.payload.record.server_name, 'Claude Tools');

  const rows = await q('SELECT * FROM va_mcp_external_servers WHERE workspace_id = ?', [WS.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].live_enabled), 0);

  const listed = await router.invoke('GET', '/api/launch/mcp/servers', { scope: WS });
  assert.equal(listed.payload.servers.length, 1);
  const cross = await router.invoke('GET', '/api/launch/mcp/servers', { scope: OTHER_WS });
  assert.equal(cross.payload.servers.length, 0);

  const bad = await router.invoke('POST', '/api/launch/mcp/servers', {
    scope: WS,
    body: { server_name: 'Broken', endpoint_url: 'not a url' },
  });
  assert.equal(bad.statusCode, 400);

  const log = await router.invoke('GET', '/api/launch/work-log', { scope: WS });
  assert.ok(log.payload.entries.map((e) => e.category).includes('mcp_server_registered'));
});

test('#23 /trust reports the real latest migration from schema_migrations', { skip: !ok }, async () => {
  const migDir = path.join(process.cwd(), 'migrations');
  const expected = Math.max(
    ...fs.readdirSync(migDir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => Number(/^(\d+)/.exec(f)?.[1] || 0))
  );
  const router = mount();
  const trust = await router.invoke('GET', '/trust', { scope: null });
  assert.equal(trust.statusCode, 200);
  assert.equal(trust.payload.status_page.latest_migration, expected);
});
