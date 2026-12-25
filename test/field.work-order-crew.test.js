// test/field.work-order-crew.test.js — Roofr lane C, RF-10 against the database: crew leads (contacts tagged crew), a
// work order sent to one (dispatched + a share token hashed at rest + the Spanish copy and the calendar push as
// injectable steps), the crew lead's page and answer from the public link, items typed or pulled from a proposal,
// instruction templates, photo and report attachments, the Dispatch Calendar / Google sync flags, and the PDFs. Same
// harness and fixture as test/field.order.test.js. Needs TEST_DATABASE_URL (CI has MySQL).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-lane-c-wo-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { hashToken } from '../src/util/token-hash.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');
const wo = await import('../src/field/work-orders.js');
const cal = await import('../src/field/calendar.js');
const gcal = await import('../src/field/gcal-sync.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });
const noop = { translate: async () => ({ available: false, reason: 'not in tests' }), calendarSync: async () => ({ queued: 0 }) };
async function setup(email = 'owner-a@example.com') {
  const a = await tenant(email); const f = await seedRoofr(a);
  const lead = await wo.createCrewLead(a.scope, { name: 'Luis Crew', phone: '859-555-0100', company: 'LC Roofing' });
  const made = await wo.createWorkOrder(a.scope, { job_id: f.job.id, title: 'Tear-off and dry-in', instructions: 'Start at the back. Tarp the pool.', scheduled_start: '2026-11-03T08:00', scheduled_end: '2026-11-03T16:00', crew_lead_contact_id: lead.id });
  return { a, f, lead, id: Number(made.id) };
}

test('crew leads are contacts tagged "crew": created here (phone or email required, no duplicate email), listed, and the only valid crew_lead_contact_id', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await rejects(wo.createCrewLead(a.scope, { name: 'Nobody' }), 400, /phone or an email/);
  const lead = await wo.createCrewLead(a.scope, { name: 'Luis Crew', email: 'Luis@Example.com', company: 'LC Roofing' });
  assert.equal(lead.email, 'luis@example.com');
  await rejects(wo.createCrewLead(a.scope, { name: 'Luis again', email: 'luis@example.com' }), 409, /already uses that email/);
  assert.deepEqual((await wo.listCrewLeads(a.scope)).map(c => [c.id, c.name, c.company]), [[lead.id, 'Luis Crew', 'LC Roofing']]);
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=?', [lead.id])).map(r => r.tag), ['crew']);
  const plain = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, 'Dana Customer', '859-555-0199']);
  await rejects(wo.createWorkOrder(a.scope, { job_id: f.job.id, title: 'x', crew_lead_contact_id: plain.insertId }), 404, /tagged "crew"/);
  const made = await wo.createWorkOrder(a.scope, { job_id: f.job.id, title: 'x', crew_lead_contact_id: lead.id, show_costs: '0', translate_to: 'es' });
  const w = await wo.readWorkOrder(a.scope, made.id);
  assert.deepEqual([w.crew_lead.name, w.crew_lead.email, w.show_costs, w.show_customer, w.create_event, w.request_approval, w.translate_to, w.sent, w.share], ['Luis Crew', 'luis@example.com', false, true, true, true, 'es', false, null]);
  const b = await tenant('owner-b@example.com');
  assert.deepEqual(await wo.listCrewLeads(b.scope), [], 'another workspace sees no crew leads');
  await rejects(wo.readWorkOrder(b.scope, made.id), 404);
});

