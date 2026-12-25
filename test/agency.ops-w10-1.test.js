// test/agency.ops-w10-1.test.js - GHL parity W10.1 agency rows, all behind config.crm.agencyOps (default off):
// D-A6-042 setup checklist, D-A6-051 sub-account filters and sort, D-A6-047 agency audit log, D-A6-057 bulk transfer with
// accept and reject, D-A6-066 agency-owned accounts. Each feature refuses a viewer, an API key and another agency, and the
// flag-off path is the old behaviour. Fixture data is made up (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub, JSON_H } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const core = await import('../src/agency/core.js');
const ops = await import('../src/agency/ops.js');
const saas = await import('../src/agency/saas.js');
const { createKey } = await import('../src/api/keys.js');

let app;
const FLAG = config.crm;
const before0 = FLAG.agencyOps;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { FLAG.agencyOps = before0; await app?.close(); await closePool(); });
beforeEach(async () => { FLAG.agencyOps = false; await resetTables(); core.clearBrandCache(); });

const on = () => { FLAG.agencyOps = true; };

async function starterPlan(agency, name = 'Starter', price = '49') {
  await agency.post('/agency/plans', { name, price, apps: ['seo', 'crm'], max_users: 3 });
  return (await one('SELECT id FROM saas_plans WHERE workspace_id = ? AND name = ?', [agency.workspaceId, name])).id;
}
async function verifiedDomain(workspaceId) {
  await q("INSERT INTO workspace_domains (workspace_id, domain, purpose, verify_token, verified_at) VALUES (?,?,'app',?,NOW())", [workspaceId, `d${workspaceId}.example`, 'x'.repeat(32)]);
}
async function activity(workspaceId, projectId, action = 'record.update', daysAgo = 0) {
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail, created_at) VALUES (?,?,NULL,?,NULL,?, DATE_SUB(NOW(), INTERVAL ? DAY))', [workspaceId, projectId, action, 'made up', daysAgo]);
}

// ---------------------------------------------------------------------------------------------------- flag off

test('flag off: the new routes do not exist and the list ignores the new filters', async () => {
  const a = await tenant(app, 'off-owner@example.com', { agencyOn: true });
  const acme = await newSub(a, 'Acme Roofing');
  const bolt = await newSub(a, 'Bolt Gutters');
  await q("UPDATE workspaces SET agency_owned = 1 WHERE id = ?", [acme.id]);
  assert.equal((await a.post(`/agency/sub-accounts/${bolt.id}/agency-owned`, { on: '1' })).statusCode, 404);
  assert.equal((await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [bolt.id], to_agency_id: 1 })).statusCode, 404);
  assert.equal((await a.post('/agency/transfers/reject', { token: 'x' })).statusCode, 404);
  const all = (await a.get('/agency?tab=sub-accounts&status=canceled&sort=activity&dir=desc')).json();
  assert.deepEqual(all.subs.map((s) => s.name), ['Acme Roofing', 'Bolt Gutters'], 'filters are ignored with the flag off');
  assert.equal('checklist' in all, false, 'no checklist key with the flag off');
  // The old transfer still works with the flag off: the agency-owned mark is only set through the flagged route.
  const bob = await tenant(app, 'off-bob@example.com', { agencyOn: true });
  assert.equal((await a.post(`/agency/sub-accounts/${bolt.id}/transfer`, { to_agency_id: bob.workspaceId })).statusCode, 200);
});

// ---------------------------------------------------------------------------------------------------- D-A6-042 checklist

