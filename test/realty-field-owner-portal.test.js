// test/realty-field-owner-portal.test.js — realty field RF3 (spec "Tests", realty-field-owner-portal): a revoked token is
// 404; the owner sees only owned properties; no tenant contact details; a new link revokes the old; the intake link for
// an owned property creates a request on that property and no other; approve and decline from the portal; rate limits.
// Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-owner-portal-'));
process.env.FILE_STORAGE_DIR = STORE;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const wo = await import('../src/field/work-orders.js');
const pm = await import('../src/pm/properties.js');
const mr = await import('../src/pm/requests.js');
const ap = await import('../src/pm/approvals.js');
const op = await import('../src/pm/portal.js');
const photos = await import('../src/field/photos.js');
const share = await import('../src/field/share.js');
const docs = await import('../src/field/documents.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-portal@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A member login with its own field role; scope() is a fresh object per call.
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
// Two properties: a duplex (A, B) owned by Olive Owner and a cottage (Main) owned by Cal Cottageowner; a tenant on unit A.
async function estate(t) {
  const duplex = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const olive = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: duplex.id, contact_id: olive.id, pct: '100' });
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage', address_line1: '7 Sample Way', city: 'Richmond', state: 'KY' });
  const cal = await contact(t, 'Cal Cottageowner');
  await pm.addOwner(t.scope, { property_id: cottage.id, contact_id: cal.id, pct: '100' });
  const units = (await pm.readProperty(t.scope, duplex.id)).units;
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const rita = await crm.createContactTx(t.scope, { name: 'Rita Renter', email: 'rita.renter@example.com', phone: '555-0100' });
  await pm.addContactRole(t.scope, { property_id: duplex.id, unit_id: units[0].id, contact_id: rita.id, role: 'tenant' });
  return { duplex, olive, cottage, cal, units, cu, rita };
}
const anon = () => createBrowser(app);

