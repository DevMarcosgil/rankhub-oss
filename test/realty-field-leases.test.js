// test/realty-field-leases.test.js — realty field RF5 (spec "Tests", realty-field-leases): parties and roles; a rent step
// in force by date; the charge generator twice = one row per period; posting makes one invoice and stores document_id; a
// late fee is drafted only with fee and grace set; lease_expiring fires once. Plus the lease lifecycle, renewals, hand
// charges and the staff pages. Every name, address and email is a fake fixture; every amount is a made-up test figure.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-leases-'));
process.env.FILE_STORAGE_DIR = STORE;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const team = await import('../src/field/team.js');
const docs = await import('../src/field/documents.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const insp = await import('../src/pm/inspections.js');
const ls = await import('../src/pm/leases.js');
const ch = await import('../src/pm/charges.js');
const tt = await import('../src/crm/time-triggers.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-lease@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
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
// Property management set up (boards, starters, the request form), then a two-unit property (A, B) owned 100% by one owner.
async function duplex(t, { seed = true } = {}) {
  if (seed) await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
// An active lease on unit A with Rita as tenant, activated (for the generator) on `activatedOn`.
async function rented(t, { start_on = '2026-09-01', end_on = '2027-08-31', rent = '1250', deposit = '1250', due_day = '1', late_fee = '', grace_days = '', activatedOn = '2026-09-01' } = {}) {
  const d = await duplex(t);
  const rita = await crm.createContactTx(t.scope, { name: 'Rita Renter', email: 'rita.renter@example.com', phone: '555-0100' });
  const lease = await ls.createLease(t.scope, { unit_id: d.units[0].id, tenant_contact_id: rita.id, start_on, end_on, rent, deposit, due_day, late_fee, grace_days });
  await ls.activateLease(t.scope, { lease_id: lease.id });
  if (activatedOn) await q('UPDATE pm_leases SET activated_at=? WHERE id=?', [`${activatedOn} 12:00:00`, lease.id]);
  return { ...d, rita, lease };
}
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

test('vocabulary and the date rules: periods, due days clamped to the month, the rent step in force by date, the periods one run may make', () => {
  assert.deepEqual(ls.LEASE_STATUSES, ['draft', 'active', 'notice', 'ended']);
  assert.deepEqual(ls.LIVE_LEASE, ['active', 'notice']);
  assert.deepEqual(ls.PARTY_ROLES, ['tenant', 'cosigner', 'occupant']);
  assert.deepEqual(ch.CHARGE_KINDS, ['rent', 'fee', 'utility', 'late', 'chargeback', 'deposit']);
  assert.deepEqual(ch.HAND_KINDS, ['fee', 'utility', 'deposit']);
  assert.deepEqual(ch.CHARGE_STATUSES, ['draft', 'posted', 'void']);
  for (const k of ch.CHARGE_KINDS) assert.ok(ch.KIND_LABELS[k], `${k} has a label`);
  assert.equal(ls.periodOf('2026-11-03'), '2026-11');
  assert.equal(ls.nextPeriod('2026-12'), '2027-01');
  assert.equal(ls.dueOnFor('2026-11', 1), '2026-11-01');
  assert.equal(ls.dueOnFor('2027-02', 31), '2027-02-28');
  assert.equal(ls.dueOnFor('2028-02', 30), '2028-02-29');
  assert.equal(ls.addDays('2027-08-31', 1), '2027-09-01');
  assert.equal(ls.dueDayOf(''), 1);
  assert.equal(ls.dueDayOf('15'), 15);
  for (const bad of ['0', '32', '1.5', 'first']) assert.throws(() => ls.dueDayOf(bad), { statusCode: 400 }, bad);
  assert.equal(ls.graceDaysOf(''), null);
  assert.equal(ls.graceDaysOf('0'), 0);
  assert.throws(() => ls.graceDaysOf('40'), { statusCode: 400 });
  assert.equal(ls.bigCents('1,250.50', 'Rent'), 125050n);
  assert.equal(ls.bigCents('', 'Rent'), null);
  assert.throws(() => ls.bigCents('12.345', 'Rent'), { statusCode: 400 });
  const lease = { rent_cents: '125000', start_on: '2026-09-01', end_on: '2027-08-31', due_day: 1, activated_at: null };
  const steps = [{ effective_on: '2027-06-01', rent_cents: '135000' }, { effective_on: '2027-03-01', rent_cents: '130000' }];
  assert.equal(ls.rentInForce(lease, steps, '2027-02-28'), 125000n);
  assert.equal(ls.rentInForce(lease, steps, '2027-03-01'), 130000n);
  assert.equal(ls.rentInForce(lease, steps, '2027-07-01'), 135000n, 'the latest step on or before the day, whatever the order');
  assert.deepEqual(ls.rentPeriods({ ...lease, activated_at: '2026-10-15T16:00:00Z' }, '2026-11-03'), [{ period: '2026-10', due_on: '2026-10-01' }, { period: '2026-11', due_on: '2026-11-01' }], 'never before the month it went active');
  assert.deepEqual(ls.rentPeriods({ ...lease, start_on: '2026-09-15' }, '2026-10-20').map((p) => p.period), ['2026-10'], 'a due day before the start is not owed (no proration)');
  assert.deepEqual(ls.rentPeriods({ ...lease, end_on: '2026-10-31' }, '2027-01-05').map((p) => p.period), ['2026-09', '2026-10'], 'nothing after the end date');
  const long = ls.rentPeriods({ ...lease, start_on: '2020-01-01', end_on: null }, '2026-11-03');
  assert.deepEqual([long.length, long[0].period, long[23].period], [24, '2024-12', '2026-11'], 'at most the 24 latest periods in one run');
  assert.equal(ch.dollarsText(125000n), '1250.00');
  assert.equal(ch.dollarsText('5'), '0.05');
  assert.equal(ch.dollarsText(0n), '0.00');
});

test('a lease: drafted on a unit with its tenant; parties mirrored as people on the unit; rent steps by date; dates, rent, due day and grace checked; an unlisted property or another workspace cannot see it', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const cole = await contact(t, 'Cole Cosigner');
  const l = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: rita.id, start_on: '2026-09-01', end_on: '2027-08-31', rent: '1,250', deposit: '1250', due_day: '1' });
  assert.equal(l.status, 'draft');
  let r = await ls.readLease(t.scope, l.id, { today: '2026-10-05' });
  assert.deepEqual([r.unit_label, r.property_name, r.rent_cents, r.deposit_cents, r.due_day, r.late_fee_cents, r.grace_days, r.status_label, r.start_on, r.end_on, r.rent_in_force_cents],
    ['A', 'Sample Duplex', 125000, 125000, 1, null, null, 'Draft', '2026-09-01', '2027-08-31', 125000]);
  await ls.addParty(t.scope, { lease_id: l.id, contact_id: cole.id, role: 'cosigner' });
  await assert.rejects(ls.addParty(t.scope, { lease_id: l.id, contact_id: cole.id, role: 'occupant' }), { statusCode: 409, message: /already on this lease/ });
  await assert.rejects(ls.addParty(t.scope, { lease_id: l.id, contact_id: rita.id, role: 'landlord' }), { statusCode: 400 });
  r = await ls.readLease(t.scope, l.id);
  assert.deepEqual(r.parties.map((x) => [x.name, x.role]), [['Rita Renter', 'tenant'], ['Cole Cosigner', 'cosigner']]);
  assert.deepEqual((await pm.readUnit(t.scope, units[0].id)).people.map((x) => [x.name, x.role]), [['Cole Cosigner', 'cosigner'], ['Rita Renter', 'tenant']], 'the unit page lists them');
  await ls.addRentStep(t.scope, { lease_id: l.id, effective_on: '2027-03-01', rent: '1300' });
  await assert.rejects(ls.addRentStep(t.scope, { lease_id: l.id, effective_on: '2027-03-01', rent: '1350' }), { statusCode: 409, message: /already starts on 2027-03-01/ });
  await assert.rejects(ls.addRentStep(t.scope, { lease_id: l.id, effective_on: '2027-09-01', rent: '1350' }), { statusCode: 400, message: /inside the lease/ });
  r = await ls.readLease(t.scope, l.id, { today: '2027-04-01' });
  assert.deepEqual([r.steps.map((s) => [s.effective_on, s.rent_cents]), r.rent_in_force_cents], [[['2027-03-01', 130000]], 130000], 'the step in force by date');
  for (const [input, msg] of [
    [{ start_on: '2026-09-01', end_on: '2026-08-01', rent: '900' }, /before the start/],
    [{ start_on: '2026-09-01', rent: '' }, /Rent is required/],
    [{ start_on: '2026-09-01', rent: '0' }, /more than zero/],
    [{ start_on: '', rent: '900' }, /Start date is required/],
    [{ start_on: '2026-09-01', rent: '900', due_day: '40' }, /due day/],
    [{ start_on: '2026-09-01', rent: '900', late_fee: '50', grace_days: '40' }, /Grace days/],
  ]) await assert.rejects(ls.createLease(t.scope, { unit_id: units[1].id, ...input }), { statusCode: 400, message: msg });
  const listed = await member(t, 'listed-lease@example.com', ['properties.view', 'leases.view', 'leases.edit', 'properties.assigned_only']);
  await assert.rejects(ls.readLease(listed.scope(), l.id), { statusCode: 404, message: 'Lease not found' });
  assert.deepEqual(await ls.listLeases(listed.scope(), { status: 'all' }), []);
  await assert.rejects(ls.createLease(listed.scope(), { unit_id: units[1].id, start_on: '2026-09-01', rent: '900' }), { statusCode: 404, message: 'Unit not found' });
  const t2 = await tenant('pm-lease-2@example.com');
  await assert.rejects(ls.readLease(t2.scope, l.id), { statusCode: 404 });
  assert.deepEqual((await ls.listLeases(t.scope, { status: 'all' })).map((x) => [x.id, x.status, x.tenant_name]), [[l.id, 'draft', 'Rita Renter']]);
  assert.deepEqual(await ls.listLeases(t.scope), [], 'the default list is live leases only');
});

