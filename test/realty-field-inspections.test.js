// test/realty-field-inspections.test.js — realty field RF4 (spec "Tests", realty-field-inspections, the staff items):
// an inspection is a checklist on the unit's standing Inspection job; a move-out compares to the move-in by position with
// both photos; the report PDF is saved with customer access (and so reaches the owner portal), notes left out. Tenant
// self-inspection lands with RF5. Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-inspections-'));
process.env.FILE_STORAGE_DIR = STORE;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const store = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const docs = await import('../src/field/documents.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const op = await import('../src/pm/portal.js');
const ins = await import('../src/pm/inspections.js');
const ls = await import('../src/pm/leases.js'); // realty field RF5: tenant self-inspection
const tp = await import('../src/pm/tenant-portal.js');
// The multipart body of test/field.assigned-only.test.js:44-51.
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-insp@example.com') {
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
// Property management set up (boards and starters), then a two-unit property (A, B) owned 100% by one contact owner.
async function duplex(t, { seed = true } = {}) {
  if (seed) await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
// A JPEG pdf-lib can embed (SOI, JFIF, DQT, SOF0 8x6 one component, SOS, EOI); the shape of test/r12-jobs.checklists.test.js.
const seg = (m, body) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = m; h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')), seg(0xdb, Buffer.alloc(65, 1)),
  seg(0xc0, Buffer.from([8, 0, 6, 0, 8, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0x56, 0xff, 0xd9])]);
const photo = async (t, jobId, itemId, stage) => (await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: jobId, checklist_item_id: itemId || undefined, stage, caption: `Sample ${stage}`, thumb: JPEG, mime: 'image/jpeg', taken_at: '2026-10-01T15:00:00Z' })).id;
// Every stream of a PDF, inflated when compressed, as latin1 text.
function pdfText(buf) {
  const s = buf.toString('latin1'); let out = s; let at = 0;
  for (;;) {
    const a = s.indexOf('stream', at); if (a < 0) break;
    const start = s[a + 6] === '\r' ? a + 8 : a + 7; const end = s.indexOf('endstream', start); if (end < 0) break;
    try { out += zlib.inflateSync(buf.subarray(start, end)).toString('latin1'); } catch { /* not compressed */ }
    at = end + 9;
  }
  return out.replace(/<([0-9A-Fa-f]+)> Tj/g, (_, h) => `(${Buffer.from(h, 'hex').toString('latin1')}) Tj`);
}

test('kinds, labels and starters line up with the property starters; pairByPosition pairs by place, not by text', () => {
  assert.deepEqual(ins.INSPECTION_KINDS, ['move_in', 'move_out', 'periodic', 'pre_listing', 'final_walkthrough', 'rent_ready']);
  assert.deepEqual(ins.INSPECTION_STATUSES, ['scheduled', 'done', 'signed']);
  const names = seeds.PM_STARTER_TEMPLATES.map((s) => s.name);
  for (const k of ins.INSPECTION_KINDS) {
    assert.ok(ins.KIND_LABELS[k], `${k} has a label`);
    assert.ok(names.includes(ins.STARTER_OF_KIND[k]), `${k}: "${ins.STARTER_OF_KIND[k]}" is a property starter`);
  }
  assert.equal(ins.inspectionKindOf(' Move_Out '), 'move_out');
  assert.throws(() => ins.inspectionKindOf('drive_by'), { statusCode: 400 });
  assert.throws(() => ins.inspectionKindOf(''), { statusCode: 400 });
  const now = [{ position: 1, text: 'Rooms now' }, { position: 3, text: 'Damage now' }];
  const before = [{ position: 2, text: 'Detectors then' }, { position: 1, text: 'Rooms then' }];
  assert.deepEqual(ins.pairByPosition(now, before).map((r) => [r.position, r.now?.text ?? null, r.before?.text ?? null]), [
    [1, 'Rooms now', 'Rooms then'], [2, null, 'Detectors then'], [3, 'Damage now', null],
  ]);
  assert.deepEqual(ins.pairByPosition([], null), []);
});