test('send: blocked without a crew lead or crew; sends to dispatched with sent_at and a token shown once (only its hash stored); a re-send replaces the link and resets the answer; the Spanish copy and the calendar push are asked only when wanted; not once started', async () => {
  const { a, f, id } = await setup();
  const bare = await wo.createWorkOrder(a.scope, { job_id: f.job.id, title: 'No lead yet' });
  await rejects(wo.sendWorkOrder(a.scope, { work_order_id: bare.id }, noop), 400, /Pick a crew lead/);
  let translated = 0; let synced = 0;
  const deps = { translate: async () => { translated++; return { available: false, reason: 'no key in tests' }; }, calendarSync: async () => { synced++; return { queued: 1, accounts: 1 }; } };
  const sent = await wo.sendWorkOrder(a.scope, { work_order_id: id }, deps);
  assert.equal(sent.status, 'dispatched'); assert.match(sent.token, /^[A-Za-z0-9_-]{43}$/); assert.equal(sent.url, `/share/work-order/${sent.token}`); assert.equal(sent.hint, sent.token.slice(-6));
  assert.deepEqual([translated, synced], [0, 1], 'English only: no translation; dates + create_event: a calendar push');
  assert.deepEqual(sent.calendar, { queued: 1, accounts: 1 }); assert.equal(sent.translation, null);
  const row = await one('SELECT status, sent_at, share_hash, share_hint, approval_response FROM field_work_orders WHERE id=?', [id]);
  assert.equal(row.status, 'dispatched'); assert.ok(row.sent_at); assert.equal(row.share_hash, hashToken(sent.token)); assert.equal(row.share_hint, sent.hint); assert.equal(row.approval_response, null);
  assert.notEqual(row.share_hash, sent.token, 'the token itself is never stored');
  const w = await wo.readWorkOrder(a.scope, id);
  assert.equal(w.sent, true); assert.deepEqual(w.share, { hint: sent.hint, made_at: w.share.made_at }); assert.ok(!('token' in w) && !JSON.stringify(w).includes(sent.token), 'the read never carries the token');
  // the public row answers to the token, not to its hash or another token
  const firstDelivery = await wo.readByShareToken(sent.token);
  assert.equal(firstDelivery.id, id);
  assert.equal(await wo.readByShareToken(row.share_hash), null);
  // the crew lead accepts; a re-send with Spanish + no event makes a new link and clears the answer
  await wo.respondApproval(sent.token, { response: 'accepted' });
  assert.equal((await wo.readWorkOrder(a.scope, id)).status, 'accepted');
  await wo.updateWorkOrder(a.scope, { work_order_id: id, translate_to: 'es', create_event: '0' });
  const again = await wo.sendWorkOrder(a.scope, { work_order_id: id }, deps);
  assert.notEqual(again.token, sent.token); assert.equal(again.status, 'dispatched');
  assert.deepEqual([translated, synced], [1, 1], 'Spanish asked; no event asked');
  assert.equal(again.translation.available, false); assert.match(again.translation.reason, /no key/);
  assert.equal(await wo.readByShareToken(sent.token), null, 'the old link stops working');
  assert.equal(await wo.markViewed(firstDelivery, sent.token), false, 'a request on the replaced link cannot mark the new delivery viewed');
  const w2 = await wo.readWorkOrder(a.scope, id);
  assert.equal(w2.approval_response, null); assert.equal(w2.status, 'dispatched');
  // the send survives a failing translation step and a failing calendar step
  const rough = await wo.sendWorkOrder(a.scope, { work_order_id: id }, { translate: async () => { throw new Error('provider down'); }, calendarSync: async () => { throw new Error('queue down'); } });
  assert.equal(rough.status, 'dispatched'); assert.match(rough.translation.reason, /provider down/);
  await wo.setWorkOrderStatus(a.scope, { work_order_id: id, status: 'in_progress' });
  await rejects(wo.sendWorkOrder(a.scope, { work_order_id: id }, noop), 409, /cannot be sent/);
  await rejects(wo.sendWorkOrder(a.scope, { work_order_id: id, revision: '1' }, noop), 409);
  // the tool: send-wo returns the link once (no redirect) and the page shows it
  const r = await a.act('work-orders', { action: 'send-wo', work_order_id: bare.id });
  assert.equal(r.statusCode, 400, r.body);
  await wo.updateWorkOrder(a.scope, { work_order_id: bare.id, crew_lead_contact_id: (await wo.listCrewLeads(a.scope))[0].id });
  const viaTool = await a.act('work-orders', { action: 'send-wo', work_order_id: bare.id });
  assert.equal(viaTool.statusCode, 200, viaTool.body);
  const body = viaTool.json();
  assert.match(body.extra.new_link.url, /\/share\/work-order\/[A-Za-z0-9_-]{43}$/); assert.equal(body.redirect, undefined, 'the link shows once: no redirect');
});

