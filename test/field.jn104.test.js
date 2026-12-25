// test/field.jn104.test.js — JobNimbus batch 1 (migration 104) against the test database: status seed, custom
// statuses, board columns with totals and days in status, the job's estimates/invoices (and merging carrying them),
// workflow enrollment of a job with no contact, and the jobs-org geocoder writing lat/lng (fetch mocked; no real address).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { tx } = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const boards = await import('../src/field/boards.js');
const org = await import('../src/field/jobs-org.js');
const { emitEvent } = await import('../src/crm/events.js');
const wf = await import('../src/crm/workflows.js');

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
  const url = (tk, tool, extra = '') => `/${tk}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url('field', tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload, tk = 'field') => b.post(url(tk, tool), payload);
  const must = async (tool, payload, tk = 'field') => { const r = await act(tool, payload, tk); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}

test('migration 104 columns exist; the nine builtin statuses seed once per project with keys and journey steps', async () => {
  const cols = async t => (await q('SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).reduce((a, r) => ({ ...a, [r.c]: r.n }), {});
  const jobs = await cols('field_jobs');
  for (const c of ['status_changed_at', 'workflow_id', 'merged_into_id', 'geocoded_at']) assert.ok(c in jobs, c);
  assert.equal((await cols('crm_workflow_runs')).contact_id, 'YES');
  assert.ok('job_id' in await cols('crm_workflow_runs') && 'job_id' in await cols('crm_workflow_events'));
  assert.ok('field_job_id' in await cols('crm_documents'));
  assert.ok('journey_step' in await cols('field_statuses'));

  const a = await tenant('owner-a@example.com');
  const before = await field.createJobTx(a.scope, { customer_name: 'Seed Test' }); // a job from before the seed
  const list = await field.listStatuses(a.scope, a.projectId);
  assert.deepEqual(list.map(s => s.label), field.STATUSES);
  assert.deepEqual(list.map(s => s.key), ['needs_bid', 'bid_submitted', 'sold', 'scheduled', 'in_progress', 'completed', 'invoiced', 'paid', 'canceled']);
  assert.deepEqual(list.map(s => s.journey_step), ['visit_scheduled', 'bid_sent', 'won', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'lost']);
  assert.ok(list.every(s => s.builtin === 1 && s.hidden === 0));
  await Promise.all([field.listStatuses(a.scope), boards.listWorkflows(a.scope)]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_statuses WHERE project_id=?', [a.projectId])).n), 15, 'nine sheet stages plus six canonical stages, once');
  const job = await one('SELECT workflow_id, status_changed_at FROM field_jobs WHERE id=?', [before.id]);
  assert.equal(Number(job.workflow_id), Number(list[0].workflow_id), 'existing jobs join the default workflow');
  assert.ok(job.status_changed_at);
  const b = await tenant('owner-b@example.com');
  assert.equal((await field.listStatuses(b.scope)).length, 9, 'every project gets its own');
});

test('builtins keep their names; custom statuses need a journey step; hidden columns stay valid move targets', async () => {
  const a = await tenant('owner-a@example.com');
  const [sold] = (await field.listStatuses(a.scope)).filter(s => s.label === 'Sold');
  assert.equal((await a.act('workflows', { action: 'update-status', status_id: sold.id, label: 'Won' })).statusCode, 409);
  assert.equal((await a.act('workflows', { action: 'remove-status', status_id: sold.id })).statusCode, 409);
  await a.must('workflows', { action: 'update-status', status_id: sold.id, label: 'Sold', color: '#112233' });
  assert.equal((await one('SELECT label, color FROM field_statuses WHERE id=?', [sold.id])).color, '#112233');
  const wid = sold.workflow_id;
  assert.equal((await a.act('workflows', { action: 'add-status', workflow_id: wid, label: 'Permit Pending', kind: 'won' })).statusCode, 400, 'journey step required');
  assert.equal((await a.act('workflows', { action: 'add-status', workflow_id: wid, label: 'Permit Pending', kind: 'won', journey_step: 'elsewhere' })).statusCode, 400);
  const added = await a.must('workflows', { action: 'add-status', workflow_id: wid, label: 'Permit Pending', kind: 'won', journey_step: 'scheduled' });
  assert.equal(added.journey_step, 'scheduled');
  assert.equal((await field.listStatuses(a.scope)).at(-1).label, 'Permit Pending');
  await a.must('workflows', { action: 'move-status', status_id: added.id, dir: 'up' });
  assert.equal((await field.listStatuses(a.scope)).at(-2).label, 'Permit Pending');
  await a.must('workflows', { action: 'hide-status', status_id: added.id });

  const job = await field.createJobTx(a.scope, { customer_name: 'Move Test', price: '1000' });
  await q('UPDATE field_jobs SET status_changed_at=DATE_SUB(NOW(3), INTERVAL 3 DAY) WHERE id=?', [job.id]);
  assert.equal((await a.read('board')).extra.jobs.find(j => j.id === job.id).days_in_status, 3);
  await a.must('board', { action: 'move', job_id: job.id, status: 'Permit Pending', expected_status: 'Needs Bid' });
  const row = await one('SELECT status, status_changed_at FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Permit Pending');
  assert.equal(boards.daysInStatus(row.status_changed_at), 0, 'the move restarts the clock');
  const board = await a.read('board');
  assert.ok(!board.extra.columns.some(c => c.status === 'Permit Pending'), 'hidden column is off the board');
  assert.equal((await a.act('workflows', { action: 'remove-status', status_id: added.id })).statusCode, 409, 'a status with jobs cannot be removed');
  assert.equal((await a.act('board', { action: 'move', job_id: job.id, status: 'Nowhere', expected_status: 'Permit Pending' })).statusCode, 400);
  const html = await a.b.get(`/field/workflows?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Permit Pending/);
  assert.match(html.body, /name="journey_step" required/);
});

