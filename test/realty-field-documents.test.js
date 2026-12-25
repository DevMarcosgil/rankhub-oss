// test/realty-field-documents.test.js — realty field RF6 (spec "Tests", realty-field-documents): doc_type/expires_on saved;
// document_expiring fires once per document; no vendor columns on field_documents. Plus the lease and unit pages of the
// Property Management app, which show staff an expiring lease or renters-insurance document, and the tenant portal, which
// does not change. Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-pm-docs-'));
process.env.FILE_STORAGE_DIR = STORE;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const { businessDay } = await import('../src/field/store.js');
const docs = await import('../src/field/documents.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const insp = await import('../src/pm/inspections.js');
const ls = await import('../src/pm/leases.js');
const tp = await import('../src/pm/tenant-portal.js');
const tt = await import('../src/crm/time-triggers.js');
const wf = await import('../src/crm/workflows.js');
const pd = await import('../src/pm/documents.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-docs@example.com') {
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
// Property management set up (boards, starters), then a two-unit property (A, B) owned 100% by one contact owner.
async function duplex(t) {
  await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
// An active lease on unit A, 2026-09-01 to 2027-08-31, with Rita as its first tenant.
async function rented(t) {
  const d = await duplex(t);
  const rita = await crm.createContactTx(t.scope, { name: 'Rita Renter', email: 'rita.renter@example.com', phone: '555-0100' });
  const lease = await ls.createLease(t.scope, { unit_id: d.units[0].id, tenant_contact_id: rita.id, start_on: '2026-09-01', end_on: '2027-08-31', rent: '1250', deposit: '1250', due_day: '1' });
  await ls.activateLease(t.scope, { lease_id: lease.id });
  return { ...d, rita, lease };
}
const pdf = (name) => ({ upload: true, filename: name, mimetype: 'application/pdf', buffer: Buffer.from(`%PDF-1.4 sample ${name}`) });
// A document on the unit's standing Inspection job (RF4), uploaded "on" 2026-10-01 (inside Rita's tenancy) so the tests do
// not depend on the day they run.
async function onUnit(t, unitId, name, { access = 'customer', at = '2026-10-01 12:00:00' } = {}) {
  const mi = await insp.scheduleInspection(t.scope, { unit_id: unitId, kind: 'move_in', performed_on: '2026-09-01' });
  const up = await docs.uploadDocument(t.scope, { job_id: mi.job_id, access, file: pdf(name) });
  await q('UPDATE field_documents SET created_at=? WHERE id=?', [at, up.ids[0]]);
  return { id: up.ids[0], job_id: mi.job_id };
}
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : String(v).slice(0, 10));

test('vocabulary: six document types, two watched; vendor types refused; expiry states by Eastern day; the lease a document belongs to', () => {
  assert.deepEqual(pd.DOC_TYPES, ['lease', 'addendum', 'renters_insurance', 'owner_insurance', 'warranty', 'other']);
  assert.deepEqual(pd.EXPIRY_TYPES, ['lease', 'renters_insurance']);
  for (const k of pd.DOC_TYPES) assert.ok(pd.DOC_TYPE_LABELS[k], `${k} has a label`);
  assert.equal(pd.DOC_TYPE_LABELS.renters_insurance, 'Renters insurance');
  assert.equal(pd.DOC_TYPE_LABELS.owner_insurance, 'Owner insurance');
  assert.equal(pd.DOC_TYPE_LABELS.warranty, 'Warranty');
  assert.equal(pd.docTypeOf(' Renters Insurance '), 'renters_insurance');
  assert.equal(pd.docTypeOf('renters-insurance'), 'renters_insurance');
  assert.equal(pd.docTypeOf('Owner Insurance'), 'owner_insurance');
  assert.equal(pd.docTypeOf('owner-insurance'), 'owner_insurance');
  assert.equal(pd.docTypeOf('Warranty'), 'warranty');
  assert.equal(pd.docTypeOf(''), null);
  assert.equal(pd.docTypeOf(null), null);
  for (const vendor of ['coi', 'w9', 'license']) assert.throws(() => pd.docTypeOf(vendor), { statusCode: 400 }, `${vendor} is a Books vendor document`);
  assert.equal(pd.EXPIRING_DAYS, tt.LEASE_EXPIRING_DAYS, 'the lease_expiring default, reused');
  assert.deepEqual(pd.expiryOf(null, '2026-10-12'), { state: 'none', state_label: '', days_left: null });
  assert.deepEqual(pd.expiryOf('2026-10-11', '2026-10-12'), { state: 'expired', state_label: 'Expired', days_left: -1 });
  assert.deepEqual(pd.expiryOf('2026-10-12', '2026-10-12'), { state: 'expiring', state_label: 'Expiring soon', days_left: 0 });
  assert.deepEqual(pd.expiryOf('2026-12-11', '2026-10-12'), { state: 'expiring', state_label: 'Expiring soon', days_left: 60 });
  assert.deepEqual(pd.expiryOf('2026-12-12', '2026-10-12'), { state: 'current', state_label: 'Current', days_left: 61 });
  assert.equal(pd.expiryOf(new Date('2026-11-30T00:00:00Z'), '2026-11-01').days_left, 29, 'a DATE column read back as UTC midnight');
  const leases = [
    { id: 1, status: 'ended', start_on: '2025-09-01', end_on: '2026-08-31', move_out_on: null, ended_at: '2026-08-31T20:00:00Z', document_id: 10 },
    { id: 2, status: 'active', start_on: '2026-09-01', end_on: '2027-08-31', move_out_on: null, ended_at: null, document_id: 20 },
    { id: 3, status: 'draft', start_on: '2027-09-01', end_on: '2028-08-31', move_out_on: null, ended_at: null, document_id: 30 },
  ];
  const at = (id, created_at) => pd.leaseOfDocument({ id, created_at }, leases)?.id ?? null;
  assert.equal(at(20, '2025-01-01T00:00:00Z'), 2, 'the lease that points at a document owns it, whenever it was uploaded');
  assert.equal(at(30, '2026-10-01T00:00:00Z'), 3, 'a draft renewal owns its own offer document');
  assert.equal(at(99, '2026-03-01T12:00:00Z'), 1, 'uploaded during the first tenancy');
  assert.equal(at(99, '2026-08-31T23:00:00Z'), 1, 'its last day still counts');
  assert.equal(at(99, '2026-09-01T00:00:00Z'), 2);
  assert.equal(at(99, '2025-06-01T00:00:00Z'), null, 'before any tenancy');
  assert.equal(at(99, '2027-12-01T00:00:00Z'), null, 'after every tenancy; a draft owns only its own document');
  assert.equal(pd.lastDayOf(leases[0]), '2026-08-31');
  assert.equal(pd.lastDayOf({ end_on: '2027-08-31', move_out_on: '2027-03-15', ended_at: null }), '2027-03-15', 'the earliest of move-out, end and ended');
  assert.equal(pd.lastDayOf({ end_on: null, move_out_on: null, ended_at: null }), null, 'month to month');
});

test('migration 219: field_documents gains doc_type VARCHAR(24) NULL and expires_on DATE NULL with INDEX(project_id, expires_on); no vendor column on field_documents', async () => {
  const cols = await q("SELECT column_name AS c, data_type AS d, is_nullable AS n, character_maximum_length AS len FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_documents' AND column_name IN ('doc_type', 'expires_on') ORDER BY column_name");
  assert.deepEqual(cols.map((r) => [r.c, r.d, r.n, r.len == null ? null : Number(r.len)]), [['doc_type', 'varchar', 'YES', 24], ['expires_on', 'date', 'YES', null]]);
  const idx = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_documents' AND index_name='idx_field_documents_expiry' ORDER BY seq_in_index");
  assert.deepEqual(idx.map((r) => r.c), ['project_id', 'expires_on']);
  const vendor = await q(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_documents'
    AND (column_name LIKE '%vendor%' OR column_name LIKE '%crew%' OR column_name LIKE '%coi%' OR column_name LIKE '%w9%' OR column_name LIKE '%license%')`);
  assert.deepEqual(vendor, [], 'vendor W-9, COI and license expiry are Books\' (books_vendors), not field_documents\'');
});

test('doc_type and expires_on saved: typed and dated on a document of the unit, logged on the Job Log; a blank field keeps the stored value, clear_expiry clears the date, type none clears both; a bad type, a date without a type, another unit\'s, another project\'s, an owner-only, an archived or an unlisted document is refused (review focus 3, 4)', async () => {
  const t = await tenant();
  const { units, lease } = await rented(t);
  const ins = await onUnit(t, units[0].id, 'Renters-insurance.pdf');
  const r = await pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: ins.id, doc_type: 'Renters insurance', expires_on: '11/30/2026' });
  assert.deepEqual([r.id, r.unit_id, r.job_id, r.doc_type, r.expires_on], [ins.id, units[0].id, ins.job_id, 'renters_insurance', '2026-11-30']);
  const row = await one('SELECT doc_type, expires_on FROM field_documents WHERE id=?', [ins.id]);
  assert.deepEqual([row.doc_type, day(row.expires_on)], ['renters_insurance', '2026-11-30']);
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND kind='document' ORDER BY id DESC LIMIT 1", [ins.job_id]);
  assert.equal(log.said, 'Document "Renters-insurance.pdf": Renters insurance, expires 2026-11-30');
  // The signed lease, uploaded at project level (no job): it belongs to the unit because the lease points at it.
  const signed = await docs.uploadDocument(t.scope, { access: 'customer', file: pdf('Signed-lease.pdf') });
  await q('UPDATE pm_leases SET document_id=? WHERE id=?', [signed.ids[0], lease.id]);
  const s = await pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: signed.ids[0], doc_type: 'lease', expires_on: '2027-08-31' });
  assert.deepEqual([s.doc_type, s.expires_on, s.job_id], ['lease', '2027-08-31', null]);
  // The forms do not pre-fill the stored type or date: a blank field keeps what is stored, so changing only the type (or
  // saving the form untouched) never wipes a watched expiry. clear_expiry removes the date; type "none" clears both.
  const typed = (input) => pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: ins.id, ...input });
  const stored = async () => { const x = await one('SELECT doc_type, expires_on FROM field_documents WHERE id=?', [ins.id]); return [x.doc_type, day(x.expires_on)]; };
  const k = await typed({ doc_type: 'lease', expires_on: '' });
  assert.deepEqual([k.doc_type, k.expires_on], ['lease', '2026-11-30'], 'a type-only change keeps the date');
  assert.deepEqual(await stored(), ['lease', '2026-11-30']);
  assert.equal((await one("SELECT said FROM field_log WHERE job_id=? AND kind='document' ORDER BY id DESC LIMIT 1", [ins.job_id])).said, 'Document "Renters-insurance.pdf": Lease, expires 2026-11-30');
  const u0 = await typed({ doc_type: '', expires_on: '' });
  assert.deepEqual([u0.doc_type, u0.expires_on], ['lease', '2026-11-30'], 'the form saved untouched changes nothing');
  assert.deepEqual(await stored(), ['lease', '2026-11-30']);
  const d0 = await typed({ doc_type: '', expires_on: '12/15/2026' });
  assert.deepEqual([d0.doc_type, d0.expires_on], ['lease', '2026-12-15'], 'a date-only change keeps the type');
  const e = await typed({ doc_type: 'renters_insurance', expires_on: '', clear_expiry: '1' });
  assert.deepEqual([e.doc_type, e.expires_on], ['renters_insurance', null], 'clear_expiry removes only the date');
  assert.deepEqual(await stored(), ['renters_insurance', null]);
  await typed({ doc_type: '', expires_on: '2026-11-30' });
  const c = await typed({ doc_type: 'none', expires_on: '' });
  assert.deepEqual([c.doc_type, c.expires_on], [null, null], 'type "none" clears both');
  const cleared = await one('SELECT doc_type, expires_on FROM field_documents WHERE id=?', [ins.id]);
  assert.deepEqual([cleared.doc_type, cleared.expires_on], [null, null]);
  const refuse = (input, code, msg) => assert.rejects(pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: ins.id, ...input }),
    (e) => e.statusCode === code && (!msg || msg.test(e.message)), JSON.stringify(input));
  await refuse({ doc_type: 'coi', expires_on: '2026-11-30' }, 400, /Document type/);
  await refuse({ doc_type: '', expires_on: '2026-11-30' }, 400, /type/);
  await refuse({ doc_type: 'none', expires_on: '2026-11-30' }, 400, /type/);
  await refuse({ doc_type: 'renters_insurance', expires_on: '2026-02-30' }, 400, /real date/);
  const onB = await onUnit(t, units[1].id, 'Unit-B-insurance.pdf');
  await refuse({ document_id: onB.id, doc_type: 'renters_insurance' }, 404);
  const secret = await onUnit(t, units[0].id, 'Owner-only.pdf', { access: 'team' });
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret.id]);
  await refuse({ document_id: secret.id, doc_type: 'other' }, 404);
  const gone = await onUnit(t, units[0].id, 'Archived.pdf');
  await q('UPDATE field_documents SET archived_at=NOW(3) WHERE id=?', [gone.id]);
  await refuse({ document_id: gone.id, doc_type: 'other' }, 404);
  await refuse({ unit_id: 999999, doc_type: 'other' }, 404);
  const other = await tenant('pm-docs-other@example.com');
  const od = await duplex(other);
  const odoc = await onUnit(other, od.units[0].id, 'Other-project.pdf');
  await refuse({ document_id: odoc.id, doc_type: 'renters_insurance' }, 404);
  const listed = await member(t, 'listed-docs@example.com', ['properties.view', 'properties.edit', 'documents.view', 'documents.edit', 'properties.assigned_only']);
  await assert.rejects(pd.setDocumentExpiry(listed.scope(), { unit_id: units[0].id, document_id: ins.id, doc_type: 'renters_insurance' }), { statusCode: 404 });
  for (const id of [ins.id, onB.id, secret.id, gone.id, odoc.id]) assert.equal((await one('SELECT doc_type FROM field_documents WHERE id=?', [id])).doc_type, null, `refused calls wrote nothing (${id})`);
});

test('reads: the unit lists its documents with type, expiry state and the lease each belongs to; a lease lists only its own tenancy\'s; the expiring list holds watched types of the live lease only (review focus 1, 4, 5)', async () => {
  const t = await tenant();
  const { units, lease } = await rented(t);
  const old = await onUnit(t, units[0].id, 'Previous-insurance.pdf', { at: '2026-08-15 12:00:00' });
  const ins = await onUnit(t, units[0].id, 'Renters-insurance.pdf');
  const add = await onUnit(t, units[0].id, 'Pet-addendum.pdf');
  await onUnit(t, units[0].id, 'Move-in-photos.pdf');
  const secret = await onUnit(t, units[0].id, 'Owner-only.pdf', { access: 'team' }); // owner-only: never read or typed through these pages
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret.id]);
  const set = (id, doc_type, expires_on) => pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: id, doc_type, expires_on });
  await set(old.id, 'renters_insurance', '2026-09-30');
  await set(ins.id, 'renters_insurance', '2026-11-30');
  await set(add.id, 'addendum', '2026-11-01');
  const today = '2026-11-05';
  const all = await pd.unitDocuments(t.scope, units[0].id, { today });
  assert.deepEqual(all.map((d) => [d.name, d.doc_type, d.doc_type_label, d.expires_on, d.state, d.days_left, d.lease_id]), [
    ['Move-in-photos.pdf', null, '', null, 'none', null, lease.id],
    ['Pet-addendum.pdf', 'addendum', 'Addendum', '2026-11-01', 'expired', -4, lease.id],
    ['Renters-insurance.pdf', 'renters_insurance', 'Renters insurance', '2026-11-30', 'expiring', 25, lease.id],
    ['Previous-insurance.pdf', 'renters_insurance', 'Renters insurance', '2026-09-30', 'expired', -36, null],
  ]);
  assert.deepEqual(pd.expiringOf(all).map((d) => d.name), ['Renters-insurance.pdf'], 'not the addendum (not watched), not the earlier tenancy\'s insurance (no live lease)');
  const mine = await pd.leaseDocuments(t.scope, lease.id, { today });
  assert.deepEqual(mine.map((d) => d.name), ['Move-in-photos.pdf', 'Pet-addendum.pdf', 'Renters-insurance.pdf'], 'the earlier tenancy\'s insurance stays off this lease');
  await ls.endLease(t.scope, { lease_id: lease.id });
  assert.deepEqual(pd.expiringOf(await pd.unitDocuments(t.scope, units[0].id, { today })), [], 'an ended lease\'s documents are not flagged');
  await assert.rejects(pd.unitDocuments(t.scope, 999999), { statusCode: 404 });
  await assert.rejects(pd.leaseDocuments(t.scope, 999999), { statusCode: 404 });
  const listed = await member(t, 'listed-reader@example.com', ['properties.view', 'leases.view', 'documents.view', 'properties.assigned_only']);
  await assert.rejects(pd.unitDocuments(listed.scope(), units[0].id), { statusCode: 404 });
  await assert.rejects(pd.leaseDocuments(listed.scope(), lease.id), { statusCode: 404 });
});

test('document_expiring fires once per document: a lease or renters-insurance document of a live lease within the workflow\'s days, raised daily on the first tenant and enrolled once per expiry; other types, archived, earlier-tenancy, lease-less and ended-lease documents never fire (review focus 1, 2, 4, 5)', async () => {
  const t = await tenant();
  const { units, lease, rita } = await rented(t);
  const must = async (payload) => { const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const w = await must({ action: 'create-workflow', name: 'Insurance reminder' });
  await must({ action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'document_expiring', filters: { within_days: '30' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Ask the tenant for the new proof of insurance' } }] }) });
  await must({ action: 'publish', workflow_id: w.id });
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [w.id]); // so "once" below is the expiry's own key, not the one-run-per-contact rule
  const set = (unitId, id, doc_type, expires_on) => pd.setDocumentExpiry(t.scope, { unit_id: unitId, document_id: id, doc_type, expires_on });
  const ins = await onUnit(t, units[0].id, 'Renters-insurance.pdf');
  await set(units[0].id, ins.id, 'renters_insurance', '2026-11-30');
  const signed = await onUnit(t, units[0].id, 'Signed-lease.pdf');
  await q('UPDATE pm_leases SET document_id=? WHERE id=?', [signed.id, lease.id]);
  await set(units[0].id, signed.id, 'lease', '2027-08-31');
  const add = await onUnit(t, units[0].id, 'Pet-addendum.pdf');
  await set(units[0].id, add.id, 'addendum', '2026-11-20');
  const gone = await onUnit(t, units[0].id, 'Archived-insurance.pdf');
  await set(units[0].id, gone.id, 'renters_insurance', '2026-11-20');
  await q('UPDATE field_documents SET archived_at=NOW(3) WHERE id=?', [gone.id]);
  const old = await onUnit(t, units[0].id, 'Previous-insurance.pdf', { at: '2026-08-15 12:00:00' });
  await set(units[0].id, old.id, 'renters_insurance', '2026-11-20');
  const onB = await onUnit(t, units[1].id, 'Unit-B-insurance.pdf');
  await set(units[1].id, onB.id, 'renters_insurance', '2026-11-20');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-15T15:00:00Z') })).emitted, 0, '46 days out: past the workflow\'s 30');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-05T15:00:00Z') })).emitted, 1, '25 days out: the insurance, and nothing else');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-05T18:00:00Z') })).emitted, 0, 'same Eastern day: no second event');
  const ev = await one("SELECT contact_id, job_id, payload FROM crm_workflow_events WHERE project_id=? AND event_type='document_expiring' ORDER BY id LIMIT 1", [t.projectId]);
  const p = JSON.parse(ev.payload);
  assert.deepEqual([Number(ev.contact_id), Number(ev.job_id), p.document_id, p.doc_type, p.lease_id, p.unit_id, p.expires_on, p.days_left, p.object_key],
    [rita.id, ins.job_id, ins.id, 'renters_insurance', lease.id, units[0].id, '2026-11-30', 25, `document:${ins.id}:2026-11-30`]);
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-06T15:00:00Z') })).emitted, 1, 'the next day the event is raised again');
  await wf.dispatch(t.workspaceId);
  const runs = async () => Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n);
  assert.equal(await runs(), 1, 'one enrollment for this document expiry, even with re-entry allowed');
  await set(units[0].id, ins.id, 'renters_insurance', '2026-12-01'); // a corrected date is a new expiry
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-07T15:00:00Z') })).emitted, 1);
  await wf.dispatch(t.workspaceId);
  assert.equal(await runs(), 2, 'the new expiry enrolls once more');
  await ls.endLease(t.scope, { lease_id: lease.id });
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-08T15:00:00Z') })).emitted, 0, 'an ended lease\'s documents are not expiring');
  assert.equal(wf.matches({ within_days: '30', doc_type: 'renters_insurance' }, { days_left: 30, doc_type: 'renters_insurance' }), true);
  assert.equal(wf.matches({ within_days: '30', doc_type: 'renters_insurance' }, { days_left: 10, doc_type: 'lease' }), false);
  assert.equal(wf.matches({ doc_type: 'lease|renters_insurance' }, { doc_type: 'lease' }), true);
  assert.equal(tt.maxWithinOf([{ trigger: { filters: {} } }], pd.EXPIRING_DAYS), 60);
  const trig = wf.catalogue().triggers.find((x) => x.key === 'document_expiring');
  assert.deepEqual([trig?.status, trig?.label, trig?.category], ['live', 'Lease or insurance document expiring', 'Property management']);
});

test('document_expiring fires for a lease-typed document: the signed lease uploaded at project level (no job) that the live lease points at through pm_leases.document_id', async () => {
  const t = await tenant();
  const { units, lease, rita } = await rented(t);
  const must = async (payload) => { const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const w = await must({ action: 'create-workflow', name: 'Lease document reminder' });
  await must({ action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'document_expiring', filters: { within_days: '30' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Check the signed lease' } }] }) });
  await must({ action: 'publish', workflow_id: w.id });
  // Project level, no job: the only tie to the unit and the lease is pm_leases.document_id (the usual signed-lease shape).
  const signed = await docs.uploadDocument(t.scope, { access: 'customer', file: pdf('Signed-lease.pdf') });
  const id = signed.ids[0];
  await q('UPDATE pm_leases SET document_id=? WHERE id=?', [id, lease.id]);
  await pd.setDocumentExpiry(t.scope, { unit_id: units[0].id, document_id: id, doc_type: 'lease', expires_on: '2026-11-25' });
  assert.equal((await one('SELECT job_id FROM field_documents WHERE id=?', [id])).job_id, null, 'a project-level upload');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-15T15:00:00Z') })).emitted, 0, '41 days out: past the workflow\'s 30');
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-05T15:00:00Z') })).emitted, 1, '20 days out: the signed lease');
  const ev = await one("SELECT contact_id, job_id, payload FROM crm_workflow_events WHERE project_id=? AND event_type='document_expiring' ORDER BY id LIMIT 1", [t.projectId]);
  const p = JSON.parse(ev.payload);
  assert.deepEqual([Number(ev.contact_id), ev.job_id, p.document_id, p.doc_type, p.lease_id, p.unit_id, p.expires_on, p.days_left, p.object_key],
    [rita.id, null, id, 'lease', lease.id, units[0].id, '2026-11-25', 20, `document:${id}:2026-11-25`]);
  await q('UPDATE pm_leases SET document_id=NULL WHERE id=?', [lease.id]);
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-11-06T15:00:00Z') })).emitted, 0, 'unlinked, a project-level document belongs to no lease');
});

test('lease page: staff see the lease\'s documents with type and expiry, an expiring renters insurance flagged; set-expiry needs leases.edit and documents.edit; the section needs documents.view', async () => {
  const t = await tenant();
  const { units, lease } = await rented(t);
  const today = businessDay().date;
  const soon = ls.addDays(today, 10); const later = ls.addDays(today, 200);
  const ins = await onUnit(t, units[0].id, 'Renters-insurance.pdf');
  const add = await onUnit(t, units[0].id, 'Pet-addendum.pdf');
  const onB = await onUnit(t, units[1].id, 'Unit-B-insurance.pdf');
  const secret = await onUnit(t, units[0].id, 'Owner-only.pdf', { access: 'team' }); // owner-only: never read or typed through these pages
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret.id]);
  const post = (b, body) => b.post(`/pm/lease?format=json&project=${t.projectId}`, { id: String(lease.id), ...body });
  for (const [id, doc_type, expires_on] of [[ins.id, 'renters_insurance', soon], [add.id, 'addendum', later]]) {
    const r = await post(t.b, { action: 'set-expiry', document_id: String(id), doc_type, expires_on });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  }
  assert.equal((await post(t.b, { action: 'set-expiry', document_id: String(onB.id), doc_type: 'other' })).statusCode, 404, 'a document of another unit');
  const x = (await t.b.get(`/pm/lease?format=json&project=${t.projectId}&id=${lease.id}`)).json();
  assert.deepEqual(x.extra.expiry.documents.map((d) => [d.name, d.doc_type, d.expires_on, d.state]), [['Pet-addendum.pdf', 'addendum', later, 'current'], ['Renters-insurance.pdf', 'renters_insurance', soon, 'expiring']]);
  assert.deepEqual(x.extra.expiry.expiring.map((d) => d.name), ['Renters-insurance.pdf']);
  assert.deepEqual([x.extra.expiry.can_edit, x.extra.expiry.days, x.extra.expiry.doc_types], [true, 60, pd.DOC_TYPES]);
  assert.deepEqual(x.tables.map((tb) => tb.title), ['Parties', 'Rent steps', 'Charges'], 'no new table: the section is the page\'s own');
  const html = (await t.b.get(`/pm/lease?project=${t.projectId}&id=${lease.id}`)).body;
  for (const s of ['Documents and expiry', 'Renters insurance', `expires ${soon}`, 'Expiring soon', 'data-form="set-expiry"']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('Owner-only.pdf'), 'an owner-only document stays off the lease page');
  for (const s of ['<option value="">Keep current type</option>', '<option value="none">', 'name="clear_expiry"', 'Renters-insurance.pdf (Renters insurance, ' + soon + ')']) assert.ok(html.includes(s), s);
  const noDocs = await member(t, 'lease-nodocs@example.com', ['properties.view', 'leases.view', 'leases.edit']);
  assert.equal((await noDocs.b.get(`/pm/lease?format=json&project=${t.projectId}&id=${lease.id}`)).json().extra.expiry, null, 'without documents.view the section is left out');
  assert.equal((await post(noDocs.b, { action: 'set-expiry', document_id: String(ins.id), doc_type: 'other' })).statusCode, 403, 'typing needs documents.edit');
  const docsOnly = await member(t, 'lease-docs-only@example.com', ['properties.view', 'leases.view', 'documents.view', 'documents.edit']);
  assert.equal((await post(docsOnly.b, { action: 'set-expiry', document_id: String(ins.id), doc_type: 'other' })).statusCode, 403, 'and leases.edit');
  const y = (await docsOnly.b.get(`/pm/lease?format=json&project=${t.projectId}&id=${lease.id}`)).json();
  assert.deepEqual([y.extra.expiry.documents.length, y.extra.expiry.can_edit], [2, false]);
  assert.ok(!(await docsOnly.b.get(`/pm/lease?project=${t.projectId}&id=${lease.id}`)).body.includes('data-form="set-expiry"'), 'no form without the edit permissions');
  assert.equal((await one('SELECT doc_type FROM field_documents WHERE id=?', [ins.id])).doc_type, 'renters_insurance', 'refused posts changed nothing');
});

test('unit page: the live lease\'s expiring renters insurance shows to staff with its lease, not an earlier tenancy\'s nor an addendum; set-expiry from the unit needs properties.edit and documents.edit; the tenant portal lists the document as before, with no type or expiry (review focus 1)', async () => {
  const t = await tenant();
  const { units, lease } = await rented(t);
  const soon = ls.addDays(businessDay().date, 10);
  const ins = await onUnit(t, units[0].id, 'Renters-insurance.pdf');
  const old = await onUnit(t, units[0].id, 'Previous-insurance.pdf', { at: '2026-08-15 12:00:00' });
  const add = await onUnit(t, units[0].id, 'Pet-addendum.pdf');
  const secret = await onUnit(t, units[0].id, 'Owner-only.pdf', { access: 'team' }); // owner-only: never read or typed through these pages
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret.id]);
  const post = (b, body) => b.post(`/pm/unit?format=json&project=${t.projectId}`, { id: String(units[0].id), ...body });
  for (const [id, doc_type] of [[ins.id, 'renters_insurance'], [old.id, 'renters_insurance'], [add.id, 'addendum']]) {
    const r = await post(t.b, { action: 'set-expiry', document_id: String(id), doc_type, expires_on: soon });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  }
  assert.equal((await post(t.b, { action: 'set-expiry', document_id: String(add.id), doc_type: 'other', expires_on: '' })).statusCode, 200);
  const kept = await one('SELECT doc_type, expires_on FROM field_documents WHERE id=?', [add.id]);
  assert.deepEqual([kept.doc_type, day(kept.expires_on)], ['other', soon], 'a type-only change from the form keeps the stored date');
  const u = (await t.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`)).json();
  assert.deepEqual(u.extra.expiring_documents.map((d) => [d.name, d.state, d.lease_id]), [['Renters-insurance.pdf', 'expiring', lease.id]]);
  assert.deepEqual(u.extra.unit_documents.map((d) => d.name), ['Pet-addendum.pdf', 'Previous-insurance.pdf', 'Renters-insurance.pdf']);
  const html = (await t.b.get(`/pm/unit?project=${t.projectId}&id=${units[0].id}`)).body;
  for (const s of ['Expiring documents', 'Renters-insurance.pdf', `/pm/lease?project=${t.projectId}&id=${lease.id}`, 'data-form="set-expiry"']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('Owner-only.pdf'), 'an owner-only document stays off the unit page and its picker');
  for (const s of ['<option value="">Keep current type</option>', '<option value="none">', 'name="clear_expiry"']) assert.ok(html.includes(s), s);
  const bare = await member(t, 'unit-nodocs@example.com', ['properties.view']);
  const v = (await bare.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`)).json();
  assert.deepEqual([v.state, v.extra.expiring_documents, v.extra.unit_documents], ['ok', null, null], 'without documents.view the section is left out');
  const viewer = await member(t, 'unit-docviewer@example.com', ['properties.view', 'properties.edit', 'documents.view']);
  assert.equal((await post(viewer.b, { action: 'set-expiry', document_id: String(ins.id), doc_type: 'other' })).statusCode, 403, 'typing needs documents.edit');
  assert.equal((await one('SELECT doc_type FROM field_documents WHERE id=?', [ins.id])).doc_type, 'renters_insurance');
  // Tenant portal scope (spec lines 157-161): customer documents of the tenancy, as before; the spec gives it no expiry.
  const link = await tp.createTenantLink(t.scope, { lease_id: lease.id });
  const r = await createBrowser(app).get(`${link.path}?format=json`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const listed = r.json().documents.find((d) => d.name === 'Renters-insurance.pdf');
  assert.ok(listed, 'the tenant still sees their proof of insurance');
  assert.deepEqual(Object.keys(listed).sort(), ['id', 'name', 'size_bytes', 'url'], 'no type, expiry or state on the tenant portal');
  assert.ok(!r.json().documents.some((d) => d.name === 'Previous-insurance.pdf'), 'the earlier tenancy\'s document stays off');
});