test('the crew lead\'s page: HTML and JSON, customer only with show_customer, costs only with show_costs, accept / decline from the link (a decline needs a note), no answer once done, 404 for a bad or replaced token or a canceled work order', async () => {
  const { a, id } = await setup();
  await wo.setItems(a.scope, { work_order_id: id, items: [{ type: 'labor', name: 'Tear-off', unit: 'sq', unit_cost_cents: 4550, qty: 24.6 }, { type: 'material', name: 'Shingles', unit: 'sq', unit_cost_cents: 9000, qty: 28 }] });
  const sent = await wo.sendWorkOrder(a.scope, { work_order_id: id }, noop);
  const v = createBrowser(app);
  const html = await v.get(`/share/work-order/${sent.token}`);
  assert.equal(html.statusCode, 200, html.body); assert.match(html.body, /Tear-off and dry-in/); assert.match(html.body, /Dana Ross/); assert.match(html.body, /12 Test Ln, Richmond KY/); assert.match(html.body, /Accept/);
  assert.match(html.body, /class="chip">Viewed</, 'the first public response reflects the persisted transition');
  assert.equal(html.headers['x-robots-tag'], 'noindex'); assert.match(String(html.headers['cache-control']), /no-store/);
  const js = (await v.get(`/share/work-order/${sent.token}?format=json`)).json();
  assert.equal(js.status, 'viewed');
  assert.equal(js.customer.name, 'Dana Ross'); assert.equal(js.show_costs, true); assert.equal(js.items[1].total_cents, 252000); assert.equal(js.total_cents, 252000 + Math.round(24.6 * 4550)); assert.deepEqual(js.approval, { asked: true, response: null, note: '', at: null, open: true });
  assert.ok(!('share_hash' in js) && !('workspace_id' in js), 'nothing internal leaks');
  // hide the customer and the costs: the page follows
  await wo.updateWorkOrder(a.scope, { work_order_id: id, show_customer: '0', show_costs: '0' });
  const hidden = (await v.get(`/share/work-order/${sent.token}?format=json`)).json();
  assert.equal(hidden.customer, null); assert.equal(hidden.items[1].unit_cost_cents, null); assert.equal(hidden.total_cents, null); assert.equal(hidden.items[1].qty, 28);
  assert.doesNotMatch((await v.get(`/share/work-order/${sent.token}`)).body, /Dana Ross/);
  // decline needs a note; accept works; the office sees it
  const noNote = await v.post(`/share/work-order/${sent.token}/respond?format=json`, { response: 'declined' });
  assert.equal(noNote.statusCode, 400); assert.match(noNote.json().error, /Say why/);
  const accepted = await v.post(`/share/work-order/${sent.token}/respond`, { response: 'accepted' });
  assert.equal(accepted.statusCode, 303); assert.match(String(accepted.headers.location), /done=respond$/);
  let w = await wo.readWorkOrder(a.scope, id);
  assert.equal(w.status, 'accepted'); assert.equal(w.approval_response, 'accepted'); assert.ok(w.approval_at);
  assert.match((await q("SELECT said FROM field_log WHERE job_id=? AND kind='work_order' ORDER BY id DESC LIMIT 1", [w.job_id]))[0].said, /Luis Crew accepted it from the link/);
  const declined = await v.post(`/share/work-order/${sent.token}/respond?format=json`, { response: 'declined', note: 'Rain all week' });
  assert.equal(declined.statusCode, 200);
  w = await wo.readWorkOrder(a.scope, id);
  assert.equal(w.status, 'declined'); assert.equal(w.approval_note, 'Rain all week');
  await wo.setWorkOrderStatus(a.scope, { work_order_id: id, status: 'accepted' }); await wo.setWorkOrderStatus(a.scope, { work_order_id: id, status: 'in_progress' }); await wo.setWorkOrderStatus(a.scope, { work_order_id: id, status: 'done' });
  assert.equal((await v.post(`/share/work-order/${sent.token}/respond?format=json`, { response: 'accepted' })).statusCode, 409);
  assert.equal((await v.get(`/share/work-order/${sent.token}?format=json`)).json().approval.open, false);
  const other = await wo.createWorkOrder(a.scope, { job_id: w.job_id, title: 'Another job', crew_lead_contact_id: w.crew_lead_contact_id, request_approval: '1' });
  const otherSent = await wo.sendWorkOrder(a.scope, { work_order_id: other.id }, noop);
  const otherUrl = `/share/work-order/${otherSent.token}`;
  assert.equal((await v.get(`${otherUrl}?format=json`)).json().status, 'viewed');
  assert.equal((await v.post(`${otherUrl}/respond?format=json`, { response: 'declined', note: 'Fully booked' })).statusCode, 200);
  assert.equal((await wo.readWorkOrder(a.scope, other.id)).status, 'declined');
  // not asked for an answer: 409 from the link
  const quiet = await wo.createWorkOrder(a.scope, { job_id: w.job_id, title: 'Quiet one', crew_lead_contact_id: w.crew_lead_contact_id, request_approval: '0' });
  const qs = await wo.sendWorkOrder(a.scope, { work_order_id: quiet.id }, noop);
  assert.equal((await v.post(`/share/work-order/${qs.token}/respond?format=json`, { response: 'accepted' })).statusCode, 409);
  assert.doesNotMatch((await v.get(`/share/work-order/${qs.token}`)).body, /name="response"/);
  // bad, replaced and canceled links
  assert.equal((await v.get('/share/work-order/not-a-token')).statusCode, 404);
  assert.equal((await v.get(`/share/work-order/${'A'.repeat(43)}?format=json`)).statusCode, 404);
  await wo.setWorkOrderStatus(a.scope, { work_order_id: quiet.id, status: 'canceled' });
  assert.equal((await v.get(`/share/work-order/${qs.token}`)).statusCode, 404, 'canceled: the link is gone');
});