test('reopening a roofing board preserves renamed and removed stages', async () => {
  const a = await tenant('board-owner@example.com');
  await boards.ensureCanonicalStages(a.scope);
  const stages = await field.listStatuses(a.scope);
  await boards.updateStatus(a.scope, { status_id: stages.find(s => s.key === 'follow_up').id, label: 'Call back' });
  await boards.removeStatus(a.scope, { status_id: stages.find(s => s.key === 'post_production').id });
  await boards.listWorkflows(a.scope);
  const labels = (await field.listStatuses(a.scope)).map(s => s.label);
  assert.ok(labels.includes('Call back'));
  assert.ok(!labels.includes('Follow-up') && !labels.includes('Post-production'));
  assert.equal(labels.length, 14);
});

test('board columns follow the workflow with count, price and outstanding totals; presets and filters narrow it', async () => {
  const a = await tenant('owner-a@example.com');
  const j1 = await field.createJobTx(a.scope, { customer_name: 'Ann Test', price: '1000', type: 'Repair', crew: 'Crew A' });
  const j2 = await field.createJobTx(a.scope, { customer_name: 'Bo Test', price: '500', type: 'Reroof' });
  await field.createJobTx(a.scope, { customer_name: 'Cy Test' });
  await field.moveJob(a.scope, { job_id: j1.id, status: 'Sold', expected_status: 'Needs Bid' });
  await field.addAr(a.scope, { job_id: j1.id, amount: '1000', paid: '400' });
  const board = await a.read('board');
  const col = s => board.extra.columns.find(c => c.status === s);
  // RX-w1-08: opening the board adds the six canonical stages to a workflow that already has Needs Bid.
  assert.deepEqual(board.extra.columns.map(c => c.status), boards.CANONICAL_STAGES.map(([label]) => label));
  assert.deepEqual([col('Sold').count, col('Sold').price_cents, col('Sold').outstanding_cents], [1, 100000, 60000]);
  assert.deepEqual([col('Needs Bid').count, col('Needs Bid').price_cents], [2, 50000]);
  assert.ok(board.extra.card_fields.includes('days'));
  const sales = await a.read('board', '&preset=sales');
  const salesKinds = new Set(boards.BOARD_PRESETS.sales.kinds);
  assert.deepEqual(sales.extra.columns.map(c => c.status), boards.CANONICAL_STAGES.filter(([, kind]) => salesKinds.has(kind)).map(([label]) => label));
  const billing = await a.read('board', '&preset=billing');
  assert.deepEqual(billing.extra.columns.map(c => [c.status, c.count]), [['not_invoiced', 0], ['invoiced', 0], ['partial', 1], ['paid', 0]]);
  assert.deepEqual((await a.read('board', '&type=Reroof')).extra.jobs.map(j => j.id), [j2.id]);
  assert.deepEqual((await a.read('board', '&crew=Crew')).extra.jobs.map(j => j.id), [j1.id]);
  await a.must('board', { action: 'save-card-fields', card_fields: ['customer', 'days'] });
  await a.must('board', { action: 'save-filter', name: 'Reroofs', type: 'Reroof' });
  const prefs = (await a.read('board')).extra;
  assert.deepEqual(prefs.card_fields, ['customer', 'days']);
  assert.deepEqual(prefs.saved_filters, [{ name: 'Reroofs', query: { type: 'Reroof' } }]);
  const html = await a.b.get(`/field/board?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /field-slideover/);
  assert.match(html.body, /owed \$600\.00/);
});

test('merging (jobs-org) carries the merged job\'s estimates and invoices to the survivor', async () => {
  const a = await tenant('owner-a@example.com');
  const keep = await field.createJobTx(a.scope, { customer_name: 'Dee Test' });
  const drop = await field.createJobTx(a.scope, { customer_name: 'Dee Test' });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: drop.contact_id, field_job_id: drop.id, title: 'Dup estimate' }, 'crm');
  const res = await org.mergeJobs(a.scope, { job_id: keep.id, merge_job_id: drop.id });
  assert.equal(res.moved.crm_documents, 1);
  assert.equal(Number((await one('SELECT field_job_id FROM crm_documents WHERE id=?', [est.id])).field_job_id), keep.id);
  assert.equal((await field.readJob(a.scope, keep.id)).estimates.length, 1);
  assert.ok(!(await a.read('board')).extra.jobs.some(j => j.id === drop.id), 'the merged job is in the trash, off the board');
});

test('job merge offers only duplicates of the same customer and preserves their files, tasks and work orders', async () => {
  const a = await tenant('merge-owner@example.com');
  const keep = await field.createJobTx(a.scope, { customer_name: 'Same Customer' });
  const drop = await field.createJobTx(a.scope, { contact_id: keep.contact_id });
  const other = await field.createJobTx(a.scope, { customer_name: 'Other Customer' });
  const args = [a.workspaceId, a.projectId, drop.id];
  const task = await q('INSERT INTO crm_tasks (workspace_id, project_id, job_id, contact_id, title) VALUES (?,?,?,?,?)', [...args, keep.contact_id, 'Call office']);
  const order = await q('INSERT INTO field_work_orders (workspace_id, project_id, job_id, title) VALUES (?,?,?,?)', [...args, 'Replace flashing']);
  const folder = await q('INSERT INTO field_document_folders (workspace_id, project_id, job_id, name) VALUES (?,?,?,?)', [...args, 'Scope']);
  const doc = await q("INSERT INTO field_documents (workspace_id, project_id, job_id, folder_id, name, mime, size_bytes, sha256, storage_key) VALUES (?,?,?,?,?,'text/plain',1,?,?)", [...args, folder.insertId, 'Scope.txt', 'a'.repeat(64), 'merge-fixture']);
  await q("INSERT INTO field_job_contacts (workspace_id,project_id,job_id,contact_id,label) VALUES (?,?,?,?,'Adjuster')", [...args, other.contact_id]);
  await q("INSERT INTO field_fence_measurements (workspace_id,project_id,job_id,runs,total_ft,revision) VALUES (?,?,?, '[]', 24, 1)", args);
  await q('UPDATE field_jobs SET estimated_minutes=175 WHERE id=?', [drop.id]);
  const request = await q("INSERT INTO field_requests (workspace_id, project_id, job_id, contact_id, name, status) VALUES (?,?,?,?,?,'converted')", [...args, drop.contact_id, 'Converted fixture']);
  const payload = { action: 'merge', job_id: keep.id, merge_job_id: drop.id };
  const before = await a.read('job', `&job=${keep.id}`);
  assert.deepEqual(before.extra.org.merge_candidates.map(j => Number(j.id)), [drop.id]);
  const refused = await a.act('job', { ...payload, merge_job_id: other.id });
  assert.equal(refused.statusCode, 409);
  assert.equal((await one('SELECT deleted_at FROM field_jobs WHERE id=?', [other.id])).deleted_at, null);
  const addBudget = (job) => q("INSERT INTO field_budgets (workspace_id,project_id,job_id,cost_type,planned_cents) VALUES (?,?,?,'materials',100)", [a.workspaceId,a.projectId,job]);
  await addBudget(keep.id);
  const conflicting = await addBudget(drop.id);
  assert.equal((await a.act('job',payload)).statusCode,409);
  assert.equal(Number((await one('SELECT job_id FROM crm_tasks WHERE id=?',[task.insertId])).job_id), drop.id, 'a later conflict rolls back all previous moves');
  assert.equal(Number((await one('SELECT job_id FROM field_requests WHERE id=?', [request.insertId])).job_id), drop.id);
  await q('DELETE FROM field_budgets WHERE id=?', [conflicting.insertId]);
  await a.must('job', payload);
  assert.equal((await one('SELECT label FROM field_job_contacts WHERE job_id=? AND contact_id=?',[keep.id,other.contact_id]))?.label, 'Adjuster');
  assert.equal(Number((await one('SELECT total_ft FROM field_fence_measurements WHERE job_id=?',[keep.id]))?.total_ft), 24);
  assert.equal(Number((await one('SELECT estimated_minutes FROM field_jobs WHERE id=?',[keep.id])).estimated_minutes), 175);
  for (const [table, row] of [['crm_tasks', task], ['field_work_orders', order], ['field_document_folders', folder], ['field_documents', doc]]) {
    assert.equal(Number((await one(`SELECT job_id FROM ${table} WHERE id=?`, [row.insertId])).job_id), keep.id, table);
  }
  const { convertRequest } = await import('../src/field/requests.js');
  const retry = await convertRequest(a.scope, { request_id: request.insertId });
  assert.equal(retry.again, true);
  assert.equal(retry.job_id, keep.id, 'the converted request continues to open the active job');
  assert.equal((await a.must('job', payload)).already_merged, true);
});

test('documents tab lists the job\'s estimates and invoices; the payments page sets field_job_id', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Eve Test' });
  const other = await field.createJobTx(a.scope, { customer_name: 'Fay Test' });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: job.contact_id, field_job_id: job.id, title: 'Roof estimate' }, 'crm');
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Labor', quantity: '2', unit: 'hour', unit_price: '50' }, 'crm');
  await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: job.contact_id, title: 'Unlinked' }, 'crm');
  assert.equal((await a.act('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: job.contact_id, field_job_id: other.id }, 'crm')).statusCode, 409, 'another customer\'s job');
  const rec = (await a.read('job', `&job=${job.id}&tab=estimates`)).extra.record;
  assert.equal(rec.estimates.length, 1);
  assert.deepEqual([rec.estimates[0].kind, rec.estimates[0].status, rec.estimates[0].total_cents], ['estimate', 'draft', 10000]);
  const html = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=estimates`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Roof estimate/);
  assert.match(html.body, /aria-current="page">Estimates &amp; invoices 1</);
  const pay = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates&add=1&job=${job.id}`);
  assert.match(pay.body, /name="field_job_id"/);
});

test('New invoice from a job preselects the job\'s customer even past the first 100 contacts, and the draft saves', async () => {
  const a = await tenant('owner-many@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Zed Oldcustomer' });
  for (let i = 0; i < 110; i += 1) await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, `Newer ${i}`, `newer${i}@example.com`]);
  const pay = await a.b.get(`/crm/payments?project=${a.projectId}&tab=invoices&add=1&job=${job.id}`);
  assert.equal(pay.statusCode, 200);
  assert.match(pay.body, new RegExp(`<option value="${job.contact_id}" selected>Zed Oldcustomer</option>`), 'the job\'s customer is listed and selected');
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: job.contact_id, field_job_id: job.id, title: 'From the job' }, 'crm');
  assert.ok(inv.id);
  const other = await tenant('owner-many-b@example.com'); // another workspace's ?contact_id= never shows up
  const leak = await other.b.get(`/crm/payments?project=${other.projectId}&tab=invoices&add=1&contact_id=${job.contact_id}`);
  assert.doesNotMatch(leak.body, /Zed Oldcustomer/);
});

test('a workflow enrolls a job with no contact; the run carries job_id and acts on the job\'s customer', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Gus Test' });
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Job flow' }, 'crm');
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'contact_changed', filters: {} }, steps: [{ id: 'n', type: 'add_note', config: { body: 'From the job flow' } }] }) }, 'crm');
  await a.must('workflows', { action: 'publish', workflow_id: w.id }, 'crm');
  await tx(db => emitEvent(db, a.scope, 'contact_changed', { contactId: null, jobId: job.id }, {}));
  const ev = await one('SELECT contact_id, job_id FROM crm_workflow_events ORDER BY id DESC LIMIT 1');
  assert.deepEqual([ev.contact_id, Number(ev.job_id)], [null, job.id]);
  const d = await wf.dispatch(a.workspaceId);
  assert.equal(d.enrolled, 1);
  const run = await one('SELECT * FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  assert.equal(run.contact_id, null); assert.equal(Number(run.job_id), job.id);
  assert.equal(JSON.parse(run.context).job_id, job.id);
  await wf.advance(run.id);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run.id])).status, 'done');
  assert.equal((await one('SELECT body FROM crm_notes WHERE contact_id=?', [job.contact_id])).body, 'From the job flow');
  // No re-entry for the same job; a plain contact id still works the old way.
  await tx(db => emitEvent(db, a.scope, 'contact_changed', { jobId: job.id }, {}));
  assert.equal((await wf.dispatch(a.workspaceId)).enrolled, 0);
  await tx(db => emitEvent(db, a.scope, 'contact_changed', job.contact_id, {}));
  assert.equal((await wf.dispatch(a.workspaceId)).enrolled, 1);
  const runs = (await a.b.get(`/crm/workflows?format=json&project=${a.projectId}&workflow=${w.id}`));
  assert.equal(runs.statusCode, 200);
});

test('geocodeJob (jobs-org) writes lat/lng/geocoded_at, logs a miss as system; the store geocodes only when enabled', async () => {
  const a = await tenant('owner-a@example.com');
  const saved = { key: process.env.GOOGLE_MAPS_API_KEY, on: process.env.GEOCODE_ENABLED };
  const realFetch = globalThis.fetch;
  const hit = async () => ({ ok: true, status: 200, json: async () => ({ status: 'OK', results: [{ geometry: { location: { lat: 37.5, lng: -84.25 }, location_type: 'ROOFTOP' } }] }) });
  const miss = async () => ({ ok: true, status: 200, json: async () => ({ status: 'ZERO_RESULTS', results: [] }) });
  process.env.GOOGLE_MAPS_API_KEY = 'test-key';
  try {
    process.env.GEOCODE_ENABLED = '0'; // a Google key switches it on by default; 0 is the explicit off
    let calls = 0; globalThis.fetch = async (...x) => { calls++; return hit(...x); };
    const job = await field.createJobTx(a.scope, { customer_name: 'Hal Test', address: '1 Test Way, Testville' });
    await new Promise(r2 => setTimeout(r2, 200));
    assert.equal(calls, 0, 'feature off: no geocode on create');
    assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [job.id])).lat, null);
    const r = await org.geocodeJob(a.scope, job.id, { fetcher: hit });
    assert.equal(r.ok, true);
    const row = await one('SELECT lat, lng, geocoded_at FROM field_jobs WHERE id=?', [job.id]);
    assert.deepEqual([Number(row.lat), Number(row.lng)], [37.5, -84.25]); assert.ok(row.geocoded_at);
    assert.deepEqual(await org.geocodeJob(a.scope, job.id, { fetcher: miss }), { ok: false, reason: 'no_match', job_id: job.id });
    assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND kind='system' ORDER BY id DESC LIMIT 1", [job.id])).said, /no match/);
    // Feature on: an address change geocodes after commit (global fetch mocked; nothing leaves the machine).
    process.env.GEOCODE_ENABLED = '1';
    const cur = await one('SELECT revision FROM field_jobs WHERE id=?', [job.id]);
    await field.updateJob(a.scope, { job_id: job.id, revision: cur.revision, address: '2 Test Way, Testville' });
    let lat = null;
    for (let i = 0; i < 40 && lat == null; i++) { await new Promise(r2 => setTimeout(r2, 50)); lat = (await one('SELECT lat FROM field_jobs WHERE id=?', [job.id])).lat; }
    assert.equal(Number(lat), 37.5);
  } finally {
    globalThis.fetch = realFetch;
    if (saved.key === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = saved.key;
    if (saved.on === undefined) delete process.env.GEOCODE_ENABLED; else process.env.GEOCODE_ENABLED = saved.on;
  }
});

// JN-042 + #83: who may change workflows (admin only), and field_statuses.allowed_roles wired to 096 field_roles ids.
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  const url = tool => `/field/${tool}?format=json&project=${t.projectId}`;
  return { userId: r.insertId, roleId: role.id, b, act: (tool, payload) => b.post(url(tool), payload), read: async tool => { const x = await b.get(url(tool)); assert.equal(x.statusCode, 200, x.body); return x.json(); } };
}

test('workflow changes need admin; allowed_roles takes 096 role ids, gates moves into the status, admins always pass', async () => {
  const a = await tenant('owner-roles@example.com');
  const lead = await member(a, 'lead@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
  const crew = await member(a, 'crew@example.com', ['jobs.view']);
  const boss = await member(a, 'boss@example.com', ['jobs.view', 'jobs.edit', 'admin']);
  const sts = await field.listStatuses(a.scope);
  const sold = sts.find(s => s.label === 'Sold');
  // Non-admins can read the builder but every change is refused (403), and the role picker is not shown to them.
  assert.equal((await lead.act('workflows', { action: 'update-status', status_id: sold.id, color: '#123456' })).statusCode, 403);
  assert.equal((await lead.act('workflows', { action: 'create-workflow', name: 'Nope' })).statusCode, 403);
  assert.equal((await crew.act('workflows', { action: 'add-status', workflow_id: sold.workflow_id, label: 'X', kind: 'open', journey_step: 'won' })).statusCode, 403);
  const leadView = await lead.read('workflows');
  assert.equal(leadView.extra.can_admin, false); assert.deepEqual(leadView.extra.roles, []);
  // Crew (jobs.view only) cannot move jobs at all (#83), whatever allowed_roles says.
  const job = await field.createJobTx(a.scope, { customer_name: 'Gate Test' });
  assert.equal((await crew.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 403);
  // An unknown role id (or one from another workspace) is refused.
  const other = await tenant('owner-other@example.com');
  const foreign = await team.createRole(other.scope, { name: 'Foreign', permissions: ['jobs.view'] });
  assert.equal((await a.act('workflows', { action: 'update-status', status_id: sold.id, allowed_roles: String(foreign.id) })).statusCode, 400);
  // The owner limits Sold to the lead's role (HTML form shape: a blank hidden value plus the ticked boxes).
  const set = await a.must('workflows', { action: 'update-status', status_id: sold.id, allowed_roles: ['', String(lead.roleId)] });
  assert.deepEqual(set.allowed_roles, [Number(lead.roleId)]);
  const view = await a.read('workflows');
  assert.ok(view.extra.roles.some(r => r.id === Number(lead.roleId)));
  assert.deepEqual(view.extra.workflows[0].statuses.find(s => s.id === sold.id).allowed_roles, [Number(lead.roleId)]);
  const html = await a.b.get(`/field/workflows?project=${a.projectId}`);
  assert.match(html.body, /name="allowed_roles" value="\d+" checked/);
  // A jobs.edit role not on the list is refused; the listed role passes; an admin-permission role always passes.
  const lead2 = await member(a, 'lead2@example.com', ['jobs.view', 'jobs.edit']);
  const refused = await lead2.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await lead.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 200);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Sold');
  await a.must('board', { action: 'move', job_id: job.id, status: 'Needs Bid', expected_status: 'Sold' });
  assert.equal((await boss.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 200, 'admin permission passes the gate');
  // An update that leaves allowed_roles out keeps it; an empty submission clears it.
  await a.must('workflows', { action: 'update-status', status_id: sold.id, color: '#654321' });
  assert.deepEqual((await boards.statusesOf({ get: one, all: q }, a.scope)).find(s => s.id === sold.id).allowed_roles, [Number(lead.roleId)]);
  const cleared = await a.must('workflows', { action: 'update-status', status_id: sold.id, allowed_roles: '' });
  assert.equal(cleared.allowed_roles, null);
});

test('a Crew role (no money.view) gets the job\'s estimates without totals, paid or the public share link (JSON and HTML)', async () => {
  const a = await tenant('owner-money@example.com');
  const crew = await member(a, 'crew-money@example.com', ['jobs.view', 'documents.view']);
  const job = await field.createJobTx(a.scope, { customer_name: 'Ivy Test' });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: job.contact_id, field_job_id: job.id, title: 'Roof estimate' }, 'crm');
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Labor', quantity: '2', unit: 'hour', unit_price: '50' }, 'crm');
  await q("UPDATE crm_documents SET status='sent', paid_cents=2500 WHERE id=?", [est.id]); // a sent document has a public link (hashed, so none is listed)
  const ownerRec = (await a.read('job', `&job=${job.id}&tab=estimates`)).extra.record;
  assert.equal(ownerRec.estimates[0].total_cents, 10000, 'the owner still sees the total');
  assert.equal(ownerRec.estimates[0].public_path, null, 'customer links are hashed and shown once (migration 253): the job tab holds none');
  const r = await crew.b.get(`/field/job?format=json&project=${a.projectId}&job=${job.id}&tab=estimates`);
  assert.equal(r.statusCode, 200, r.body);
  const rec = r.json().extra.record;
  assert.equal(rec.estimates.length, 1, 'the row stays (kind/status), the money goes');
  const e = rec.estimates[0];
  assert.deepEqual([e.kind, e.status, e.total_cents, e.paid_cents, e.balance_cents, e.public_path], ['estimate', 'sent', null, null, null, null]);
  assert.doesNotMatch(r.body, /"total_cents":\d|"paid_cents":\d|\/d\/[0-9a-f]/);
  const html = await crew.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=estimates`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /\$100\.00|share link/);
});
