// test/crm.affiliate-api.test.js — GHL parity D-A5-082 (flag CRM_AFFILIATE_API on for this file): the READ-ONLY Affiliate Manager over
// /api/v1/affiliates. Reads need money.view. Payout notes and contact email and phone show only to an owner or admin: a viewer and an API
// key never see them. There are no affiliate write routes: every former write path answers 404 for a member's write-scope key, a viewer
// and a read key, and the rows it names stay as they were. Another workspace or another project cannot read an affiliate.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.affiliate-api.test.js. Names, emails and phones are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const aff = await import('../src/crm/affiliates.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.affiliateApi = true; app = await buildApp({ logger: false }); });
after(async () => { config.crm.affiliateApi = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `aff${seq}@example.com`, password: 'longenough123', workspaceName: `Aff ${seq}` });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand one', `one${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand two', `two${seq}.example`])).insertId);
  const owner = { workspaceId, projectId: p1, userId, admin: true };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, p1, p2, owner, b };
}
// A signed-in user with a given role (viewer, member) in the tenant's workspace.
async function roleUser(t, role) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}@example.com`, `${role} user`, hashPassword('longenough123'), role]);
  return { userId: Number(r.insertId), b: createBrowser(app, { cookie: `rh_session=${session(Number(r.insertId), t.workspaceId)}` }) };
}
const pathOf = (p, rest = '') => `/api/v1/affiliates/${rest}?project=${p}`;
const CAMPAIGN = { name: 'Referral program', event: 'sale', commission_kind: 'percent', percent: '10', cookie_days: 30, net_days: 0 };
// Every path that used to change the Affiliate Manager. Each one must answer 404 now (there is no such route).
const FORMER_WRITES = [
  ['campaigns', { name: 'Sneaky', event: 'sale', commission_kind: 'percent', percent: '5' }],
  ['affiliates', { name: 'Sneaky Affiliate', email: 'sneaky@example.com' }],
  ['commissions/decide', { commission_ids: [1], status: 'approved' }],
  ['payouts', { affiliate_id: 1, commission_ids: [1], method: 'other' }],
  ['payouts/undo', { payout_id: 1, confirm: true }],
];
async function payoutRow(t, affiliateId) {
  const r = await q(`INSERT INTO crm_aff_payouts (workspace_id, project_id, affiliate_id, amount_cents, method, reference, paid_on, note, created_by) VALUES (?,?,?,?,?,?,CURDATE(),?,?)`,
    [t.workspaceId, t.p1, affiliateId, 1250, 'other', 'REF-1', 'Paid by check to the affiliate', t.userId]);
  return Number(r.insertId);
}

test('flag on: routes exist; a project of this workspace lists its own affiliates only', async () => {
  const t = await tenant();
  await aff.saveCampaign({ ...t.owner, projectId: t.p1 }, CAMPAIGN);
  const made = await aff.addAffiliate({ ...t.owner, projectId: t.p1 }, { name: 'Ann Affiliate', email: 'ann@example.com' });
  const camp = await t.b.get(pathOf(t.p1, 'campaigns'));
  assert.equal(camp.statusCode, 200, camp.body.slice(0, 200));
  assert.equal(camp.json().length, 1);
  const list = await t.b.get(pathOf(t.p1, 'affiliates'));
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().map((a) => a.id), [made.id]);
  const other = await t.b.get(pathOf(t.p2, 'affiliates'));
  assert.equal(other.statusCode, 200);
  assert.equal(other.json().length, 0, 'the second project of the same workspace sees none of the first project');
  assert.equal((await t.b.get(pathOf(t.p2, `affiliates/${made.id}`))).statusCode, 404, 'one affiliate through another project is not found');
  const one1 = await t.b.get(pathOf(t.p1, `affiliates/${made.id}`));
  assert.equal(one1.statusCode, 200);
  assert.equal(one1.json().affiliate.contact_email, 'ann@example.com', 'an owner sees the contact email');
  assert.equal(one1.json().affiliate.portal_hash, undefined, 'the portal secret is never returned');
});

test('another workspace cannot read: its session gets 404 for a project it does not own', async () => {
  const a = await tenant();
  const b = await tenant();
  const made = await aff.addAffiliate({ ...a.owner, projectId: a.p1 }, { name: 'Ann Affiliate', email: 'ann2@example.com' });
  assert.equal((await b.b.get(pathOf(a.p1, 'affiliates'))).statusCode, 404);
  assert.equal((await b.b.get(pathOf(a.p1, `affiliates/${made.id}`))).statusCode, 404);
});

test('a viewer reads with money.view and sees no email, phone or payout note; a read-only key the same', async () => {
  const t = await tenant();
  await aff.saveCampaign(t.owner, CAMPAIGN);
  const made = await aff.addAffiliate(t.owner, { name: 'Ann Affiliate', email: 'ann3@example.com', phone: '859-555-0142' });
  await aff.updateAffiliate(t.owner, { affiliate_id: made.id, payout_note: 'Pay by check to 12 Elm St' });
  await payoutRow(t, made.id);
  const v = await roleUser(t, 'viewer');
  for (const reader of [v.b]) {
    const list = await reader.get(pathOf(t.p1, 'affiliates'));
    assert.equal(list.statusCode, 200, 'a viewer may read');
    const row = list.json()[0];
    assert.equal(row.id, made.id, 'the affiliate row is still listed');
    assert.equal(row.contact_email, undefined); assert.equal(row.contact_phone, undefined); assert.equal(row.payout_note, undefined);
    const one = await reader.get(pathOf(t.p1, `affiliates/${made.id}`));
    assert.equal(one.statusCode, 200);
    const body = one.body;
    assert.ok(!body.includes('ann3@example.com'), 'the email is not in the viewer response');
    assert.ok(!body.includes('859-555-0142'), 'the phone is not in the viewer response');
    assert.ok(!body.includes('12 Elm St'), 'the payout note is not in the viewer response');
    assert.ok(!body.includes('Paid by check to the affiliate'), 'a payout note is not in the viewer response');
  }
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'] });
  const keyRead = await app.inject({ method: 'GET', url: pathOf(t.p1, `affiliates/${made.id}`), headers: { authorization: `Bearer ${raw}` } });
  assert.equal(keyRead.statusCode, 200, keyRead.body.slice(0, 200));
  assert.ok(!keyRead.body.includes('ann3@example.com') && !keyRead.body.includes('859-555-0142') && !keyRead.body.includes('12 Elm St'), 'a read key sees no email, phone or payout note');
  const owner = await t.b.get(pathOf(t.p1, `affiliates/${made.id}`));
  assert.equal(owner.json().affiliate.payout_note, 'Pay by check to 12 Elm St', 'control: an owner does see the payout note');
});

test('a member write-scope key gets 404 on every former write path, and nothing changes', async () => {
  const t = await tenant();
  await aff.saveCampaign(t.owner, CAMPAIGN);
  const made = await aff.addAffiliate(t.owner, { name: 'Ann Affiliate', email: 'ann4@example.com' });
  const payoutId = await payoutRow(t, made.id);
  const member = await roleUser(t, 'member');
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: member.userId, name: 'member write', scopes: ['read', 'write'] });
  const before = {
    campaigns: Number((await q('SELECT COUNT(*) n FROM crm_aff_campaigns WHERE workspace_id=?', [t.workspaceId]))[0].n),
    affiliates: Number((await q('SELECT COUNT(*) n FROM crm_affiliates WHERE workspace_id=?', [t.workspaceId]))[0].n),
    payouts: Number((await q('SELECT COUNT(*) n FROM crm_aff_payouts WHERE workspace_id=?', [t.workspaceId]))[0].n),
  };
  for (const [rest, body] of FORMER_WRITES) {
    const r = await app.inject({ method: 'POST', url: pathOf(t.p1, rest), headers: { authorization: `Bearer ${raw}` }, payload: body });
    assert.ok([403, 404].includes(r.statusCode), `${rest} must be refused, got ${r.statusCode}: ${r.body.slice(0, 160)}`);
  }
  const sess = await member.b.post(pathOf(t.p1, 'payouts/undo'), { payout_id: payoutId, confirm: true });
  assert.ok([403, 404].includes(sess.statusCode), `a member session cannot undo a payout, got ${sess.statusCode}`);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_aff_campaigns WHERE workspace_id=?', [t.workspaceId]))[0].n), before.campaigns);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_affiliates WHERE workspace_id=?', [t.workspaceId]))[0].n), before.affiliates);
  assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_aff_payouts WHERE workspace_id=?', [t.workspaceId]))[0].n), before.payouts, 'the payout row is still there');
});

test('a viewer and a read-only key cannot write: every former write path is refused and nothing changes', async () => {
  const t = await tenant();
  await aff.saveCampaign(t.owner, CAMPAIGN);
  const v = await roleUser(t, 'viewer');
  for (const [rest, body] of FORMER_WRITES) {
    const r = await v.b.post(pathOf(t.p1, rest), body);
    assert.ok([403, 404].includes(r.statusCode), `viewer ${rest}: ${r.statusCode} ${r.body.slice(0, 160)}`);
  }
  assert.equal(Number((await q("SELECT COUNT(*) n FROM crm_aff_campaigns WHERE name='Sneaky'"))[0].n), 0, 'the viewer did not create a campaign');
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'] });
  const readOnlyWrite = await app.inject({ method: 'POST', url: pathOf(t.p1, 'campaigns'), headers: { authorization: `Bearer ${raw}` }, payload: { name: 'Key write', event: 'sale', commission_kind: 'percent', percent: '5' } });
  assert.ok([403, 404].includes(readOnlyWrite.statusCode), readOnlyWrite.body.slice(0, 200));
  assert.equal(Number((await q("SELECT COUNT(*) n FROM crm_aff_campaigns WHERE name='Key write'"))[0].n), 0);
});

test('an owner reads the dashboard and commissions; undo of a payout is not reachable through the API', async () => {
  const t = await tenant();
  const made = await aff.addAffiliate(t.owner, { name: 'Ann Affiliate', email: 'ann5@example.com' });
  const payoutId = await payoutRow(t, made.id);
  const dash = await t.b.get(`${pathOf(t.p1, 'dashboard')}&days=7`);
  assert.equal(dash.statusCode, 200);
  assert.equal((await t.b.get(pathOf(t.p1, 'commissions'))).statusCode, 200);
  const undo = await t.b.post(pathOf(t.p1, 'payouts/undo'), { payout_id: payoutId, confirm: true });
  assert.equal(undo.statusCode, 404, 'the owner gets no undo route from the API either');
  assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_aff_payouts WHERE id=?', [payoutId]))[0].n), 1, 'the payout is not deleted');
});

test('flag off: no affiliate route exists (the API answers as it did before)', async () => {
  config.crm.affiliateApi = false;
  const off = await buildApp({ logger: false });
  try {
    const t = await tenant();
    const r = await createBrowser(off, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` }).get(pathOf(t.p1, 'campaigns'));
    assert.equal(r.statusCode, 404);
  } finally { await off.close(); config.crm.affiliateApi = true; }
});