test('items: typed through the form (cents math, total on the work order), pulled from a proposal option and a material order of the same job (not another job), replaced as a grid', async () => {
  const { a, f, id } = await setup();
  const saved = await a.must('work-orders', { action: 'save-wo-items', work_order_id: id, item_type: ['labor', 'material', 'other'], item_name: ['Tear-off', 'Shingles', ''], item_details: ['two layers', '', ''], item_unit: ['sq', 'sq', ''], item_unit_cost: ['45.50', '90', ''], item_qty: ['24.6', '28', ''] });
  assert.equal(saved.count, 2); assert.equal(saved.total_cents, Math.round(24.6 * 4550) + 28 * 9000);
  let items = await wo.listItems(a.scope, id);
  assert.deepEqual(items.map(i => [i.type, i.name, i.details, i.unit_cost_cents, i.qty, i.total_cents, i.source]), [['labor', 'Tear-off', 'two layers', 4550, 24.6, Math.round(24.6 * 4550), 'manual'], ['material', 'Shingles', '', 9000, 28, 252000, 'manual']]);
  assert.equal((await wo.readWorkOrder(a.scope, id)).total_cents, saved.total_cents);
  // from the job's draft proposal, option Best: labor -> labor, materials -> material, the dump fee -> other
  const p = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const imp = await wo.importItems(a.scope, { work_order_id: id, from: 'proposal', source_id: p.id, option: 'best' });
  assert.ok(imp.added >= 6, `Best has 7 lines (one may be 0-qty): ${imp.added}`);
  items = await wo.listItems(a.scope, id);
  assert.ok(items.some(i => i.type === 'labor' && i.name === 'Install labor' && i.source === 'proposal' && i.source_id === p.id));
  assert.ok(items.some(i => i.type === 'other' && i.name === 'Dump fee' && i.unit_cost_cents === 45000));
  assert.ok(items.filter(i => i.type === 'material').length >= 4);
  assert.deepEqual((await wo.readWorkOrder(a.scope, id)).source_proposal_ids, [p.id]);
  await rejects(wo.importItems(a.scope, { work_order_id: id, from: 'proposal', source_id: p.id, option: 'platinum' }), 404);
  await rejects(wo.importItems(a.scope, { work_order_id: id, from: 'bank', source_id: p.id }), 400, /"proposal" or "order"/);
  // from a material order of the job
  const mo = await orders.startOrder(a.scope, { proposal_id: p.id, option: 'good', continue_anyway: '1' });
  const fromOrder = await wo.importItems(a.scope, { work_order_id: id, from: 'order', source_id: mo.id });
  assert.equal(fromOrder.added, 3);
  assert.deepEqual((await wo.readWorkOrder(a.scope, id)).source_order_ids, [mo.id]);
  assert.ok((await wo.listItems(a.scope, id)).some(i => i.source === 'order' && i.source_id === mo.id && i.type === 'material' && /ABC Supply/.test(i.details)));
  // another job's proposal is refused
  const other = await a.must('board', { action: 'create', customer_name: 'Kit Kale', address: '2 Fake Rd, Testville KY' });
  const p2 = await proposals.createProposal(a.scope, { job_id: other.id, template_id: f.template_id, measure_id: f.measure_id }).catch(() => null);
  if (p2) await rejects(wo.importItems(a.scope, { work_order_id: id, from: 'proposal', source_id: p2.id }), 409, /another job/);
  // the grid replaces everything
  await wo.setItems(a.scope, { work_order_id: id, items: [] });
  assert.deepEqual(await wo.listItems(a.scope, id), []); assert.equal((await wo.readWorkOrder(a.scope, id)).total_cents, 0);
  // removing the work order removes its items
  await wo.setItems(a.scope, { work_order_id: id, items: [{ type: 'labor', name: 'x', qty: 1 }] });
  await wo.removeWorkOrder(a.scope, { work_order_id: id });
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_work_order_items WHERE work_order_id=?', [id])).n, 0);
});

