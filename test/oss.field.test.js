// test/oss.field.test.js — OSS track (2026-10-05) features in Jobs, each on a vendored open-source library:
//   SortableJS: Job Board drag posts the existing guarded move; checklist items reorder by drag (jobs.edit, 409 guard,
//               conditions follow their item).
//   FullCalendar: Dispatch Calendar (appointments + time entries + job dates; drag reschedules behind jobs.edit).
//   signature_pad: stroke data stored beside the PNG on every signature (migration 117).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORAGE = path.join(os.tmpdir(), `rh-oss-field-${process.pid}`);
process.env.FILE_STORAGE_DIR = STORAGE;
delete process.env.FILE_DRIVE_PARENT_ID;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const sigs = await import('../src/field/signatures.js');
const crmCal = await import('../src/crm/calendar.js');
const dispatch = await import('../src/field/dispatch.js');
const docs = await import('../src/field/documents.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); await fs.rm(STORAGE, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetTables(); await fs.rm(STORAGE, { recursive: true, force: true });
  docs.deps.http = async () => { throw new Error('drive refused in test'); };
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tk, tool, extra = '') => `/${tk}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '', tk = 'field') => { const r = await b.get(url(tk, tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload, tk = 'field') => b.post(url(tk, tool), payload);
  const must = async (tool, payload, tk = 'field') => { const r = await act(tool, payload, tk); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const html = async (tool, extra = '') => { const r = await b.get(`/field/${tool}?project=${projectId}${extra}`); return { status: r.statusCode, body: r.body }; };
  return { b, read, act, must, html, scope: { workspaceId, projectId, userId } };
}
async function tenant(email = 'oss-owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}`, name: 'Pat Owner' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Sam Crew', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, ...client(r.insertId, t.workspaceId, t.projectId) };
}
const CREW = ['jobs.view', 'documents.view'];
const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const STROKES = JSON.stringify([{ penColor: '#111', points: [{ x: 10.04, y: 20, time: 1700000000000, pressure: 0.5 }, { x: 30, y: 22.55, time: 1700000000016, pressure: 0.61 }] }, { points: [{ x: 40, y: 40, time: 1700000000300 }] }]);

// ---------- SortableJS: Job Board ----------
test('board: the page loads SortableJS and the guarded move form; a stale drag (expected_status) is a 409 and nothing moves', async () => {
  const a = await tenant();
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', status: 'Needs Bid' });
  const page = await a.html('board');
  assert.equal(page.status, 200);
  assert.match(page.body, /<script src="\/static\/vendor\/Sortable\.min\.js\?v=[^"]+" defer><\/script>\s*<script src="\/static\/field-board\.js\?v=[^"]+" defer>/);
  assert.match(page.body, /id="field-move"[\s\S]*name="expected_status"/);
  assert.match(page.body, new RegExp(`class="panel field-card" draggable="true" data-job="${job.id}" data-status="Needs Bid"`));
  // what the drop submits: the same move action the Move button posts
  await a.must('board', { action: 'move', job_id: job.id, expected_status: 'Needs Bid', status: 'Sold' });
  const stale = await a.act('board', { action: 'move', job_id: job.id, expected_status: 'Needs Bid', status: 'Canceled' });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Sold');
  const crew = await member(a, 'crew@example.com', CREW);
  const cp = await crew.html('board');
  assert.doesNotMatch(cp.body, /id="field-move"/, 'no move form (and so no drag target) without jobs.edit');
  assert.match(cp.body, /draggable="false"/);
});

