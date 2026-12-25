// GHL parity W8.5 (migrations 394-395) against a real database: the affiliate rate per affiliate (D-A5-073), month limits and rate
// steps (D-A5-072), level-up after N customers (D-A5-074), a sale recorded by hand (D-A5-076), moving an affiliate between campaigns
// (D-A5-080, partial), moving a referred customer (GHL-315, partial), payout settings (D-A5-078, partial), the flag, roles and
// isolation. Every new write is behind CRM_AFFILIATE_W85_ENABLED (config.crm.affiliateW85), default off. Example data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const aff = await import('../src/crm/affiliates.js');
const store = await import('../src/crm/store.js');
const { createKey } = await import('../src/api/keys.js');

let app;
const flagWas = config.crm.affiliateW85;
const oneTimeWas = config.crm.affiliateOneTimePerCustomer;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.affiliateW85 = flagWas; config.crm.affiliateOneTimePerCustomer = oneTimeWas; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.affiliateW85 = true; config.crm.affiliateOneTimePerCustomer = true; await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { projects = 1 } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const ids = [];
  for (let i = 0; i < projects; i++) ids.push(Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, `Brand ${i}`, `${email.split('@')[0]}-${i}.example`])).insertId));
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (projectId) => `/crm/affiliates?format=json&project=${projectId}`;
  const t = { workspaceId, userId, projectId: ids[0], projects: ids, b };
  t.act = (payload, projectId = ids[0]) => b.post(url(projectId), payload);
  t.must = async (payload, projectId = ids[0]) => { const r = await t.act(payload, projectId); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  t.read = async (extra = '', projectId = ids[0]) => { const r = await b.get(`${url(projectId)}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  t.scope = (projectId = ids[0]) => ({ workspaceId, projectId, userId });
  return t;
}
async function viewer(t, email = 'viewer-w85@example.com') {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'viewer']);
  return createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` });
}
async function customer(t, name, email, projectId = t.projectId) {
  return tx(t.scope(projectId), (db, scope) => store.createContact(db, scope, { name, email }));
}
async function tx(scope, fn) { return store.tx(async (db) => fn(db, scope)); }
// A payment on an invoice of this customer: the same call the payments page makes, minus the invoice.
const pay = (t, contactId, paymentId, cents) => tx(t.scope(), (db, scope) => aff.creditSaleForPayment(db, scope, { contact_id: contactId }, { paymentId, amountCents: cents }));
const commissionsOf = (contactId, extra = '') => q(`SELECT * FROM crm_aff_commissions WHERE contact_id=? ${extra} ORDER BY id`, [contactId]);
const enrollment = (affiliateId, campaignId) => one('SELECT * FROM crm_aff_enrollments WHERE affiliate_id=? AND campaign_id=?', [affiliateId, campaignId]);
const saleKey = (t) => aff.issueSaleKey(t.scope());
const monthsAgo = (k) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - k, 1, 12)).toISOString().slice(0, 19).replace('T', ' '); };

