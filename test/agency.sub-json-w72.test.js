// GHL parity W7.2 (D-A5-069, JSON half): the sub-account list as JSON, same rows and filter as the CSV. Route only with
// CRM_AGENCY_SUB_JSON on (read when the app is built). Owner or admin of the agency only; agency B never sees agency A's
// accounts. Fixture data is fake. The MCP read tool is not built yet (row stays partial).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub } from './agency.helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.agencySubJson = true;
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const core = await import('../src/agency/core.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.agencySubJson = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); core.clearBrandCache(); });

test('the owner gets its client accounts as JSON, with the same columns as the CSV and the name filter', async () => {
  const a = await tenant(app, 'json-owner@example.com', { agencyOn: true });
  await newSub(a, 'Acme Roofing');
  await newSub(a, 'Beta Gutters');
  const res = await a.b.get('/agency/sub-accounts.json');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  const body = res.json();
  assert.deepEqual(body.columns, ['id', 'name', 'plan', 'subscription', 'users', 'created']);
  assert.equal(body.rows.length, 2);
  assert.deepEqual(body.rows.map((r) => r.name).sort(), ['Acme Roofing', 'Beta Gutters']);
  const filtered = (await a.b.get('/agency/sub-accounts.json?name=acme')).json();
  assert.deepEqual(filtered.rows.map((r) => r.name), ['Acme Roofing']);
});

test('agency B never sees agency A\'s client accounts in JSON', async () => {
  const a = await tenant(app, 'json-a@example.com', { agencyOn: true });
  await newSub(a, 'Secret Client Co');
  const other = await tenant(app, 'json-b@example.com', { agencyOn: true });
  const res = await other.b.get('/agency/sub-accounts.json?name=secret');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().rows, []);
  assert.ok(!res.body.includes('Secret Client Co'));
});

test('a staff member who is not an owner or admin, and a signed-out browser, are refused', async () => {
  const a = await tenant(app, 'json-staff@example.com', { agencyOn: true });
  await newSub(a, 'Gamma Plumbing');
  const member = await addUser(app, a.workspaceId, 'json-member@example.com', 'member');
  const res = await member.b.get('/agency/sub-accounts.json');
  assert.equal(res.statusCode, 403);
  assert.ok(!res.body.includes('Gamma Plumbing'));
  const anon = await app.inject({ method: 'GET', url: '/agency/sub-accounts.json' });
  assert.ok(anon.statusCode >= 300 && anon.statusCode < 500);
  assert.ok(!anon.body.includes('Gamma Plumbing'));
});

test('an API key with every scope cannot read the sub-account JSON', async () => {
  const a = await tenant(app, 'json-key@example.com', { agencyOn: true });
  await newSub(a, 'Delta Roofing');
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, scopes: ['read', 'run', 'write', 'publish'] });
  for (const url of ['/agency/sub-accounts.json', '/agency/sub-accounts.json?name=Delta']) {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key.raw}` } });
    assert.ok(res.statusCode === 401 || res.statusCode === 403, `${url} with an API key -> ${res.statusCode}`);
    assert.ok(!res.body.includes('Delta Roofing'));
  }
});