test('activate: needs a tenant; one live lease per unit; the unit becomes occupied; a stale revision and a live rent edit are refused; end frees the unit; nothing is charged and no amount is logged', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const sam = await contact(t, 'Sam Second');
  const first = await ls.createLease(t.scope, { unit_id: units[0].id, start_on: '2026-09-01', rent: '1250' });
  await assert.rejects(ls.activateLease(t.scope, { lease_id: first.id }), { statusCode: 409, message: /Add a tenant/ });
  await ls.addParty(t.scope, { lease_id: first.id, contact_id: rita.id, role: 'tenant' });
  const a = await ls.activateLease(t.scope, { lease_id: first.id });
  assert.deepEqual([a.status, a.unit_status], ['active', 'occupied']);
  assert.equal((await one('SELECT status FROM pm_units WHERE id=?', [units[0].id])).status, 'occupied');
  assert.ok((await one('SELECT activated_at FROM pm_leases WHERE id=?', [first.id])).activated_at, 'activated_at is stamped');
  await assert.rejects(ls.activateLease(t.scope, { lease_id: first.id }), { statusCode: 409, message: /not a draft/ });
  const second = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: sam.id, start_on: '2026-10-01', rent: '1100' });
  await assert.rejects(ls.activateLease(t.scope, { lease_id: second.id }), { statusCode: 409, message: /already has a live lease/ });
  const rev = (await ls.readLease(t.scope, first.id)).revision;
  await ls.updateLease(t.scope, { lease_id: first.id, revision: String(rev), end_on: '2027-08-31', late_fee: '75', grace_days: '5' });
  await assert.rejects(ls.updateLease(t.scope, { lease_id: first.id, revision: String(rev), end_on: '2027-09-30' }), { statusCode: 409, message: /changed/ });
  await assert.rejects(ls.updateLease(t.scope, { lease_id: first.id, rent: '1400' }), { statusCode: 409, message: /rent step/ });
  const r = await ls.readLease(t.scope, first.id);
  assert.deepEqual([r.end_on, r.late_fee_cents, r.grace_days, r.rent_cents], ['2027-08-31', 7500, 5, 125000]);
  await assert.rejects(ls.removeParty(t.scope, { lease_id: first.id, party_id: r.parties[0].id }), { statusCode: 409, message: /at least one tenant/ });
  assert.equal((await ls.endLease(t.scope, { lease_id: first.id })).status, 'ended');
  await assert.rejects(ls.updateLease(t.scope, { lease_id: first.id, end_on: '2027-09-30' }), { statusCode: 409, message: /ended/ });
  assert.equal((await ls.activateLease(t.scope, { lease_id: second.id })).status, 'active', 'the unit is free once the first lease ended');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_charges')).n), 0, 'activating charges nothing; the generator does');
  const logs = (await q("SELECT said FROM field_log WHERE project_id=? AND kind='lease'", [t.projectId])).map((x) => x.said);
  assert.ok(logs.length >= 5, logs.join(' | '));
  assert.doesNotMatch(logs.join(' | '), /\$|1250|1,250|7500/, 'no amount in the Job Log');
});