test('schedule: the unit\'s standing Inspection job carries the checklist copied from the starter; a second inspection reuses the job; a bad kind, a missing starter, no owner, an archived or an unlisted property is refused', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const a = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', performed_on: '2026-09-01' });
  assert.deepEqual([a.kind, a.status, a.performed_on, a.compare_to_id], ['move_in', 'scheduled', '2026-09-01', 0]);
  const job = await one('SELECT type, property_id, unit_id FROM field_jobs WHERE id=?', [a.job_id]);
  assert.deepEqual([job.type, Number(job.property_id), Number(job.unit_id)], ['Inspection', p.id, units[0].id]);
  const items = await q('SELECT position, text, required_photo_stage FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [a.checklist_id]);
  const starter = seeds.PM_STARTER_TEMPLATES.find((s) => s.name === 'Move-in inspection');
  assert.deepEqual(items.map((i) => [Number(i.position), i.text, i.required_photo_stage]), starter.items.map(([text, stage], k) => [k + 1, text, stage]));
  const b = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'periodic', performed_on: '2026-09-15' });
  assert.equal(b.job_id, a.job_id, 'one standing Inspection job per unit');
  const other = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_in', performed_on: '2026-09-01' });
  assert.notEqual(other.job_id, a.job_id, 'each unit has its own');
  assert.deepEqual((await ins.listInspections(t.scope, { unit_id: units[0].id })).map((r) => [r.kind, r.kind_label, r.status_label, r.items_done, r.items_total]),
    [['periodic', 'Periodic', 'Scheduled', 0, 8], ['move_in', 'Move-in', 'Scheduled', 0, 8]]);
  assert.equal((await ins.listInspections(t.scope, { kind: 'move_in' })).length, 2);
  await assert.rejects(ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'drive_by' }), { statusCode: 400 });
  const m = await member(t, 'listed@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'properties.assigned_only']);
  await assert.rejects(ins.scheduleInspection(m.scope(), { unit_id: units[0].id, kind: 'move_in' }), { statusCode: 404, message: 'Unit not found' });
  assert.deepEqual(await ins.listInspections(m.scope(), {}), [], 'an unlisted property lists nothing');
  const lot = await pm.createProperty(t.scope, { name: 'Sample Lot' });
  const lu = (await pm.readProperty(t.scope, lot.id)).units[0];
  await assert.rejects(ins.scheduleInspection(t.scope, { unit_id: lu.id, kind: 'move_in' }), { statusCode: 400, message: /Add an owner/ });
  await pm.archiveProperty(t.scope, { property_id: p.id });
  await assert.rejects(ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in' }), { statusCode: 409, message: /archived/ });
  const t2 = await tenant('pm-insp-2@example.com');
  const d2 = await duplex(t2, { seed: false });
  await assert.rejects(ins.scheduleInspection(t2.scope, { unit_id: d2.units[0].id, kind: 'move_in' }), { statusCode: 409, message: /template is missing/ });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=? AND type='Inspection'", [t2.projectId])).n), 0, 'nothing was made');
});

test('move-out compares to move-in item by item: both photos side by side; the latest done move-in is picked over a newer scheduled one; another unit\'s or a periodic target is refused; a pair is made from position 1', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const lone = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_out', performed_on: '2026-10-01' });
  assert.equal(lone.compare_to_id, 0, 'no move-in on unit B yet');
  assert.equal((await ins.readInspection(t.scope, lone.id)).compare, null);
  const mi = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', performed_on: '2025-08-01' });
  await ins.markDone(t.scope, { inspection_id: mi.id, performed_on: '2025-08-01' });
  await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', performed_on: '2026-09-15' }); // newer, still only scheduled
  const miItems = (await ins.readInspection(t.scope, mi.id)).items;
  const then1 = await photo(t, mi.job_id, miItems[0].id, 'before');
  const mo = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2026-10-01' });
  assert.equal(mo.compare_to_id, mi.id, 'the done move-in, not the newer scheduled one');
  assert.equal(mo.job_id, mi.job_id, 'both on the unit\'s standing Inspection job');
  const moItems = (await ins.readInspection(t.scope, mo.id)).items;
  const now1 = await photo(t, mo.job_id, moItems[0].id, 'after');
  const r = await ins.readInspection(t.scope, mo.id);
  assert.deepEqual([r.compare.id, r.compare.kind_label, r.compare.performed_on, r.compare.rows.filter((x) => x.now).length], [mi.id, 'Move-in', '2025-08-01', 8]);
  const [row1, row2] = r.compare.rows;
  assert.deepEqual([row1.position, row1.now.text, row1.before.text, row1.now.photo_ids, row1.before.photo_ids],
    [1, 'Photograph every room from the doorway', 'Photograph every room from the doorway', [now1], [then1]]);
  assert.deepEqual([row2.now.text, row2.before], ['Compare each room with the move-in photos', null], 'the two starters differ in order: like pairs with like, not by place');
  const bmi = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_in' });
  await assert.rejects(ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', compare_to_id: bmi.id }), { statusCode: 404, message: /not found on this unit/ });
  const per = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'periodic' });
  await assert.rejects(ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', compare_to_id: per.id }), { statusCode: 409, message: /compared with a move-in/ });
  const pair = await ins.pairPhotos(t.scope, { inspection_id: mo.id, position: 1 });
  assert.deepEqual([Number(pair.before_photo_id), Number(pair.after_photo_id), Number(pair.job_id)], [then1, now1, mo.job_id]);
  await assert.rejects(ins.pairPhotos(t.scope, { inspection_id: mo.id, position: 2 }), { statusCode: 409, message: /photo on both sides/ });
  await assert.rejects(ins.pairPhotos(t.scope, { inspection_id: per.id, position: 1 }), { statusCode: 409, message: /not compared/ });
});

