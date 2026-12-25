// test/agency.ops-w10-1.review.test.js - the W10.1 review fixes: an offer cannot move an account marked agency-owned (either order),
// accept is two steps (the first press moves nothing), the churn report leaves out agency-owned accounts, the flag-off JSON and
// query are the main ones, unmark works with the flag off, and the audit log never shows member or security detail text.
// Fixture data is made up (example.com).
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

let app;
const FLAG = config.crm;
const flagAtStart = FLAG.agencyOps;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { FLAG.agencyOps = flagAtStart; await app?.close(); await closePool(); });
beforeEach(async () => { FLAG.agencyOps = true; await resetTables(); core.clearBrandCache(); });

const parentOf = async (id) => Number((await one('SELECT parent_workspace_id FROM workspaces WHERE id = ?', [id])).parent_workspace_id);
const ownedOf = async (id) => Number((await one('SELECT agency_owned FROM workspaces WHERE id = ?', [id])).agency_owned);

// ------------------------------------------------------------------------------------------------ agency-owned vs open offers

test('review 1, order A: an offer made first, then the account is marked owned: the offer is cancelled and cannot move it', async () => {
  const a = await tenant(app, 'ordA-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'ordA-b@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const offer = (await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' })).statusCode, 200);
  assert.equal(await one("SELECT 1 AS x FROM agency_transfers WHERE sub_workspace_id = ? AND status = 'offered'", [sub.id]), null, 'the open offer was cancelled');
  const pv = await b.post('/agency/transfers/accept', { token: offer.token });
  assert.equal(pv.statusCode, 404, 'the preview finds nothing to move');
  const acc = await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' });
  assert.equal(acc.statusCode, 404, acc.body);
  assert.equal(await parentOf(sub.id), a.workspaceId, 'the account did not move');
  assert.equal(await ownedOf(sub.id), 1);
});

test('review 1, order B: the account is owned at accept time (no cancel happened): accept skips it with the reason and moves nothing', async () => {
  const a = await tenant(app, 'ordB-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'ordB-b@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Bolt Gutters');
  const other = await newSub(a, 'Cove Siding');
  const batch = (await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [sub.id, other.id], to_agency_id: b.workspaceId })).json();
  // The mark happened without the cancel (for example a direct write): the accept-time check must still refuse it.
  await q('UPDATE workspaces SET agency_owned = 1 WHERE id = ?', [sub.id]);
  const acc = await b.post('/agency/transfers/accept', { token: batch.token, confirm: '1' });
  assert.equal(acc.statusCode, 200, acc.body);
  const body = acc.json();
  assert.deepEqual(body.moved_names, ['Cove Siding'], 'only the normal account moved');
  assert.deepEqual(body.skipped.map((s) => [s.name, s.reason]), [['Bolt Gutters', 'agency_owned']]);
  assert.match(body.message, /Not moved, kept by the sending agency after the offer: Bolt Gutters/, 'the receiver sees the name and the reason');
  assert.equal(await parentOf(sub.id), a.workspaceId, 'the owned account stayed');
  assert.equal(await parentOf(other.id), b.workspaceId);
});

test('review 1: when the only account in a code is owned at accept time, accept refuses with the name and the reason and moves nothing', async () => {
  const a = await tenant(app, 'only-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'only-b@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Solo Account');
  const offer = (await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  await q('UPDATE workspaces SET agency_owned = 1 WHERE id = ?', [sub.id]);
  const r = await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().error, 'agency_owned');
  assert.match(r.json().message, /Solo Account was kept by the sending agency/);
  assert.equal(await parentOf(sub.id), a.workspaceId);
});

// ------------------------------------------------------------------------------------------------ two-step accept

test('review 2: the first press moves nothing and shows the names and what accept does; the second press moves', async () => {
  const a = await tenant(app, 'two-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'two-b@example.com', { agencyOn: true });
  const x = await newSub(a, 'Acme Roofing');
  const y = await newSub(a, 'Bolt Gutters');
  const offer = (await a.post('/agency/sub-accounts/transfer-bulk', { sub_ids: [x.id, y.id], to_agency_id: b.workspaceId })).json();
  const first = await b.post('/agency/transfers/accept', { token: offer.token });
  assert.equal(first.statusCode, 200, first.body);
  const pv = first.json();
  assert.equal(pv.confirm_required, true);
  assert.deepEqual(pv.names.sort(), ['Acme Roofing', 'Bolt Gutters']);
  assert.ok(pv.effects.some((e) => /staff lose access/.test(e)));
  assert.ok(pv.effects.some((e) => /plan records are cancelled/.test(e)));
  assert.ok(pv.effects.some((e) => /admin/.test(e)));
  assert.equal(await parentOf(x.id), a.workspaceId, 'nothing moved on the first press');
  assert.equal(await parentOf(y.id), a.workspaceId);
  assert.equal((await one('SELECT COUNT(*) AS n FROM agency_transfers WHERE status = ?', ['offered'])).n, 2, 'both offers still open');
  const second = await b.post('/agency/transfers/accept', { token: offer.token, confirm: '1' });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal(await parentOf(x.id), b.workspaceId);
  assert.equal(await parentOf(y.id), b.workspaceId);
});

test('review 2: the browser form shows the preview page on the first press and nothing moves', async () => {
  const a = await tenant(app, 'page-a@example.com', { agencyOn: true });
  const b = await tenant(app, 'page-b@example.com', { agencyOn: true });
  const sub = await newSub(a, 'Acme Roofing');
  const offer = (await a.post(`/agency/sub-accounts/${sub.id}/transfer`, { to_agency_id: b.workspaceId })).json();
  const res = await b.b.post('/agency/transfers/accept', { token: offer.token }, { accept: 'text/html' });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /Accept these accounts\?/);
  assert.match(res.body, /Acme Roofing/);
  assert.match(res.body, /name="confirm" value="1"/, 'the second step is a separate form');
  assert.equal(await parentOf(sub.id), a.workspaceId, 'nothing moved');
});

// ------------------------------------------------------------------------------------------------ churn

test('review 3: the churn figure leaves out an agency-owned account, both its cancel and its base', async () => {
  const a = await tenant(app, 'churn-a@example.com', { agencyOn: true });
  const plan = await a.post('/agency/plans', { name: 'Starter', price: '49', apps: ['seo', 'crm'], max_users: 3 });
  assert.equal(plan.statusCode, 200, plan.body);
  const planId = (await one('SELECT id FROM saas_plans WHERE workspace_id = ? AND name = ?', [a.workspaceId, 'Starter'])).id;
  const owned = await newSub(a, 'House Account');
  const normalB = await newSub(a, 'Client Bravo');
  const normalC = await newSub(a, 'Client Charlie');
  const normalD = await newSub(a, 'Client Delta');
  for (const s of [owned, normalB, normalC, normalD]) await a.post(`/agency/sub-accounts/${s.id}/plan`, { plan_id: planId });
  // Starts 40 days ago, so none of them is a start inside the window.
  await q("UPDATE saas_events SET created_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE workspace_id = ? AND kind = 'start'", [a.workspaceId]);
  // Owned and Bravo cancel now.
  for (const s of [owned, normalB]) {
    await q("UPDATE saas_subscriptions SET status = 'canceled', canceled_at = NOW() WHERE sub_workspace_id = ? AND workspace_id = ?", [s.id, a.workspaceId]);
    await q("INSERT INTO saas_events (workspace_id, sub_workspace_id, kind, plan_id, monthly_cents, created_by) VALUES (?,?,'cancel',?,0,?)", [a.workspaceId, s.id, planId, a.userId]);
  }
  assert.equal((await a.post(`/agency/sub-accounts/${owned.id}/agency-owned`, { on: '1' })).statusCode, 200);
  const an = await saas.saasAnalytics(a.workspaceId);
  assert.equal(an.active_accounts, 2, 'Charlie and Delta are active');
  assert.equal(an.canceled_30d, 1, 'only Bravo cancelled in the report: the owned account is out');
  assert.equal(an.started_30d, 0);
  assert.equal(an.churn_pct_30d, 33.3, 'one cancel over three accounts at the start of the window');
  assert.equal(an.mrr_cents, 9800);
  // Flag off: the same data reports the old way (the owned cancel is counted), so the report change is flag-gated.
  FLAG.agencyOps = false;
  const off = await saas.saasAnalytics(a.workspaceId);
  assert.equal(off.canceled_30d, 2);
  FLAG.agencyOps = true;
});

// ------------------------------------------------------------------------------------------------ flag-off JSON and query

test('review 4: flag off, the sub-account JSON has exactly main\'s keys and no last_activity or agency_owned', async () => {
  FLAG.agencyOps = false;
  const a = await tenant(app, 'json-off@example.com', { agencyOn: true });
  await newSub(a, 'Acme Roofing');
  const res = (await a.get('/agency?tab=sub-accounts&sort=activity&status=active&active_days=7')).json();
  assert.equal(res.subs.length, 1);
  assert.deepEqual(Object.keys(res.subs[0]).sort(), ['id', 'name', 'plan_name', 'saas_plan_id', 'saas_status', 'slug', 'created_at', 'plan', 'special_price_cents', 'users'].sort());
  for (const k of ['opsOn', 'checklist', 'filters', 'audit', 'auditTypes', 'auditType']) assert.equal(k in res, false, `page JSON has no ${k} with the flag off`);
  // The filters are ignored: the list is the main list, not a filtered one.
  await newSub(a, 'Bolt Gutters');
  const all = (await a.get('/agency?tab=sub-accounts&status=canceled')).json();
  assert.deepEqual(all.subs.map((s) => s.name), ['Acme Roofing', 'Bolt Gutters'], 'no status filter with the flag off');
  FLAG.agencyOps = true;
});

test('review 4: flag on, last_activity is selected only when the request sorts or filters by activity', async () => {
  const a = await tenant(app, 'json-on@example.com', { agencyOn: true });
  await newSub(a, 'Acme Roofing');
  const plain = (await a.get('/agency?tab=sub-accounts')).json();
  assert.equal('last_activity' in plain.subs[0], false, 'no activity column for a plain list');
  assert.equal('agency_owned' in plain.subs[0], true, 'agency_owned is part of the flag-on list');
  const sorted = (await a.get('/agency?tab=sub-accounts&sort=activity')).json();
  assert.equal('last_activity' in sorted.subs[0], true);
  const subId = plain.subs[0].id;
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,?,NULL,?)', [subId, 0, 'record.update', 'made up']);
  const byDays = (await a.get('/agency?tab=sub-accounts&active_days=7')).json();
  assert.equal('last_activity' in byDays.subs[0], true);
});

// ------------------------------------------------------------------------------------------------ unmark with the flag off

test('review 5: marked with the flag on, unmark works with the flag off; marking with the flag off is refused', async () => {
  const a = await tenant(app, 'unmark-a@example.com', { agencyOn: true });
  const sub = await newSub(a, 'House Account');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' })).statusCode, 200);
  FLAG.agencyOps = false;
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '1' })).statusCode, 404, 'marking needs the flag');
  assert.equal(await ownedOf(sub.id), 1);
  const un = await a.post(`/agency/sub-accounts/${sub.id}/agency-owned`, { on: '0' });
  assert.equal(un.statusCode, 200, un.body);
  assert.equal(await ownedOf(sub.id), 0, 'the account is free to move again');
  FLAG.agencyOps = true;
});