async function setup(t) {
  const camp = await t.must({ action: 'save-aff-campaign', name: 'Referral 10', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0', landing_url: 'https://roof.example.com/quote' });
  const ann = await t.must({ action: 'add-affiliate', name: 'Ann Affiliate', email: 'ann-w85@example.com', campaign_id: camp.id });
  return { camp, ann };
}

test('flag off: the W8.5 writes are refused and the new campaign fields are ignored', async () => {
  config.crm.affiliateW85 = false;
  const t = await tenant('flagoff-w85@example.com');
  const c = await t.must({ action: 'save-aff-campaign', name: 'Plain', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', max_months: '3', step_after_months: '1', step_percent: '5' });
  assert.equal((await one('SELECT max_months, step_percent_bp FROM crm_aff_campaigns WHERE id=?', [c.id])).max_months, null, 'the field is not written while the flag is off');
  const { ann } = await setup(t);
  for (const payload of [
    { action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: c.id, rate_kind: 'percent', percent: '20' },
    { action: 'record-sale', affiliate_id: ann.id, contact_id: 1, campaign_id: c.id, amount: '10' },
    { action: 'move-referral', contact_id: 1, affiliate_id: ann.id },
    { action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: c.id, to_campaign_id: c.id },
    { action: 'save-aff-settings', payout_methods: 'check', require_payout_note: '1' },
  ]) assert.equal((await t.act(payload)).statusCode, 404, payload.action);
  assert.equal((await t.read('&tab=settings')).extra.w85, false);
});

test('validation with the flag on: limits, steps, level-up targets, rate kinds and payout methods are checked', async () => {
  const t = await tenant('valid-w85@example.com');
  const { camp, ann } = await setup(t);
  const lead = await t.must({ action: 'save-aff-campaign', name: 'Per lead', event: 'lead', commission_kind: 'flat', flat_amount: '20' });
  const bad = (payload, status = 400) => t.act(payload).then((r) => assert.equal(r.statusCode, status, `${JSON.stringify(payload)} -> ${r.body}`));
  await bad({ action: 'save-aff-campaign', name: 'Once', event: 'sale', commission_kind: 'percent', percent: '10', max_months: '3' });
  await bad({ action: 'save-aff-campaign', name: 'Step only', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', step_after_months: '2' });
  await bad({ action: 'save-aff-campaign', name: 'Step late', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', max_months: '3', step_after_months: '6', step_percent: '5' });
  await bad({ action: 'save-aff-campaign', name: 'Flat step', event: 'sale', commission_kind: 'flat', flat_amount: '5', recurring: '1', step_after_months: '2', step_percent: '5' });
  await bad({ action: 'save-aff-campaign', name: 'Move no count', event: 'sale', commission_kind: 'percent', percent: '10', level_up_campaign_id: String(lead.id) });
  await bad({ action: 'save-aff-campaign', name: 'Move to self', campaign_id: camp.id, event: 'sale', commission_kind: 'percent', percent: '10', level_up_campaign_id: String(camp.id), level_up_after_sales: '2' });
  await t.must({ action: 'set-aff-campaign-status', campaign_id: camp.id, status: 'archived' });
  await bad({ action: 'save-aff-campaign', name: 'Move to archived', event: 'sale', commission_kind: 'percent', percent: '10', level_up_campaign_id: String(camp.id), level_up_after_sales: '2' });
  await t.must({ action: 'set-aff-campaign-status', campaign_id: camp.id, status: 'active' });
  await bad({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: lead.id, rate_kind: 'percent', percent: '5' }, 400);
  await bad({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'bogus' }, 400);
  await bad({ action: 'save-aff-settings', payout_methods: 'bitcoin' }, 400);
  await bad({ action: 'record-sale', affiliate_id: ann.id, contact_id: 1, campaign_id: lead.id, amount: '10' }, 400);
  // a valid recurring campaign with a limit and a step, and a move
  const ok = await t.must({ action: 'save-aff-campaign', name: 'Long term', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', max_months: '12', step_after_months: '6', step_percent: '5', level_up_campaign_id: String(camp.id), level_up_after_sales: '3' });
  const row = await one('SELECT max_months, step_after_months, step_percent_bp, level_up_campaign_id, level_up_after_sales FROM crm_aff_campaigns WHERE id=?', [ok.id]);
  assert.deepEqual([row.max_months, row.step_after_months, row.step_percent_bp, Number(row.level_up_campaign_id), row.level_up_after_sales], [12, 6, 500, camp.id, 3]);
});

test('a per-affiliate rate replaces the campaign rate; clearing it restores the campaign rate; a flat rate is exact', async () => {
  const t = await tenant('rate-w85@example.com');
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Xan Customer', 'xan-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await t.must({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '20' });
  assert.equal((await enrollment(ann.id, camp.id)).rate_percent_bp, 2000);
  await pay(t, x.id, 9001, 10000);
  assert.equal(Number((await commissionsOf(x.id))[0].amount_cents), 2000, 'the affiliate rate (20%) applies');
  await t.must({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: '' });
  assert.equal((await enrollment(ann.id, camp.id)).rate_kind, null, 'blank clears the rate');
  const y = await customer(t, 'Yara Customer', 'yara-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: y.id });
  await pay(t, y.id, 9002, 10000);
  assert.equal(Number((await commissionsOf(y.id))[0].amount_cents), 1000, 'back to the campaign rate (10%)');
  await t.must({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'flat', flat_amount: '7.50' });
  const z = await customer(t, 'Zed Customer', 'zed-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: z.id });
  await pay(t, z.id, 9003, 99999);
  assert.equal(Number((await commissionsOf(z.id))[0].amount_cents), 750, 'a flat rate is the same on any amount');
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: camp.id, mode: 'remove' });
  assert.equal((await t.act({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '15' })).statusCode, 409, 'an affiliate who is not in the campaign has no rate to set');
  const shown = (await t.read('&tab=affiliates&affiliate=' + ann.id)).extra.detail.enrollments[0];
  assert.equal(shown.status, 'removed');
  assert.equal(shown.rate_kind, null, 'a removed enrollment keeps no per-affiliate rate (item 6)');
});

test("month limit and rate step count from the customer's first commission; a limit stops recurring commissions", async () => {
  const t = await tenant('limit-w85@example.com');
  const { ann } = await setup(t); // Ann is also in the one-time "Referral 10" campaign, which this test does not look at
  const rec = await t.must({ action: 'save-aff-campaign', name: 'Monthly', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', net_days: '0', max_months: '3', step_after_months: '1', step_percent: '5' });
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: rec.id, mode: 'add' });
  const x = await customer(t, 'Monthly Customer', 'monthly-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  const recRows = (extra = '') => commissionsOf(x.id, `AND campaign_id=${Number(rec.id)} ${extra}`);
  await pay(t, x.id, 7001, 10000); // month 0: 10%
  const first = (await recRows())[0];
  assert.equal(Number(first.amount_cents), 1000);
  await q('UPDATE crm_aff_month_anchors SET started_at=? WHERE campaign_id=? AND contact_id=?', [monthsAgo(1), rec.id, x.id]);
  await pay(t, x.id, 7002, 10000); // month 1: stepped to 5%
  assert.equal(Number((await recRows("AND ref_key='pay:7002'"))[0].amount_cents), 500);
  await q('UPDATE crm_aff_month_anchors SET started_at=? WHERE campaign_id=? AND contact_id=?', [monthsAgo(2), rec.id, x.id]);
  await pay(t, x.id, 7003, 10000); // month 2: still stepped, still inside the 3 months
  assert.equal(Number((await recRows("AND ref_key='pay:7003'"))[0].amount_cents), 500);
  await q('UPDATE crm_aff_month_anchors SET started_at=? WHERE campaign_id=? AND contact_id=?', [monthsAgo(3), rec.id, x.id]);
  await pay(t, x.id, 7004, 10000); // month 3: past the limit, nothing is earned
  assert.equal((await recRows("AND ref_key='pay:7004'")).length, 0, 'the limit stops the commission');
  assert.equal((await recRows()).length, 3);
});

test('level-up: after the set number of distinct customers the affiliate moves to the campaign named', async () => {
  const t = await tenant('levelup-w85@example.com');
  const { camp, ann } = await setup(t);
  const top = await t.must({ action: 'save-aff-campaign', name: 'Partner', event: 'sale', commission_kind: 'percent', percent: '15', net_days: '0' });
  await t.must({ action: 'save-aff-campaign', name: 'Start', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0', level_up_campaign_id: String(top.id), level_up_after_sales: '2' });
  const start = (await q("SELECT id FROM crm_aff_campaigns WHERE name='Start' AND project_id=?", [t.projectId]))[0];
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: start.id, mode: 'add' });
  const c1 = await customer(t, 'Level One', 'l1-w85@example.com');
  const c2 = await customer(t, 'Level Two', 'l2-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: c1.id });
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: c2.id });
  await pay(t, c1.id, 8001, 10000);
  assert.equal((await enrollment(ann.id, start.id)).status, 'active', 'one customer is not enough');
  await pay(t, c2.id, 8002, 10000);
  assert.equal((await enrollment(ann.id, start.id)).status, 'removed', 'the second customer moves them');
  assert.equal((await enrollment(ann.id, top.id)).status, 'active');
  assert.equal(Number((await commissionsOf(c2.id))[0].amount_cents), 1000, 'the sale that triggered the move was paid at the old rate');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='affiliate.level_up' AND workspace_id=?", [t.workspaceId]));
  void camp;
});

test('a referred customer moves to another affiliate; commissions already earned stay with the affiliate who earned them', async () => {
  const t = await tenant('move-w85@example.com');
  const { camp, ann } = await setup(t);
  const bo = await t.must({ action: 'add-affiliate', name: 'Bo Affiliate', email: 'bo-w85@example.com', campaign_id: camp.id });
  const x = await customer(t, 'Moved Customer', 'moved-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await pay(t, x.id, 6001, 10000);
  const refused = await t.act({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id });
  assert.equal(refused.statusCode, 409, 'a customer with a one-time sale cannot move: it would pay that campaign twice');
  assert.equal(Number((await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [x.id])).affiliate_id), ann.id, 'the referral stays with Ann');
  assert.equal(Number((await commissionsOf(x.id))[0].affiliate_id), ann.id, 'the earned commission stays with Ann');
  const w = await customer(t, 'Not Yet Paid', 'notyet-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: w.id });
  const r = await t.must({ action: 'move-referral', contact_id: w.id, affiliate_id: bo.id });
  assert.deepEqual([r.from, r.to], [ann.id, bo.id]);
  await pay(t, x.id, 6002, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1, 'a one-time campaign pays a customer once, even after a move');
  assert.equal((await t.act({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id })).statusCode, 409);
  const nobody = await customer(t, 'No Referrer', 'noref-w85@example.com');
  assert.equal((await t.act({ action: 'move-referral', contact_id: nobody.id, affiliate_id: bo.id })).statusCode, 404);
  const boContact = Number((await one('SELECT contact_id FROM crm_affiliates WHERE id=?', [bo.id])).contact_id);
  assert.equal((await t.act({ action: 'move-referral', contact_id: boContact, affiliate_id: bo.id })).statusCode, 400, 'an affiliate cannot refer themselves');
});

test('an affiliate moves from one campaign to another; a campaign they are not in cannot be the source', async () => {
  const t = await tenant('movecamp-w85@example.com');
  const { camp, ann } = await setup(t);
  const other = await t.must({ action: 'save-aff-campaign', name: 'Second', event: 'sale', commission_kind: 'percent', percent: '12', net_days: '0' });
  const r = await t.must({ action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: camp.id, to_campaign_id: other.id });
  assert.deepEqual([r.from, r.to], [camp.id, other.id]);
  assert.equal((await enrollment(ann.id, camp.id)).status, 'removed');
  assert.equal((await enrollment(ann.id, other.id)).status, 'active');
  assert.equal((await t.act({ action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: camp.id, to_campaign_id: other.id })).statusCode, 409);
  await t.must({ action: 'set-aff-campaign-status', campaign_id: camp.id, status: 'archived' });
  assert.equal((await t.act({ action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: other.id, to_campaign_id: camp.id })).statusCode, 409, 'not to an archived campaign');
});

test('payout settings: allowed methods and the note rule are checked when a payout is recorded', async () => {
  const t = await tenant('settings-w85@example.com');
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Pay Customer', 'pay-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await pay(t, x.id, 5001, 10000);
  const com = (await commissionsOf(x.id))[0];
  await t.must({ action: 'bulk-commissions', bulk: 'approve', commission_ids: String(com.id) });
  const s = await t.must({ action: 'save-aff-settings', payout_methods: ['check', 'zelle'], require_payout_note: '1' });
  assert.deepEqual(s, { payout_methods: 'check,zelle', require_payout_note: 1 });
  assert.equal((await aff.getSettings(t.scope())).payout_methods, 'check,zelle');
  const base = { action: 'record-payout', affiliate_id: ann.id, commission_ids: String(com.id), early: '1' };
  assert.equal((await t.act({ ...base, method: 'cash' })).statusCode, 400, 'cash is not allowed here');
  assert.equal((await t.act({ ...base, method: 'check' })).statusCode, 409, 'the affiliate needs a How to pay them note');
  await t.must({ action: 'update-affiliate', affiliate_id: ann.id, payout_note: 'Check to PO Box 4' });
  const po = await t.must({ ...base, method: 'check', reference: '2001' });
  assert.equal(po.amount_cents, 1000);
  await t.must({ action: 'save-aff-settings', payout_methods: '', require_payout_note: '' });
  assert.equal((await aff.getSettings(t.scope())).require_payout_note, 0, 'an empty list means every method and no note rule');
  void camp;
});

test('isolation: another workspace and another project of this workspace cannot read or change the W8.5 records', async () => {
  const t = await tenant('iso-a-w85@example.com', { projects: 2 });
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Iso Customer', 'iso-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  const other = await tenant('iso-b-w85@example.com');
  const payloads = [
    { action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '99' },
    { action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: camp.id, to_campaign_id: camp.id },
    { action: 'move-referral', contact_id: x.id, affiliate_id: ann.id },
    { action: 'record-sale', affiliate_id: ann.id, contact_id: x.id, campaign_id: camp.id, amount: '10' },
    { action: 'save-aff-campaign', campaign_id: camp.id, name: 'Hijacked', event: 'sale', commission_kind: 'percent', percent: '50', max_months: '1', recurring: '1' },
  ];
  for (const p of payloads) assert.equal((await other.act(p)).statusCode, 404, `other workspace: ${p.action}`);
  assert.equal((await other.act({ action: 'save-aff-settings', payout_methods: 'check' })).statusCode, 200, 'a workspace saves its own settings');
  assert.equal((await aff.getSettings(t.scope())).payout_methods, '', 'the other workspace did not change this one');
  for (const p of payloads) assert.equal((await t.act(p, t.projects[1])).statusCode, 404, `other project: ${p.action}`);
  assert.equal((await enrollment(ann.id, camp.id)).rate_kind, null, 'nothing changed');
  assert.equal((await t.read('&tab=campaigns', t.projects[1])).extra.campaigns.length, 0);
});

test('roles: a viewer is refused every W8.5 write; every API key is refused (owner or admin only, API keys are never admin)', async () => {
  const t = await tenant('roles-w85@example.com');
  const { camp, ann } = await setup(t);
  const v = await viewer(t);
  const vp = `/crm/affiliates?format=json&project=${t.projectId}`;
  for (const payload of [
    { action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '1' },
    { action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: camp.id, to_campaign_id: camp.id },
    { action: 'save-aff-settings', payout_methods: 'check' },
  ]) assert.equal((await v.post(vp, payload)).statusCode, 403, `viewer: ${payload.action}`);
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const R = { authorization: `Bearer ${ro.raw}` };
  const body = { project: t.projectId, run: true, confirm: true, action: 'set-enrollment-rate', params: { affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '1' } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/tools/crm/affiliates', headers: R, payload: body })).statusCode, 403, 'a read key cannot write');
  assert.equal((await enrollment(ann.id, camp.id)).rate_kind, null);
  const full = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'full', scopes: ['read', 'run', 'write', 'publish'], expiresDays: 30 });
  const F = { authorization: `Bearer ${full.raw}` };
  // An API key is never an admin (src/security.js can()), so the owner-or-admin writes of the Affiliate Manager refuse every key,
  // the full-scope key included. Letting a write-scoped key make them is a permission decision for the owner; it is not made here.
  const full1 = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/affiliates', headers: F, payload: body });
  assert.equal(full1.statusCode, 403, full1.body);
  assert.match(full1.body, /Only an owner or admin/);
  assert.equal((await enrollment(ann.id, camp.id)).rate_kind, null, 'the full-scope key did not save a rate');
});

test('a sale recorded by hand: pending commission by the campaign rule; a repeat of the same form is refused; a one-time customer is paid once', async () => {
  const t = await tenant('sale-w85@example.com');
  const { camp, ann } = await setup(t);
  const rival = await t.must({ action: 'add-affiliate', name: 'Rival Affiliate', email: 'rival-w85@example.com' });
  const cust = await customer(t, 'Hand Sale', 'hand-w85@example.com');
  const send = (extra) => t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: cust.id, campaign_id: camp.id, amount: '250.00', ...extra });
  assert.equal((await send({})).statusCode, 400, 'no request key, no sale');
  const k1 = saleKey(t);
  const r = await send({ request_key: k1 });
  assert.equal(r.statusCode, 200, r.body);
  const row = (await commissionsOf(cust.id))[0];
  assert.deepEqual([Number(row.amount_cents), row.status, row.kind, String(row.ref_key).startsWith('manual:')], [2500, 'pending', 'sale', true]);
  assert.equal((await send({ request_key: k1 })).statusCode, 409, 'a double post of the same form records nothing');
  assert.equal((await commissionsOf(cust.id)).length, 1, 'exactly one commission after the double post');
  assert.equal((await send({ request_key: saleKey(t) })).statusCode, 409, 'a one-time campaign pays a customer once');
  assert.equal((await commissionsOf(cust.id)).length, 1);
  const other = await customer(t, 'Other Sale', 'other-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: rival.id, contact_id: other.id });
  assert.equal((await t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: other.id, campaign_id: camp.id, amount: '100', request_key: saleKey(t) })).statusCode, 409, 'a customer another affiliate referred is not credited twice');
  const stranger = await customer(t, 'Not In Campaign', 'stranger-w85@example.com');
  assert.equal((await t.act({ action: 'record-sale', affiliate_id: rival.id, contact_id: stranger.id, campaign_id: camp.id, amount: '100', request_key: saleKey(t) })).statusCode, 409, 'the affiliate must be in the campaign');
  assert.equal((await t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: 999999, campaign_id: camp.id, amount: '10', request_key: saleKey(t) })).statusCode, 404, 'a contact that is not a customer of this project');
  const annContact = Number((await one('SELECT contact_id FROM crm_affiliates WHERE id=?', [ann.id])).contact_id);
  assert.equal((await t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: annContact, campaign_id: camp.id, amount: '10', request_key: saleKey(t) })).statusCode, 400, 'an affiliate cannot sell to themselves');
  assert.equal((await t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: cust.id, campaign_id: camp.id, amount: '0', request_key: saleKey(t) })).statusCode, 400);
  const v = await viewer(t);
  const vr = await v.post(`/crm/affiliates?format=json&project=${t.projectId}`, { action: 'record-sale', affiliate_id: ann.id, contact_id: cust.id, campaign_id: camp.id, amount: '5', request_key: saleKey(t) });
  assert.equal(vr.statusCode, 403, 'a viewer cannot record a sale');
});

test('a hand sale is marked as by hand, with who recorded it, in the audit log and on the commission', async () => {
  const t = await tenant('audit-w85@example.com');
  const { camp, ann } = await setup(t);
  const cust = await customer(t, 'Audit Sale', 'audit-w85@example.com');
  await t.must({ action: 'record-sale', affiliate_id: ann.id, contact_id: cust.id, campaign_id: camp.id, amount: '100', request_key: saleKey(t) });
  const row = await one("SELECT detail, actor_id FROM crm_activity WHERE action='affiliate.manual_sale' AND workspace_id=?", [t.workspaceId]);
  assert.ok(row, 'an affiliate.manual_sale audit row exists');
  assert.match(row.detail, /BY HAND by user \d+/);
  assert.equal(Number(row.actor_id), t.userId, 'the audit row names the user who recorded it');
  assert.match((await commissionsOf(cust.id))[0].note, /Recorded by hand by user/);
});

test('a saved campaign keeps its month limit and rate step when those fields are not sent; an empty field clears them', async () => {
  const t = await tenant('keep-w85@example.com');
  const rec = await t.must({ action: 'save-aff-campaign', name: 'Long', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', max_months: '12', step_after_months: '6', step_percent: '5' });
  const before = await one('SELECT max_months, step_after_months, step_percent_bp FROM crm_aff_campaigns WHERE id=?', [rec.id]);
  await t.must({ action: 'save-aff-campaign', campaign_id: rec.id, name: 'Long renamed', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1' });
  const kept = await one('SELECT name, max_months, step_after_months, step_percent_bp FROM crm_aff_campaigns WHERE id=?', [rec.id]);
  assert.deepEqual([kept.name, kept.max_months, kept.step_after_months, kept.step_percent_bp], ['Long renamed', before.max_months, before.step_after_months, before.step_percent_bp], 'fields not sent are unchanged');
  await t.must({ action: 'save-aff-campaign', campaign_id: rec.id, name: 'Long renamed', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', max_months: '', step_after_months: '', step_percent: '' });
  assert.deepEqual(Object.values(await one('SELECT max_months, step_after_months, step_percent_bp FROM crm_aff_campaigns WHERE id=?', [rec.id])), [null, null, null], 'an empty field clears it');
});

test('a level-up target that leads back to the campaign being saved is refused (A -> B -> A)', async () => {
  const t = await tenant('loop-w85@example.com');
  const a = await t.must({ action: 'save-aff-campaign', name: 'Camp A', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0' });
  const b = await t.must({ action: 'save-aff-campaign', name: 'Camp B', event: 'sale', commission_kind: 'percent', percent: '15', net_days: '0' });
  await t.must({ action: 'save-aff-campaign', campaign_id: a.id, name: 'Camp A', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0', level_up_campaign_id: String(b.id), level_up_after_sales: '2' });
  const r = await t.act({ action: 'save-aff-campaign', campaign_id: b.id, name: 'Camp B', event: 'sale', commission_kind: 'percent', percent: '15', net_days: '0', level_up_campaign_id: String(a.id), level_up_after_sales: '2' });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.body, /lead back/);
});

test('a referred customer still pays after a move, once, at the new campaign\'s terms (referral pinned to the old campaign)', async () => {
  const t = await tenant('pinmove-w85@example.com');
  const { camp, ann } = await setup(t); // camp = Referral 10, one-time, 10%
  const partner = await t.must({ action: 'save-aff-campaign', name: 'Partner 15 monthly', event: 'sale', commission_kind: 'percent', percent: '15', recurring: '1', net_days: '0' });
  const x = await customer(t, 'Pinned Customer', 'pinned-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: camp.id, contact_id: x.id });
  assert.equal(Number((await one('SELECT campaign_id FROM crm_aff_referrals WHERE contact_id=?', [x.id])).campaign_id), camp.id);
  await pay(t, x.id, 9101, 10000);
  assert.equal(Number((await commissionsOf(x.id))[0].amount_cents), 1000, 'paid at the old campaign first');
  await t.must({ action: 'move-enrollment', affiliate_id: ann.id, from_campaign_id: camp.id, to_campaign_id: partner.id });
  assert.equal(Number((await one('SELECT campaign_id FROM crm_aff_referrals WHERE contact_id=?', [x.id])).campaign_id), partner.id, 'the referral follows the affiliate');
  await pay(t, x.id, 9102, 10000);
  const atPartner = await commissionsOf(x.id, `AND campaign_id=${Number(partner.id)}`);
  assert.equal(atPartner.length, 1, 'one commission at the new campaign');
  assert.equal(Number(atPartner[0].amount_cents), 1500, 'at the new campaign\'s 15%');
  await pay(t, x.id, 9103, 10000);
  assert.equal((await commissionsOf(x.id, `AND campaign_id=${Number(partner.id)}`)).length, 2, 'the recurring campaign pays on the next payment too');
});

test('a level-up keeps a pinned referral paying: the next customer pays at the new level\'s terms, once', async () => {
  const t = await tenant('pinlevel-w85@example.com');
  const { ann } = await setup(t);
  const top = await t.must({ action: 'save-aff-campaign', name: 'Partner top', event: 'sale', commission_kind: 'percent', percent: '15', net_days: '0' });
  const start = await t.must({ action: 'save-aff-campaign', name: 'Start pinned', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '0', level_up_campaign_id: String(top.id), level_up_after_sales: '2' });
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: start.id, mode: 'add' });
  const cs = [];
  for (let i = 1; i <= 3; i++) {
    const c = await customer(t, `Pinned ${i}`, `pinlevel${i}-w85@example.com`);
    cs.push(c);
    await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: start.id, contact_id: c.id });
  }
  await pay(t, cs[0].id, 9201, 10000);
  await pay(t, cs[1].id, 9202, 10000);
  assert.equal((await enrollment(ann.id, start.id)).status, 'removed', 'two customers moved the affiliate up');
  assert.equal((await enrollment(ann.id, top.id)).status, 'active');
  await pay(t, cs[2].id, 9203, 10000);
  const third = await commissionsOf(cs[2].id);
  assert.equal(third.length, 1, 'the third customer pays once');
  assert.equal(Number(third[0].campaign_id), top.id);
  assert.equal(Number(third[0].amount_cents), 1500, 'at the new level\'s 15%');
  await pay(t, cs[2].id, 9204, 10000);
  assert.equal((await commissionsOf(cs[2].id)).length, 1, 'one-time: still once');
});

test('deny, pay again, undo the deny: exactly one commission exists (and a referral move does not reopen it)', async () => {
  const t = await tenant('deny-w85@example.com');
  const { camp, ann } = await setup(t);
  const bo = await t.must({ action: 'add-affiliate', name: 'Bo Deny', email: 'bo-deny-w85@example.com', campaign_id: camp.id });
  const x = await customer(t, 'Deny Customer', 'deny-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: camp.id, contact_id: x.id });
  await pay(t, x.id, 9301, 10000);
  const c1 = (await commissionsOf(x.id))[0];
  await t.must({ action: 'decide-commissions', commission_ids: String(c1.id), status: 'denied' });
  await pay(t, x.id, 9302, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1, 'a denied one-time commission is not paid again');
  await t.must({ action: 'decide-commissions', commission_ids: String(c1.id), status: 'pending' });
  assert.equal((await commissionsOf(x.id)).length, 1, 'exactly one commission exists after the undo');
  await t.must({ action: 'decide-commissions', commission_ids: String(c1.id), status: 'denied' });
  assert.equal((await t.act({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id })).statusCode, 409, 'a denied one-time sale still counts, so no move');
  await pay(t, x.id, 9303, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1, 'a referral move does not reopen a denied one-time commission');
});

test('the month clock is the customer\'s start, not the affiliate\'s: moving a referral, denying or deleting the first commission does not restart it', async () => {
  const t = await tenant('clock-w85@example.com');
  const { ann } = await setup(t);
  const bo = await t.must({ action: 'add-affiliate', name: 'Bo Clock', email: 'bo-clock-w85@example.com' });
  const rec = await t.must({ action: 'save-aff-campaign', name: 'Clock monthly', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', net_days: '0', max_months: '3' });
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: rec.id, mode: 'add' });
  await t.must({ action: 'set-enrollment', affiliate_id: bo.id, campaign_id: rec.id, mode: 'add' });
  const x = await customer(t, 'Clock Customer', 'clock-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: rec.id, contact_id: x.id });
  await pay(t, x.id, 9401, 10000); // month 0, paid (pinned to the recurring campaign, so the one-time campaign does not pay too)
  const first = (await commissionsOf(x.id, `AND campaign_id=${Number(rec.id)}`))[0];
  await q('UPDATE crm_aff_month_anchors SET started_at=? WHERE campaign_id=? AND contact_id=?', [monthsAgo(3), rec.id, x.id]); // past the 3-month limit
  // a control: a fresh customer's first payment does earn (so the zero results below are not a broken test)
  const fresh = await customer(t, 'Fresh Clock', 'fresh-clock-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: fresh.id });
  await pay(t, fresh.id, 9402, 10000);
  assert.equal((await commissionsOf(fresh.id, `AND campaign_id=${Number(rec.id)}`)).length, 1, 'control: a new customer earns');
  // way 1: move the referral to another affiliate
  await t.must({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id });
  await pay(t, x.id, 9403, 10000);
  assert.equal((await commissionsOf(x.id, "AND ref_key='pay:9403'")).length, 0, 'after a move: nothing earned past the limit');
  // way 2: deny the first commission
  await t.must({ action: 'decide-commissions', commission_ids: String(first.id), status: 'denied' });
  await pay(t, x.id, 9404, 10000);
  assert.equal((await commissionsOf(x.id, "AND ref_key='pay:9404'")).length, 0, 'after a deny: nothing earned past the limit');
  // way 3: delete the first commission
  await t.must({ action: 'bulk-commissions', bulk: 'delete', confirm: '1', commission_ids: String(first.id) });
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_aff_commissions WHERE id=?', [first.id])).n, 0, 'the first commission is gone');
  await pay(t, x.id, 9405, 10000);
  assert.equal((await commissionsOf(x.id, "AND ref_key='pay:9405'")).length, 0, 'after a delete: nothing earned past the limit');
});

test('one-time campaigns: with only the W85 flag, the main behaviour (one per affiliate); with CRM_AFFILIATE_ONE_TIME_PER_CUSTOMER, one per customer', async () => {
  const t = await tenant('onetime-w85@example.com');
  const { camp, ann } = await setup(t);
  const rival = await t.must({ action: 'add-affiliate', name: 'Rival OT', email: 'rival-ot-w85@example.com', campaign_id: camp.id });
  const c1 = await customer(t, 'OT One', 'ot1-w85@example.com');
  const c2 = await customer(t, 'OT Two', 'ot2-w85@example.com');
  const c3 = await customer(t, 'OT Three', 'ot3-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: c1.id });
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: c2.id });
  await t.must({ action: 'record-lead', affiliate_id: rival.id, contact_id: c3.id });
  config.crm.affiliateOneTimePerCustomer = false;
  await pay(t, c1.id, 9501, 10000);
  await pay(t, c2.id, 9502, 10000);
  await pay(t, c3.id, 9503, 10000);
  assert.equal((await commissionsOf(c1.id)).length, 1, 'main: the first customer of the affiliate pays');
  assert.equal((await commissionsOf(c2.id)).length, 0, 'main: a second customer of the same affiliate does not (main behaviour, unchanged)');
  assert.equal((await commissionsOf(c3.id)).length, 1, 'main: the other affiliate\'s first customer pays');
  config.crm.affiliateOneTimePerCustomer = true;
  await pay(t, c2.id, 9504, 10000);
  assert.equal((await commissionsOf(c2.id)).length, 1, 'with the flag: the second customer pays');
  assert.equal(Number((await commissionsOf(c2.id))[0].amount_cents), 1000);
  await pay(t, c2.id, 9505, 10000);
  assert.equal((await commissionsOf(c2.id)).length, 1, 'with the flag: and once only');
});

test('one-time per customer works without the W85 flag too (the two flags are separate)', async () => {
  const t = await tenant('onetime-only-w85@example.com');
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Only OT', 'onlyot-w85@example.com');
  const y = await customer(t, 'Only OT2', 'onlyot2-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: y.id });
  config.crm.affiliateW85 = false;
  config.crm.affiliateOneTimePerCustomer = true;
  await pay(t, x.id, 9601, 10000);
  await pay(t, y.id, 9602, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1);
  assert.equal((await commissionsOf(y.id)).length, 1, 'per customer with only the one-time flag on');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_aff_month_anchors')).n, 0, 'no W85 rows are written while W85 is off');
  void camp;
});

test('W85 only: a hand-recorded sale and a real payment for the same one-time customer pay once, in either order', async () => {
  config.crm.affiliateOneTimePerCustomer = false;
  const t = await tenant('both-w85@example.com');
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Both Order', 'both-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await t.must({ action: 'record-sale', affiliate_id: ann.id, contact_id: x.id, campaign_id: camp.id, amount: '100', request_key: saleKey(t) });
  await pay(t, x.id, 9701, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1, 'hand sale, then a payment: one commission');
  const y = await customer(t, 'Pay First', 'payfirst-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: y.id });
  await pay(t, y.id, 9702, 10000);
  assert.equal((await commissionsOf(y.id)).length, 1, 'payment first');
  const r = await t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: y.id, campaign_id: camp.id, amount: '100', request_key: saleKey(t) });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal((await commissionsOf(y.id)).length, 1, 'payment, then a hand sale: still one');
});

test('W85 only: a referred customer who already has a one-time sale cannot be moved to another affiliate (refused, one commission)', async () => {
  config.crm.affiliateOneTimePerCustomer = false;
  const t = await tenant('movepay-w85@example.com');
  const { camp, ann } = await setup(t);
  const bo = await t.must({ action: 'add-affiliate', name: 'Bo Move', email: 'bo-movepay-w85@example.com', campaign_id: camp.id });
  const x = await customer(t, 'Move Pay', 'movepay-cust-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await pay(t, x.id, 9801, 10000);
  const r = await t.act({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /one-time campaign/);
  assert.equal((await commissionsOf(x.id)).length, 1, 'exactly one commission after the refused move');
  assert.equal(Number((await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [x.id])).affiliate_id), ann.id, 'the referral stays with the first affiliate');
  await pay(t, x.id, 9802, 10000);
  assert.equal((await commissionsOf(x.id)).length, 1, 'a later payment still pays once');
});

test('moveReferral: a referral pinned to a campaign the new affiliate is not in is refused (409); once enrolled, the move works', async () => {
  const t = await tenant('pinref-w85@example.com');
  const { camp, ann } = await setup(t);
  const bo = await t.must({ action: 'add-affiliate', name: 'Bo Pin', email: 'bo-pin-w85@example.com' });
  const other = await t.must({ action: 'save-aff-campaign', name: 'Other sale', event: 'sale', commission_kind: 'percent', percent: '15', recurring: '1', net_days: '0' });
  await t.must({ action: 'set-enrollment', affiliate_id: bo.id, campaign_id: other.id, mode: 'add' });
  const x = await customer(t, 'Pinned Ref', 'pinref-cust-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: camp.id, contact_id: x.id });
  const r = await t.act({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /not in/);
  assert.equal(Number((await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [x.id])).affiliate_id), ann.id, 'the referral did not move');
  assert.equal((await commissionsOf(x.id)).length, 0);
  await t.must({ action: 'set-enrollment', affiliate_id: bo.id, campaign_id: camp.id, mode: 'add' });
  await t.must({ action: 'move-referral', contact_id: x.id, affiliate_id: bo.id });
  await pay(t, x.id, 9901, 10000);
  const rows = await commissionsOf(x.id);
  assert.equal(rows.length, 1, 'one commission');
  assert.equal(Number(rows[0].affiliate_id), bo.id, 'it goes to the new affiliate, at the pinned campaign only');
  assert.equal(Number(rows[0].campaign_id), camp.id);
});

test('a made-up, altered, expired, wrong-user or wrong-project sale key is refused; a key the server issued works once', async () => {
  const t = await tenant('forge-w85@example.com');
  const { camp, ann } = await setup(t);
  const x = await customer(t, 'Forge', 'forge-cust-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  const send = (key) => t.act({ action: 'record-sale', affiliate_id: ann.id, contact_id: x.id, campaign_id: camp.id, amount: '100', request_key: key });
  const made = `${Buffer.from(`${t.workspaceId}.${t.projectId}.${t.userId}.${Date.now() + 99999999}.${'a'.repeat(32)}`).toString('base64url')}.${'b'.repeat(43)}`;
  const good = saleKey(t);
  const flipped = good.slice(0, -1) + (good.endsWith('A') ? 'B' : 'A');
  assert.equal((await send(made)).statusCode, 400, 'a made-up key');
  assert.equal((await send('junk')).statusCode, 400, 'junk');
  assert.equal((await send(flipped)).statusCode, 400, 'a key with a changed signature');
  assert.equal((await send(aff.issueSaleKey(t.scope(), { now: Date.now() - 2 * 24 * 3600 * 1000 }))).statusCode, 400, 'an expired key');
  assert.equal((await send(aff.issueSaleKey({ ...t.scope(), userId: 999999 }))).statusCode, 400, 'a key issued to another user');
  assert.equal((await send(aff.issueSaleKey({ ...t.scope(), projectId: t.projectId + 1000 }))).statusCode, 400, 'a key issued for another project');
  assert.equal((await commissionsOf(x.id)).length, 0, 'nothing recorded by any refused key');
  assert.equal((await send(good)).statusCode, 200, 'the issued key works');
  assert.equal((await send(good)).statusCode, 409, 'and only once');
  assert.equal((await commissionsOf(x.id)).length, 1);
});

test('the month clock backfills from a customer\'s older commissions when there is no anchor row yet', async () => {
  const t = await tenant('backfill-w85@example.com');
  const { ann } = await setup(t);
  const rec = await t.must({ action: 'save-aff-campaign', name: 'Backfill monthly', event: 'sale', commission_kind: 'percent', percent: '10', recurring: '1', net_days: '0', max_months: '3' });
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: rec.id, mode: 'add' });
  const x = await customer(t, 'Backfill', 'backfill-cust-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  // a commission that predates the anchor table: written straight to the table, with no anchor row
  await q("INSERT INTO crm_aff_commissions (workspace_id, project_id, campaign_id, affiliate_id, contact_id, kind, ref_key, base_cents, amount_cents, status, due_on, created_at) VALUES (?,?,?,?,?,'sale','legacy:1',10000,1000,'approved',CURDATE(),?)", [t.workspaceId, t.projectId, rec.id, ann.id, x.id, monthsAgo(4)]);
  assert.ok(!(await one('SELECT 1 AS x FROM crm_aff_month_anchors WHERE contact_id=?', [x.id])), 'no anchor yet');
  await pay(t, x.id, 10001, 10000);
  assert.equal((await commissionsOf(x.id, "AND ref_key='pay:10001'")).length, 0, 'four months in, past a limit of three: nothing earned');
  const anchor = await one('SELECT started_at FROM crm_aff_month_anchors WHERE campaign_id=? AND contact_id=?', [rec.id, x.id]);
  assert.ok(anchor, 'the anchor is backfilled');
  assert.ok(new Date(anchor.started_at) <= new Date(monthsAgo(3)), 'backfilled from the old commission, not from today');
});

test('a level-up loop of any length is refused on save (A -> B -> C -> A); a loop written straight to the table never moves an affiliate', async () => {
  const t = await tenant('loop3-w85@example.com');
  const mk = async (name, pct) => ({ ...(await t.must({ action: 'save-aff-campaign', name, event: 'sale', commission_kind: 'percent', percent: pct, net_days: '0' })), name });
  const save = (c, pct, extra = {}) => t.act({ action: 'save-aff-campaign', campaign_id: c.id, name: c.name, event: 'sale', commission_kind: 'percent', percent: pct, net_days: '0', ...extra });
  const A = await mk('Loop A', '10'); const B = await mk('Loop B', '12'); const C = await mk('Loop C', '14');
  assert.equal((await save(A, '10', { level_up_campaign_id: String(B.id), level_up_after_sales: '2' })).statusCode, 200);
  assert.equal((await save(B, '12', { level_up_campaign_id: String(C.id), level_up_after_sales: '2' })).statusCode, 200);
  const refused = await save(C, '14', { level_up_campaign_id: String(A.id), level_up_after_sales: '2' });
  assert.equal(refused.statusCode, 400, refused.body);
  assert.match(refused.body, /chain of level-ups/);
  assert.equal((await one('SELECT level_up_campaign_id FROM crm_aff_campaigns WHERE id=?', [C.id])).level_up_campaign_id, null, 'C is unchanged');
  // a loop written straight to the table (C -> A): two customers do not move the affiliate out of A
  await q('UPDATE crm_aff_campaigns SET level_up_campaign_id=?, level_up_after_sales=2 WHERE id=?', [A.id, C.id]);
  const ann = await t.must({ action: 'add-affiliate', name: 'Ann Loop', email: 'ann-loop3-w85@example.com', campaign_id: A.id });
  for (const [i, email] of [[1, 'loop-c1-w85@example.com'], [2, 'loop-c2-w85@example.com']]) {
    const c = await customer(t, `Loop ${i}`, email);
    await t.must({ action: 'record-lead', affiliate_id: ann.id, campaign_id: A.id, contact_id: c.id });
    await pay(t, c.id, 10200 + i, 10000);
  }
  assert.equal((await enrollment(ann.id, A.id)).status, 'active', 'still in A');
  assert.ok(!(await enrollment(ann.id, B.id)), 'never enrolled in B through the loop');
  assert.ok(!(await one("SELECT 1 AS x FROM crm_activity WHERE action='affiliate.level_up' AND workspace_id=?", [t.workspaceId])), 'no level-up was logged');
});

test('a removed enrollment keeps no per-affiliate rate: a re-add starts at the campaign rate', async () => {
  const t = await tenant('ratereset-w85@example.com');
  const { camp, ann } = await setup(t);
  await t.must({ action: 'set-enrollment-rate', affiliate_id: ann.id, campaign_id: camp.id, rate_kind: 'percent', percent: '5' });
  assert.equal(Number((await enrollment(ann.id, camp.id)).rate_percent_bp), 500);
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: camp.id, mode: 'remove' });
  await t.must({ action: 'set-enrollment', affiliate_id: ann.id, campaign_id: camp.id, mode: 'add' });
  const en = await enrollment(ann.id, camp.id);
  assert.equal(en.status, 'active');
  assert.equal(en.rate_kind, null, 'the old rate is gone');
  assert.equal(en.rate_percent_bp, null);
  const x = await customer(t, 'Rate Reset', 'rate-reset-cust-w85@example.com');
  await t.must({ action: 'record-lead', affiliate_id: ann.id, contact_id: x.id });
  await pay(t, x.id, 10101, 10000);
  assert.equal(Number((await commissionsOf(x.id))[0].amount_cents), 1000, 'paid at the campaign rate (10%), not the old 5%');
});