test('renewal offer: a draft lease that renews the live one with its parties; one open offer per lease; its document must have customer access; activating it ends the old lease; a self-inspection is scheduled on the lease', async () => {
  const t = await tenant();
  const { lease, units } = await rented(t);
  const mi = await insp.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', lease_id: lease.id });
  assert.equal(mi.lease_id, lease.id);
  assert.equal(Number((await one('SELECT lease_id FROM pm_inspections WHERE id=?', [mi.id])).lease_id), lease.id);
  await assert.rejects(insp.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_in', lease_id: lease.id }), { statusCode: 404, message: /Lease not found on this unit/ });
  const up = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'team', file: { upload: true, filename: 'Renewal-offer.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 sample renewal offer') } });
  const docId = Number(up.ids[0]);
  await assert.rejects(ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2028-08-31', rent: '1300', document_id: docId }), { statusCode: 409, message: /customer/ });
  await docs.setAccess(t.scope, { document_id: docId, access: 'customer' });
  const o = await ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2028-08-31', rent: '1300', document_id: docId });
  const r = await ls.readLease(t.scope, o.id);
  assert.deepEqual([r.status, r.renewal_of_id, r.start_on, r.end_on, r.rent_cents, r.deposit_cents, r.document_id, r.parties.map((x) => [x.name, x.role])],
    ['draft', lease.id, '2027-09-01', '2028-08-31', 130000, 125000, docId, [['Rita Renter', 'tenant']]]);
  assert.equal((await ls.readLease(t.scope, lease.id)).renewal.id, o.id);
  await assert.rejects(ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2028-08-31', rent: '1300' }), { statusCode: 409, message: /already open/ });
  assert.equal((await ls.activateLease(t.scope, { lease_id: o.id }, { today: '2027-09-01' })).status, 'active', 'on its start day a renewal goes live at once');
  assert.equal((await ls.readLease(t.scope, lease.id)).status, 'ended', 'the renewed lease ends in the same step');
  assert.deepEqual((await ls.listLeases(t.scope, { unit_id: units[0].id })).map((x) => x.id), [o.id], 'one live lease on the unit');
  await assert.rejects(ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2029-08-31', rent: '1300' }), { statusCode: 409, message: /active lease/ }, 'an ended lease is not renewed');
});

test('generator: twice = one rent charge per period, each posted as one CRM invoice to the first tenant with its id stored; the rent step in force sets the amount; with the CRM app off the rent waits as a draft and posts on a later run', async () => {
  const t = await tenant();
  const { lease, rita, units } = await rented(t);
  await ls.addRentStep(t.scope, { lease_id: lease.id, effective_on: '2026-10-01', rent: '1300' });
  const sam = await contact(t, 'Sam Second');
  const draft = await ls.createLease(t.scope, { unit_id: units[1].id, tenant_contact_id: sam.id, start_on: '2026-09-01', rent: '900' });
  const first = await ch.runCharges({ today: '2026-10-05', projectId: t.projectId });
  assert.deepEqual([first.rent, first.posted, first.errors], [2, 2, []]);
  const again = await ch.runCharges({ today: '2026-10-05', projectId: t.projectId });
  assert.deepEqual([again.rent, again.posted], [0, 0], 'a second run makes nothing');
  const rows = await q(`SELECT c.period, c.seq, c.due_on, c.amount_cents, c.status, d.kind, d.status AS doc_status, d.contact_id, d.total_cents, d.due_date, d.number
    FROM pm_charges c JOIN crm_documents d ON d.id=c.document_id WHERE c.lease_id=? ORDER BY c.period`, [lease.id]);
  assert.deepEqual(rows.map((r) => [r.period, Number(r.seq), day(r.due_on), Number(r.amount_cents), r.status, r.kind, r.doc_status, Number(r.contact_id), Number(r.total_cents), day(r.due_date)]), [
    ['2026-09', 0, '2026-09-01', 125000, 'posted', 'invoice', 'issued', rita.id, 125000, '2026-09-01'],
    ['2026-10', 0, '2026-10-01', 130000, 'posted', 'invoice', 'issued', rita.id, 130000, '2026-10-01'],
  ]);
  assert.ok(rows.every((r) => r.number), 'issued invoices carry a number');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 2, 'one invoice per charge');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_charges WHERE lease_id=?', [draft.id])).n), 0, 'a draft lease is not charged');
  await setWorkspaceApps(t.workspaceId, ['crm'], { status: 'canceled', source: 'owner' }); // rows are never deleted: cancel the CRM app
  const off = await ch.runCharges({ today: '2026-11-05', projectId: t.projectId });
  assert.deepEqual([off.rent, off.posted, off.errors.length], [1, 0, 1]);
  assert.match(off.errors[0], /CRM app/);
  assert.equal((await one("SELECT status FROM pm_charges WHERE lease_id=? AND period='2026-11'", [lease.id])).status, 'draft');
  await setWorkspaceApps(t.workspaceId, ['crm', 'field'], { source: 'owner' });
  const on = await ch.runCharges({ today: '2026-11-06', projectId: t.projectId });
  assert.deepEqual([on.rent, on.posted], [0, 1], 'the waiting rent draft posts on the next run');
  const logs = (await q("SELECT said FROM field_log WHERE project_id=? AND kind='lease'", [t.projectId])).map((x) => x.said).join(' | ');
  assert.doesNotMatch(logs, /\$|1250|1300/, 'no amount in the Job Log');
});