test('links: only a live contact owner gets one; a new link revokes the old; revoke makes it unreadable; the property page makes and turns it off with properties.edit and money.view', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, cal, rita } = await estate(t);
  await assert.rejects(op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: rita.id }), { statusCode: 404 }, 'a tenant is not an owner');
  await assert.rejects(op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: cal.id }), { statusCode: 404 }, 'the other property\'s owner is not this one\'s');
  await assert.rejects(op.revokeOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id }), { statusCode: 404, message: /no live portal link/ });
  const first = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  assert.match(first.token, /^[a-f0-9]{32}$/);
  assert.equal(first.path, `/share/owner/${first.token}`);
  assert.ok(await op.readOwnerLink(first.token));
  const second = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  assert.notEqual(second.token, first.token);
  assert.equal(await op.readOwnerLink(first.token), null, 'a new link revokes the old');
  assert.deepEqual((await op.ownerLinksFor(t.scope, duplex.id)).map((l) => [l.contact_id, l.token_hint, l.token, l.path]), [[olive.id, second.token.slice(-6), undefined, null]], 'the list holds the last six characters, not a working address');
  assert.deepEqual(await op.ownerLinksFor(t.scope, cottage.id), []);
  for (const bad of ['', 'nope', first.token.slice(0, 31), 'Z'.repeat(32)]) assert.equal(await op.readOwnerLink(bad), null);
  await op.revokeOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  assert.equal(await op.readOwnerLink(second.token), null, 'revoke makes it 404');
  assert.deepEqual(await op.ownerLinksFor(t.scope, duplex.id), []);
  // The property page: the owner row offers the link, the section shows it, turn off works; the guard is properties.edit + money.view.
  const json = `/pm/property?format=json&project=${t.projectId}`;
  let r = await t.b.post(json, { action: 'owner-link', id: String(duplex.id), contact_id: String(olive.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const made = r.json().result;
  assert.match(made.path, /^\/share\/owner\/[a-f0-9]{32}$/);
  let x = (await t.b.get(`${json}&id=${duplex.id}`)).json();
  assert.deepEqual(x.extra.owner_links.map((l) => [l.contact_id, l.token_hint]), [[olive.id, made.token.slice(-6)]]);
  assert.equal(x.extra.owner_portal_allowed, true);
  r = await t.b.get(`/pm/property?project=${t.projectId}&id=${duplex.id}`);
  assert.match(r.body, /Owner portal/);
  assert.ok(r.body.includes(made.token.slice(-6)) && !r.body.includes(made.path), 'the page names the live link by its last six characters only');
  assert.match(r.body, /Owner portal link/);
  const noMoney = await member(t, 'nomoney@example.com', ['properties.view', 'properties.edit']);
  r = await noMoney.b.post(json, { action: 'owner-link', id: String(duplex.id), contact_id: String(olive.id) });
  assert.equal(r.statusCode, 403);
  x = (await noMoney.b.get(`${json}&id=${duplex.id}`)).json();
  assert.deepEqual([x.extra.owner_portal_allowed, x.extra.owner_links], [false, []]);
  assert.doesNotMatch((await noMoney.b.get(`/pm/property?project=${t.projectId}&id=${duplex.id}`)).body, /share\/owner\//);
  const noEdit = await member(t, 'noedit@example.com', ['properties.view', 'money.view']);
  r = await noEdit.b.post(json, { action: 'owner-link-off', id: String(duplex.id), contact_id: String(olive.id) });
  assert.equal(r.statusCode, 403);
  assert.ok(await op.readOwnerLink(made.token), 'still live');
  r = await t.b.post(`/pm/property?project=${t.projectId}`, { action: 'owner-link-off', id: String(duplex.id), contact_id: String(olive.id) });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/pm/property?project=${t.projectId}&id=${duplex.id}&saved=owner-link-off`);
  assert.equal(await op.readOwnerLink(made.token), null);
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='maintenance'", [t.projectId]);
  assert.ok(log.some((l) => /Owner portal link made for Olive Owner/.test(l.said)) && log.some((l) => /turned off/.test(l.said)));
  assert.ok(log.every((l) => !/[a-f0-9]{32}/.test(l.said)), 'no token in the Job Log');
});

test('the read model: only owned properties, their work orders with the owner\'s price and shared photos, this owner\'s approvals, the management agreement; never a tenant\'s contact details, instructions or another owner', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, cal, units, cu } = await estate(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Plumbing' });
  await mr.seedIntakeForm(t.scope);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Leak under the sink', category: 'plumbing', availability: 'Weekdays after 3', pets: 'One cat', contact_id: (await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.projectId, 'rita.renter@example.com'])).id });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '180' });
  const c = await mr.createRequest(t.scope, { unit_id: cu.id, description: 'Cottage roof', category: 'roofing' });
  const wc = await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '900' });
  const maker = await member(t, 'maker@example.com', ['properties.view', 'properties.edit', 'money.view']); // no documents.view
  const link = await op.readOwnerLink((await op.createOwnerLink(maker.scope(), { property_id: duplex.id, contact_id: olive.id })).token);
  const v = await op.ownerView(link);
  assert.equal(v.owner_name, 'Olive Owner');
  assert.deepEqual(v.properties.map((p) => [p.id, p.name, p.units, p.open_requests]), [[duplex.id, 'Sample Duplex', 2, 1]]);
  assert.match(v.properties[0].report_url, new RegExp(`/f/[a-f0-9]{64}\\?owner=${link.token}&property=${duplex.id}$`));
  assert.deepEqual(v.work_orders.map((w) => [w.id, w.property_name, w.unit_label, w.crew_name, w.nte_cents, w.approval, w.photos]), [[wa.work_order_id, 'Sample Duplex', 'A', 'Sample Plumbing', 18000, 'pending', []]]);
  assert.deepEqual(v.approvals.map((x) => [x.work_order_id, x.amount_cents, x.status, x.post_url]), [[wa.work_order_id, 18000, 'pending', `/share/owner/${link.token}/approval/${v.approvals[0].id}`]]);
  const text = JSON.stringify(v);
  assert.doesNotMatch(text, /Rita|rita\.renter|555-0100|Weekdays after 3|One cat|Cottage|Cal /, 'no tenant details, no instructions, no other property or owner');
  assert.ok(v.work_orders.every((workOrder) => workOrder.nte_cents !== 90000), 'the other property\'s $900 price is not exposed');
  assert.equal(v.documents, undefined, 'the section is omitted when the maker does not hold documents.view');
  // Documents: the management agreement and customer-access job documents, only while the maker holds documents.view
  // (the workspace owner holds every permission, so the section appears for a link the owner made).
  const ownerMade = await op.readOwnerLink((await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id })).token);
  assert.deepEqual((await op.ownerView(ownerMade)).documents, [], 'the owner-made link lists documents (none yet)');
  // An ended share: the property leaves the portal; the link reads but shows nothing.
  const share = (await pm.readProperty(t.scope, duplex.id)).owners[0];
  await pm.endOwnership(t.scope, { property_id: duplex.id, ownership_id: share.id });
  const after = await op.ownerView(ownerMade);
  assert.deepEqual([after.properties, after.work_orders], [[], []]);
  assert.equal(after.approvals.length, 1, 'a decision already asked stays visible');
  assert.equal(await op.ownerThumb(ownerMade, 1), null);
  assert.equal(await op.ownerDocument(ownerMade, 1), null);
  assert.equal((await mr.readRequest(t.scope, c.id)).wo.nte_cents, 90000, 'the cottage is untouched');
  assert.ok(cal.id && wc.work_order_id && ap.APPROVAL_LABELS.pending && crypto.randomBytes && anon);
});

test('the portal page: owned properties, work orders and prices, the approvals to answer; approve from the portal unlocks, decline cancels with the note, each logged on the job', async () => {
  const t = await tenant();
  const { duplex, olive, units } = await estate(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Plumbing' });
  await mr.seedIntakeForm(t.scope);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Leak under the sink', category: 'plumbing', availability: 'Weekdays after 3' });
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Bad outlet', category: 'electrical' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '180' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, nte: '95' });
  const { token } = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  const b0 = anon();
  let r = await b0.get(`/share/owner/${token}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(r.headers['x-robots-tag'], 'noindex');
  for (const re of [/Sample Duplex/, /Olive Owner/, /Plumbing: Sample Duplex, unit A/, /180\.00/, /95\.00/, /Report a problem/, /Waiting on you/, /name="decision" value="approve"/, /Sample Plumbing/]) assert.match(r.body, re);
  assert.doesNotMatch(r.body, /Rita|rita\.renter|555-0100|Weekdays after 3|Cottage|Cal Cottageowner/, 'no tenant details, no other property');
  const v = (await b0.get(`/share/owner/${token}?format=json`)).json();
  assert.deepEqual(v.properties.map((p) => p.id), [duplex.id]);
  assert.equal(Number((await one('SELECT views FROM pm_portal_links WHERE token_hash=?', [crypto.createHash('sha256').update(token).digest('hex')])).views), 1, 'the HTML view counts; JSON does not');
  const pa = v.approvals.find((x) => x.work_order_id === wa.work_order_id); const pb = v.approvals.find((x) => x.work_order_id === wb.work_order_id);
  // Approve from the portal.
  r = await b0.post(pa.post_url, { decision: 'approve', note: 'Fine by me' });
  assert.equal(r.statusCode, 303, r.body.slice(0, 300));
  assert.equal(r.headers.location, `/share/owner/${token}?saved=approved`);
  assert.deepEqual([(await one('SELECT approval FROM field_work_orders WHERE id=?', [wa.work_order_id])).approval, (await mr.readRequest(t.scope, a.id)).status], ['approved', 'triaged']);
  await wo.setWorkOrderStatus(t.scope, { work_order_id: wa.work_order_id, status: 'dispatched' });
  r = await b0.get(`/share/owner/${token}?saved=approved`);
  assert.match(r.body, /Thank you/);
  assert.match(r.body, /Answered/);
  // Decline from the portal (JSON answer).
  r = await b0.post(`${pb.post_url}?format=json`, { decision: 'decline', note: 'Please get another quote' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual(r.json(), { id: pb.id, work_order_id: wb.work_order_id, status: 'declined' });
  const wbRow = await one('SELECT status, approval, status_note FROM field_work_orders WHERE id=?', [wb.work_order_id]);
  assert.deepEqual([wbRow.status, wbRow.approval, wbRow.status_note], ['canceled', 'declined', 'Declined by the owner: Please get another quote']);
  const rb = await mr.readRequest(t.scope, b.id);
  assert.deepEqual([rb.status, rb.work_order_id], ['triaged', null]);
  const rows = await q('SELECT status, via, decided_note FROM pm_owner_approvals WHERE work_order_id IN (?,?) ORDER BY id', [wa.work_order_id, wb.work_order_id]);
  assert.deepEqual(rows.map((x) => [x.status, x.via, x.decided_note]), [['approved', 'portal', 'Fine by me'], ['declined', 'portal', 'Please get another quote']]);
  const log = await q("SELECT job_id, said FROM field_log WHERE project_id=? AND kind='maintenance' AND said LIKE '%on the owner portal%'", [t.projectId]);
  assert.equal(log.length, 2);
  assert.ok(log.every((l) => Number(l.job_id) === wa.job_id), 'logged on the standing job');
  assert.ok(log.every((l) => !/\$|180|9500|18000/.test(l.said)), 'no amount in the Job Log');
  assert.equal((await q("SELECT action FROM crm_activity WHERE project_id=? AND action IN ('pm.approval.approved','pm.approval.declined')", [t.projectId])).length, 2);
  assert.deepEqual((await ap.listApprovals(t.scope)).map((x) => [x.status, x.via]), [['declined', 'portal'], ['approved', 'portal']], 'staff see the answers on Owner approvals');
  // A bad decision re-renders the page with the message; nothing changes.
  const c = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Third', category: 'plumbing' });
  await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '20' });
  const pc = (await b0.get(`/share/owner/${token}?format=json`)).json().approvals.find((x) => x.status === 'pending');
  r = await b0.post(pc.post_url, { decision: 'later' });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /Say approve or decline/);
  assert.equal((await ap.readApproval(t.scope, pc.id)).status, 'pending');
});

test('the portal routes: a revoked or foreign token is 404 everywhere; an approval of another owner is 404; a decided one is 409; a POST is limited per token', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, cal, units, cu } = await estate(t);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Duplex job' });
  const c = await mr.createRequest(t.scope, { unit_id: cu.id, description: 'Cottage job' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, nte: '30' });
  await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '40' });
  const olives = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  const cals = await op.createOwnerLink(t.scope, { property_id: cottage.id, contact_id: cal.id });
  const b0 = anon();
  const mine = (await b0.get(`/share/owner/${olives.token}?format=json`)).json().approvals[0];
  const theirs = (await b0.get(`/share/owner/${cals.token}?format=json`)).json().approvals[0];
  assert.notEqual(mine.id, theirs.id);
  let r = await b0.post(`/share/owner/${olives.token}/approval/${theirs.id}?format=json`, { decision: 'approve' });
  assert.equal(r.statusCode, 404, "another owner's approval through my token");
  assert.equal((await ap.readApproval(t.scope, theirs.id)).status, 'pending');
  assert.equal((await b0.post(`/share/owner/${olives.token}/approval/${mine.id}?format=json`, { decision: 'approve' })).statusCode, 200);
  r = await b0.post(`/share/owner/${olives.token}/approval/${mine.id}?format=json`, { decision: 'decline' });
  assert.equal(r.statusCode, 409, 'decided once');
  assert.equal((await one('SELECT approval FROM field_work_orders WHERE id=?', [wa.work_order_id])).approval, 'approved');
  await op.revokeOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  for (const path of [`/share/owner/${olives.token}`, `/share/owner/${olives.token}?format=json`, `/share/owner/${olives.token}/thumb/1`, `/share/owner/${olives.token}/doc/1`]) {
    r = await b0.get(path);
    assert.equal(r.statusCode, 404, path);
    assert.doesNotMatch(r.body, /Sample Duplex|Olive/);
  }
  assert.equal((await b0.post(`/share/owner/${olives.token}/approval/${mine.id}`, { decision: 'approve' })).statusCode, 404);
  assert.equal((await b0.get(`/share/owner/${'0'.repeat(32)}`)).statusCode, 404);
  assert.equal((await b0.get('/share/owner/not-a-token')).statusCode, 404);
  assert.equal((await b0.get(`/share/owner/${cals.token}/thumb/999999`)).statusCode, 404);
  assert.equal((await b0.get(`/share/owner/${cals.token}/doc/999999`)).statusCode, 404);
  // The POST limiter: per token, in process memory, OWNER_POSTS_PER_MIN per minute, then 429 with Retry-After.
  const { resetRateLimits } = await import('../src/api/keys.js');
  const { OWNER_POSTS_PER_MIN, portalRate } = await import('../src/routes/pm-share.js');
  resetRateLimits();
  for (let i = 1; i <= OWNER_POSTS_PER_MIN; i += 1) assert.equal(portalRate(cals.token).ok, true, `post ${i} allowed`);
  assert.equal(portalRate(cals.token).ok, false, 'the next one is refused');
  assert.equal(portalRate(olives.token).ok, true, 'another token has its own count');
  resetRateLimits();
  let limited = 0; let last;
  for (let i = 0; i <= OWNER_POSTS_PER_MIN; i += 1) { last = await b0.post(`/share/owner/${cals.token}/approval/${theirs.id}?format=json`, { decision: 'later' }); if (last.statusCode === 429) limited += 1; }
  assert.equal(limited, 1, `${OWNER_POSTS_PER_MIN} bad posts answer 400, the next 429`);
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers['retry-after']) >= 1);
  assert.equal((await ap.readApproval(t.scope, theirs.id)).status, 'pending');
  resetRateLimits();
  // A token that is not 32 hex is refused before it is counted: no per-token window is opened for it, however many come.
  for (let i = 0; i <= OWNER_POSTS_PER_MIN; i += 1) assert.equal((await b0.post(`/share/owner/not-a-token-${i}/approval/${theirs.id}?format=json`, { decision: 'approve' })).statusCode, 404, `malformed token ${i}`);
  assert.equal(portalRate('not-a-token-0').remaining, OWNER_POSTS_PER_MIN - 1, 'the malformed token opened no window');
  resetRateLimits();
});

