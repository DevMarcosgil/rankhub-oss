// test/realty-field-tenant-portal.test.js — realty field RF5 (spec "Tests", realty-field-tenant-portal): a revoked token is
// 404; the tenant sees only their lease's invoices and requests, no other lease, no costs or notes; a pending renewal
// offer shows for its own lease only and disappears once signed. Plus links, Report a problem and the rate limit. Every
// name, address and email is a fake fixture; every amount is a made-up test figure.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-tenant-portal-'));
process.env.FILE_STORAGE_DIR = STORE;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const docs = await import('../src/field/documents.js');
const signing = await import('../src/field/doc-signing.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const mr = await import('../src/pm/requests.js');
const insp = await import('../src/pm/inspections.js');
const op = await import('../src/pm/portal.js');
const ls = await import('../src/pm/leases.js');
const ch = await import('../src/pm/charges.js');
const tp = await import('../src/pm/tenant-portal.js');
const { TENANT_POSTS_PER_MIN } = await import('../src/routes/pm-share.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-tp@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // the daily rent run needs pm (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
const contact = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`, ...extra });
// A duplex owned by Olive; Rita leases A, Sam leases B (both active, activated 2026-09-01); a draft lease on A for Dana.
async function estate(t) {
  await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const olive = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: olive.id, pct: '100' });
  const units = (await pm.readProperty(t.scope, p.id)).units;
  const rita = await contact(t, 'Rita Renter', { phone: '555-0100' });
  const sam = await contact(t, 'Sam Second', { phone: '555-0101' });
  const lease = async (unit, who, rent) => {
    const l = await ls.createLease(t.scope, { unit_id: unit.id, tenant_contact_id: who.id, start_on: '2026-09-01', end_on: '2027-08-31', rent });
    await ls.activateLease(t.scope, { lease_id: l.id });
    await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-09-01 12:00:00', l.id]);
    return l;
  };
  const a = await lease(units[0], rita, '1250');
  const b = await lease(units[1], sam, '900');
  const draft = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: (await contact(t, 'Dana Draft')).id, start_on: '2027-09-01', rent: '1300' });
  return { p, olive, units, rita, sam, a, b, draft };
}
const anon = () => createBrowser(app);
const json = async (b, url) => { const r = await b.get(url.includes('?') ? `${url}&format=json` : `${url}?format=json`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
const pdf = (name) => ({ upload: true, filename: name, mimetype: 'application/pdf', buffer: Buffer.from(`%PDF-1.4 sample ${name}`) });
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test('links: made for a live lease; a new link revokes the old; revoke makes the token 404; a draft lease, an owner token and another workspace get nothing', async () => {
  const t = await tenant();
  const e = await estate(t);
  await assert.rejects(tp.createTenantLink(t.scope, { lease_id: e.draft.id }), { statusCode: 409, message: /active lease/ });
  const first = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  assert.match(first.token, /^[a-f0-9]{32}$/);
  assert.equal(first.path, `/share/tenant/${first.token}`);
  const second = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  assert.equal(await tp.readTenantLink(first.token), null, 'a new link revokes the old');
  assert.equal((await tp.tenantLinkFor(t.scope, e.a.id)).token_hint, second.token.slice(-6), 'the staff view holds the last six characters, not a working address');
  const b0 = anon();
  assert.equal((await b0.get(first.path)).statusCode, 404);
  assert.equal((await b0.get(second.path)).statusCode, 200);
  await tp.revokeTenantLink(t.scope, { lease_id: e.a.id });
  assert.equal((await b0.get(second.path)).statusCode, 404, 'a revoked token is 404');
  await assert.rejects(tp.revokeTenantLink(t.scope, { lease_id: e.a.id }), { statusCode: 404, message: /no live portal link/ });
  const owner = await op.createOwnerLink(t.scope, { property_id: e.p.id, contact_id: e.olive.id });
  assert.equal((await b0.get(`/share/tenant/${owner.token}`)).statusCode, 404, 'an owner token is not a tenant token');
  assert.equal((await b0.get(`/share/owner/${(await tp.createTenantLink(t.scope, { lease_id: e.b.id })).token}`)).statusCode, 404, 'nor the other way round');
  const t2 = await tenant('pm-tp-2@example.com');
  await assert.rejects(tp.createTenantLink(t2.scope, { lease_id: e.a.id }), { statusCode: 404 });
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='pm.tenant_portal.created'", [t.projectId]));
});

test('what the tenant sees: own lease, rent in force, own open invoices with their links and balance, own requests, customer documents from this tenancy; never the other lease, costs, notes, the owner or a previous tenancy\'s report', async () => {
  const t = await tenant();
  const e = await estate(t);
  await ch.runCharges({ today: '2026-10-05', projectId: t.projectId });
  const sepA = await one("SELECT id FROM pm_charges WHERE lease_id=? AND period='2026-09'", [e.a.id]);
  await ch.recordChargePayment(t.scope, { charge_id: sepA.id, amount: '500', method: 'check', received_on: '2026-09-03', request_key: crypto.randomUUID() });
  const ra = await mr.createRequest(t.scope, { unit_id: e.units[0].id, description: 'Kitchen faucet drips' });
  await q('UPDATE pm_requests SET lease_id=? WHERE id=?', [e.a.id, ra.id]);
  await mr.makeWorkOrder(t.scope, { request_id: ra.id, nte: '450', instructions: 'Gate code note for the crew' });
  const rb = await mr.createRequest(t.scope, { unit_id: e.units[1].id, description: 'Bathroom fan is loud' });
  await q('UPDATE pm_requests SET lease_id=? WHERE id=?', [e.b.id, rb.id]);
  const mi = await insp.scheduleInspection(t.scope, { unit_id: e.units[0].id, kind: 'move_in', lease_id: e.a.id });
  const old = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Old-report.pdf') });
  await q("UPDATE field_documents SET created_at='2026-08-15 12:00:00' WHERE id=?", [old.ids[0]]);
  await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Move-in-checklist.pdf') });
  await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'team', file: pdf('Staff-only.pdf') });
  const link = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  const vm = await json(anon(), link.path);
  assert.deepEqual([vm.lease.id, vm.lease.unit_label, vm.lease.property_name, vm.lease.rent_cents, vm.lease.due_day, vm.tenant_names], [e.a.id, 'A', 'Sample Duplex', 125000, 1, 'Rita Renter']);
  assert.deepEqual(vm.invoices.map((i) => [i.due_date, i.balance_cents, i.status]), [['2026-09-01', 75000, 'partial'], ['2026-10-01', 125000, 'issued']]);
  assert.ok(vm.invoices.every((i) => i.url.startsWith(link.path + '/open/') && /^[0-9]+$/.test(i.url.slice(link.path.length + 6))), 'each invoice links through the portal, which makes the invoice link for the visit');
  const opened = await anon().get(vm.invoices[0].url); assert.equal(opened.statusCode, 303); assert.match(opened.headers.location, /^\/d\/[a-f0-9]{32}$/);
  assert.equal((await anon().get(opened.headers.location)).statusCode, 200, 'the made link opens the invoice');
  assert.equal((await anon().get(`${link.path}/open/999999`)).statusCode, 404, 'an unlisted document is not opened');
  assert.equal(vm.balance_cents, 200000);
  assert.deepEqual(vm.requests.map((r) => r.description), ['Kitchen faucet drips']);
  assert.deepEqual(vm.documents.map((d) => d.name), ['Move-in-checklist.pdf'], 'this tenancy, customer access only');
  const html = (await anon().get(link.path)).body;
  for (const never of ['Sam Second', 'Olive Owner', 'Bathroom fan', 'Gate code', '450.00', 'Old-report', 'Staff-only', '555-0101', '900.00']) assert.doesNotMatch(html, new RegExp(never), never);
  assert.match(html, /Kitchen faucet drips/);
  assert.match(html, /Rita Renter/);
  const b0 = anon();
  assert.equal((await b0.get(`${link.path}/doc/${old.ids[0]}`)).statusCode, 404, 'the previous tenancy\'s report is not served');
  const listed = vm.documents[0];
  assert.equal((await b0.get(listed.url)).statusCode, 200);
  const other = await tp.createTenantLink(t.scope, { lease_id: e.b.id });
  assert.equal((await b0.get(`${other.path}/doc/${listed.id}`)).statusCode, 404, 'another lease cannot fetch it');
  const vb = await json(b0, other.path);
  assert.deepEqual([vb.lease.id, vb.invoices.length, vb.requests.map((r) => r.description), vb.documents], [e.b.id, 2, ['Bathroom fan is loud'], []]);
});

test('Report a problem from the portal files a request on the lease, its unit and its first tenant, and it shows on the portal; a revoked link files an unplaced request', async () => {
  const t = await tenant();
  const e = await estate(t);
  const link = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  const vm = await json(anon(), link.path);
  assert.ok(vm.report_url.endsWith(`?tenant=${link.token}`), vm.report_url);
  const form = (await one('SELECT f.token FROM crm_forms f JOIN pm_settings s ON s.intake_form_id=f.id WHERE s.project_id=?', [t.projectId])).token;
  const b0 = anon();
  const hidden = (v) => `<input type="hidden" name="q_unit_ref" value="${v}">`;
  let r = await b0.get(`/f/${form}?tenant=${link.token}`);
  assert.ok(r.body.includes(hidden(`tenant:${link.token}`)), 'the tenant reference rides in the hidden question');
  assert.doesNotMatch(r.body, /Sample Duplex|Rita/, 'the form page names nothing');
  const urlenc = { 'content-type': 'application/x-www-form-urlencoded' };
  const post = (ref, description) => b0.post(`/f/${form}`, new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Rita Renter', email: 'rita.renter@example.com', q_unit_ref: ref, q_description: description }).toString(), urlenc);
  r = await post(`tenant:${link.token}`, 'Dryer will not start');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const req = await one('SELECT unit_id, property_id, lease_id, contact_id FROM pm_requests WHERE description=?', ['Dryer will not start']);
  assert.deepEqual([Number(req.unit_id), Number(req.property_id), Number(req.lease_id), Number(req.contact_id)], [e.units[0].id, e.p.id, e.a.id, e.rita.id]);
  assert.deepEqual((await json(anon(), link.path)).requests.map((x) => x.description), ['Dryer will not start']);
  await tp.revokeTenantLink(t.scope, { lease_id: e.a.id });
  r = await post(`tenant:${link.token}`, 'Porch step is loose');
  assert.equal(r.statusCode, 200);
  const loose = await one('SELECT unit_id, lease_id FROM pm_requests WHERE description=?', ['Porch step is loose']);
  assert.deepEqual([loose.unit_id, Number(loose.lease_id)], [null, 0], 'a revoked link files an unplaced request');
});

test('renewal: a pending offer shows on its own lease\'s portal only, with its document; Sign opens a signing link for the first tenant; once signed it disappears', async () => {
  const t = await tenant();
  const e = await estate(t);
  const mi = await insp.scheduleInspection(t.scope, { unit_id: e.units[0].id, kind: 'move_in', lease_id: e.a.id });
  const up = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Renewal-offer.pdf') });
  const docId = Number(up.ids[0]);
  const offer = await ls.offerRenewal(t.scope, { lease_id: e.a.id, end_on: '2028-08-31', rent: '1300', document_id: docId });
  const la = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  const lb = await tp.createTenantLink(t.scope, { lease_id: e.b.id });
  const b0 = anon();
  const va = await json(b0, la.path);
  assert.deepEqual([va.renewal.lease_id, va.renewal.start_on, va.renewal.end_on, va.renewal.rent_cents], [offer.id, '2027-09-01', '2028-08-31', 130000]);
  assert.equal((await json(b0, lb.path)).renewal, null, 'another lease never sees it');
  assert.equal((await b0.get(va.renewal.document_url)).statusCode, 200);
  assert.equal((await b0.get(`${lb.path}/doc/${docId}`)).statusCode, 404);
  const s = await b0.post(`${la.path}/renewal/sign?format=json`, {});
  assert.equal(s.statusCode, 200, s.body.slice(0, 300));
  const url = s.json().url;
  assert.match(url, /^\/sign\/[A-Za-z0-9_-]{43}$/);
  const row = await one('SELECT signer_name, status, created_by FROM field_document_sign_requests WHERE document_id=? ORDER BY id DESC LIMIT 1', [docId]);
  assert.deepEqual([row.signer_name, row.status, row.created_by], ['Rita Renter', 'pending', null]);
  assert.equal((await b0.post(`${lb.path}/renewal/sign?format=json`, {})).statusCode, 404, 'no offer on lease B');
  await signing.signPublic(url.slice('/sign/'.length), { typed_name: 'Rita Renter', agree: '1', png: PNG_1PX });
  assert.equal((await json(b0, la.path)).renewal, null, 'signed: the offer is gone');
  assert.equal((await b0.post(`${la.path}/renewal/sign?format=json`, {})).statusCode, 404);
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='document' AND said LIKE '%tenant portal%'", [mi.job_id]), 'the Job Log says where the signing link came from');
});

test('the portal routes: a malformed, owner or revoked token is 404 on every route; a POST is limited per token; nothing is sent', async () => {
  const t = await tenant();
  const e = await estate(t);
  const link = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  const b0 = anon();
  for (const bad of ['nothex', 'a'.repeat(32)]) {
    for (const p of ['', '/doc/1', '/thumb/1']) assert.equal((await b0.get(`/share/tenant/${bad}${p}`)).statusCode, 404, `${bad}${p}`);
    assert.equal((await b0.post(`/share/tenant/${bad}/inspection`, { inspection_id: '1', item_id: '1', done: '1' })).statusCode, 404);
  }
  let last;
  for (let i = 0; i <= TENANT_POSTS_PER_MIN; i++) last = await b0.post(`${link.path}/inspection?format=json`, { inspection_id: '999999', item_id: '1', done: '1' });
  assert.equal(last.statusCode, 429, 'the per-token limit');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages')).n), 0, 'nothing is sent');
});

test('review fix: a lease in notice never lists the next tenant\'s documents, and once it ends its link is dead on every route', async () => {
  const t = await tenant();
  const e = await estate(t);
  const mi = await insp.scheduleInspection(t.scope, { unit_id: e.units[0].id, kind: 'move_in', lease_id: e.a.id });
  const rita = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Rita-move-in.pdf') });
  // The upload stamp is now. The tenancy window runs from the lease start through the day
  // after move-out (2026-11-30), so pin this file inside that window.
  await q("UPDATE field_documents SET created_at='2026-11-15 12:00:00' WHERE id=?", [rita.ids[0]]);
  const link = await tp.createTenantLink(t.scope, { lease_id: e.a.id });
  await ls.giveNotice(t.scope, { lease_id: e.a.id, move_out_on: '2026-11-30' });
  // The next tenant's signed lease, uploaded while Rita is in notice and set as Dana's document.
  const dana = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Dana-signed-lease.pdf') });
  await ls.updateLease(t.scope, { lease_id: e.draft.id, document_id: String(dana.ids[0]) });
  // Inside Rita's window (lease start 2026-09-01 through the day after move-out). The date
  // filter would show it; only the other-lease document guard keeps it off this page.
  await q("UPDATE field_documents SET created_at='2026-11-20 12:00:00' WHERE id=?", [dana.ids[0]]);
  // A report filed on the unit's job after Rita's move-out day.
  const later = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'customer', file: pdf('Dana-move-in.pdf') });
  await q("UPDATE field_documents SET created_at='2026-12-02 12:00:00' WHERE id=?", [later.ids[0]]);
  const b0 = anon();
  const vm = await json(b0, link.path);
  assert.equal(vm.lease.status, 'notice');
  assert.deepEqual(vm.documents.map((d) => d.name), ['Rita-move-in.pdf'], 'only this tenancy, never the next one');
  for (const id of [dana.ids[0], later.ids[0]]) assert.equal((await b0.get(`${link.path}/doc/${id}`)).statusCode, 404, `doc ${id}`);
  await ls.endLease(t.scope, { lease_id: e.a.id });
  assert.equal(await tp.readTenantLink(link.token), null, 'ending the lease turns its link off');
  for (const p of ['', `/doc/${dana.ids[0]}`, '/thumb/1']) assert.equal((await b0.get(`${link.path}${p}`)).statusCode, 404, `ended: ${p || 'page'}`);
  // A link that was never revoked (made before this fix) still dies with its lease.
  await q('UPDATE pm_portal_links SET revoked_at=NULL WHERE token_hash=?', [crypto.createHash('sha256').update(link.token).digest('hex')]);
  assert.equal(await tp.readTenantLink(link.token), null, 'an ended lease has no portal');
  assert.equal((await b0.get(link.path)).statusCode, 404);
});
