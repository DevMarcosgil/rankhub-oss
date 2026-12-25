// test/r5a-field.test.js — Roofr lane R5a (2026-10-18), migration 260: (1) a push when the customer first opens a proposal,
// (2) section subtotals inside a proposal option, (3) several people per role on a job, (4) a Spanish copy of a work order.
// The web-push transport and the Anthropic API are stubbed: no push service and no model is ever called. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r5a-'));
process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const proposals = await import('../src/field/proposals.js');
const templates = await import('../src/field/templates.js');
const people = await import('../src/field/job-people.js');
const access = await import('../src/field/job-access.js');
const wo = await import('../src/field/work-orders.js');
const woTr = await import('../src/field/work-order-translate.js');
const push = await import('../src/crm/push.js');
const org = await import('../src/field/jobs-org.js');

// ---- stubs ----
const modelCalls = []; let modelMode = 'ok';
const realFetch = globalThis.fetch; let outbound = 0;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    const body = JSON.parse(init.body); modelCalls.push(body);
    if (modelMode === 'down') return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stubbed provider refusal' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: `ES: ${body.messages[0].content}` }], usage: { input_tokens: 50, output_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  outbound++;
  return realFetch(url, init);
};
let pushed = [];
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; push.setPushTransport(null); await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => {
  await resetTables(); modelCalls.length = 0; modelMode = 'ok'; outbound = 0; pushed = [];
  push.resetPushKeyCache();
  push.setPushTransport(async (sub, payload) => { pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201 }; });
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
// A second login in the workspace; roleName 'Crew' = the default assigned-jobs-only, no-money role.
async function login(t, email, name, roleName = null) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  if (roleName) {
    await team.seedDefaultRoles(t.scope);
    const role = (await team.listRoles(t.scope)).find(x => x.name === roleName);
    await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  }
  return { userId: r.insertId, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: r.insertId }, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` }) };
}
function fakeSub(n = 1) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/r5a-${n}-${crypto.randomBytes(6).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}
const pushJobs = async () => (await q("SELECT payload FROM jobs WHERE type='push/deliver' ORDER BY id")).map(j => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload));
async function deliverQueued() { const out = []; for (const j of await pushJobs()) out.push(await push.deliver(j.notification_ids)); return out; }
const viewedRows = (userId) => q("SELECT id, title, body, url, read_at FROM crm_notifications WHERE user_id=? AND kind='proposal_viewed' ORDER BY id", [userId]);
const IPHONE = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' };

async function sentProposal(a, { sections = false } = {}) {
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  if (sections) {
    await q("UPDATE field_template_items SET section='Roofing' WHERE template_id=? AND catalog_id IN (?,?,?)", [f.template_id, f.catalog['Architectural shingles'], f.catalog['Synthetic underlayment'], f.catalog['Drip edge 10 ft']]);
    await q("UPDATE field_template_items SET section='Labor and disposal' WHERE template_id=? AND catalog_id IN (?,?)", [f.template_id, f.catalog['Install labor'], f.catalog['Dump fee']]);
  }
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  return { f, made, sent };
}

// ================= 1. push when the customer opens a proposal =================
test('push: the first customer open sends one push; staff preview, bots, HEAD and later opens send none; no amount in the text', async () => {
  const a = await tenant();
  await push.subscribe(a.scope, { subscription: fakeSub(1), label: 'Owner phone' });
  const { made, sent } = await sentProposal(a);

  assert.equal((await a.b.get(sent.public_path)).statusCode, 200); // the owner's own preview
  await createBrowser(app).get(sent.public_path, { 'user-agent': 'facebookexternalhit/1.1' });
  await createBrowser(app).request({ method: 'HEAD', url: sent.public_path });
  assert.equal((await viewedRows(a.userId)).length, 0, 'staff preview, link preview and HEAD notify nobody');
  assert.equal((await pushJobs()).length, 0);

  const v = createBrowser(app);
  assert.equal((await v.get(sent.public_path, IPHONE)).statusCode, 200);
  const rows = await viewedRows(a.userId);
  assert.equal(rows.length, 1, 'the first customer open notifies the proposal owner');
  assert.match(rows[0].title, /opened proposal/);
  assert.ok(!/\$/.test(rows[0].title + rows[0].body), 'no amount in a proposal push');
  assert.equal((await pushJobs()).length, 1);
  const out = await deliverQueued();
  assert.equal(out[0].sent, 1); assert.equal(pushed.length, 1);
  assert.match(pushed[0].payload.title, /opened proposal/);

  await v.get(sent.public_path, IPHONE); await v.get(`${sent.public_path}?format=json`, IPHONE);
  assert.equal((await viewedRows(a.userId)).length, 1, 'only the first open pushes');
  assert.equal(Number((await one('SELECT view_count FROM field_proposals WHERE id=?', [made.id])).view_count), 3, 'view tracking itself is unchanged');
  assert.equal(outbound, 0, 'no outbound call: the transport is stubbed');
});

test('push: a user who switched Proposal opened off, or push quiet, gets nothing; a person on the job is told too, a login not on it is not', async () => {
  const a = await tenant();
  const crew = await login(a, 'crew@example.com', 'Casey Crew', 'Crew');
  const other = await login(a, 'other@example.com', 'Oscar Other', 'Crew');
  await push.subscribe(a.scope, { subscription: fakeSub(1) });
  await push.subscribe(crew.scope, { subscription: fakeSub(2) });
  await push.subscribe(other.scope, { subscription: fakeSub(3) });
  await q("INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email) VALUES (?,?,?,0,0)", [a.userId, 'proposal_viewed', a.workspaceId]); // the owner opted out
  const { f, sent } = await sentProposal(a);
  await people.addPerson(a.scope, { job_id: f.job.id, role: 'crew', user_id: crew.userId });
  await push.setQuiet(crew.scope, 1); // quiet: the in-app row stays, nothing is pushed

  await createBrowser(app).get(sent.public_path, IPHONE);
  assert.equal((await viewedRows(a.userId)).length, 0, 'opted out: no row, so no push');
  assert.equal((await viewedRows(other.userId)).length, 0, 'a login that is not on the job is not told');
  assert.equal((await viewedRows(crew.userId)).length, 1, 'a person on the job is told');
  const out = await deliverQueued();
  assert.equal(out.reduce((n, o) => n + o.sent, 0), 0, 'quiet crew login: nothing pushed');
  assert.equal(pushed.length, 0);
  await push.setQuiet(crew.scope, 0);
});

// ================= 2. section subtotals =================
test('sections: subtotals per section add up to the option subtotal; editor, /p page, JSON and PDF show them; a proposal without sections is unchanged', async () => {
  const a = await tenant();
  const plain = await sentProposal(a); // made before any section exists
  const plainView = await proposals.readProposal(a.scope, plain.made.id);
  assert.ok(plainView.options.every(o => o.section_groups === undefined), 'no sections: no section_groups');
  const plainPage = await createBrowser(app).get(plain.sent.public_path, IPHONE);
  assert.ok(!plainPage.body.includes('r5a-section'), 'a proposal without sections renders exactly as before');

  // Section names go in through the template editor path, then onto a new proposal.
  const t2 = await tenant('owner2@example.com');
  const { f, made, sent } = await sentProposal(t2, { sections: true });
  const view = await proposals.readProposal(t2.scope, made.id);
  for (const o of view.options) {
    assert.ok(o.ready, o.key);
    const groups = o.section_groups;
    assert.deepEqual(groups.map(g => g.name), ['Roofing', 'Labor and disposal', ...(o.key === 'good' ? [] : [''])]);
    assert.equal(groups.reduce((n, g) => n + g.subtotal_cents, 0), o.subtotal_cents, `${o.key}: sum of sections = option subtotal, integer cents`);
    assert.ok(groups.every(g => Number.isInteger(g.subtotal_cents)));
    assert.equal(o.total_cents, o.subtotal_cents + (o.tax_cents || 0) - (o.discount_cents || 0), 'totals are unchanged by sections');
  }
  const page = await createBrowser(app).get(sent.public_path, IPHONE);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('class="r5a-section"')); assert.ok(page.body.includes('Roofing')); assert.ok(page.body.includes('Labor and disposal'));
  const g0 = view.options[0].section_groups[0];
  assert.ok(page.body.includes(field.money(g0.subtotal_cents)), 'the section subtotal is on the customer page');
  const json = (await createBrowser(app).get(`${sent.public_path}?format=json`, IPHONE)).json();
  assert.equal(json.options[0].sections.reduce((n, s) => n + s.subtotal_cents, 0), json.options[0].subtotal_cents);
  const editor = await t2.b.get(`/field/proposal?project=${t2.projectId}&id=${made.id}`);
  assert.equal(editor.statusCode, 200); assert.ok(editor.body.includes('r5a-section'));
  const stored = await one('SELECT pdf_path, pdf_error FROM field_proposals WHERE id=?', [made.id]);
  assert.equal(stored.pdf_error, null, 'the PDF with section rows was built'); assert.ok(stored.pdf_path);
  // the template round trip: sections are read back and a Save of the same lines keeps them
  const tpl = await templates.readProposalTemplate(t2.scope, f.template_id);
  assert.ok(tpl.items.some(i => i.section === 'Roofing'));
  await templates.setTemplateItems(t2.scope, { template_id: f.template_id, revision: tpl.revision, items: tpl.items.map(i => ({ option: i.option, catalog_id: i.catalog_id, qty_override: i.qty_override, sort: i.sort, section: i.section })) });
  assert.ok((await templates.readProposalTemplate(t2.scope, f.template_id)).items.some(i => i.section === 'Labor and disposal'));
});

test('sections: fixtures that must fail (name over 80 characters, markup in a name is escaped on the page)', async () => {
  const a = await tenant();
  const f = await seedRoofr(a);
  const tpl = await templates.readProposalTemplate(a.scope, f.template_id);
  const one1 = tpl.items[0];
  await assert.rejects(() => templates.setTemplateItems(a.scope, { template_id: f.template_id, revision: tpl.revision, items: [{ option: one1.option, catalog_id: one1.catalog_id, sort: 1, section: 'x'.repeat(81) }] }), (e) => e.statusCode === 400);
  await templates.setTemplateItems(a.scope, { template_id: f.template_id, revision: tpl.revision, items: tpl.items.map(i => ({ option: i.option, catalog_id: i.catalog_id, sort: i.sort, section: '<script>alert(1)</script>' })) });
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const page = await createBrowser(app).get(sent.public_path, IPHONE);
  assert.ok(!page.body.includes('<script>alert(1)</script>'), 'a section name is escaped');
  assert.ok(page.body.includes('&lt;script&gt;'));
});

// ================= 3. several people per role on a job =================
test('people: a typed Sales Rep / Crew becomes the list, adds keep every name, the old columns mirror the list', async () => {
  const a = await tenant();
  const job = await field.createJobTx(a.scope, { customer_name: 'Zinnia Zelda', sales_rep: 'Sam Rep', crew: 'Ana Test, Ben Test' });
  let list = await people.listPeople(a.scope, job.id);
  assert.deepEqual(list.map(p => [p.role, p.name]), [['sales_rep', 'Sam Rep'], ['crew', 'Ana Test'], ['crew', 'Ben Test']], 'typed names become one person each');
  const login2 = await login(a, 'rep2@example.com', 'Riley Rep');
  await people.addPerson(a.scope, { job_id: job.id, role: 'sales_rep', user_id: login2.userId });
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', name: 'Cy Test' });
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', name: 'cy test' }); // a repeat (any case) changes nothing
  const row = await one('SELECT sales_rep, crew, revision FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.sales_rep, 'Sam Rep, Riley Rep'); assert.equal(row.crew, 'Ana Test, Ben Test, Cy Test');
  assert.equal((await people.listPeople(a.scope, job.id)).filter(p => p.role === 'crew').length, 3);
  // a later text edit through the ordinary job save replaces the list for that role only
  const cur = await one('SELECT revision FROM field_jobs WHERE id=?', [job.id]);
  await field.updateJob(a.scope, { job_id: job.id, revision: cur.revision, crew: 'Dee Test' });
  list = await people.listPeople(a.scope, job.id);
  assert.deepEqual(list.filter(p => p.role === 'crew').map(p => p.name), ['Dee Test']);
  assert.deepEqual(list.filter(p => p.role === 'sales_rep').map(p => p.name), ['Sam Rep', 'Riley Rep'], 'the sales reps are untouched');
  // setPeople replaces a whole role
  await people.setPeople(a.scope, { job_id: job.id, role: 'crew', people: [{ name: 'Eli Test' }, 'Flo Test'] });
  assert.equal((await one('SELECT crew FROM field_jobs WHERE id=?', [job.id])).crew, 'Eli Test, Flo Test');
});

test('people: every login on the job sees it under the assigned-jobs-only rule, and loses it when removed; calendar text shows all names', async () => {
  const a = await tenant();
  const c1 = await login(a, 'c1@example.com', 'Casey One', 'Crew');
  const c2 = await login(a, 'c2@example.com', 'Casey Two', 'Crew');
  const c3 = await login(a, 'c3@example.com', 'Casey Three', 'Crew');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pat Pine' });
  const elsewhere = await field.createJobTx(a.scope, { customer_name: 'Quinn Quill' });
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', user_id: c1.userId });
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', user_id: c2.userId });
  const seen = async (u) => [...(await access.visibleJobIds({ ...u.scope }))].sort();
  assert.deepEqual(await seen(c1), [Number(job.id)]); assert.deepEqual(await seen(c2), [Number(job.id)]);
  assert.deepEqual(await seen(c3), [], 'a login that is not on the job sees none (fixture that must fail)');
  await assert.rejects(() => access.requireJobAccess({ ...c3.scope }, job.id), (e) => e.statusCode === 404);
  await assert.rejects(() => access.requireJobAccess({ ...c1.scope }, elsewhere.id), (e) => e.statusCode === 404);
  assert.equal((await c2.b.get(`/field/job?project=${a.projectId}&job=${job.id}`)).statusCode, 200);
  assert.equal((await c3.b.get(`/field/job?project=${a.projectId}&job=${job.id}`)).statusCode, 404);
  const mine = (await people.listPeople(a.scope, job.id)).find(p => p.user_id === c1.userId);
  await people.removePerson(a.scope, { job_id: job.id, person_id: mine.id });
  assert.deepEqual(await seen(c1), [], 'removed: the job is gone from that login'); assert.deepEqual(await seen(c2), [Number(job.id)]);
  assert.equal((await one('SELECT crew FROM field_jobs WHERE id=?', [job.id])).crew, 'Casey Two');
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', name: 'Dee Test' });
  assert.equal((await one('SELECT crew FROM field_jobs WHERE id=?', [job.id])).crew, 'Casey Two, Dee Test', 'the calendar and dispatch read this text: every name shows');
  // a status move tells every login on the job
  await q("UPDATE field_jobs SET status='Needs Bid' WHERE id=?", [job.id]);
  const cur = await one('SELECT status FROM field_jobs WHERE id=?', [job.id]);
  await field.moveJob(a.scope, { job_id: job.id, status: 'Bid Submitted', expected_status: cur.status });
  assert.equal((await q("SELECT id FROM crm_notifications WHERE kind='job_status' AND user_id=?", [c2.userId])).length, 1);
});

test('people: subcontractors (several), their login sees the job, bad input is refused, other workspaces are out of reach', async () => {
  const a = await tenant(); const other = await tenant('else@example.com');
  const sub1 = await login(a, 'sub1@example.com', 'Sub One', 'Crew');
  const crewRow = await wo.createCrew(a.scope, { name: 'Roof Crew' });
  const m1 = await wo.addMember(a.scope, { crew_id: crewRow.id, name: 'Sub One Roofing', kind: 'sub', user_id: sub1.userId, company: 'S1 LLC' });
  const m2 = await wo.addMember(a.scope, { crew_id: crewRow.id, name: 'Sub Two', kind: 'sub' });
  const emp = await wo.addMember(a.scope, { crew_id: crewRow.id, name: 'Employee Ed', kind: 'employee' });
  const job = await field.createJobTx(a.scope, { customer_name: 'Rae Rose' });
  await people.addPerson(a.scope, { job_id: job.id, role: 'subcontractor', member_id: m1.id });
  await people.addPerson(a.scope, { job_id: job.id, role: 'subcontractor', member_id: m2.id });
  assert.equal((await people.listPeople(a.scope, job.id)).filter(p => p.role === 'subcontractor').length, 2, 'more than one subcontractor');
  assert.equal(Number((await one('SELECT subcontractor_member_id AS m FROM field_jobs WHERE id=?', [job.id])).m), m1.id, 'the column keeps the first');
  assert.deepEqual([...(await access.visibleJobIds({ ...sub1.scope }))], [Number(job.id)], 'the subcontractor with a login sees the job');
  await assert.rejects(() => people.addPerson(a.scope, { job_id: job.id, role: 'subcontractor', member_id: emp.id }), (e) => e.statusCode === 400);
  await assert.rejects(() => people.addPerson(a.scope, { job_id: job.id, role: 'foreman', name: 'X' }), (e) => e.statusCode === 400);
  await assert.rejects(() => people.addPerson(a.scope, { job_id: job.id, role: 'crew' }), (e) => e.statusCode === 400);
  await assert.rejects(() => people.addPerson(a.scope, { job_id: job.id, role: 'crew', user_id: other.userId }), (e) => e.statusCode === 404, 'a login from another workspace');
  await assert.rejects(() => people.addPerson(other.scope, { job_id: job.id, role: 'crew', name: 'X' }), (e) => e.statusCode === 404, 'a job of another workspace');
  // the existing single-select still works and keeps the others
  await org.setJobMeta(a.scope, { job_id: job.id, subcontractor_member_id: String(m2.id) });
  const names = (await people.listPeople(a.scope, job.id)).filter(p => p.role === 'subcontractor').map(p => p.member_id);
  assert.deepEqual(names, [m2.id], 'the old primary left, the new one leads');
});

test('people: the job page lists everyone and the add / remove forms work; a Crew login cannot change the list', async () => {
  const a = await tenant();
  const crew = await login(a, 'c@example.com', 'Casey Crew', 'Crew');
  const job = await field.createJobTx(a.scope, { customer_name: 'Sal Sage' });
  const r = await a.b.post('/field/job', { project: String(a.projectId), action: 'add-job-person', job_id: String(job.id), role: 'crew', name: 'Ana Test' });
  assert.ok([200, 302, 303].includes(r.statusCode), r.body);
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', user_id: crew.userId });
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}`);
  assert.ok(page.body.includes('Ana Test') && page.body.includes('Casey Crew'));
  assert.ok(page.body.includes('name="action" value="remove-job-person"'));
  const denied = await crew.b.post('/field/job', { project: String(a.projectId), action: 'add-job-person', job_id: String(job.id), role: 'crew', name: 'Mal Mallory' });
  assert.ok(denied.statusCode < 500, denied.body.slice(0, 200));
  assert.equal((await people.listPeople(a.scope, job.id)).filter(p => p.name === 'Mal Mallory').length, 0, 'fixture that must fail: no jobs.edit, no change');
});