test('fill: items are checked, valued and noted through the inspection with the checklist rules; an item of another inspection is 404; done stamps the day once', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', performed_on: '2026-09-01' });
  const [first, second] = (await ins.readInspection(t.scope, a.id)).items;
  await assert.rejects(ins.checkItem(t.scope, { inspection_id: a.id, item_id: first.id, done: '1' }), { statusCode: 400, message: /Add a "before" photo/ });
  await photo(t, a.job_id, first.id, 'before');
  await ins.checkItem(t.scope, { inspection_id: a.id, item_id: first.id, done: '1' });
  await ins.checkItem(t.scope, { inspection_id: a.id, item_id: second.id, done: '1' });
  await ins.noteItem(t.scope, { inspection_id: a.id, item_id: second.id, note: 'Hall detector chirps' });
  const tpl = await store.createTemplate(t.scope, { name: 'Meter check', items: [{ text: 'Electric meter reading', kind: 'number' }] });
  const b = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'periodic', template_id: tpl.id });
  const bi = (await ins.readInspection(t.scope, b.id)).items[0];
  await ins.setItemValue(t.scope, { inspection_id: b.id, item_id: bi.id, value: '48213' });
  await assert.rejects(ins.checkItem(t.scope, { inspection_id: b.id, item_id: first.id, done: '1' }), { statusCode: 404, message: /not found on this inspection/ });
  const r = await ins.readInspection(t.scope, a.id);
  assert.deepEqual(r.progress, { done: 2, total: 8, label: '2/8' });
  assert.deepEqual([r.items[0].done, r.items[0].photo_ids.length, r.items[1].note], [true, 1, 'Hall detector chirps']);
  const rb = await ins.readInspection(t.scope, b.id);
  assert.deepEqual([rb.items[0].value, rb.checklist_name.startsWith('Periodic inspection ')], ['48213', true]);
  const d = await ins.markDone(t.scope, { inspection_id: a.id, performed_on: '2026-09-02' });
  assert.deepEqual([d.status, d.performed_on], ['done', '2026-09-02']);
  assert.deepEqual([(await ins.readInspection(t.scope, a.id)).status_label, (await ins.readInspection(t.scope, a.id)).performed_on], ['Done', '2026-09-02']);
  await assert.rejects(ins.markDone(t.scope, { inspection_id: a.id }), { statusCode: 409, message: /already done/ });
  const log = (await q("SELECT said FROM field_log WHERE job_id=? AND kind IN ('inspection', 'checklist') ORDER BY id", [a.job_id])).map((x) => x.said);
  assert.ok(log.some((s) => /Move-in inspection scheduled for 2026-09-01/.test(s)), log.join(' | '));
  assert.ok(log.some((s) => /Checklist "Move-in inspection 2026-09-01 - unit A" added \(8 items, from template\)/.test(s)), log.join(' | '));
  assert.ok(log.some((s) => /inspection #\d+ done on 2026-09-02/.test(s)));
});

