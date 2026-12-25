// GHL parity W7.2 (D-A5-069): the agency sub-account CSV, through the route. Owner or admin of an agency only; agency B never
// sees agency A's accounts; a member, a free workspace and a signed-out browser are refused. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const core = await import('../src/agency/core.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); core.clearBrandCache(); });

test('the owner downloads a CSV of its own client accounts, with an optional name filter', async () => {
  const a = await tenant(app, 'csv-owner@example.com', { agencyOn: true });
  await newSub(a, 'Acme Roofing');
  await newSub(a, 'Beta Gutters');
  const res = await a.b.get('/agency/sub-accounts.csv');
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.headers['content-type'], /^text\/csv/);
  assert.match(res.headers['content-disposition'], /attachment; filename="sub-accounts\.csv"/);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  const lines = res.body.trim().split('\r\n');
  assert.equal(lines[0], 'ID,Account,Plan,Subscription status,Users,Created');
  assert.equal(lines.length, 3, 'header plus two accounts');
  assert.ok(res.body.includes('Acme Roofing') && res.body.includes('Beta Gutters'));
  const filtered = await a.b.get('/agency/sub-accounts.csv?name=acme');
  assert.ok(filtered.body.includes('Acme Roofing') && !filtered.body.includes('Beta Gutters'));
});

test('agency B never sees agency A\'s client accounts, and gets an empty list of its own', async () => {
  const a = await tenant(app, 'csv-a@example.com', { agencyOn: true });
  await newSub(a, 'Secret Client Co');
  const other = await tenant(app, 'csv-b@example.com', { agencyOn: true });
  const res = await other.b.get('/agency/sub-accounts.csv?name=secret');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.trim().split('\r\n').length, 1, 'only the header row');
  assert.ok(!res.body.includes('Secret Client Co'));
});

test('a staff member who is not an owner or admin, a free workspace and a signed-out browser are refused', async () => {
  const a = await tenant(app, 'csv-staff@example.com', { agencyOn: true });
  await newSub(a, 'Gamma Plumbing');
  const member = await addUser(app, a.workspaceId, 'csv-member@example.com', 'member');
  assert.equal((await member.b.get('/agency/sub-accounts.csv')).statusCode, 403);
  const free = await tenant(app, 'csv-free@example.com', { plan: 'free' });
  const freeRes = await free.b.get('/agency/sub-accounts.csv');
  assert.equal(freeRes.statusCode, 403);
  assert.ok(!freeRes.body.includes('Gamma Plumbing'));
  const anon = await app.inject({ method: 'GET', url: '/agency/sub-accounts.csv' });
  assert.ok(anon.statusCode >= 300 && anon.statusCode < 500, 'a signed-out request gets no list');
  assert.ok(!anon.body.includes('Gamma Plumbing'));
});