test('the intake link for an owned property files a request on that property and no other; a single unit is placed; an unowned, revoked, archived, foreign or ended property files an unplaced request', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, cal, units } = await estate(t);
  const form = await mr.seedIntakeForm(t.scope);
  const olives = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  const cals = await op.createOwnerLink(t.scope, { property_id: cottage.id, contact_id: cal.id });
  const b0 = anon();
  const hidden = (v) => `<input type="hidden" name="q_unit_ref" value="${v}">`;
  let r = await b0.get(`/f/${form.token}?owner=${olives.token}&property=${duplex.id}`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.includes(hidden(`owner:${olives.token}:${duplex.id}`)), 'the owner reference rides in the hidden question');
  assert.doesNotMatch(r.body, /Sample Duplex|Olive/, 'the form page names nothing');
  r = await b0.get(`/f/${form.token}?owner=${olives.token}&property=abc`);
  assert.ok(r.body.includes(hidden('')));
  const urlenc = { 'content-type': 'application/x-www-form-urlencoded' };
  const post = (ref, description) => b0.post(`/f/${form.token}`, new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Olive Owner', email: 'olive.owner@example.com', q_unit_ref: ref, q_description: description }).toString(), urlenc);
  // Owned, two units: on the property, no unit yet, reporter = the owner contact; staff place the unit.
  r = await post(`owner:${olives.token}:${duplex.id}`, 'Gutters overflow');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  let req = await one('SELECT id, unit_id, property_id, contact_id, status FROM pm_requests WHERE project_id=? AND description=?', [t.projectId, 'Gutters overflow']);
  assert.deepEqual([req.unit_id, Number(req.property_id), Number(req.contact_id), req.status], [null, duplex.id, olive.id, 'new']);
  const read = await mr.readRequest(t.scope, req.id);
  assert.deepEqual([read.property_name, read.unit_id, read.contact_name], ['Sample Duplex', null, 'Olive Owner']);
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: req.id }), { statusCode: 409, message: /Place this request/ });
  assert.equal((await t.b.get(`/pm/maintenance?format=json&project=${t.projectId}`)).json().kpis.find((k) => k.label === 'Not placed').value, 1);
  assert.match((await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${req.id}`)).body, /Sample Duplex, no unit yet/);
  await mr.triageRequest(t.scope, { request_id: req.id, unit_id: units[1].id });
  assert.equal((await mr.readRequest(t.scope, req.id)).unit_label, 'B');
  // Owned, one unit: placed on it.
  r = await post(`owner:${cals.token}:${cottage.id}`, 'Porch light');
  assert.equal(r.statusCode, 200);
  req = await one('SELECT unit_id, property_id, contact_id FROM pm_requests WHERE project_id=? AND description=?', [t.projectId, 'Porch light']);
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  assert.deepEqual([Number(req.unit_id), Number(req.property_id), Number(req.contact_id)], [cu.id, cottage.id, cal.id]);
  // Not owned, a revoked link, an archived property, another project's property, an unknown link: unplaced, in this project only.
  const other = await tenant('pm-portal-other@example.com');
  const foreign = await pm.createProperty(other.scope, { name: 'Other Home' });
  const old = await pm.createProperty(t.scope, { name: 'Old Home' });
  await pm.addOwner(t.scope, { property_id: old.id, contact_id: olive.id, pct: '100' });
  await pm.archiveProperty(t.scope, { property_id: old.id });
  const revoked = cals.token;
  await op.createOwnerLink(t.scope, { property_id: cottage.id, contact_id: cal.id }); // turns cals off
  const before = Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [t.projectId])).n);
  const cases = [[`owner:${olives.token}:${cottage.id}`, 'not owned'], [`owner:${revoked}:${cottage.id}`, 'revoked link'], [`owner:${olives.token}:${old.id}`, 'archived'], [`owner:${olives.token}:${foreign.id}`, 'foreign'], [`owner:${'0'.repeat(32)}:${duplex.id}`, 'unknown link']];
  for (const [ref, what] of cases) {
    r = await post(ref, `Case ${what}`);
    assert.equal(r.statusCode, 200, what);
    const row = await one('SELECT unit_id, property_id FROM pm_requests WHERE project_id=? AND description=?', [t.projectId, `Case ${what}`]);
    assert.deepEqual([row.unit_id, row.property_id], [null, null], `${what}: unplaced`);
  }
  // An ended share: the same live link, but the property is no longer held.
  const share = (await pm.readProperty(t.scope, duplex.id)).owners[0];
  await pm.endOwnership(t.scope, { property_id: duplex.id, ownership_id: share.id });
  r = await post(`owner:${olives.token}:${duplex.id}`, 'Case ended share');
  const endedRow = await one('SELECT unit_id, property_id FROM pm_requests WHERE project_id=? AND description=?', [t.projectId, 'Case ended share']);
  assert.deepEqual([endedRow.unit_id, endedRow.property_id], [null, null]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [t.projectId])).n), before + 6);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [other.projectId])).n), 0, 'never in the other project');
  // A refused post keeps the owner reference hidden in the re-rendered form.
  r = await b0.post(`/f/${form.token}`, new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Olive Owner', email: '', q_unit_ref: `owner:${olives.token}:${duplex.id}`, q_description: 'Again' }).toString(), urlenc);
  assert.equal(r.statusCode, 400);
  assert.ok(r.body.includes(hidden(`owner:${olives.token}:${duplex.id}`)));
});

test('a sold property: the former owner\'s live link can neither approve nor decline the price that was waiting, and the buyer\'s work order is untouched (RF3 review)', async () => {
  const t = await tenant();
  const { duplex, olive, units } = await estate(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Plumbing' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Leak under the sink', category: 'plumbing' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '750' });
  const { token } = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  const b0 = anon();
  const pending = (await b0.get(`/share/owner/${token}?format=json`)).json().approvals[0];
  assert.equal(pending.status, 'pending');
  const share = (await pm.readProperty(t.scope, duplex.id)).owners[0];
  await pm.endOwnership(t.scope, { property_id: duplex.id, ownership_id: share.id });
  const bea = await contact(t, 'Bea Buyer');
  await pm.addOwner(t.scope, { property_id: duplex.id, contact_id: bea.id, pct: '100' });
  assert.ok(await op.readOwnerLink(token), 'the old link still reads');
  const seen = (await b0.get(`/share/owner/${token}?format=json`)).json().approvals;
  assert.deepEqual(seen.map((x) => x.status), ['expired'], 'no longer something to answer');
  for (const decision of ['decline', 'approve']) {
    const r = await b0.post(`${pending.post_url}?format=json`, { decision, note: 'no' });
    assert.equal(r.statusCode, 409, decision);
  }
  const row = await one('SELECT status, approval FROM field_work_orders WHERE id=?', [wa.work_order_id]);
  assert.deepEqual([row.status, row.approval], ['draft', 'pending'], 'the buyer\'s work order is neither canceled nor unlocked');
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'waiting_owner');
  assert.deepEqual((await ap.listApprovals(t.scope, { status: 'pending' })).map((x) => [x.owner_contact_id, x.amount_cents]), [[bea.id, 75000]], 'the buyer is asked instead');
});

test('a properties.assigned_only login cannot make or read the link of an owner who also owns a property it may not see; it can still turn the link off (RF3 review)', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, cal } = await estate(t);
  // Olive buys the cottage too.
  const calShare = (await pm.readProperty(t.scope, cottage.id)).owners[0];
  await pm.endOwnership(t.scope, { property_id: cottage.id, ownership_id: calShare.id });
  await pm.addOwner(t.scope, { property_id: cottage.id, contact_id: olive.id, pct: '100' });
  const c = await mr.createRequest(t.scope, { unit_id: (await pm.readProperty(t.scope, cottage.id)).units[0].id, description: 'Cottage roof', category: 'roofing' });
  await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '900' });
  const m = await member(t, 'listed-portal@example.com', ['properties.view', 'properties.edit', 'money.view', 'properties.assigned_only']);
  await pm.setRoleProperties(t.scope, { role_id: m.roleId, property_ids: [duplex.id] });
  await assert.rejects(op.createOwnerLink(m.scope(), { property_id: duplex.id, contact_id: olive.id }), { statusCode: 403, message: /also owns a property/ });
  const json = `/pm/property?format=json&project=${t.projectId}`;
  let r = await m.b.post(json, { action: 'owner-link', id: String(duplex.id), contact_id: String(olive.id) });
  assert.equal(r.statusCode, 403, r.body.slice(0, 300));
  // A link someone else made is not handed to the restricted login.
  const made = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  assert.deepEqual(await op.ownerLinksFor(m.scope(), duplex.id), []);
  const x = (await m.b.get(`${json}&id=${duplex.id}`)).json();
  assert.deepEqual(x.extra.owner_links, []);
  assert.ok(!(await m.b.get(`/pm/property?project=${t.projectId}&id=${duplex.id}`)).body.includes(made.token), 'no token on the page');
  assert.deepEqual((await op.ownerLinksFor(t.scope, duplex.id)).map((l) => l.token_hint), [made.token.slice(-6)], 'the unrestricted owner still sees it');
  // Turning it off only narrows access, so the restricted login may do it.
  await op.revokeOwnerLink(m.scope(), { property_id: duplex.id, contact_id: olive.id });
  assert.equal(await op.readOwnerLink(made.token), null);
  // An owner whose every property is listed on the role: the link works as before.
  await pm.setRoleProperties(t.scope, { role_id: m.roleId, property_ids: [duplex.id, cottage.id] });
  const ok = await op.createOwnerLink(m.scope(), { property_id: duplex.id, contact_id: olive.id });
  assert.deepEqual((await op.ownerLinksFor(m.scope(), duplex.id)).map((l) => l.token_hint), [ok.token.slice(-6)]);
  assert.ok(cal.id);
});

test('photos and documents with data: only shared photos of owned jobs, the management agreement and customer-access job documents are listed and served; nothing else (RF3 review)', async () => {
  const t = await tenant();
  const { duplex, olive, cottage, units, cu } = await estate(t);
  const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Leak under the sink', category: 'plumbing' });
  const c = await mr.createRequest(t.scope, { unit_id: cu.id, description: 'Cottage roof', category: 'roofing' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, nte: '180' });
  const wc = await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '90' });
  const photo = async (jobId, caption) => (await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: jobId, stage: 'before', caption, thumb: JPEG, mime: 'image/jpeg', taken_at: '2026-10-01T15:00:00Z' })).id;
  const shared = await photo(wa.job_id, 'Shared'); const unshared = await photo(wa.job_id, 'Not shared'); const cottagePhoto = await photo(wc.job_id, 'Cottage');
  await share.createShareLink(t.scope, { kind: 'gallery', job_id: wa.job_id, photo_ids: [shared], title: 'Duplex sink' });
  await share.createShareLink(t.scope, { kind: 'gallery', job_id: wc.job_id, photo_ids: [cottagePhoto], title: 'Cottage roof' });
  const file = (name) => ({ upload: true, filename: name, mimetype: 'text/plain', buffer: Buffer.from(`Sample text of ${name}`) });
  const up = async (input) => (await docs.uploadDocument(t.scope, input)).ids[0];
  const agreement = await up({ file: file('agreement.txt'), access: 'team' });
  const customerDoc = await up({ job_id: wa.job_id, file: file('invoice-note.txt'), access: 'customer' });
  const teamDoc = await up({ job_id: wa.job_id, file: file('crew-notes.txt'), access: 'team' });
  const cottageDoc = await up({ job_id: wc.job_id, file: file('cottage-note.txt'), access: 'customer' });
  const cottageAgreement = await up({ file: file('cottage-agreement.txt'), access: 'team' });
  await pm.updateProperty(t.scope, { property_id: duplex.id, mgmt_document_id: agreement });
  await pm.updateProperty(t.scope, { property_id: cottage.id, mgmt_document_id: cottageAgreement });
  const { token } = await op.createOwnerLink(t.scope, { property_id: duplex.id, contact_id: olive.id });
  const link = await op.readOwnerLink(token);
  const v = await op.ownerView(link);
  const w = v.work_orders.find((x) => x.id === wa.work_order_id);
  assert.deepEqual(w.photos, [{ id: shared, thumb_url: `/share/owner/${token}/thumb/${shared}` }], 'only the photo in a live share link');
  assert.deepEqual(v.work_orders.map((x) => x.id), [wa.work_order_id], 'no cottage work order');
  assert.deepEqual(v.documents.map((d) => [d.id, d.name, d.url]).sort((x, y) => x[0] - y[0]), [[agreement, 'agreement.txt', `/share/owner/${token}/doc/${agreement}`], [customerDoc, 'invoice-note.txt', `/share/owner/${token}/doc/${customerDoc}`]]);
  const b0 = anon();
  let r = await b0.get(`/share/owner/${token}/thumb/${shared}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /image\/jpeg/);
  for (const id of [unshared, cottagePhoto]) assert.equal((await b0.get(`/share/owner/${token}/thumb/${id}`)).statusCode, 404, `photo ${id}`);
  for (const id of [agreement, customerDoc]) {
    r = await b0.get(`/share/owner/${token}/doc/${id}`);
    assert.equal(r.statusCode, 200, `doc ${id}`);
    assert.match(r.body, /Sample text of/);
  }
  for (const id of [teamDoc, cottageDoc, cottageAgreement]) assert.equal((await b0.get(`/share/owner/${token}/doc/${id}`)).statusCode, 404, `doc ${id}`);
  const page = (await b0.get(`/share/owner/${token}`)).body;
  assert.ok(page.includes(`/share/owner/${token}/thumb/${shared}`) && page.includes('agreement.txt') && page.includes('invoice-note.txt'));
  assert.ok(!page.includes('crew-notes.txt') && !page.includes('cottage-note.txt'));
  // Made by a login without documents.view: the section and the downloads are gone; the photos stay.
  const maker = await member(t, 'nodocs@example.com', ['properties.view', 'properties.edit', 'money.view']);
  const other = await op.readOwnerLink((await op.createOwnerLink(maker.scope(), { property_id: duplex.id, contact_id: olive.id })).token);
  const ov = await op.ownerView(other);
  assert.equal(ov.documents, undefined);
  assert.deepEqual(ov.work_orders[0].photos.map((p) => p.id), [shared]);
  assert.equal((await b0.get(`/share/owner/${other.token}/doc/${agreement}`)).statusCode, 404);
  assert.equal((await b0.get(`/share/owner/${other.token}/thumb/${shared}`)).statusCode, 200);
});
