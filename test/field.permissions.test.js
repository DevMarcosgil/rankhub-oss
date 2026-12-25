// test/field.permissions.test.js — field role permissions enforced on every Jobs write and read path
// (field-permissions-enforce, 2026-10-04; roles from migration 096 / src/field/team.js). Same harness as
// test/field.team.test.js. Fixture names are fake. Roles under test:
//   Field Crew  = jobs.view + documents.view (no money.*, no time.edit: only their own timer, by the worker link)
//   Office      = everything but admin
//   Lead        = jobs.view + jobs.edit + money.view (edits jobs, cannot change money)
//   Viewer docs = jobs.view only (no documents.view)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORAGE = path.join(os.tmpdir(), `rh-perms-test-${process.pid}`);
process.env.FILE_STORAGE_DIR = STORAGE;
delete process.env.FILE_DRIVE_PARENT_ID;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { runTool } = await import('../src/api/tools.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); await fs.rm(STORAGE, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); await fs.rm(STORAGE, { recursive: true, force: true }); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function multipart(fields, fileList = []) {
  const b = `----rhperms${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.bytes, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const html = async (tool, extra = '') => { const r = await b.get(`/field/${tool}?project=${projectId}${extra}`); return { status: r.statusCode, body: r.body }; };
  const upload = async (fields, expect = 200) => {
    const m = multipart({ project: String(projectId), action: 'upload-document', ...fields }, [{ name: 'Fake contract.pdf', type: 'application/pdf', bytes: PDF }]);
    const r = await b.post(url('job'), m.payload, m.headers);
    assert.equal(r.statusCode, expect, r.body);
    return r.json();
  };
  return { b, read, act, must, html, upload, scope: { workspaceId, projectId, userId } };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS perms' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'perms.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions, name = 'Pat Pine') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  if (permissions) {
    const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
    await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  }
  return { userId: r.insertId, email, ...client(r.insertId, t.workspaceId, t.projectId) };
}
const CREW = ['jobs.view', 'documents.view'];
const OFFICE = team.PERMISSIONS.filter(p => p !== 'admin');
const LEAD = ['jobs.view', 'jobs.edit', 'money.view'];

// A job with money on every tab, a checklist, a worker linked to the crew login and one that is not, stopped time
// with a rate (so labor cost exists), and one uploaded document.
async function fixture(t, crew) {
  const job = await t.must('board', { action: 'create', customer_name: 'Zinnia Zelda', price: '1,500' });
  const other = await t.must('board', { action: 'create', customer_name: 'Yarrow Yates', price: '900' });
  const bid = await t.must('job', { action: 'add-bid', job_id: job.id, label: 'Option A', amount: '1,400' });
  await t.must('job', { action: 'add-cost', job_id: job.id, materials: '300' });
  await t.must('job', { action: 'add-ap', job_id: job.id, supplier: 'Acme Supply', amount: '120' });
  const ar = await t.must('job', { action: 'add-ar', job_id: job.id, amount: '1,500', paid: '500' });
  await t.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch list', items: 'Sweep the yard\nPhoto the ridge' });
  const own = await t.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '25', user_id: crew.userId });
  const lee = await t.must('timesheets', { action: 'add-worker', name: 'Lee Larch', rate: '30' });
  const today = (await t.read('timesheets')).extra.today;
  const entry = await t.must('job', { action: 'add-time', job_id: job.id, worker_id: lee.id, date: today, minutes: '120' });
  const up = await t.upload({ job_id: job.id });
  const docId = up.result.ids[0];
  const rec = (await t.read('job', `&job=${job.id}`)).extra.record;
  const item = rec.checklists[0].items[0];
  return { job, other, bid, ar, own, lee, today, entry, docId, item, checklistId: rec.checklists[0].id };
}

const denied = (r, perm, label) => {
  assert.equal(r.statusCode, 403, `${label}: ${r.body}`);
  assert.match(r.json().error || r.json().message || '', new RegExp(perm.replace('.', '\\.')), `${label} names ${perm}`);
};

// Every write the lane owns with its permission, using minimal payloads: the guard runs before any validation.
function writes(f) {
  const j = f.job.id;
  return [
    ['board', { action: 'create', customer_name: 'Xena Xu' }, 'jobs.edit'],
    ['board', { action: 'move', job_id: j, status: 'Sold', expected_status: 'Needs Bid' }, 'jobs.edit'],
    ['board', { action: 'star', job_id: j, starred: 1 }, 'jobs.edit'],
    ['board', { action: 'toggle-label', job_id: j, label_id: 1 }, 'jobs.edit'],
    ['board', { action: 'create-from-template', template_id: 1, customer_name: 'Xena Xu' }, 'jobs.edit'],
    ['job', { action: 'update', job_id: j, revision: 0, address: '1 Fake St' }, 'jobs.edit'],
    ['job', { action: 'archive', job_id: j }, 'jobs.edit'],
    ['job', { action: 'add-note', job_id: j, said: 'Hello' }, 'jobs.edit'],
    ['job', { action: 'add-bid', job_id: j, label: 'B', amount: '1' }, 'money.edit'],
    ['job', { action: 'pick-bid', job_id: j, bid_id: f.bid.id }, 'money.edit'],
    ['job', { action: 'add-cost', job_id: j, materials: '1' }, 'money.edit'],
    ['job', { action: 'add-ap', job_id: j, supplier: 'S', amount: '1' }, 'money.edit'],
    ['job', { action: 'add-ar', job_id: j, amount: '1' }, 'money.edit'],
    ['job', { action: 'remove-line', job_id: j, line: 'ar', id: f.ar.id }, 'money.edit'],
    ['job', { action: 'add-checklist', job_id: j, name: 'More' }, 'jobs.edit'],
    ['job', { action: 'add-item', job_id: j, checklist_id: f.checklistId, text: 'New step' }, 'jobs.edit'],
    ['job', { action: 'remove-item', job_id: j, item_id: f.item.id }, 'jobs.edit'],
    ['job', { action: 'remove-checklist', job_id: j, checklist_id: f.checklistId }, 'jobs.edit'],
    ['job', { action: 'add-time', job_id: j, worker_id: f.own.id, date: f.today, minutes: '30' }, 'time.edit'],
    ['job', { action: 'remove-time', job_id: j, entry_id: f.entry.id }, 'time.edit'],
    ['job', { action: 'start-timer', job_id: j, worker_id: f.lee.id }, 'time.edit'],
    ['job', { action: 'set-labels', job_id: j, label_ids: '' }, 'jobs.edit'],
    ['job', { action: 'toggle-label', job_id: j, label_id: 1 }, 'jobs.edit'],
    ['job', { action: 'star', job_id: j, starred: 1 }, 'jobs.edit'],
    ['job', { action: 'set-custom-values', job_id: j, cf_form: '1' }, 'jobs.edit'],
    ['job', { action: 'merge', job_id: j, merge_job_id: f.other.id }, 'jobs.edit'],
    ['job', { action: 'trash', job_id: j }, 'jobs.edit'],
    ['job', { action: 'restore', job_id: j }, 'jobs.edit'],
    ['job', { action: 'purge', job_id: j }, 'jobs.edit'],
    ['job', { action: 'add-to-group', job_id: j, group_id: 1 }, 'jobs.edit'],
    ['job', { action: 'remove-from-group', job_id: j, group_id: 1 }, 'jobs.edit'],
    ['job', { action: 'upload-document', job_id: j }, 'documents.edit'],
    ['job', { action: 'rename-document', job_id: j, document_id: f.docId, name: 'x.pdf' }, 'documents.edit'],
    ['job', { action: 'move-document', job_id: j, document_id: f.docId, folder_id: '' }, 'documents.edit'],
    ['job', { action: 'set-access', job_id: j, document_id: f.docId, access: 'team' }, 'documents.edit'],
    ['job', { action: 'archive-document', job_id: j, document_id: f.docId }, 'documents.edit'],
    ['job', { action: 'restore-document', job_id: j, document_id: f.docId }, 'documents.edit'],
    ['job', { action: 'generate-document', job_id: j, template_id: 1 }, 'documents.edit'],
    ['job', { action: 'retry-drive', job_id: j, document_id: f.docId }, 'documents.edit'],
    ['job', { action: 'create-folder', job_id: j, name: 'Permits' }, 'documents.edit'],
    ['job', { action: 'rename-folder', job_id: j, folder_id: 1, name: 'P' }, 'documents.edit'],
    ['job', { action: 'remove-folder', job_id: j, folder_id: 1 }, 'documents.edit'],
    ['job', { action: 'request-signature', job_id: j, document_id: f.docId, signer_name: 'Wren West' }, 'documents.edit'],
    ['job', { action: 'cancel-signature', job_id: j, request_id: 1 }, 'documents.edit'],
    ['documents', { action: 'upload-document' }, 'documents.edit'],
    ['documents', { action: 'create-folder', name: 'Insurance' }, 'documents.edit'],
    ['documents', { action: 'retry-drive-all' }, 'documents.edit'],
    ['documents', { action: 'create-doc-template', name: 'Letter', body_markdown: 'Hi' }, 'documents.edit'],
    ['documents', { action: 'update-doc-template', template_id: 1, name: 'L' }, 'documents.edit'],
    ['documents', { action: 'archive-doc-template', template_id: 1 }, 'documents.edit'],
    ['documents', { action: 'restore-doc-template', template_id: 1 }, 'documents.edit'],
    ['documents', { action: 'rename-document', document_id: f.docId, name: 'y.pdf' }, 'documents.edit'],
    ['documents', { action: 'request-signature', document_id: f.docId, signer_name: 'Wren West' }, 'documents.edit'],
    ['checklists', { action: 'create-template', name: 'T' }, 'jobs.edit'],
    ['checklists', { action: 'update-template', template_id: 1, name: 'T' }, 'jobs.edit'],
    ['checklists', { action: 'archive-template', template_id: 1 }, 'jobs.edit'],
    ['checklists', { action: 'restore-template', template_id: 1 }, 'jobs.edit'],
    ['checklists', { action: 'seed-starters' }, 'jobs.edit'],
    ['checklists', { action: 'share-template', template_id: 1, shared: 1 }, 'jobs.edit'],
    ['checklists', { action: 'draft-ai', description: 'Gutters' }, 'jobs.edit'],
    ['timesheets', { action: 'add-worker', name: 'Sly Fox' }, 'time.edit'],
    ['timesheets', { action: 'update-worker', worker_id: f.own.id, rate: '99' }, 'time.edit'],
    ['timesheets', { action: 'deactivate-worker', worker_id: f.lee.id }, 'time.edit'],
    ['timesheets', { action: 'restore-worker', worker_id: f.lee.id }, 'time.edit'],
    ['timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '17:30' }, 'time.edit'],
    ['timesheets', { action: 'update-reminder', reminder_id: 1, enabled: 0 }, 'time.edit'],
    ['timesheets', { action: 'remove-reminder', reminder_id: 1 }, 'time.edit'],
    ['import', { action: 'preview', tab: 'customers', csv: 'Customer Name\nVera Vale' }, 'money.edit'],
    ['import', { action: 'apply', tab: 'customers', csv: 'Customer Name\nVera Vale' }, 'money.edit'],
    ['organize', { action: 'create-label', name: 'Hail' }, 'jobs.edit'],
    ['organize', { action: 'create-group', name: 'Spring', kind: 'manual' }, 'jobs.edit'],
    ['organize', { action: 'create-job-template', name: 'Reroof' }, 'jobs.edit'],
    ['organize', { action: 'create-field', name: 'Pitch', kind: 'text' }, 'jobs.edit'],
    ['trash', { action: 'restore', job_id: j }, 'jobs.edit'],
    ['trash', { action: 'purge', job_id: j }, 'jobs.edit'],
  ];
}
const counts = async () => Object.fromEntries(await Promise.all(['field_jobs', 'field_bids', 'field_costs', 'field_ap', 'field_ar', 'field_log', 'field_checklists', 'field_checklist_items', 'field_time_entries', 'field_workers', 'field_documents', 'field_document_folders', 'field_labels', 'crm_contacts']
  .map(async t => [t, Number((await one(`SELECT COUNT(*) AS n FROM ${t}`).catch(() => ({ n: -1 }))).n)])));

test('Crew (jobs.view + documents.view): every listed write is a 403 naming the permission, and nothing changes', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const f = await fixture(t, crew);
  const before = await counts();
  const jobBefore = await one('SELECT * FROM field_jobs WHERE id=?', [f.job.id]);
  for (const [tool, payload, perm] of writes(f)) denied(await crew.act(tool, payload), perm, `${tool} ${payload.action}`);
  assert.deepEqual(await counts(), before, 'no row was added or removed by a refused write');
  const jobAfter = await one('SELECT * FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(jobAfter.revision, jobBefore.revision);
  assert.equal(jobAfter.price_cents, jobBefore.price_cents);
  assert.equal(Number((await one('SELECT hourly_rate_cents AS r FROM field_workers WHERE id=?', [f.own.id])).r), 2500);
});

test('Crew keeps what a crew needs: check items off, note and fill them in, run their own timer, open and sign documents', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const f = await fixture(t, crew);
  await crew.must('job', { action: 'toggle-item', job_id: f.job.id, item_id: f.item.id, expected_done: 0, done: 1 });
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [f.item.id])).done), 1);
  await crew.must('job', { action: 'note-item', job_id: f.job.id, item_id: f.item.id, note: 'Swept' });
  assert.notEqual((await crew.act('job', { action: 'set-value', job_id: f.job.id, item_id: f.item.id, value: 'x' })).statusCode, 403, 'set-value is not a permission refusal');
  // Own timer: the worker row is linked to this login.
  const started = await crew.must('job', { action: 'start-timer', job_id: f.job.id, worker_id: f.own.id });
  await crew.must('job', { action: 'stop-timer', job_id: f.job.id, entry_id: started.id, break_minutes: 0 });
  // Someone else's timer: started by the owner, the crew cannot stop it.
  const lees = await t.must('job', { action: 'start-timer', job_id: f.job.id, worker_id: f.lee.id });
  denied(await crew.act('job', { action: 'stop-timer', job_id: f.job.id, entry_id: lees.id }), 'time.edit', 'stop someone else');
  denied(await crew.act('job', { action: 'start-timer', job_id: f.job.id, worker_id: f.lee.id }), 'time.edit', 'start someone else');
  assert.equal((await one('SELECT ended_at FROM field_time_entries WHERE id=?', [lees.id])).ended_at, null);
  // Documents: the tab, the page and the download all open with documents.view.
  const tab = await crew.read('job', `&job=${f.job.id}&tab=documents`);
  assert.equal(tab.extra.documents.documents.length, 1);
  assert.equal(tab.extra.perms.documents_edit, false);
  assert.equal((await crew.read('documents')).extra.documents.length, 1);
  const dl = await crew.b.get(`/field/documents/${f.docId}/download`);
  assert.equal(dl.statusCode, 200);
  // The job page HTML renders the crew's controls and none of the others.
  const page = await crew.html('job', `&job=${f.job.id}&tab=checklists`);
  assert.equal(page.status, 200);
  assert.match(page.body, /value="toggle-item"/);
  for (const a of ['add-item', 'remove-item', 'remove-checklist', 'add-checklist']) assert.doesNotMatch(page.body, new RegExp(`value="${a}"`), a);
  const timePage = await crew.html('job', `&job=${f.job.id}&tab=time`);
  assert.match(timePage.body, /value="start-timer"/);
  assert.doesNotMatch(timePage.body, /value="add-time"|value="remove-time"/);
  assert.doesNotMatch(timePage.body, /<option value="\d+"[^>]*>Lee Larch/, 'only my own worker is offered');
  const overview = await crew.html('job', `&job=${f.job.id}`);
  for (const a of ['update', 'archive', 'trash', 'merge', 'star', 'set-labels']) assert.doesNotMatch(overview.body, new RegExp(`name="action" value="${a}"`), a);
  const docsPage = await crew.html('documents');
  for (const a of ['upload-document', 'create-folder', 'rename-document', 'archive-document', 'create-doc-template']) assert.doesNotMatch(docsPage.body, new RegExp(`value="${a}"`), a);
  const board = await crew.html('board');
  assert.doesNotMatch(board.body, /value="create"|value="move"|value="star"/);
  const sheets = await crew.html('timesheets');
  assert.doesNotMatch(sheets.body, /value="add-worker"|value="update-worker"|value="add-reminder"/);
});

test('Crew sees no money: Customers, Timesheets, Time report and Job Log over HTML, JSON, CSV and the REST/MCP tool output', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const f = await fixture(t, crew);
  // Owner sees the money (baseline).
  const oc = (await t.read('customers')).extra.customers.find(c => c.name === 'Zinnia Zelda');
  assert.equal(oc.paid_cents, 50000);
  assert.equal((await t.read('timesheets')).extra.totals.cost_cents, 6000);
  // Customers
  const cc = await crew.read('customers');
  assert.equal(cc.extra.money_hidden, true);
  for (const c of cc.extra.customers) { assert.equal(c.paid_cents, null); assert.equal(c.billed_cents, null); }
  assert.equal(Number(cc.extra.customers.find(c => c.name === 'Zinnia Zelda').jobs), 1, 'counts stay');
  const ch = await crew.html('customers');
  assert.doesNotMatch(ch.body, /<th[^>]*>Received<\/th>|\$500\.00|\$1,500\.00/);
  // Timesheets: hours stay, rates and labor cost go.
  const ts = await crew.read('timesheets');
  assert.equal(ts.extra.totals.cost_cents, null);
  assert.ok(ts.extra.totals.hours_label, 'hours stay');
  assert.ok(ts.extra.entries.every(e => e.cost_cents == null && e.hourly_rate_cents == null));
  assert.ok(ts.extra.workers.every(w => w.hourly_rate_cents == null));
  assert.ok(ts.extra.rows.every(r => r.cost_cents == null && r.hourly_rate_cents == null));
  assert.ok(!ts.kpis.some(k => k.label === 'Labor cost'));
  assert.ok(ts.kpis.some(k => k.label === 'Hours this week'));
  const tsh = await crew.html('timesheets');
  assert.doesNotMatch(tsh.body, /\$60\.00|\$30\.00\/h|\$25\.00\/h|<th>Labor cost<\/th>/);
  // Time report + CSV
  const tr = await crew.read('time-report');
  assert.ok(tr.extra.by_worker.length >= 1);
  assert.ok(tr.extra.by_worker.every(w => w.cost_cents == null && w.hourly_rate_cents == null && w.minutes > 0));
  assert.ok(tr.extra.by_job.every(j => j.cost_cents == null));
  assert.equal(tr.extra.totals.cost_cents, null);
  for (const tb of tr.tables) assert.ok(!tb.columns.some(c => ['rate', 'cost'].includes(c.key)), tb.title);
  for (const n of [0, 1, 2]) {
    const csv = await crew.b.get(`/field/time-report?project=${t.projectId}&format=csv&table=${n}`);
    assert.equal(csv.statusCode, 200);
    assert.doesNotMatch(csv.body, /Labor cost|Rate \(\$\/h\)|60\.00/, `csv ${n}`);
  }
  const ownerCsv = await t.b.get(`/field/time-report?project=${t.projectId}&format=csv&table=0`);
  assert.match(ownerCsv.body, /Labor cost/);
  const trh = await crew.html('time-report');
  assert.doesNotMatch(trh.body, /\$60\.00|<th>Labor cost<\/th>|<th>Rate<\/th>/);
  // Job Log text and Timeline mask amounts.
  const jl = await crew.read('job', `&job=${f.job.id}&tab=log`);
  assert.ok(jl.extra.record.log.length > 0);
  assert.ok(jl.extra.record.log.every(l => !/\$\s?\d/.test(l.said)), JSON.stringify(jl.extra.record.log.map(l => l.said)));
  const tl = await crew.read('job', `&job=${f.job.id}&tab=timeline`);
  assert.ok(tl.extra.timeline.flatMap(d => d.entries).every(e => !/\$\s?\d/.test(e.said)));
  // REST/MCP: the same view model for the crew login.
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [t.workspaceId]);
  const auth = { user: await one('SELECT * FROM users WHERE id=?', [crew.userId]), workspace: ws };
  for (const slug of ['customers', 'timesheets', 'time-report']) {
    const r = await runTool({ auth, toolkit: 'field', slug, args: { project: t.projectId } });
    assert.equal(r.status, 200);
    assert.equal(r.body.extra.money_hidden, true, slug);
    assert.doesNotMatch(JSON.stringify(r.body.extra), /"\w*_cents":\d/, `${slug}: no amount over the API`);
  }
  const apiCsv = await runTool({ auth, toolkit: 'field', slug: 'time-report', args: { project: t.projectId }, format: 'csv', table: 1 });
  assert.doesNotMatch(apiCsv.csv, /Labor cost/);
});

test('Office (everything but admin): every listed write passes the permission gate; the team stays owner/admin only', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const office = await member(t, 'office@example.com', OFFICE, 'Olive Oak');
  const f = await fixture(t, crew);
  // Destructive ones last so the earlier payloads still find their rows.
  const order = writes(f).sort((a, b) => ['purge', 'trash', 'merge', 'archive'].indexOf(a[1].action) - ['purge', 'trash', 'merge', 'archive'].indexOf(b[1].action));
  for (const [tool, payload] of order) {
    const r = await office.act(tool, payload);
    if (payload.action === 'purge') { assert.match(r.body, /Only the workspace owner/, 'purge stays owner-only (jobs-org rule), not a role refusal'); continue; }
    assert.notEqual(r.statusCode, 403, `${tool} ${payload.action}: ${r.body}`);
  }
  // Real successes with full payloads.
  const job = await office.must('board', { action: 'create', customer_name: 'Quill Quinn', price: '2,000' });
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [job.id])).price_cents), 200000);
  await office.must('job', { action: 'add-bid', job_id: job.id, label: 'Opt', amount: '1,900' });
  await office.must('timesheets', { action: 'add-worker', name: 'Rue Rowan', rate: '22' });
  await office.must('job', { action: 'add-time', job_id: job.id, worker_id: f.lee.id, date: f.today, minutes: '45' });
  await office.must('import', { action: 'preview', tab: 'customers', csv: 'Customer Name\nVera Vale' });
  assert.equal((await office.read('customers')).extra.money_hidden, undefined);
  await office.upload({ job_id: job.id });
  denied(await office.act('team', { action: 'create-group', name: 'Nope' }), 'admin', 'team stays admin');
});

test('Lead (jobs.edit, money.view, no money.edit): edits jobs but never prices, bids or merges', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const lead = await member(t, 'lead@example.com', LEAD, 'Lynn Lark');
  const f = await fixture(t, crew);
  const job = await lead.must('board', { action: 'create', customer_name: 'Sage Stone', price: '' });
  assert.equal((await one('SELECT price_cents FROM field_jobs WHERE id=?', [job.id])).price_cents, null, 'a blank price is no price');
  denied(await lead.act('board', { action: 'create', customer_name: 'Sage Stone', price: '5' }), 'money.edit', 'create with a price');
  const row = await one('SELECT revision FROM field_jobs WHERE id=?', [f.job.id]);
  await lead.must('job', { action: 'update', job_id: f.job.id, revision: row.revision, address: '2 Fake Ave' });
  denied(await lead.act('job', { action: 'update', job_id: f.job.id, revision: row.revision + 1, price: '1' }), 'money.edit', 'update price');
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [f.job.id])).price_cents), 150000);
  denied(await lead.act('job', { action: 'merge', job_id: f.job.id, merge_job_id: f.other.id }), 'money.edit', 'merge');
  denied(await lead.act('job', { action: 'add-bid', job_id: f.job.id, label: 'B', amount: '1' }), 'money.edit', 'add-bid');
  await lead.must('board', { action: 'move', job_id: f.job.id, status: 'Sold', expected_status: 'Needs Bid' });
  // The overview shows the price read-only and offers no price input or money forms.
  const page = await lead.html('job', `&job=${f.job.id}`);
  assert.match(page.body, /name="action" value="update"/);
  assert.doesNotMatch(page.body, /name="price"/);
  assert.doesNotMatch(page.body, /value="merge"/);
  const bids = await lead.html('job', `&job=${f.job.id}&tab=bids`);
  assert.match(bids.body, /Option A/);
  assert.doesNotMatch(bids.body, /value="add-bid"|value="pick-bid"|value="remove-line"/);
});

test('documents.view: a role without it gets 403 on the Documents page, the download and the signature image; the tab is hidden', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const nodocs = await member(t, 'nodocs@example.com', ['jobs.view'], 'Nell Noe');
  const f = await fixture(t, crew);
  const page = await nodocs.b.get(`/field/documents?format=json&project=${t.projectId}`);
  assert.equal(page.statusCode, 403);
  assert.match(page.json().message, /documents\.view/);
  const dl = await nodocs.b.get(`/field/documents/${f.docId}/download`);
  assert.equal(dl.statusCode, 403);
  assert.match(dl.json().message, /documents\.view/);
  const tab = await nodocs.read('job', `&job=${f.job.id}&tab=documents`);
  assert.equal(tab.extra.documents.hidden, true);
  assert.equal(tab.extra.documents.documents, undefined);
  const html = await nodocs.html('job', `&job=${f.job.id}`);
  assert.doesNotMatch(html.body, /tab=documents"/, 'no Documents tab link');
  denied(await nodocs.act('job', { action: 'sign-as-me', job_id: f.job.id, document_id: f.docId, agree: '1', png: 'x' }), 'documents.view', 'sign-as-me');
  // The owner and the crew (documents.view) download it.
  assert.equal((await t.b.get(`/field/documents/${f.docId}/download`)).statusCode, 200);
  assert.equal((await crew.b.get(`/field/documents/${f.docId}/download`)).statusCode, 200);
});

test('owner is unaffected and a member without a field role behaves exactly as before (workspace default)', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const plain = await member(t, 'plain@example.com', null, 'Moss Maple');
  const f = await fixture(t, crew);
  for (const who of [t, plain]) {
    const label = who === t ? 'owner' : 'member';
    const job = await who.must('board', { action: 'create', customer_name: `Ivy ${label}`, price: '700' });
    await who.must('job', { action: 'add-bid', job_id: job.id, label: 'A', amount: '650' });
    await who.must('job', { action: 'add-ar', job_id: job.id, amount: '700', paid: '100' });
    await who.must('job', { action: 'add-time', job_id: job.id, worker_id: f.lee.id, date: f.today, minutes: '15' });
    const started = await who.must('job', { action: 'start-timer', job_id: job.id, worker_id: f.lee.id });
    await who.must('job', { action: 'stop-timer', job_id: job.id, entry_id: started.id, break_minutes: 0 });
    await who.must('job', { action: 'add-item', job_id: f.job.id, checklist_id: f.checklistId, text: `Step by ${label}` });
    await who.must('timesheets', { action: 'update-worker', worker_id: f.lee.id, rate: '31' });
    await who.must('organize', { action: 'create-label', name: `Label ${label}` });
    await who.must('documents', { action: 'create-folder', name: `Folder ${label}` });
    await who.upload({ job_id: job.id });
    const cust = await who.read('customers');
    assert.equal(cust.extra.money_hidden, undefined, label);
    assert.ok(cust.extra.customers.some(c => c.paid_cents > 0), label);
    const ts = await who.read('timesheets');
    assert.ok(ts.extra.totals.cost_cents > 0, label);
    assert.ok(ts.kpis.some(k => k.label === 'Labor cost'), label);
    const tr = await who.read('time-report');
    assert.ok(tr.tables[0].columns.some(c => c.key === 'cost'), label);
    const page = await who.html('job', `&job=${job.id}&tab=bids`);
    assert.match(page.body, /value="add-bid"/, label);
    assert.match(page.body, /\$650\.00/, label);
    const imp = await who.html('import');
    assert.match(imp.body, /value="preview"/, label);
    assert.equal((await who.b.get(`/field/documents/${f.docId}/download`)).statusCode, 200, label);
  }
  // The member's flags are the workspace default: everything but admin.
  const flags = await team.permFlags(plain.scope);
  assert.deepEqual(Object.entries(flags).filter(([k, v]) => k !== 'me' && !v).map(([k]) => k), ['admin', 'books_close']);
});

test('a CRM deal won by someone without money.edit becomes a job with a blank price; the owner and the system keep the amount', async () => {
  const { tx } = await import('../src/crm/store.js');
  const field = await import('../src/field/store.js');
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', CREW);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.scope.workspaceId, t.scope.projectId, 'Wren Willow']);
  const crm = await import('../src/crm/store.js');
  const pipelineId = await crm.ensurePipeline(t.scope);
  const stage = await one('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [pipelineId]);
  const deal = async (n) => {
    const r = await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents) VALUES (?,?,?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, c.insertId, stage.id, `Deal ${n}`, 250000]);
    return one('SELECT * FROM crm_opportunities WHERE id=?', [r.insertId]);
  };
  const d1 = await deal(1); const d2 = await deal(2); const d3 = await deal(3);
  const crewJob = await tx(db => field.jobForWonDeal(db, { ...t.scope, userId: crew.userId, role: 'member' }, d1));
  const ownerJob = await tx(db => field.jobForWonDeal(db, t.scope, d2));
  const systemJob = await tx(db => field.jobForWonDeal(db, { ...t.scope, userId: undefined }, d3));
  const price = async j => (await one('SELECT price_cents FROM field_jobs WHERE id=?', [j.id])).price_cents;
  assert.equal(await price(crewJob), null, 'crew: price withheld');
  assert.equal(Number(await price(ownerJob)), 250000, 'owner keeps the amount');
  assert.equal(Number(await price(systemJob)), 250000, 'workflow run (no user) keeps the amount');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND said LIKE '%price left blank%'", [crewJob.id]), 'the Job Log says why');
});