test('hand charges and posting: a fee gets the next seq; a post makes one invoice and a second post answers the same one; a half-made invoice is resumed, not duplicated; a fresh claim is refused; payments and voids go through the CRM', async () => {
  const t = await tenant();
  const { lease } = await rented(t);
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'rent', amount: '10', due_on: '2026-10-10' }), { statusCode: 409, message: /daily run/ });
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'late', amount: '10', due_on: '2026-10-10' }), { statusCode: 400, message: /fee, utility, deposit/ });
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'fee', amount: '0', due_on: '2026-10-10' }), { statusCode: 400, message: /more than zero/ });
  const f1 = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'fee', amount: '25', due_on: '2026-10-10', memo: 'Replacement key' });
  const f2 = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'fee', amount: '40', due_on: '2026-10-20', memo: 'Lockout visit' });
  assert.deepEqual([f1.seq, f2.seq, f1.period, f1.status], [1, 2, '2026-10', 'draft']);
  const p1 = await ch.postCharge(t.scope, { charge_id: f1.id, today: '2026-10-11' });
  assert.equal(p1.status, 'posted');
  const p1again = await ch.postCharge(t.scope, { charge_id: f1.id });
  assert.deepEqual([p1again.document_id, p1again.replay], [p1.document_id, true]);
  const doc = await one('SELECT status, total_cents, title, tax_cents FROM crm_documents WHERE id=?', [p1.document_id]);
  assert.deepEqual([doc.status, Number(doc.total_cents), Number(doc.tax_cents), doc.title], ['issued', 2500, 0, 'Fee 2026-10 - Sample Duplex unit A']);
  await assert.rejects(ch.updateCharge(t.scope, { charge_id: f1.id, amount: '30' }), { statusCode: 409, message: /draft/ });
  // A crash after the invoice was made: the charge holds the draft invoice and an abandoned claim; the next post finishes it.
  const tenantId = (await one('SELECT contact_id FROM pm_lease_parties WHERE lease_id=?', [lease.id])).contact_id;
  const half = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: tenantId, title: 'half made' });
  await q('UPDATE pm_charges SET document_id=?, posting_at=NOW(3) - INTERVAL 11 MINUTE WHERE id=?', [half.id, f2.id]);
  const p2 = await ch.postCharge(t.scope, { charge_id: f2.id, today: '2026-10-21' });
  assert.equal(p2.document_id, Number(half.id), 'the same invoice, finished');
  const d2 = await one('SELECT status, total_cents FROM crm_documents WHERE id=?', [half.id]);
  assert.deepEqual([d2.status, Number(d2.total_cents)], ['issued', 4000]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 2, 'no second invoice');
  const f3 = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'utility', amount: '60', due_on: '2026-10-25' });
  await q('UPDATE pm_charges SET posting_at=NOW(3) WHERE id=?', [f3.id]);
  await assert.rejects(ch.postCharge(t.scope, { charge_id: f3.id }), { statusCode: 409, message: /being posted/ });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 2, 'a refused post makes nothing');
  await ch.recordChargePayment(t.scope, { charge_id: f1.id, amount: '25', method: 'check', received_on: '2026-10-15', request_key: crypto.randomUUID() });
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [p1.document_id])).status, 'paid');
  await assert.rejects(ch.voidCharge(t.scope, { charge_id: f1.id }), { statusCode: 409, message: /Payments are recorded/ });
  assert.equal((await ch.voidCharge(t.scope, { charge_id: f2.id })).status, 'void');
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [half.id])).status, 'void', 'the invoice is voided with it');
  await q('UPDATE pm_charges SET posting_at=NULL WHERE id=?', [f3.id]);
  await ch.updateCharge(t.scope, { charge_id: f3.id, amount: '65.50', memo: 'Water' });
  assert.equal((await ch.voidCharge(t.scope, { charge_id: f3.id })).status, 'void');
  assert.deepEqual((await ch.listCharges(t.scope, lease.id)).map((c) => [c.kind, c.seq, c.status, c.amount_cents, c.balance_cents]),
    [['utility', 1, 'void', 6550, 0], ['fee', 2, 'void', 4000, 0], ['fee', 1, 'posted', 2500, 0]]);
  await assert.rejects(ch.postCharge(t.scope, { charge_id: f3.id }), { statusCode: 409, message: /void/ });
});