test('instruction templates: save (unique name), list, insert into the instructions (appended), update, archive; attachments: only the job\'s own photos and reports, served from the link', async () => {
  const { a, f, id } = await setup();
  const t = await wo.saveInstructionTemplate(a.scope, { name: 'Safety', body: 'Harnesses on. Cones at the drive.' });
  await rejects(wo.saveInstructionTemplate(a.scope, { name: 'safety ', body: 'dup' }), 409, /already exists/);
  await rejects(wo.saveInstructionTemplate(a.scope, { name: 'Empty', body: '' }), 400, /required/);
  const applied = await wo.applyInstructionTemplate(a.scope, { work_order_id: id, template_id: t.id });
  assert.equal(applied.instructions, 'Start at the back. Tarp the pool.\n\nHarnesses on. Cones at the drive.');
  assert.equal((await wo.readWorkOrder(a.scope, id)).instructions, applied.instructions);
  await wo.saveInstructionTemplate(a.scope, { template_id: t.id, name: 'Safety first', body: 'Harnesses on.' });
  assert.deepEqual((await wo.listInstructionTemplates(a.scope)).map(x => [x.name, x.body]), [['Safety first', 'Harnesses on.']]);
  await wo.archiveInstructionTemplate(a.scope, { template_id: t.id });
  assert.deepEqual(await wo.listInstructionTemplates(a.scope), []);
  assert.equal((await wo.listInstructionTemplates(a.scope, { active: false })).length, 1);
  const page = await a.read('work-orders', `&wo=${id}`);
  assert.deepEqual(page.extra.instruction_templates, []); assert.ok(Array.isArray(page.extra.crew_leads) && page.extra.crew_leads.length === 1); assert.ok(page.extra.attachable);
  // photos and reports of the job
  const photo = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, f.job.id, '11111111-1111-4111-8111-111111111111', 'before']);
  const other = await a.must('board', { action: 'create', customer_name: 'Kit Kale', address: '2 Fake Rd, Testville KY' });
  const stranger = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, other.id, '22222222-2222-4222-8222-222222222222', 'before']);
  await rejects(wo.attachPhotos(a.scope, { work_order_id: id, photo_ids: [photo.insertId, stranger.insertId] }), 404, /not on this job/);
  const att = await wo.attachPhotos(a.scope, { work_order_id: id, photo_ids: ['', String(photo.insertId)] });
  assert.deepEqual(att.photo_ids, [photo.insertId]);
  await rejects(wo.attachReports(a.scope, { work_order_id: id, report_ids: [999999] }), 404, /Report/);
  await wo.attachReports(a.scope, { work_order_id: id, report_ids: [f.measure_id] });
  const w = await wo.readWorkOrder(a.scope, id);
  assert.deepEqual([w.photo_ids, w.report_ids], [[photo.insertId], [f.measure_id]]);
  const listed = await wo.attachableFor(a.scope, w);
  assert.deepEqual(listed.photos.map(p => [p.id, p.attached]), [[photo.insertId, true]]); assert.deepEqual(listed.measures.map(m => [m.id, m.attached]), [[f.measure_id, true]]);
  const sent = await wo.sendWorkOrder(a.scope, { work_order_id: id }, noop);
  const v = createBrowser(app);
  assert.equal((await v.get(`/share/work-order/${sent.token}/photo/${stranger.insertId}`)).statusCode, 404, 'not attached: not served');
  assert.equal((await v.get(`/share/work-order/${sent.token}/report/999999.pdf`)).statusCode, 404);
  const report = await v.get(`/share/work-order/${sent.token}/report/${f.measure_id}.pdf`);
  assert.equal(report.statusCode, 200, report.body); assert.match(String(report.headers['content-type']), /application\/pdf/);
  const pub = (await v.get(`/share/work-order/${sent.token}?format=json`)).json();
  assert.deepEqual([pub.photo_ids, pub.report_ids], [[photo.insertId], [f.measure_id]]);
  // PDFs: the crew copy from the link and for staff; another workspace gets nothing
  const pubPdf = await v.get(`/share/work-order/${sent.token}/work-order.pdf`);
  assert.equal(pubPdf.statusCode, 200); assert.match(String(pubPdf.headers['content-type']), /application\/pdf/);
  const staffPdf = await a.b.get(`/field/work-order/${id}/work-order.pdf?project=${a.projectId}`);
  assert.equal(staffPdf.statusCode, 200, staffPdf.body); assert.match(String(staffPdf.headers['content-type']), /application\/pdf/);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.b.get(`/field/work-order/${id}/work-order.pdf?project=${b.projectId}`)).statusCode, 404);
  assert.equal((await createBrowser(app).get(`/field/work-order/${id}/work-order.pdf?project=${a.projectId}`)).statusCode, 302, 'anonymous -> login');
});