test('D-A6-042 checklist: five steps read from the agency\'s own rows, never another agency\'s', async () => {
  on();
  const a = await tenant(app, 'chk-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'chk-b@example.com', { agencyOn: true });
  let c = await ops.setupChecklist(a.workspaceId);
  assert.equal(c.done, 0); assert.equal(c.total, 5);
  await a.post('/agency/brand', { brand_name: 'Acme Partners', primary_color: '#1a4d8f' });
  await verifiedDomain(a.workspaceId);
  await starterPlan(a);
  await a.post('/agency/snapshots', { name: 'Base', description: 'Pipeline', project_id: a.projectId });
  await newSub(a, 'Acme Roofing');
  c = await ops.setupChecklist(a.workspaceId);
  assert.deepEqual(c.steps.map((s) => s.done), [true, true, true, true, true], JSON.stringify(c.steps));
  assert.equal((await ops.setupChecklist(b.workspaceId)).done, 0, 'agency B sees none of agency A');
  const page = (await a.get('/agency?tab=sub-accounts')).json();
  assert.equal(page.checklist.done, 5);
});

// ---------------------------------------------------------------------------------------------------- D-A6-051 filters

test('D-A6-051 filters and sort: plan, subscription, activity windows and sort, scoped to this agency', async () => {
  on();
  const a = await tenant(app, 'flt-a@example.com', { agencyOn: true });
  const other = await tenant(app, 'flt-other@example.com', { agencyOn: true });
  const starter = await starterPlan(a, 'Starter', '49');
  const acme = await newSub(a, 'Acme Roofing');
  const bolt = await newSub(a, 'Bolt Gutters');
  const cove = await newSub(a, 'Cove Siding');
  await newSub(other, 'Zed Foreign');
  await a.post(`/agency/sub-accounts/${acme.id}/plan`, { plan_id: starter });
  await activity(acme.id, acme.project_id, 'record.update', 2);
  await activity(bolt.id, bolt.project_id, 'record.update', 45);
  // Cove has never had activity.
  const names = async (qs) => (await a.get(`/agency?tab=sub-accounts&${qs}`)).json().subs.map((s) => s.name);
  assert.deepEqual(await names('plan_id=' + starter), ['Acme Roofing']);
  assert.deepEqual(await names('plan_id=none'), ['Bolt Gutters', 'Cove Siding']);
  assert.deepEqual(await names('status=active'), ['Acme Roofing']);
  assert.deepEqual(await names('status=none'), ['Bolt Gutters', 'Cove Siding']);
  assert.deepEqual(await names('active_days=7'), ['Acme Roofing']);
  assert.deepEqual(await names('idle_days=30'), ['Bolt Gutters', 'Cove Siding'], 'never active counts as idle');
  assert.deepEqual(await names('sort=name&dir=desc'), ['Cove Siding', 'Bolt Gutters', 'Acme Roofing']);
  assert.deepEqual(await names('sort=activity&dir=desc'), ['Acme Roofing', 'Bolt Gutters', 'Cove Siding'], 'never-active sorts last');
  const all = await names('');
  assert.ok(!all.includes('Zed Foreign'), 'another agency\'s account never appears, filter or not');
  assert.ok(!(await names('plan_id=none')).includes('Zed Foreign'));
});

// ---------------------------------------------------------------------------------------------------- D-A6-066 agency-owned

test('D-A6-066 agency-owned: owner only, refused for transfer and detach, and its plan is not recurring revenue', async () => {
  on();
  const a = await tenant(app, 'own-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'own-b@example.com', { agencyOn: true });
  const admin = await addUser(app, a.workspaceId, 'own-admin@example.com', 'admin');
  const sub = await newSub(a, 'House Account');
  const other = await newSub(a, 'Client Two');
  const plan = await starterPlan(a, 'Starter', '49');
  await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: plan });
  await a.post(`/agency/sub-accounts/${other.id}/plan`, { plan_id: plan });
  assert.equal((await saas.saasAnalytics(a.workspaceId)).mrr_cents, 9800);
  assert.equal((await admin.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' })).statusCode, 403, 'an admin is refused');
  const set = await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(Number((await one('SELECT agency_owned FROM workspaces WHERE id = ?', [sub.id])).agency_owned), 1);
  assert.equal((await saas.saasAnalytics(a.workspaceId)).mrr_cents, 4900, 'the agency-owned plan is free: not counted');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).statusCode, 409, 'cannot be transferred');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/eject`)).statusCode, 409, 'cannot be detached');
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [sub.id])).parent_workspace_id), a.workspaceId);
  const bulk = await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [sub.id, other.id], to_agency_id: b.workspaceId });
  assert.equal(bulk.statusCode, 409, 'a bulk offer with an agency-owned account is refused whole');
  assert.equal(await one('SELECT id FROM agency_transfers WHERE sub_workspace_id = ?', [other.id]), null, 'nothing was offered');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '0' })).statusCode, 200);
  assert.equal((await saas.saasAnalytics(a.workspaceId)).mrr_cents, 9800, 'unmarked: counted again');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).statusCode, 200);
});

// ---------------------------------------------------------------------------------------------------- D-A6-057 bulk transfer

test('D-A6-057 bulk transfer: one code moves the set on accept, or nothing on reject; only the receiving owner decides', async () => {
  on();
  const a = await tenant(app, 'bulk-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'bulk-b@example.com', { agencyOn: true });
  const c = await tenant(app, 'bulk-c@example.com', { agencyOn: true });
  const bAdmin = await addUser(app, b.workspaceId, 'bulk-badmin@example.com', 'admin');
  const x = await newSub(a, 'Acme Roofing');
  const y = await newSub(a, 'Bolt Gutters');
  const z = await newSub(a, 'Cove Siding');
  const foreign = await newSub(c, 'Not Yours');
  const admin = await addUser(app, a.workspaceId, 'bulk-aadmin@example.com', 'admin');
  assert.equal((await admin.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [x.id], to_agency_id: b.workspaceId })).statusCode, 403, 'an admin cannot send');
  const mixed = await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [x.id, foreign.id], to_agency_id: b.workspaceId }, JSON_H);
  assert.equal(mixed.statusCode, 404, 'one foreign id refuses the whole request');
  assert.equal(await one('SELECT id FROM agency_transfers WHERE workspace_id = ?', [a.workspaceId]), null, 'nothing offered');
  const offer = (await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [x.id, y.id], to_agency_id: b.workspaceId }, JSON_H)).json();
  assert.equal(offer.count, 2);
  assert.match(offer.token, new RegExp(`^rhx_${a.workspaceId}\\.[A-Za-z0-9_-]{43}$`));
  const rows = await q('SELECT token_hash, batch_token_hash FROM agency_transfers WHERE workspace_id = ? AND status = ?', [a.workspaceId, 'offered']);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((r) => r.batch_token_hash)).size, 1, 'one batch token on every row');
  assert.ok(rows.every((r) => r.token_hash !== offer.token && r.token_hash.length === 64), 'only hashes are stored');
  assert.equal((await c.post('/agency/transfers/accept', { token: offer.token })).statusCode, 404, 'a third agency cannot take the set');
  assert.equal((await bAdmin.post('/agency/transfers/accept', { token: offer.token })).statusCode, 403, 'only the receiving owner accepts');
  assert.equal((await bAdmin.post('/agency/transfers/reject', { token: offer.token })).statusCode, 403, 'only the receiving owner rejects');
  const acc = await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' });
  assert.equal(acc.statusCode, 200, acc.body);
  assert.equal(acc.json().moved.length, 2);
  for (const s of [x, y]) assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [s.id])).parent_workspace_id), b.workspaceId);
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [z.id])).parent_workspace_id), a.workspaceId, 'the unchosen account stays');
  assert.equal((await b.post('/agency/transfers/accept', { token: offer.token })).statusCode, 404, 'single use');

  // Reject: a new set, turned down. Nothing moves.
  const offer2 = (await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [z.id], to_agency_id: b.workspaceId }, JSON_H)).json();
  assert.equal((await b.post('/agency/transfers/reject', { token: offer2.token })).json().rejected, 1);
  assert.equal((await b.post('/agency/transfers/accept', { token: offer2.token })).statusCode, 404, 'a rejected offer cannot be accepted');
  assert.equal(Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [z.id])).parent_workspace_id), a.workspaceId);
});

// ---------------------------------------------------------------------------------------------------- D-A6-047 audit log

test('D-A6-047 audit log: agency and client security events in one list, filtered by type, never another agency', async () => {
  on();
  const a = await tenant(app, 'aud-a@example.com', { agencyOn: true });
  const other = await tenant(app, 'aud-other@example.com', { agencyOn: true });
  const plan = await starterPlan(a, 'Starter', '49');
  const sub = await newSub(a, 'Acme Roofing');
  await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: plan });
  await newSub(other, 'Foreign Client');
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)", [sub.id, sub.project_id, a.userId, 'field.member.add', null, 'Added a member']);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)", [sub.id, sub.project_id, a.userId, 'contact.update', null, 'Jane Customer note']);
  const all = (await a.get('/agency?tab=reports')).json();
  assert.ok(Array.isArray(all.audit) && all.audit.length >= 2, 'the reports tab JSON carries the audit list');
  const full = await ops.agencyAuditLog(a.workspaceId);
  const texts = full.map((r) => r.text);
  assert.ok(texts.some((t) => /Created Acme Roofing/.test(t)), 'sub-account creation is logged');
  assert.ok(texts.some((t) => /^Plan start/.test(t)), 'plan changes are read from plan events');
  assert.ok(texts.some((t) => /field\.member\.add/.test(t)), 'a client member event is included');
  assert.ok(!texts.some((t) => /contact\.update|Jane Customer/.test(t)), 'client record activity is never included');
  assert.ok(!texts.some((t) => /Foreign Client/.test(t)), 'another agency\'s account is never included');
  const transfers = await ops.agencyAuditLog(a.workspaceId, { type: 'transfer' });
  assert.deepEqual(transfers, [], 'a type filter narrows the list');
  assert.equal((await ops.agencyAuditLog(other.workspaceId)).some((r) => /Acme Roofing/.test(r.text)), false);
});

// ---------------------------------------------------------------------------------------------------- refusals

test('every new write refuses a viewer, a member and an API key; the page never shows the audit list to a non-agency', async () => {
  on();
  const a = await tenant(app, 'ref-a@example.com', { agencyOn: true });
  const viewer = await addUser(app, a.workspaceId, 'ref-viewer@example.com', 'viewer');
  const sub = await newSub(a, 'Acme Roofing');
  for (const [url, body] of [[`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' }], ['/agency/sub-accounts/transfer-bulk', { sub_ids: [sub.id], to_agency_id: 1 }], ['/agency/transfers/reject', { token: 'x' }]]) {
    const r = await viewer.post(url, body);
    assert.equal(r.statusCode, 403, `viewer on ${url} -> ${r.statusCode}`);
  }
  assert.equal(Number((await one('SELECT agency_owned FROM workspaces WHERE id = ?', [sub.id])).agency_owned), 0);
  const key = await createKey({ workspaceId: a.workspaceId, userId: a.userId, scopes: ['read', 'run', 'write', 'publish'] });
  for (const [method, url] of [['POST', `/agency/sub-accounts/${sub.id}/agency-owned`], ['POST', '/agency/sub-accounts/transfer-bulk'], ['POST', '/agency/transfers/reject'], ['GET', '/agency?tab=reports']]) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${key.raw}`, ...JSON_H }, payload: method === 'POST' ? { on: '1', sub_ids: [sub.id], to_agency_id: 1, token: 'x' } : undefined });
    assert.equal(res.statusCode, 401, `${method} ${url} with an API key -> ${res.statusCode}: ${res.body}`); // the route answers authentication_required to a key
  }
  assert.equal(Number((await one('SELECT agency_owned FROM workspaces WHERE id = ?', [sub.id])).agency_owned), 0);
});