test('late fees are drafts only, and only with a fee and grace typed: an open rent invoice past due plus grace drafts one late charge per period; the run never posts it; paid rent and a lease with no fee draft none; staff confirm by posting', async () => {
  const t = await tenant();
  const { lease, units } = await rented(t, { late_fee: '75', grace_days: '5' });
  await ch.runCharges({ today: '2026-09-06', projectId: t.projectId });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM pm_charges WHERE kind='late'")).n), 0, 'due 09-01 plus 5 days is not past on 09-06');
  assert.equal((await ch.runCharges({ today: '2026-09-07', projectId: t.projectId })).late, 1);
  assert.equal((await ch.runCharges({ today: '2026-09-08', projectId: t.projectId })).late, 0, 'once per period');
  const late = await q("SELECT period, status, amount_cents, document_id, due_on FROM pm_charges WHERE kind='late'");
  assert.deepEqual(late.map((x) => [x.period, x.status, Number(x.amount_cents), Number(x.document_id), day(x.due_on)]), [['2026-09', 'draft', 7500, 0, '2026-09-07']]);
  const sam = await contact(t, 'Sam Second');
  const b = await ls.createLease(t.scope, { unit_id: units[1].id, tenant_contact_id: sam.id, start_on: '2026-09-01', rent: '900', grace_days: '5' });
  await ls.activateLease(t.scope, { lease_id: b.id });
  await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-09-01 12:00:00', b.id]);
  await ch.runCharges({ today: '2026-09-20', projectId: t.projectId });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM pm_charges WHERE kind='late' AND lease_id=?", [b.id])).n), 0, 'a grace without a fee drafts nothing');
  await ch.runCharges({ today: '2026-10-02', projectId: t.projectId });
  const oct = await one("SELECT id FROM pm_charges WHERE lease_id=? AND kind='rent' AND period='2026-10'", [lease.id]);
  await ch.recordChargePayment(t.scope, { charge_id: oct.id, amount: '1250', method: 'check', received_on: '2026-10-03', request_key: crypto.randomUUID() });
  await ch.runCharges({ today: '2026-10-20', projectId: t.projectId });
  assert.deepEqual((await q("SELECT period FROM pm_charges WHERE lease_id=? AND kind='late' ORDER BY period", [lease.id])).map((x) => x.period), ['2026-09'], 'paid October rent drafts no late fee');
  const lf = await one("SELECT id FROM pm_charges WHERE kind='late' AND lease_id=?", [lease.id]);
  const posted = await ch.postCharge(t.scope, { charge_id: lf.id, today: '2026-10-20' });
  assert.equal(Number((await one('SELECT total_cents FROM crm_documents WHERE id=?', [posted.document_id])).total_cents), 7500);
  assert.equal(await ch.enqueueChargeRun({ now: new Date('2026-10-20T15:00:00Z') }) > 0, true);
  assert.equal(await ch.enqueueChargeRun({ now: new Date('2026-10-20T20:00:00Z') }), null, 'one daily run per Eastern day');
});

test('lease_expiring fires once: a workflow sees a live lease once it is within its days; the event is raised once a day on the first tenant and the workflow enrolls the lease once; an ended lease is not expiring', async () => {
  const t = await tenant();
  const { lease, rita } = await rented(t, { end_on: '2026-12-15' });
  const must = async (payload) => { const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const w = await must({ action: 'create-workflow', name: 'Renewal reminder' });
  await must({ action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'lease_expiring', filters: { within_days: '60' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Offer the renewal' } }] }) });
  await must({ action: 'publish', workflow_id: w.id });
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-01T15:00:00Z') })).emitted, 0, '75 days out: not yet');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-20T15:00:00Z') })).emitted, 1, '56 days out');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-20T18:00:00Z') })).emitted, 0, 'same Eastern day: no second event');
  const ev = await one("SELECT contact_id, payload FROM crm_workflow_events WHERE project_id=? AND event_type='lease_expiring' ORDER BY id LIMIT 1", [t.projectId]);
  const p = JSON.parse(ev.payload);
  assert.deepEqual([Number(ev.contact_id), p.lease_id, p.days_left, p.end_on, p.object_key], [rita.id, lease.id, 56, '2026-12-15', `lease:${lease.id}:2026-12-15`]);
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-21T15:00:00Z') })).emitted, 1, 'the next day the event is raised again');
  await wf.dispatch(t.workspaceId);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n), 1, 'the workflow enrolls the lease once');
  await ls.endLease(t.scope, { lease_id: lease.id });
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-22T15:00:00Z') })).emitted, 0, 'an ended lease is not expiring');
  assert.equal(wf.matches({ within_days: '30' }, { days_left: 31 }), false);
  assert.equal(wf.matches({ within_days: '30' }, { days_left: 30 }), true);
  assert.equal(wf.matches({ within_days: '30' }, {}), false);
  assert.equal(tt.maxWithinOf([{ trigger: { filters: {} } }]), tt.LEASE_EXPIRING_DAYS);
  assert.equal(tt.maxWithinOf([{ trigger: { filters: { within_days: '90' } } }, { trigger: { filters: { within_days: '30' } } }]), 90);
  assert.equal(wf.catalogue().triggers.find((x) => x.key === 'lease_expiring')?.status, 'live');
});