test('report: the checklist PDF is saved as a customer document on the inspection job and shows on the owner portal; notes stay off it; a second report archives the first', async () => {
  const t = await tenant();
  const { p, owner, units } = await duplex(t);
  const mo = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2026-10-01' });
  const items = (await ins.readInspection(t.scope, mo.id)).items;
  await photo(t, mo.job_id, items[0].id, 'after');
  await ins.checkItem(t.scope, { inspection_id: mo.id, item_id: items[0].id, done: '1' });
  await ins.noteItem(t.scope, { inspection_id: mo.id, item_id: items[7].id, note: 'Forwarding: 9 Sample Rd' });
  const r1 = await ins.makeReport(t.scope, { inspection_id: mo.id });
  assert.deepEqual([r1.id, r1.status, r1.archived_report_id], [mo.id, 'done', null]);
  const doc = await one('SELECT * FROM field_documents WHERE id=?', [r1.report_document_id]);
  assert.deepEqual([doc.access, doc.mime, Number(doc.job_id), doc.archived_at], ['customer', 'application/pdf', mo.job_id, null]);
  assert.match(doc.name, /^Inspection-.+-move_out-2026-10-01-\d+\.pdf$/);
  const bytes = await docs.documentBytes(doc);
  assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
  const text = pdfText(bytes);
  assert.match(text, /Checklist: Move-out inspection - Sample Duplex, unit A/);
  assert.match(text, /Photograph every room from the doorway/);
  assert.match(text, /Note the forwarding address the resident gave/, 'the item itself prints');
  assert.doesNotMatch(text, /Forwarding: 9 Sample Rd|9 Sample Rd/, 'its note does not');
  const read = await ins.readInspection(t.scope, mo.id);
  assert.deepEqual([read.status, read.report_document_id, read.performed_on, read.items[7].note], ['done', r1.report_document_id, '2026-10-01', 'Forwarding: 9 Sample Rd']);
  const link = await op.createOwnerLink(t.scope, { property_id: p.id, contact_id: owner.id });
  let view = await op.ownerView(await op.readOwnerLink(link.token));
  assert.ok(view.documents.some((d) => d.id === r1.report_document_id), 'the owner portal lists the report');
  const r2 = await ins.makeReport(t.scope, { inspection_id: mo.id });
  assert.notEqual(r2.report_document_id, r1.report_document_id);
  assert.equal(r2.archived_report_id, r1.report_document_id);
  assert.ok((await one('SELECT archived_at FROM field_documents WHERE id=?', [r1.report_document_id])).archived_at, 'the earlier report is archived');
  view = await op.ownerView(await op.readOwnerLink(link.token));
  assert.deepEqual(view.documents.filter((d) => /^Inspection-/.test(d.name)).map((d) => d.id), [r2.report_document_id], 'only the latest report is on the portal');
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND kind='inspection' ORDER BY id", [mo.job_id])).map((x) => x.said);
  assert.ok(said.some((s) => /report saved as "Inspection-.+\.pdf" \(customer access\)/.test(s)), said.join(' | '));
  assert.ok(said.some((s) => /the earlier report is archived/.test(s)));
});