test('calendar: the dispatch event carries sent / create_event; the Google sync leaves a draft out and takes it once sent; "no event" keeps it out', async () => {
  const { a, f, id } = await setup();
  const win = { from: '2026-11-03', to: '2026-11-04' };
  const draft = (await wo.calendarEvents(a.scope, win)).find(e => e.extendedProps.record_id === id);
  assert.ok(draft); assert.deepEqual([draft.extendedProps.sent, draft.extendedProps.create_event, draft.extendedProps.wo_status, draft.extendedProps.crew], [false, true, 'draft', 'Luis Crew']);
  const pick = async () => (await cal.loadEvents(a.scope, win)).events.filter(e => e.kind === 'dispatch' && e.id === `wo-${id}`);
  let ev = await pick();
  assert.equal(ev.length, 1); assert.deepEqual([ev[0].wo_status, ev[0].sent, ev[0].create_event], ['draft', false, true]);
  assert.deepEqual(gcal.selectAssigned(ev, { userId: a.userId, jobIds: new Set([f.job.id]) }), [], 'a draft is not pushed');
  await wo.sendWorkOrder(a.scope, { work_order_id: id }, noop);
  ev = await pick();
  assert.deepEqual([ev[0].wo_status, ev[0].sent], ['dispatched', true]);
  assert.equal(gcal.selectAssigned(ev, { userId: a.userId, jobIds: new Set([f.job.id]) }).length, 1, 'sent: pushed to the assigned calendar');
  assert.equal(gcal.selectAssigned(ev, { userId: a.userId, jobIds: new Set() }).length, 0, 'not my job: not mine');
  await wo.updateWorkOrder(a.scope, { work_order_id: id, create_event: '0' });
  assert.deepEqual(gcal.selectAssigned(await pick(), { userId: a.userId, jobIds: new Set([f.job.id]) }), [], '"no event": kept out even when sent');
});