test('pages: Leases drafts and lists; the lease page activates, adds and posts a charge and makes the tenant link; the rent roll needs money.view; reads need leases.view, writes leases.edit, amounts money.edit; the unit page lists the lease', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const post = (b, page, body) => b.post(`/pm/${page}?format=json&project=${t.projectId}`, body);
  let r = await post(t.b, 'leases', { action: 'create', unit_id: String(units[0].id), tenant_contact_id: String(rita.id), start_on: '2026-09-01', end_on: '2027-08-31', rent: '1250', deposit: '1250', due_day: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const l = await one('SELECT id FROM pm_leases WHERE unit_id=?', [units[0].id]);
  for (const [action, body] of [['activate', {}], ['add-charge', { kind: 'fee', amount: '25', due_on: '2026-10-10', memo: 'Replacement key' }]]) {
    r = await post(t.b, 'lease', { action, id: String(l.id), ...body });
    assert.equal(r.statusCode, 200, `${action}: ${r.body.slice(0, 300)}`);
  }
  const c = await one("SELECT id FROM pm_charges WHERE lease_id=? AND kind='fee'", [l.id]);
  r = await post(t.b, 'lease', { action: 'post-charge', id: String(l.id), charge_id: String(c.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await post(t.b, 'lease', { action: 'tenant-link', id: String(l.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.json().result.path, /^\/share\/tenant\/[a-f0-9]{32}$/, 'hashed (migration 253): the address comes back once, in this answer');
  const x = (await t.b.get(`/pm/lease?format=json&project=${t.projectId}&id=${l.id}`)).json();
  assert.deepEqual([x.extra.lease.status, x.extra.charges[0].status, x.extra.charges[0].amount_cents, /^[^/]{6}$/.test(x.extra.tenant_link.token_hint) && x.extra.tenant_link.path === null], ['active', 'posted', 2500, true]);
  assert.deepEqual(x.tables.map((tb) => tb.title), ['Parties', 'Rent steps', 'Charges']);
  const html = (await t.b.get(`/pm/lease?project=${t.projectId}&id=${l.id}`)).body;
  assert.match(html, /Replacement key/);
  assert.match(html, /Live link ending/); assert.doesNotMatch(html, /\/share\/tenant\/[a-f0-9]{32}/, 'the page holds no working address');
  assert.match(html, /Source:/);
  assert.match((await t.b.get(`/pm/leases?project=${t.projectId}`)).body, /Rita Renter/);
  const roll = (await t.b.get(`/pm/rent-roll?format=json&project=${t.projectId}`)).json();
  assert.deepEqual(roll.extra.rows.map((row) => [row.unit_label, row.tenants, row.balance_cents]), [['A', 'Rita Renter', 2500]]);
  const unitJson = (await t.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`)).json();
  assert.ok(unitJson.tables.some((tb) => tb.title === 'Leases' && tb.rows.length === 1), 'the unit page lists its lease');
  for (const slug of ['leases', 'lease', 'rent-roll']) assert.equal((await t.b.get(`/pm/${slug}?project=${t.projectId}`)).statusCode, 200, slug);
  const nm = await member(t, 'lease-nomoney@example.com', ['properties.view', 'leases.view', 'leases.edit']);
  const y = (await nm.b.get(`/pm/lease?format=json&project=${t.projectId}&id=${l.id}`)).json();
  assert.deepEqual([y.extra.lease.rent_cents, y.extra.charges[0].amount_cents, y.extra.charges[0].memo], [null, null, 'Replacement key']);
  assert.ok(!y.tables[2].columns.some((col) => col.key === 'amount'), 'the Amount ($) column is dropped');
  assert.equal((await post(nm.b, 'lease', { action: 'add-charge', id: String(l.id), kind: 'fee', amount: '5', due_on: '2026-10-12' })).statusCode, 403, 'a charge needs money.edit');
  const rr = (await nm.b.get(`/pm/rent-roll?format=json&project=${t.projectId}`)).json();
  assert.deepEqual([rr.state, rr.denied], ['empty', 'money.view']);
  const v = await member(t, 'lease-viewer@example.com', ['properties.view', 'leases.view', 'money.view']);
  assert.equal((await post(v.b, 'lease', { action: 'tenant-link', id: String(l.id) })).statusCode, 403, 'the tenant link needs leases.edit');
  assert.equal((await post(v.b, 'leases', { action: 'create', unit_id: String(units[1].id), start_on: '2026-09-01', rent: '900' })).statusCode, 403);
  const none = await member(t, 'lease-none@example.com', ['properties.view']);
  const z = (await none.b.get(`/pm/leases?format=json&project=${t.projectId}`)).json();
  assert.deepEqual([z.state, z.denied], ['empty', 'leases.view']);
});

test('review fix: a renewal activated before its start is scheduled; the current lease keeps billing every month to its end, and the run puts the renewal live on its start day', async () => {
  const t = await tenant();
  const { lease, units } = await rented(t);
  const o = await ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2028-08-31', rent: '1300' });
  const tp = await import('../src/pm/tenant-portal.js');
  const link = await tp.createTenantLink(t.scope, { lease_id: lease.id });
  await ch.runCharges({ today: '2026-10-01', projectId: t.projectId });
  const s = await ls.activateLease(t.scope, { lease_id: o.id }, { today: '2026-10-11' });
  assert.deepEqual([s.status, s.scheduled, s.starts_on], ['draft', true, '2027-09-01']);
  assert.equal((await ls.readLease(t.scope, lease.id)).status, 'active', 'the current lease runs to its end');
  assert.equal((await ls.readLease(t.scope, o.id)).scheduled, true);
  assert.deepEqual((await ls.activateLease(t.scope, { lease_id: o.id }, { today: '2026-10-12' })).scheduled, true, 'activating again changes nothing');
  assert.deepEqual((await ch.rentRoll(t.scope, { today: '2026-11-05' })).rows.map((r) => r.lease_id), [lease.id], 'the rent roll keeps the current lease');
  for (const today of ['2026-11-05', '2027-03-05', '2027-08-20']) await ch.runCharges({ today, projectId: t.projectId });
  assert.equal((await ls.readLease(t.scope, lease.id)).status, 'active', 'no notice and no turnover on a lease being renewed');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_turnovers WHERE lease_id=?', [lease.id])).n), 0);
  const run = await ch.runCharges({ today: '2027-09-02', projectId: t.projectId });
  assert.equal(run.renewed, 1);
  assert.deepEqual([(await ls.readLease(t.scope, lease.id)).status, (await ls.readLease(t.scope, o.id)).status], ['ended', 'active']);
  assert.equal(Number((await tp.readTenantLink(link.token)).lease_id), o.id, "the tenant's portal link follows them onto the renewal");
  const rows = await q("SELECT lease_id, period, amount_cents FROM pm_charges WHERE kind='rent' AND lease_id IN (?,?) ORDER BY period", [lease.id, o.id]);
  const months = ['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05', '2027-06', '2027-07', '2027-08'];
  assert.deepEqual(rows.map((r) => [Number(r.lease_id), r.period, Number(r.amount_cents)]), [...months.map((m) => [lease.id, m, 125000]), [o.id, '2027-09', 130000]], 'every month charged once, on the right lease');
  assert.deepEqual((await ls.listLeases(t.scope, { unit_id: units[0].id })).map((x) => x.id), [o.id]);
});

test('review fix: a lease with notice bills nothing after its move-out day', async () => {
  assert.deepEqual(ls.rentPeriods({ start_on: '2026-09-01', end_on: null, move_out_on: '2026-11-30', due_day: 1 }, '2027-02-10').map((p) => p.period), ['2026-09', '2026-10', '2026-11']);
  assert.deepEqual(ls.rentPeriods({ start_on: '2026-09-01', end_on: '2027-08-31', move_out_on: '2026-11-14', due_day: 15 }, '2027-02-10').map((p) => p.period), ['2026-09', '2026-10'], 'a due day after move-out is not charged');
  const t = await tenant();
  const { lease } = await rented(t, { end_on: '' });
  await ls.giveNotice(t.scope, { lease_id: lease.id, move_out_on: '2026-11-30' });
  await ch.runCharges({ today: '2027-02-10', projectId: t.projectId });
  const rows = await q("SELECT period FROM pm_charges WHERE lease_id=? AND kind='rent' ORDER BY period", [lease.id]);
  assert.deepEqual(rows.map((r) => r.period), ['2026-09', '2026-10', '2026-11']);
});

test('review fix: without money.edit, blank deposit, late fee or grace fields are refused, not saved as zero or none', async () => {
  const t = await tenant();
  const { lease } = await rented(t, { deposit: '1500', late_fee: '50', grace_days: '5' });
  const nm = await member(t, 'lease-blank@example.com', ['properties.view', 'leases.view', 'leases.edit']);
  const post = (body) => nm.b.post(`/pm/lease?format=json&project=${t.projectId}`, { action: 'update', id: String(lease.id), ...body });
  for (const body of [{ deposit: '', late_fee: '' }, { grace_days: '' }, { late_fee: '   ' }]) assert.equal((await post(body)).statusCode, 403, JSON.stringify(body));
  const row = await one('SELECT deposit_cents, late_fee_cents, grace_days FROM pm_leases WHERE id=?', [lease.id]);
  assert.deepEqual([Number(row.deposit_cents), Number(row.late_fee_cents), Number(row.grace_days)], [150000, 5000, 5]);
  const r = await post({ end_on: '2027-09-30' });
  assert.equal(r.statusCode, 200, 'a change with no money field still saves');
  assert.equal(day((await one('SELECT end_on FROM pm_leases WHERE id=?', [lease.id])).end_on), '2027-09-30');
});

test('review fix: Void racing a Post never leaves an issued invoice behind a void charge', async () => {
  const t = await tenant();
  const { lease } = await rented(t);
  const f = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'fee', amount: '25', due_on: '2026-10-10' });
  // The post lands between Void's read and its write.
  ch.testHooks.afterVoidRead = async () => { ch.testHooks.afterVoidRead = null; await ch.postCharge(t.scope, { charge_id: f.id, today: '2026-10-11' }); };
  await assert.rejects(ch.voidCharge(t.scope, { charge_id: f.id }), { statusCode: 409, message: /changed/ });
  const row = await one('SELECT c.status, d.status AS doc_status FROM pm_charges c JOIN crm_documents d ON d.id=c.document_id WHERE c.id=?', [f.id]);
  assert.deepEqual([row.status, row.doc_status], ['posted', 'issued'], 'the charge stays posted with its invoice');
  assert.equal((await ch.voidCharge(t.scope, { charge_id: f.id })).status, 'void');
  assert.equal((await one('SELECT d.status FROM pm_charges c JOIN crm_documents d ON d.id=c.document_id WHERE c.id=?', [f.id])).status, 'void', 'a second Void takes the invoice with it');
  // A claim taken between Void's read and its write: Void is refused and the charge stays a draft.
  const g = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'fee', amount: '30', due_on: '2026-10-12' });
  ch.testHooks.afterVoidRead = async () => { ch.testHooks.afterVoidRead = null; await q('UPDATE pm_charges SET posting_at=NOW(3) WHERE id=?', [g.id]); };
  await assert.rejects(ch.voidCharge(t.scope, { charge_id: g.id }), { statusCode: 409 });
  assert.equal((await one('SELECT status FROM pm_charges WHERE id=?', [g.id])).status, 'draft');
});

test('review fix: saving the lease form keeps a linked document that is not in the unit\'s customer list', async () => {
  const t = await tenant();
  const { lease, units } = await rented(t);
  const mi = await insp.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', lease_id: lease.id });
  const up = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access: 'team', file: { upload: true, filename: 'Signed-lease.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4 sample signed lease') } });
  const docId = Number(up.ids[0]);
  await ls.updateLease(t.scope, { lease_id: lease.id, document_id: String(docId) });
  const html = (await t.b.get(`/pm/lease?project=${t.projectId}&id=${lease.id}`)).body;
  assert.match(html, new RegExp(`<option value="${docId}" selected>`), 'the current document is the selected option');
  // What the browser posts from that form: the selected document, with only the end date changed.
  const r = await t.b.post(`/pm/lease?format=json&project=${t.projectId}`, { action: 'update', id: String(lease.id), end_on: '2027-09-30', due_day: '1', document_id: String(docId) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(Number((await one('SELECT document_id FROM pm_leases WHERE id=?', [lease.id])).document_id), docId);
  // Unchanged, it stays even once archived (no lookup); a new choice is still checked.
  await q('UPDATE field_documents SET archived_at=NOW() WHERE id=?', [docId]);
  await ls.updateLease(t.scope, { lease_id: lease.id, end_on: '2027-10-31', document_id: String(docId) });
  assert.equal(Number((await one('SELECT document_id FROM pm_leases WHERE id=?', [lease.id])).document_id), docId);
  await assert.rejects(ls.updateLease(t.scope, { lease_id: lease.id, document_id: '999999' }), { statusCode: 404 });
});

test('review fix: a voided rent month can be charged again by hand, once, and only after its rent is void', async () => {
  const t = await tenant();
  const { lease } = await rented(t);
  await ch.runCharges({ today: '2026-10-05', projectId: t.projectId });
  const oct = await one("SELECT id FROM pm_charges WHERE lease_id=? AND kind='rent' AND period='2026-10'", [lease.id]);
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'rent', amount: '1300', due_on: '2026-10-01' }), { statusCode: 409, message: /already charged/ });
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'rent', amount: '1300', due_on: '2026-12-01' }), { statusCode: 409, message: /daily run/ }, 'a month the run has not made yet');
  await ch.voidCharge(t.scope, { charge_id: oct.id });
  const again = await ch.addCharge(t.scope, { lease_id: lease.id, kind: 'rent', amount: '1300', due_on: '2026-10-01' });
  assert.deepEqual([again.kind, again.period, again.seq, again.status], ['rent', '2026-10', 1, 'draft']);
  await assert.rejects(ch.addCharge(t.scope, { lease_id: lease.id, kind: 'rent', amount: '1300', due_on: '2026-10-01' }), { statusCode: 409, message: /already charged/ }, 'once');
  const run = await ch.runCharges({ today: '2026-10-06', projectId: t.projectId });
  assert.deepEqual([run.rent, run.posted], [0, 1], 'the run makes no second October and posts the new one');
  const rows = await q("SELECT seq, status, amount_cents FROM pm_charges WHERE lease_id=? AND kind='rent' AND period='2026-10' ORDER BY seq", [lease.id]);
  assert.deepEqual(rows.map((r) => [Number(r.seq), r.status, Number(r.amount_cents)]), [[0, 'void', 125000], [1, 'posted', 130000]]);
});

test('review fix: after the pm app is canceled the daily run renews nothing, bills no rent, drafts no late fee and gives no notice; with pm back on it picks them up', async () => {
  const t = await tenant();
  const { lease, units } = await rented(t, { end_on: '2026-10-31', late_fee: '75', grace_days: '5' });
  const sam = await contact(t, 'Sam Second');
  const b = await ls.createLease(t.scope, { unit_id: units[1].id, tenant_contact_id: sam.id, start_on: '2026-09-01', end_on: '2026-09-30', rent: '900' });
  await ls.activateLease(t.scope, { lease_id: b.id });
  await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-09-01 12:00:00', b.id]);
  const offer = await ls.offerRenewal(t.scope, { lease_id: lease.id, end_on: '2027-10-31', rent: '1300' });
  await ls.activateLease(t.scope, { lease_id: offer.id }, { today: '2026-09-02' });
  assert.equal((await ls.readLease(t.scope, offer.id)).status, 'draft', 'the renewal is scheduled for 2026-11-01');
  const first = await ch.runCharges({ today: '2026-09-02', projectId: t.projectId });
  assert.deepEqual([first.rent, first.posted, first.late], [2, 2, 0]);
  const count = async () => [Number((await one('SELECT COUNT(*) AS n FROM pm_charges')).n), Number((await one('SELECT COUNT(*) AS n FROM crm_documents')).n)];
  const before = await count();
  await setWorkspaceApps(t.workspaceId, ['pm'], { status: 'canceled', source: 'owner' }); // the customer cancels Property Management
  const off = await ch.runCharges({ today: '2026-11-02', projectId: t.projectId });
  assert.deepEqual([off.leases, off.rent, off.posted, off.late, off.renewed, off.noticed, off.errors], [0, 0, 0, 0, 0, 0, []]);
  assert.deepEqual(await count(), before, 'no rent charge, late fee or invoice is made for a canceled app');
  assert.equal((await ls.readLease(t.scope, offer.id)).status, 'draft', 'the renewal is not put live');
  assert.equal((await ls.readLease(t.scope, b.id)).status, 'active', 'no notice is given');
  await setWorkspaceApps(t.workspaceId, ['pm'], { source: 'owner' });
  const on = await ch.runCharges({ today: '2026-11-02', projectId: t.projectId });
  assert.equal(on.renewed, 1, 'pm back on: the renewal goes live');
  assert.equal(on.noticed, 1, 'pm back on: the ended lease gets notice');
  assert.ok(on.rent > 0 && on.late > 0, 'pm back on: rent and late fees resume');
});

test('review fix: a scheduled renewal bills from the go-live month only, and a same-month go-live still bills that month', async () => {
  const periods = (leaseId) => q("SELECT period, amount_cents FROM pm_charges WHERE lease_id=? AND kind='rent' ORDER BY period", [leaseId]);
  // Scheduled in September for a November start. The run that puts it live is January, so October through December are the gap.
  const gap = await tenant('gap-golive@example.com');
  const { lease } = await rented(gap, { end_on: '2026-10-31' });
  const late = await ls.offerRenewal(gap.scope, { lease_id: lease.id, start_on: '2026-11-01', end_on: '2027-10-31', rent: '1300' });
  assert.equal((await ls.activateLease(gap.scope, { lease_id: late.id }, { today: '2026-09-02' })).scheduled, true);
  // The schedule click is pinned in September. Keeping that stamp, or billing from the November start, would charge the gap.
  await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-09-02 12:00:00', late.id]);
  const ran = await ch.runCharges({ today: '2027-01-05', projectId: gap.projectId });
  assert.equal(ran.renewed, 1);
  assert.equal(day((await one('SELECT activated_at FROM pm_leases WHERE id=?', [late.id])).activated_at), '2027-01-05', 'go-live replaces the schedule day');
  assert.deepEqual((await periods(late.id)).map((r) => [r.period, Number(r.amount_cents)]), [['2027-01', 130000]], 'no rent for the months before go-live');
  // Same month: scheduled 1 November, starts 10 November, live 12 November. November is still owed.
  const same = await tenant('same-golive@example.com');
  const { lease: cur } = await rented(same, { end_on: '2026-10-31', due_day: '15' });
  const soon = await ls.offerRenewal(same.scope, { lease_id: cur.id, start_on: '2026-11-10', end_on: '2027-11-09', rent: '1300' });
  assert.equal((await ls.activateLease(same.scope, { lease_id: soon.id }, { today: '2026-11-01' })).scheduled, true);
  await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-11-01 12:00:00', soon.id]);
  assert.equal((await ch.runCharges({ today: '2026-11-12', projectId: same.projectId })).renewed, 1);
  assert.deepEqual((await periods(soon.id)).map((r) => [r.period, Number(r.amount_cents)]), [['2026-11', 130000]]);
});