test('migration 260 backfill: the single assignments each job had become one person each, replaying adds nothing, the old columns are untouched', async () => {
  const a = await tenant();
  const crewRow = await wo.createCrew(a.scope, { name: 'Roof Crew' });
  const sub = await wo.addMember(a.scope, { crew_id: crewRow.id, name: 'Sub Old', kind: 'sub', company: 'Old LLC' });
  const mk = async (code, rep, crew, subId) => (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, sales_rep, crew, subcontractor_member_id) VALUES (?,?,?, 'Sold', ?, ?, ?)", [a.workspaceId, a.projectId, code, rep, crew, subId])).insertId;
  const j1 = await mk('26-01-Old', 'Old Rep', 'Old Crew, Second', sub.id); const j2 = await mk('26-02-None', '', '', null);
  await q('DELETE FROM field_job_people');
  const sql = fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/260_roofr_r5a_field.sql'), 'utf8');
  const inserts = sql.split(/;\s*\n/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(s => /^INSERT INTO field_job_people/i.test(s));
  assert.equal(inserts.length, 3);
  for (let pass = 0; pass < 2; pass++) for (const s of inserts) await q(s);
  const rows = await q('SELECT role, name, member_id FROM field_job_people WHERE job_id=? ORDER BY role', [j1]);
  assert.deepEqual(rows.map(r => [r.role, r.name]), [['crew', 'Old Crew, Second'], ['sales_rep', 'Old Rep'], ['subcontractor', 'Sub Old (Old LLC)']], 'copied as it stood, not split, once');
  assert.equal(Number(rows.find(r => r.role === 'subcontractor').member_id), sub.id);
  assert.equal((await q('SELECT id FROM field_job_people WHERE job_id=?', [j2])).length, 0, 'a job with nobody gets nobody');
  const kept = await one('SELECT sales_rep, crew, subcontractor_member_id AS s FROM field_jobs WHERE id=?', [j1]);
  assert.deepEqual([kept.sales_rep, kept.crew, Number(kept.s)], ['Old Rep', 'Old Crew, Second', sub.id]);
});

// ================= 4. Spanish copy of a work order =================
async function workOrder(a, extra = {}) {
  const job = await field.createJobTx(a.scope, { customer_name: 'Tess Tulip' });
  const w = await wo.createWorkOrder(a.scope, { job_id: job.id, title: 'Replace flashing', instructions: 'Remove old flashing. Extra $350 if the decking is rotten.', materials_note: 'One roll of flashing', ...extra });
  return { job, w };
}
test('work order Spanish: GET never calls the model; Translate saves a copy once, labelled machine-translated; the page shows it', async () => {
  const a = await tenant();
  const { w } = await workOrder(a);
  const url = `/field/work-orders?project=${a.projectId}&wo=${w.id}`;
  const en = await a.b.get(url); assert.equal(en.statusCode, 200, en.body);
  assert.ok(en.body.includes('Replace flashing')); assert.ok(!en.body.includes('Traducido automáticamente'));
  const es0 = await a.b.get(`${url}&lang=es`);
  assert.ok(es0.body.includes('Traducido automáticamente') && es0.body.includes('Machine-translated'), 'labelled machine-translated');
  assert.ok(es0.body.includes('Replace flashing'), 'no copy yet: the English original shows');
  assert.ok(es0.body.includes('value="translate-wo"'));
  assert.equal(modelCalls.length, 0, 'GET never calls the model');

  const r1 = await a.b.post('/field/work-orders', { project: String(a.projectId), action: 'translate-wo', work_order_id: String(w.id) });
  assert.ok([200, 302, 303].includes(r1.statusCode), r1.body);
  assert.equal(modelCalls.length, 3, 'title, instructions and materials note');
  const sentToModel = modelCalls.map(c => c.messages[0].content).sort();
  assert.deepEqual(sentToModel, ['One roll of flashing', 'Remove old flashing. Extra $350 if the decking is rotten.', 'Replace flashing'].sort(), 'only the work order\'s own words go to the model');
  const es1 = await a.b.get(`${url}&lang=es`);
  assert.ok(es1.body.includes('ES: Replace flashing') && es1.body.includes('ES: One roll of flashing'));
  assert.ok(!es1.body.includes('value="translate-wo"'), 'a complete copy needs no Translate button');
  await a.b.post('/field/work-orders', { project: String(a.projectId), action: 'translate-wo', work_order_id: String(w.id) });
  assert.equal(modelCalls.length, 3, 'cached: no second call');
  const rows = await q("SELECT source_kind, source_id, lang FROM field_ai_translations WHERE project_id=?", [a.projectId]);
  assert.equal(rows.length, 3); assert.ok(rows.every(r => r.source_kind === 'work_order' && Number(r.source_id) === w.id && r.lang === 'es'));
  // an edit changes the words: only the changed field is translated again
  await wo.updateWorkOrder(a.scope, { work_order_id: w.id, title: 'Replace chimney flashing' });
  await woTr.translateWorkOrder(a.scope, { work_order_id: w.id, to: 'es' });
  assert.equal(modelCalls.length, 4);
  assert.equal(outbound, 0);
});

test('work order Spanish: a login without money.view has amounts masked before the text leaves; an unassigned login gets 404; only English and Spanish', async () => {
  const a = await tenant();
  const { job, w } = await workOrder(a);
  const crew = await login(a, 'crew@example.com', 'Casey Crew', 'Crew');
  const stranger = await login(a, 'stranger@example.com', 'Sam Stranger', 'Crew');
  await people.addPerson(a.scope, { job_id: job.id, role: 'crew', user_id: crew.userId });
  const res = await woTr.translateWorkOrder(crew.scope, { work_order_id: w.id, to: 'es' });
  assert.equal(res.available, true);
  assert.ok(modelCalls.every(c => !c.messages[0].content.includes('$350')), 'the amount never reached the model');
  assert.ok(Object.values(res.fields).every(t => !t.includes('$350')));
  await assert.rejects(() => woTr.translateWorkOrder(stranger.scope, { work_order_id: w.id, to: 'es' }), (e) => e.statusCode === 404);
  await assert.rejects(() => woTr.translateWorkOrder(a.scope, { work_order_id: w.id, to: 'fr' }), (e) => e.statusCode === 400);
  const n = modelCalls.length;
  await woTr.translateWorkOrder(a.scope, { work_order_id: w.id, to: 'es' }); // the owner's text still has the amount: a separate copy
  assert.ok(modelCalls.length > n);
});

test('work order Spanish: when the model is unavailable the page falls back to English and says so; nothing is saved', async () => {
  const a = await tenant();
  const { w } = await workOrder(a);
  modelMode = 'down';
  const res = await woTr.translateWorkOrder(a.scope, { work_order_id: w.id, to: 'es' });
  assert.equal(res.available, false); assert.equal(res.fallback, 'en'); assert.ok(res.reason);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_ai_translations')).n), 0);
  const r = await a.b.post('/field/work-orders', { project: String(a.projectId), action: 'translate-wo', work_order_id: String(w.id) });
  const page = await a.b.get(`/field/work-orders?project=${a.projectId}&wo=${w.id}&lang=es`);
  assert.ok(page.body.includes('Replace flashing'), 'the English original shows');
  assert.ok(r.statusCode < 500, r.body.slice(0, 200));
});