test('pages: the unit page schedules, Inspections lists, the inspection page fills and makes the report; reads need properties.view, writes properties.edit and jobs.edit, the report documents.edit', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  let r = await t.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'schedule-inspection', id: String(units[0].id), kind: 'move_in', performed_on: '2026-09-01' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const mi = await one("SELECT * FROM pm_inspections WHERE unit_id=? AND kind='move_in'", [units[0].id]);
  assert.ok(mi, 'scheduled from the unit page');
  const unitPage = await t.b.get(`/pm/unit?project=${t.projectId}&id=${units[0].id}`);
  assert.match(unitPage.body, /Schedule an inspection/);
  assert.match(unitPage.body, new RegExp(`/pm/inspection\\?project=${t.projectId}&amp;id=${mi.id}|/pm/inspection\\?project=${t.projectId}&id=${mi.id}`));
  r = await t.b.get(`/pm/inspections?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Move-in/);
  assert.match(r.body, /Sample Duplex/);
  assert.match(r.body, /Source:/);
  const x = (await t.b.get(`/pm/inspection?format=json&project=${t.projectId}&id=${mi.id}`)).json();
  assert.deepEqual([x.extra.inspection.id, x.extra.inspection.items.length, x.tables[0].title], [Number(mi.id), 8, 'Items']);
  const item2 = x.extra.inspection.items[1];
  r = await t.b.post(`/pm/inspection?format=json&project=${t.projectId}`, { action: 'check', id: String(mi.id), item_id: String(item2.id), done: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await ins.readInspection(t.scope, mi.id)).items[1].done, true);
  r = await t.b.post(`/pm/inspection?format=json&project=${t.projectId}`, { action: 'report', id: String(mi.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const doc = Number((await one('SELECT report_document_id FROM pm_inspections WHERE id=?', [mi.id])).report_document_id);
  const html = (await t.b.get(`/pm/inspection?project=${t.projectId}&id=${mi.id}`)).body;
  assert.match(html, new RegExp(`/field/documents/${doc}/download`));
  assert.match(html, /\/field\/camera\?project=/);
  assert.equal((await t.b.get(`/pm/inspection?project=${t.projectId}`)).statusCode, 200, 'no id: the empty page');
  const v = await member(t, 'viewer-ins@example.com', ['properties.view']);
  assert.equal((await v.b.get(`/pm/inspection?project=${t.projectId}&id=${mi.id}`)).statusCode, 200);
  r = await v.b.post(`/pm/inspection?format=json&project=${t.projectId}`, { action: 'check', id: String(mi.id), item_id: String(item2.id), done: '0' });
  assert.equal(r.statusCode, 403, 'filling needs properties.edit');
  r = await v.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'schedule-inspection', id: String(units[1].id), kind: 'move_in' });
  assert.equal(r.statusCode, 403);
  const pe = await member(t, 'pe-ins@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit']);
  r = await pe.b.post(`/pm/inspection?format=json&project=${t.projectId}`, { action: 'report', id: String(mi.id) });
  assert.equal(r.statusCode, 403, 'the report needs documents.edit');
  const none = await member(t, 'none-ins@example.com', ['jobs.view']);
  r = await none.b.get(`/pm/inspections?format=json&project=${t.projectId}`);
  assert.deepEqual([r.json().state, r.json().denied], ['empty', 'properties.view']);
});

test('compare on the shipped starters pairs like with like, not by place: the move-out damage item sits beside the move-in damage item, and a meter photo is never paired with a damage photo', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const mi = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', performed_on: '2025-08-01' });
  await ins.markDone(t.scope, { inspection_id: mi.id, performed_on: '2025-08-01' });
  const miItems = (await ins.readInspection(t.scope, mi.id)).items;
  const thenDamage = await photo(t, mi.job_id, miItems[5].id, 'damage'); // move-in 6: existing wear or damage
  const mo = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2026-10-01' });
  const moItems = (await ins.readInspection(t.scope, mo.id)).items;
  await photo(t, mo.job_id, moItems[5].id, 'during'); // move-out 6: the meter readings
  const nowDamage = await photo(t, mo.job_id, moItems[2].id, 'damage'); // move-out 3: damage beyond normal wear
  const rows = (await ins.readInspection(t.scope, mo.id)).compare.rows;
  const at = (p) => rows.find((r) => r.now?.position === p);
  assert.equal(at(6).before?.text ?? null, 'Record the electric, water and gas meter readings', 'meter beside meter');
  assert.equal(at(3).before?.text, 'Photograph existing wear or damage on walls, floors and counters', 'damage beside damage');
  assert.equal(at(1).before?.text, 'Photograph every room from the doorway');
  await assert.rejects(ins.pairPhotos(t.scope, { inspection_id: mo.id, position: 6 }), { statusCode: 409, message: /photo on both sides/ }, 'no meter/damage pair');
  const pair = await ins.pairPhotos(t.scope, { inspection_id: mo.id, position: 3 });
  assert.deepEqual([Number(pair.before_photo_id), Number(pair.after_photo_id)], [thenDamage, nowDamage]);
  const thenOnly = rows.filter((r) => !r.now).map((r) => r.before.text);
  assert.ok(thenOnly.includes('Test every smoke and carbon monoxide detector'), 'a move-in item with no match still shows, on its own row');
  // The same template on both sides still pairs by place.
  const tpl = await store.createTemplate(t.scope, { name: 'House walk', items: [{ text: 'Front room', required_photo_stage: 'before' }, { text: 'Back room' }] });
  const mi2 = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_in', template_id: tpl.id });
  const mo2 = await ins.scheduleInspection(t.scope, { unit_id: units[1].id, kind: 'move_out', template_id: tpl.id, compare_to_id: mi2.id });
  assert.deepEqual((await ins.readInspection(t.scope, mo2.id)).compare.rows.map((r) => [r.position, r.now.text, r.before.text]), [[1, 'Front room', 'Front room'], [2, 'Back room', 'Back room']]);
});

test('a required photo must be on this inspection: an earlier inspection\'s photos on the shared standing job do not unlock the same item again, from the inspection or the job page', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const first = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2025-07-01' });
  const firstItems = (await ins.readInspection(t.scope, first.id)).items;
  await photo(t, first.job_id, firstItems[0].id, 'after');
  await photo(t, first.job_id, firstItems[2].id, 'damage');
  await ins.checkItem(t.scope, { inspection_id: first.id, item_id: firstItems[0].id, done: '1' });
  const second = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_out', performed_on: '2026-07-01' });
  assert.equal(second.job_id, first.job_id, 'the same standing job');
  const items = (await ins.readInspection(t.scope, second.id)).items;
  await assert.rejects(ins.checkItem(t.scope, { inspection_id: second.id, item_id: items[0].id, done: '1' }), { statusCode: 400, message: /Add a "after" photo/ });
  await assert.rejects(store.setChecklistItemDone(t.scope, { item_id: items[2].id, done: '1' }), { statusCode: 400, message: /Add a "damage" photo/ }, 'the job page path too');
  await photo(t, second.job_id, items[0].id, 'after');
  await ins.checkItem(t.scope, { inspection_id: second.id, item_id: items[0].id, done: '1' });
  assert.equal((await ins.readInspection(t.scope, second.id)).items[0].done, true, 'a photo on this inspection unlocks it');
  // A plain job checklist keeps the job-wide rule.
  const job = await one('SELECT id FROM field_jobs WHERE id=?', [first.job_id]);
  const tpl = await store.createTemplate(t.scope, { name: 'Plain list', items: [{ text: 'Shot of the yard', required_photo_stage: 'damage' }] });
  const plain = await store.addChecklistToJob(t.scope, { job_id: job.id, template_id: tpl.id });
  const plainItem = await one('SELECT id FROM field_checklist_items WHERE checklist_id=?', [plain.id]);
  await store.setChecklistItemDone(t.scope, { item_id: plainItem.id, done: '1' });
});

test('tenant self-inspection: the portal shows the lease\'s move-in, fills its items and stores time-stamped photos (server time, no login) on the item; another inspection is 404 and a done one 409', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const l = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: rita.id, start_on: '2026-09-01', rent: '1250' });
  await ls.activateLease(t.scope, { lease_id: l.id });
  const mi = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'move_in', lease_id: l.id });
  const other = await ins.scheduleInspection(t.scope, { unit_id: units[0].id, kind: 'periodic' });
  const link = await tp.createTenantLink(t.scope, { lease_id: l.id });
  const anon = createBrowser(app);
  const vm = (await anon.get(`/share/tenant/${link.token}?format=json`)).json();
  assert.deepEqual(vm.inspections.map((i) => [i.id, i.kind_label, i.open, i.items.length]), [[mi.id, 'Move-in', true, 8]], 'the lease\'s own move-in only');
  const first = vm.inspections[0].items[0];
  const before = Date.now();
  const body = multipart({ client_uuid: crypto.randomUUID(), inspection_id: String(mi.id), item_id: String(first.id), taken_at: '2020-01-01T00:00:00Z' }, [{ name: 'original', filename: 'room.jpg', type: 'image/jpeg', data: JPEG }]);
  let r = await anon.request({ method: 'POST', url: `/share/tenant/${link.token}/inspection/photo`, payload: body.payload, headers: body.headers });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const ph = await one('SELECT checklist_item_id, job_id, stage, taken_at, created_by, device FROM field_photos WHERE id=?', [r.json().id]);
  assert.deepEqual([Number(ph.checklist_item_id), Number(ph.job_id), ph.stage, ph.created_by, ph.device], [first.id, mi.job_id, 'before', null, 'tenant portal']);
  assert.ok(new Date(ph.taken_at).getTime() >= before - 5000, 'time-stamped by the server, not by the device');
  r = await anon.post(`/share/tenant/${link.token}/inspection?format=json`, { inspection_id: String(mi.id), item_id: String(first.id), done: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const it = await one('SELECT done, done_by FROM field_checklist_items WHERE id=?', [first.id]);
  assert.deepEqual([Number(it.done), it.done_by], [1, null]);
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='inspection' AND said LIKE '%by the resident on the tenant portal%'", [mi.job_id]));
  const otherItem = (await ins.readInspection(t.scope, other.id)).items[0];
  r = await anon.post(`/share/tenant/${link.token}/inspection?format=json`, { inspection_id: String(other.id), item_id: String(otherItem.id), done: '1' });
  assert.equal(r.statusCode, 404, 'not this lease\'s inspection');
  await ins.markDone(t.scope, { inspection_id: mi.id });
  r = await anon.post(`/share/tenant/${link.token}/inspection?format=json`, { inspection_id: String(mi.id), item_id: String(first.id), done: '0' });
  assert.equal(r.statusCode, 409, 'a done inspection is closed to the tenant');
});