// ---------- SortableJS: checklist reorder ----------
async function jobWithChecklist(a) {
  const job = await a.must('board', { action: 'create', customer_name: 'Lee Park' });
  const cl = await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch list' });
  for (const text of ['Tarp the yard', 'Tear off', 'Dry in']) await a.must('job', { action: 'add-item', checklist_id: cl.id, text });
  // item 4 waits on item 2 ("Tear off")
  await a.must('job', { action: 'add-item', checklist_id: cl.id, text: 'Photo the deck', condition_item: '2', condition_when: 'done' });
  const items = await q('SELECT id, position, text, `condition` FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [cl.id]);
  return { job, cl, items };
}
test('checklists: drag reorders (positions renumber, the condition follows its item), the tab renders the handle, the Job Log notes it', async () => {
  const a = await tenant();
  const { job, cl, items } = await jobWithChecklist(a);
  const ids = items.map(i => i.id);
  const page = await a.html('job', `&job=${job.id}&tab=checklists`);
  assert.match(page.body, new RegExp(`<tbody class="checklist-items" data-checklist="${cl.id}" data-sortable="1">`));
  assert.match(page.body, /class="checklist-handle"/);
  assert.match(page.body, /id="checklist-reorder"[\s\S]*name="expected"/);
  assert.match(page.body, /\/static\/vendor\/Sortable\.min\.js[\s\S]*\/static\/field-checklist-sort\.js/);
  // Item 4 is hidden until item 2 is done, so the page shows (and drags) items 1-3 only: move "Tear off" to the top.
  const shown = ids.slice(0, 3);
  const r = await a.must('job', { action: 'reorder-items', job_id: job.id, tab: 'checklists', checklist_id: cl.id, order: [ids[1], ids[0], ids[2]].join(','), expected: shown.join(',') });
  assert.equal(r.changed, true);
  const after = await q('SELECT id, position, `condition` FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [cl.id]);
  assert.deepEqual(after.map(i => i.id), [ids[1], ids[0], ids[2], ids[3]], 'the hidden item keeps its slot');
  assert.deepEqual(after.map(i => i.position), [1, 2, 3, 4]);
  const cond = after[3].condition; const c = typeof cond === 'string' ? JSON.parse(cond) : cond;
  assert.equal(c.item_position, 1, '"Tear off" is now #1, so the condition points at #1');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND said='Reordered Punch list'", [job.id]));
  // the same drag again is a no-op, not an error
  const again = await a.must('job', { action: 'reorder-items', checklist_id: cl.id, order: [ids[1], ids[0], ids[2]].join(','), expected: [ids[1], ids[0], ids[2]].join(',') });
  assert.equal(again.changed, false);
  // a browser form post redirects back to the Checklists tab
  const form = await a.b.post(`/field/job?project=${a.projectId}`, { project: String(a.projectId), action: 'reorder-items', job_id: String(job.id), tab: 'checklists', checklist_id: String(cl.id), order: [ids[0], ids[1], ids[2]].join(','), expected: [ids[1], ids[0], ids[2]].join(',') });
  assert.equal(form.statusCode, 302); assert.match(form.headers.location, /tab=checklists/);
});
test('checklists: stale page (409), a foreign item (404), duplicates (400), crew without jobs.edit (403), other workspace (404)', async () => {
  const a = await tenant();
  const { cl, items } = await jobWithChecklist(a);
  const ids = items.map(i => i.id);
  const stale = await a.act('job', { action: 'reorder-items', checklist_id: cl.id, order: [ids[2], ids[0], ids[1]].join(','), expected: [ids[1], ids[0], ids[2]].join(',') });
  assert.equal(stale.statusCode, 409, 'the page showed an order that is not the current one');
  assert.equal((await a.act('job', { action: 'reorder-items', checklist_id: cl.id, order: `${ids[0]},${ids[0]}`, expected: `${ids[0]},${ids[1]}` })).statusCode, 400);
  const other = await jobWithChecklist(a);
  assert.equal((await a.act('job', { action: 'reorder-items', checklist_id: cl.id, order: `${other.items[0].id},${ids[0]}`, expected: `${ids[0]},${other.items[0].id}` })).statusCode, 404);
  const crew = await member(a, 'crew2@example.com', CREW);
  const denied = await crew.act('job', { action: 'reorder-items', checklist_id: cl.id, order: [ids[1], ids[0]].join(','), expected: [ids[0], ids[1]].join(',') });
  assert.equal(denied.statusCode, 403, denied.body);
  const crewPage = await crew.html('job', `&job=${items.length && (await one('SELECT job_id FROM field_checklists WHERE id=?', [cl.id])).job_id}&tab=checklists`);
  assert.doesNotMatch(crewPage.body, /checklist-handle|id="checklist-reorder"/, 'no drag handle without jobs.edit');
  const b = await tenant('oss-other@example.com');
  assert.equal((await b.act('job', { action: 'reorder-items', checklist_id: cl.id, order: [ids[1], ids[0]].join(','), expected: [ids[0], ids[1]].join(',') })).statusCode, 404);
  assert.deepEqual((await q('SELECT id FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [cl.id])).map(r => r.id), ids, 'nothing moved');
});
test('checklists: reorderPlan is pure and keeps conditions on their items', () => {
  const items = [{ id: 1, position: 1 }, { id: 2, position: 2, condition: { item_position: 3, when: 'done' } }, { id: 3, position: 3 }];
  const plan = field.reorderPlan(items, [3, 1]);
  assert.deepEqual(plan.map(p => [p.id, p.position]), [[3, 1], [2, 2], [1, 3]]);
  assert.deepEqual(plan[1].condition, { item_position: 1, when: 'done' });
});

// ---------- FullCalendar: Dispatch Calendar ----------
const nextWeekday = () => { let d = new Date(Date.now() + 3 * 86400000); while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86400000); return d.toISOString().slice(0, 10); };
async function dispatchFixture(a) {
  const c = await a.must('calendars', { action: 'create-calendar', name: 'Roof inspection', timezone: 'America/New_York', duration_minutes: 60 }, 'crm');
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: JSON.stringify([0, 1, 2, 3, 4, 5, 6].map(day => ({ day, start: 540, end: 1020 }))), buffer_minutes: 0, slot_interval_minutes: 30, lead_minutes: 0 }, 'crm');
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat@example.com' }, 'crm');
  const day = nextWeekday();
  const appt = await a.must('calendars', { action: 'book', calendar_id: c.id, contact_id: contact.id, start_at: crmCal.localToIso(day, '10:00', 'America/New_York'), request_key: randomUUID(), title: 'Inspection $450 quote' }, 'crm');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', crew: 'Crew A' });
  await q('UPDATE field_jobs SET date_build_start=? WHERE id=?', [day, job.id]);
  const w = await a.must('timesheets', { action: 'add-worker', name: 'Rob Roofer', rate: '30' });
  await a.must('job', { action: 'add-time', job_id: job.id, worker_id: w.id, date: day, start: '07:00', end: '11:30' });
  return { c, contact, day, appt, job, w };
}
test('dispatch: one calendar of appointments, time entries and job dates; FullCalendar loads; no pay rates; money masked without money.view', async () => {
  const a = await tenant();
  const f = await dispatchFixture(a);
  const vm = await a.read('dispatch', `&start=${f.day}&end=${dispatch.rangeOf({ start: f.day }).to}`);
  assert.equal(vm.state, 'ok');
  const kinds = vm.extra.events.map(e => e.extendedProps.kind).sort();
  assert.ok(kinds.includes('appointment') && kinds.includes('time') && kinds.includes('milestone'), JSON.stringify(kinds));
  const appt = vm.extra.events.find(e => e.extendedProps.kind === 'appointment');
  assert.equal(appt.startEditable, true, 'the owner may drag it');
  assert.equal(appt.extendedProps.record_id, Number(f.appt.id));
  const time = vm.extra.events.find(e => e.extendedProps.kind === 'time');
  assert.match(time.title, /Rob Roofer · .* \(4\.5 h\)/);
  assert.equal(time.startEditable, false);
  assert.doesNotMatch(JSON.stringify(vm.extra.events), /hourly|rate_cents|3000/, 'no pay in any event');
  const ms = vm.extra.events.find(e => e.extendedProps.kind === 'milestone');
  assert.equal(ms.allDay, true); assert.equal(ms.start, f.day);
  assert.ok(vm.extra.events.every(e => /^var\(--chart-\d\)$/.test(e.backgroundColor)), 'token colours only');
  const page = await a.html('dispatch');
  assert.equal(page.status, 200);
  assert.match(page.body, /<script src="\/static\/vendor\/fullcalendar\.global\.min\.js\?v=[^"]+" defer>/);
  assert.match(page.body, /id="dispatch-calendar"[^>]*data-can-edit="1"/);
  assert.doesNotMatch(page.body.match(/<script type="application\/json" id="dispatch-events">([\s\S]*?)<\/script>/)[1], /<\//, 'the embedded JSON cannot close its script tag');
  const crew = await member(a, 'crew3@example.com', CREW);
  const cv = await crew.read('dispatch', `&start=${f.day}&end=${dispatch.rangeOf({ start: f.day }).to}`);
  const capp = cv.extra.events.find(e => e.extendedProps.kind === 'appointment');
  assert.equal(capp.startEditable, false, 'crew sees it read-only');
  assert.match(capp.title, /\$\*\*\*/); assert.doesNotMatch(capp.title, /\$450/, '#83: no amount without money.view');
  assert.equal(cv.extra.can_edit, false);
  const none = await member(a, 'none@example.com', ['documents.view']);
  assert.equal((await none.b.get(`/field/dispatch?format=json&project=${a.projectId}`)).statusCode, 403, 'jobs.view required');
  assert.equal((await a.b.get(`/field/dispatch?format=json&project=${a.projectId}&start=2026-01-01&end=2026-06-01`)).statusCode, 400, 'range capped');
});
test('dispatch: drag reschedules through the calendar rules; crew is refused; a stale or blocked move is a 409', async () => {
  const a = await tenant();
  const f = await dispatchFixture(a);
  const from = crmCal.localToIso(f.day, '10:00', 'America/New_York');
  const to = new Date(Date.parse(from) + 3 * 3600000).toISOString(); // 13:00 Eastern
  const crew = await member(a, 'crew4@example.com', CREW);
  const denied = await crew.act('dispatch', { action: 'move-appointment', appointment_id: f.appt.id, start_at: to, expected_start_at: new Date(Date.parse(from)).toISOString() });
  assert.equal(denied.statusCode, 403, denied.body);
  const moved = await a.act('dispatch', { action: 'move-appointment', appointment_id: f.appt.id, start_at: to, expected_start_at: new Date(Date.parse(from)).toISOString() });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(Number((await one('SELECT start_ms FROM crm_appointments WHERE id=?', [f.appt.id])).start_ms), Date.parse(to));
  const stale = await a.act('dispatch', { action: 'move-appointment', appointment_id: f.appt.id, start_at: new Date(Date.parse(to) + 3600000).toISOString(), expected_start_at: new Date(Date.parse(from)).toISOString() });
  assert.equal(stale.statusCode, 409, 'moved elsewhere first');
  const night = new Date(Date.parse(crmCal.localToIso(f.day, '23:00', 'America/New_York'))).toISOString();
  assert.equal((await a.act('dispatch', { action: 'move-appointment', appointment_id: f.appt.id, start_at: night, expected_start_at: to })).statusCode, 409, 'outside opening hours');
  // #83 (round 7): a custom role with admin + jobs.edit but no money.* may drag, yet neither the feed nor the move's
  // echo carries the quoted amount.
  const lead = await member(a, 'lead-nomoney@example.com', ['admin', 'jobs.view', 'jobs.edit']);
  const lv = await lead.read('dispatch', `&start=${f.day}&end=${dispatch.rangeOf({ start: f.day }).to}`);
  const lapp = lv.extra.events.find(e => e.extendedProps.kind === 'appointment');
  assert.equal(lapp.startEditable, true, 'jobs.edit may drag');
  assert.doesNotMatch(JSON.stringify(lv), /\$450/, 'no amount in the feed without money.view');
  const back = await lead.act('dispatch', { action: 'move-appointment', appointment_id: f.appt.id, start_at: from, expected_start_at: to });
  assert.equal(back.statusCode, 200, back.body);
  assert.doesNotMatch(back.body, /\$450/, 'the move response masks the amount too');
  assert.match(back.json().result.title, /\$\*\*\*/);
  const b = await tenant('oss-other2@example.com');
  assert.equal((await b.act('dispatch',{ action: 'move-appointment', appointment_id: f.appt.id, start_at: to, expected_start_at: to })).statusCode, 404, 'other workspace');
});

// ---------- signature_pad: strokes ----------
test('signatures: strokes are validated, normalised and stored beside the PNG (117); none sent stays NULL', async () => {
  const a = await tenant();
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const docId = Number(job.id); // signDocument needs a positive id of the signed thing; the kind 'test' keeps it apart
  const png = sigs.parseSignaturePng(PNG_1PX);
  const hash = 'a'.repeat(64);
  const s1 = await sigs.signDocument(a.scope, { kind: 'test', document_id: docId, signer: { name: 'Casey Signer' }, png, hash, strokes: STROKES });
  const stored = await sigs.readSignatureStrokes(a.scope, s1.id);
  assert.equal(stored.v, 1); assert.equal(stored.lib, 'signature_pad@5.1.4');
  assert.deepEqual(stored.strokes[0].points[0], { x: 10, y: 20, t: 1700000000000, p: 0.5 });
  assert.equal(stored.strokes[1].points[0].p, 0.5, 'missing pressure defaults to 0.5');
  const s2 = await sigs.signDocument(a.scope, { kind: 'test', document_id: docId, signer: { name: 'Casey Signer' }, png, hash });
  assert.equal(await sigs.readSignatureStrokes(a.scope, s2.id), null);
  const b = await tenant('oss-other3@example.com');
  assert.equal(await sigs.readSignatureStrokes(b.scope, s1.id), null, 'tenant scoped');
  for (const bad of ['{"x":1}', 'not json', JSON.stringify([{ points: [{ x: 'a', y: 1 }] }]), JSON.stringify(Array.from({ length: 201 }, () => ({ points: [] })))]) {
    await assert.rejects(() => sigs.signDocument(a.scope, { kind: 'test', document_id: docId, signer: { name: 'Casey Signer' }, png, hash, strokes: bad }), (e) => e.statusCode === 400, bad.slice(0, 40));
  }
  assert.equal(sigs.parseStrokes('[]'), null);
});
test('signatures: the /sign/<token> form and Sign as me carry strokes end to end', async () => {
  const a = await tenant();
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
  const bnd = `----rhoss${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries({ project: String(a.projectId), action: 'upload-document', job_id: String(job.id) })) parts.push(Buffer.from(`--${bnd}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${bnd}\r\nContent-Disposition: form-data; name="file"; filename="Agreement.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), PDF, Buffer.from(`\r\n--${bnd}--\r\n`));
  const up = await a.b.post(`/field/job?format=json&project=${a.projectId}`, Buffer.concat(parts), { 'content-type': `multipart/form-data; boundary=${bnd}` });
  assert.equal(up.statusCode, 200, up.body);
  const documentId = up.json().result.ids[0];
  const made = await a.must('job', { action: 'request-signature', job_id: job.id, document_id: documentId, signer_name: 'Casey Signer', signer_email: 'casey@example.com' });
  const pageRes = await app.inject({ method: 'GET', url: `/sign/${made.token}` });
  assert.match(pageRes.body, /name="strokes" value="" data-sign-strokes/);
  assert.match(pageRes.body, /\/static\/vendor\/signature_pad\.umd\.min\.js/);
  const visitor = createBrowser(app);
  const r = await visitor.post(`/sign/${made.token}`, new URLSearchParams({ typed_name: 'Casey Signer', agree: '1', png: PNG_1PX, strokes: STROKES }).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const sig = await one('SELECT id, strokes FROM field_signatures WHERE document_id=? ORDER BY id DESC LIMIT 1', [documentId]);
  assert.ok(sig.strokes, 'public signature has strokes');
  assert.equal(JSON.parse(sig.strokes).strokes.length, 2);
  const me = await a.must('job', { action: 'sign-as-me', job_id: job.id, document_id: documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX, strokes: STROKES });
  assert.ok((await one('SELECT strokes FROM field_signatures WHERE id=?', [me.signature_id])).strokes, 'Sign as me has strokes');
  const bad = await a.act('job', { action: 'sign-as-me', job_id: job.id, document_id: documentId, typed_name: 'Pat Owner', agree: '1', png: PNG_1PX, strokes: '{"nope":1}' });
  assert.equal(bad.statusCode, 400);
});