// ------------------------------------------------------------------------------------------------ audit detail

test('review 6: member and security rows show the action, the actor role and the time only; no detail text, no email', async () => {
  const a = await tenant(app, 'audit-a@example.com', { agencyOn: true });
  const admin = await addUser(app, a.workspaceId, 'audit-admin@example.com', 'admin');
  const sub = await newSub(a, 'Acme Roofing');
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
    [sub.id, sub.project_id, admin.userId, 'field.member.add', null, 'Secret detail: jane.customer@example.com role owner']);
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
    [sub.id, sub.project_id, a.userId, 'security.login_as.end', null, 'Acting as user 9 ended: expired']);
  const rows = await ops.agencyAuditLog(a.workspaceId, { type: 'security' });
  assert.ok(rows.length >= 2, JSON.stringify(rows));
  const dump = JSON.stringify(rows);
  assert.ok(!/Secret detail|jane\.customer|Acting as user 9|expired/.test(dump), `detail leaked: ${dump}`);
  assert.ok(!/audit-admin@example\.com|audit-a@example\.com/.test(dump), 'no email on a member or security row');
  for (const r of rows) {
    assert.equal(r.account, '', 'no client account name on a security row');
    assert.match(r.by, /^role: (owner|admin|member|viewer|unknown)$/);
    assert.ok(r.at);
  }
  assert.ok(rows.some((r) => r.text === 'field.member.add' && r.by === 'role: admin'));
});
