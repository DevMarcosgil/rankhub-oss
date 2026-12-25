// r11 money track (2026-10-05): BUG-052 + BQ-29. The material order of a signed proposal becomes a record: status
// draft -> sent -> confirmed -> delivered -> invoiced (Roofr lane 2, migration 257), quantities editable while it is a draft (revision-checked), CSV and PDF read the record.
// GET writes nothing; money.edit is needed to change it and money.view to see it. Fixture as test/field.order.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r11-money-order-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { userId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS order' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'order.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function signed(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const v = createBrowser(app);
  const r = await v.post(`/p/${sent.public_path.slice(3)}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  return made.id;
}
const orders = async (t) => Number((await one('SELECT COUNT(*) AS n FROM field_material_orders WHERE workspace_id=?', [t.workspaceId])).n);

test('BUG-052: start the record, edit quantities (draft only, revision-checked), status sent/delivered; CSV follows the record', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  const first = await a.read('order', `&proposal=${id}`);
  assert.equal(first.extra.order.record, null);
  assert.equal(await orders(a), 0, 'opening the order writes nothing');
  const page = await a.b.get(`/field/order?project=${a.projectId}&proposal=${id}`);
  assert.match(page.body, /name="action" value="start-order"/);

  const started = await a.must('order', { action: 'start-order', proposal: String(id) });
  assert.equal(started.status, 'draft');
  const again = await a.must('order', { action: 'start-order', proposal: String(id) });
  assert.equal(again.existed, true, 'a second start returns the same record');
  assert.equal(await orders(a), 1);

  let vm = await a.read('order', `&proposal=${id}`);
  const shingles = vm.extra.order.groups.flatMap(g => g.items).find(i => i.name === 'Architectural shingles');
  assert.ok(shingles.line_id);
  assert.equal(shingles.qty, 28);
  const rev = vm.extra.order.record.revision;
  const saved = await a.must('order', { action: 'save-lines', proposal: String(id), revision: String(rev), line_id: [String(shingles.line_id)], qty: ['30.5'] });
  assert.equal(saved.changed, 1);
  const stale = await a.act('order', { action: 'save-lines', proposal: String(id), revision: String(rev), line_id: [String(shingles.line_id)], qty: ['31'] });
  assert.equal(stale.statusCode, 409, 'a stale form is refused');
  const bad = await a.act('order', { action: 'save-lines', proposal: String(id), line_id: [String(shingles.line_id)], qty: ['-1'] });
  assert.equal(bad.statusCode, 400);

  vm = await a.read('order', `&proposal=${id}`);
  const edited = vm.extra.order.groups.flatMap(g => g.items).find(i => i.name === 'Architectural shingles');
  assert.equal(edited.qty, 30.5); assert.equal(edited.signed_qty, 28); assert.equal(edited.total_cents, Math.round(30.5 * 9000));
  const csv = await a.b.get(`/field/order/${id}/order.csv?project=${a.projectId}`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Architectural shingles,TST-SHG,30\.5,sq,90\.00,2745\.00/);
  const pdf = await a.b.get(`/field/order/${id}/order.pdf?project=${a.projectId}`);
  assert.equal(pdf.statusCode, 200);

  await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'ordered', note: 'PO 1234' }); // the old word still works: it is sent
  const locked = await a.act('order', { action: 'save-lines', proposal: String(id), line_id: [String(shingles.line_id)], qty: ['29'] });
  assert.equal(locked.statusCode, 409, 'quantities lock once sent');
  assert.match(locked.json().error, /Set it back to draft/);
  await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'delivered' });
  const done = await one('SELECT * FROM field_material_orders WHERE proposal_id=?', [id]);
  assert.equal(done.status, 'delivered'); assert.ok(done.ordered_at && done.delivered_at); assert.equal(done.note, 'PO 1234');
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Material order%' ORDER BY id", [f.job.id]);
  assert.equal(log.length, 4, log.map(l => l.said).join(' | '));
});

test('BUG-052: changing the order needs money.edit; a role without money.view does not see it', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  const mk = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat', 'member']);
    const role = await team.createRole(a.scope, { name: `R ${email}`, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    return client(r.insertId, a.workspaceId, a.projectId);
  };
  const lead = await mk('lead@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
  const refused = await lead.act('order', { action: 'start-order', proposal: String(id) });
  assert.equal(refused.statusCode, 403);
  assert.equal(await orders(a), 0);
  const crew = await mk('crew@example.com', ['jobs.view', 'time.edit']);
  const hidden = await crew.b.get(`/field/order?format=json&project=${a.projectId}&proposal=${id}`);
  assert.equal(hidden.statusCode, 403);
  assert.doesNotMatch(hidden.body, /Architectural shingles/);
});

async function mkLead(a, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat', 'member']);
  const role = await team.createRole(a.scope, { name: `R ${email}`, permissions });
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, a.workspaceId, a.projectId);
}
const setStatus = (a, id, status, extra = {}) => a.act('order', { action: 'set-order-status', proposal: String(id), status, ...extra });
const statusOf = async (id) => (await one('SELECT status FROM field_material_orders WHERE proposal_id=?', [id])).status;
const apCount = async (a) => Number((await one('SELECT COUNT(*) AS n FROM field_ap WHERE workspace_id=?', [a.workspaceId])).n);

test('Roofr lane 2: the status chain draft > sent > confirmed > delivered > invoiced, one step at a time, validated on the server', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  await a.must('order', { action: 'start-order', proposal: String(id) });
  assert.equal((await setStatus(a, id, 'delivered')).statusCode, 409, 'draft cannot jump to delivered');
  assert.equal((await setStatus(a, id, 'invoiced')).statusCode, 409, 'draft cannot jump to invoiced');
  assert.equal((await setStatus(a, id, 'bogus')).statusCode, 400);
  assert.equal((await setStatus(a, id, 'sent', { supplier_ref: 'PO-77' })).statusCode, 200);
  let row = await one('SELECT * FROM field_material_orders WHERE proposal_id=?', [id]);
  assert.ok(row.sent_at && !row.confirmed_at); assert.equal(row.supplier_ref, 'PO-77');
  assert.equal((await setStatus(a, id, 'confirmed')).statusCode, 200);
  row = await one('SELECT * FROM field_material_orders WHERE proposal_id=?', [id]);
  assert.ok(row.confirmed_at);
  assert.equal((await setStatus(a, id, 'sent')).statusCode, 200, 'one step back is allowed before delivery');
  assert.equal((await setStatus(a, id, 'draft')).statusCode, 200);
  row = await one('SELECT * FROM field_material_orders WHERE proposal_id=?', [id]);
  assert.ok(!row.sent_at && !row.confirmed_at, 'going back to draft clears the dates');
  await setStatus(a, id, 'sent'); await setStatus(a, id, 'delivered');
  assert.equal(await statusOf(id), 'delivered', 'a supplier who never confirms may be skipped');
  assert.equal((await setStatus(a, id, 'sent')).statusCode, 409, 'delivered goes back one step only');
  const noNote = await setStatus(a, id, 'confirmed');
  assert.equal(noNote.statusCode, 400); assert.match(noNote.json().error, /note/i);
  assert.equal((await setStatus(a, id, 'confirmed', { note: 'wrong delivery, refused' })).statusCode, 200);
  assert.equal(await statusOf(id), 'confirmed');
  assert.equal((await setStatus(a, id, 'invoiced')).statusCode, 409, 'confirmed cannot jump to invoiced');
});

test('Roofr lane 2: invoiced posts one A/P bill per supplier to Books, once; it needs money.edit; invoiced is final', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  await a.must('order', { action: 'start-order', proposal: String(id) });
  for (const st of ['sent', 'delivered']) await a.must('order', { action: 'set-order-status', proposal: String(id), status: st });
  const orderId = (await one('SELECT id FROM field_material_orders WHERE proposal_id=?', [id])).id;
  const lead = await mkLead(a, 'viewer@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
  const refused = await lead.act('order', { action: 'set-order-status', proposal: String(id), status: 'invoiced' });
  assert.equal(refused.statusCode, 403);
  assert.equal(await statusOf(id), 'delivered');
  assert.equal(await apCount(a), 0, 'no money.edit, no bill');

  const lines = await q('SELECT supplier, qty, unit_cost_cents FROM field_material_order_lines WHERE order_id=?', [orderId]);
  const want = new Map();
  for (const l of lines) want.set(l.supplier, (want.get(l.supplier) || 0) + Math.round(Number(l.qty) * Number(l.unit_cost_cents)));
  assert.equal(want.get('ABC Supply'), 28 * 9000 + 3 * 7000, 'fixture: 28 sq shingles + 3 rolls underlayment');

  const done = await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'invoiced', supplier_ref: 'INV-9' });
  assert.equal(done.status, 'invoiced'); assert.equal(done.bills.length, want.size);
  const bills = await q('SELECT supplier, amount_cents, invoice_no, material_order_id, job_id FROM field_ap WHERE workspace_id=? ORDER BY supplier', [a.workspaceId]);
  assert.equal(bills.length, want.size);
  for (const b of bills) { assert.equal(Number(b.amount_cents), want.get(b.supplier)); assert.equal(b.invoice_no, 'INV-9'); assert.equal(Number(b.material_order_id), Number(orderId)); assert.equal(Number(b.job_id), f.job.id); }
  assert.ok((await one('SELECT invoiced_at FROM field_material_orders WHERE id=?', [orderId])).invoiced_at);

  const again = await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'invoiced' });
  assert.equal(again.unchanged, true, 're-posting is a no-op');
  assert.equal(await apCount(a), want.size, 'still one bill per supplier');
  assert.equal((await setStatus(a, id, 'delivered', { note: 'x' })).statusCode, 409, 'invoiced is final');
  assert.equal((await setStatus(a, id, 'invoiced', { note: 'edit after the fact' })).statusCode, 409);
});

test('Roofr lane 2: a line with no unit cost blocks the bill; skip_bill marks it invoiced without posting', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  await a.must('order', { action: 'start-order', proposal: String(id) });
  for (const st of ['sent', 'delivered']) await a.must('order', { action: 'set-order-status', proposal: String(id), status: st });
  const orderId = (await one('SELECT id FROM field_material_orders WHERE proposal_id=?', [id])).id;
  await q('UPDATE field_material_order_lines SET unit_cost_cents=NULL WHERE order_id=? AND name=?', [orderId, 'Synthetic underlayment']);
  const blocked = await setStatus(a, id, 'invoiced');
  assert.equal(blocked.statusCode, 409); assert.match(blocked.json().error, /no unit cost/);
  assert.equal(await statusOf(id), 'delivered', 'the refusal rolled the status back');
  assert.equal(await apCount(a), 0);
  await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'invoiced', skip_bill: '1' });
  assert.equal(await statusOf(id), 'invoiced');
  assert.equal(await apCount(a), 0);
});

test('Roofr lane 2: the order page escapes the supplier ref and lists only the legal next statuses', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const id = await signed(a, f);
  await a.must('order', { action: 'start-order', proposal: String(id) });
  await a.must('order', { action: 'set-order-status', proposal: String(id), status: 'sent', supplier_ref: '<script>alert(1)</script>' });
  const page = await a.b.get(`/field/order?project=${a.projectId}&proposal=${id}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /<script>alert\(1\)<\/script>/);
  assert.match(page.body, /&lt;script&gt;/);
  assert.doesNotMatch(page.body, /<option[^>]*>invoiced<\/option>/, 'sent cannot go to invoiced');
});
