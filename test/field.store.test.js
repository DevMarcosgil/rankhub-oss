// test/field.store.test.js — jobs through the HTTP tool pages (same harness as test/saas.crm.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const YY = String(field.businessDay().yy).padStart(2, '0'); // Job ID year is Eastern time
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tk, tool, extra = '') => `/${tk}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url('field', tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url('field', tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const crmMust = async (tool, payload) => { const r = await b.post(url('crm', tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const crmRead = async (tool) => (await b.get(url('crm', tool))).json();
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must, crmMust, crmRead };
}

test('a new job creates the customer, a sheet-style Job ID and a log row', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Russ Smith', customer_phone: '859-555-0100', address: '112 Main St, Richmond KY', type: 'reroof', price: '$14,200', squares: '28' });
  assert.equal(job.job_code, `${YY}-01-Smith`);
  assert.equal(Number(job.price_cents), 1420000);
  assert.equal(job.type, 'Reroof');
  assert.equal(job.status, 'Needs Bid');
  assert.equal(field.fmtDate(job.date_received), field.businessDay().date);
  const second = await a.must('board', { action: 'create', customer_name: 'Russ Smith', address: '9 Oak Ln' });
  assert.equal(second.job_code, `${YY}-02-Smith`);
  assert.equal(second.contact_id, job.contact_id, 'the same customer name reuses the contact');
  const rec = (await a.read('job', `&job=${job.id}`)).extra.record;
  assert.equal(rec.log[0].kind, 'new_job');
  assert.match(rec.log[0].said, /\$14,200\.00/);
  assert.equal((await a.act('board', { action: 'create', customer_name: 'X', price: 'about 1500' })).statusCode, 400);
  assert.equal((await a.act('board', { action: 'create', customer_name: 'X', status: 'Done-ish' })).statusCode, 400);
});

test('jobs created at the same moment get different Job IDs', async () => {
  const a = await tenant('owner-a@example.com');
  const made = await Promise.all([1, 2, 3, 4, 5].map(i => field.createJobTx(a.scope, { customer_name: `Lee ${i}` })));
  assert.equal(new Set(made.map(j => j.job_code)).size, 5);
});

test('edits check the revision and log what changed in sheet words', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', price: '14200' });
  const saved = await a.must('job', { action: 'update', job_id: job.id, revision: job.revision, price: '15,000', crew: 'Jose crew' });
  assert.equal(Number(saved.price_cents), 1500000);
  assert.equal((await a.act('job', { action: 'update', job_id: job.id, revision: job.revision, price: '1' })).statusCode, 409, 'stale revision is refused');
  const log = (await a.read('job', `&job=${job.id}`)).extra.record.log;
  assert.match(log[0].said, /Repair Price: \$14,200\.00 → \$15,000\.00/);
  assert.match(log[0].said, /Crew Assigned: \(blank\) → Jose crew/);
});

test('moving a job checks the expected status and stamps Date Completed', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ann Lee' });
  assert.equal((await a.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Scheduled' })).statusCode, 409);
  await a.must('board', { action: 'move', job_id: job.id, status: 'Completed', expected_status: 'Needs Bid' });
  const row = await one('SELECT status, date_completed FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Completed');
  assert.equal(field.fmtDate(row.date_completed), field.businessDay().date);
  const board = await a.read('board');
  assert.equal(board.extra.jobs.find(j => j.id === job.id).status, 'Completed');
  await a.must('job', { action: 'archive', job_id: job.id });
  assert.equal((await a.read('board')).extra.jobs.length, 0, 'archived jobs leave the board');
});

test('another workspace cannot read or change a job', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Private A' });
  assert.equal((await b.b.get(`/field/job?format=json&project=${b.projectId}&job=${job.id}`)).statusCode, 404);
  assert.equal((await b.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'update', job_id: job.id, revision: 1, price: '1' })).statusCode, 404);
  assert.equal((await b.read('board')).extra.jobs.length, 0);
});

test('archived jobs are read-only and the write source is checked (store level)', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pat Moore' });
  await assert.rejects(field.createJobTx(a.scope, { customer_name: 'Bad Src', source: 'fax' }), { statusCode: 400 });
  await assert.rejects(field.updateJob(a.scope, { job_id: job.id, revision: job.revision, crew: 'X', source: 'x'.repeat(40) }), { statusCode: 400 });
  await assert.rejects(field.moveJob(a.scope, { job_id: job.id, status: 'Sold', expected_status: 'Needs Bid', source: 'fax' }), { statusCode: 400 });
  await assert.rejects(field.archiveJob(a.scope, { job_id: job.id, source: 'fax' }), { statusCode: 400 });
  assert.equal((await one('SELECT archived_at FROM field_jobs WHERE id=?', [job.id])).archived_at, null, 'a bad source changed nothing');
  await field.archiveJob(a.scope, { job_id: job.id, source: 'chat' });
  const logs = (await one('SELECT COUNT(*) AS n FROM field_log WHERE job_id=?', [job.id])).n;
  const at = (await one('SELECT archived_at, revision FROM field_jobs WHERE id=?', [job.id]));
  await assert.rejects(field.updateJob(a.scope, { job_id: job.id, revision: at.revision, crew: 'X' }), { statusCode: 409 });
  await assert.rejects(field.moveJob(a.scope, { job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' }), { statusCode: 409 });
  await assert.rejects(field.archiveJob(a.scope, { job_id: job.id }), { statusCode: 409 });
  const after = await one('SELECT archived_at, revision, status FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(String(after.archived_at), String(at.archived_at));
  assert.equal(after.revision, at.revision);
  assert.equal(after.status, 'Needs Bid');
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_log WHERE job_id=?', [job.id])).n, logs, 'no extra log rows');
  assert.equal((await field.readJob(a.scope, job.id)).job.id, job.id, 'an archived job can still be read');
});

test('job page: blank status option, confirm on Archive and Remove, Job Log time in Eastern', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pruitt', status: '' });
  // r11 BUG-053: an app-made job gets the first status; a legacy/imported job can still carry a blank one.
  await q("UPDATE field_jobs SET status='' WHERE id=?", [job.id]);
  await field.addAp(a.scope, { job_id: job.id, supplier: 'Acme', amount: '10' });
  const page = async tab => { const r = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=${tab}`); assert.equal(r.statusCode, 200); return r.body; };
  const overview = await page('overview');
  assert.match(overview, /<select name="status"><option value="" selected>/);
  assert.match(overview, /data-rh-confirm="Archive this job\?/);
  assert.match(await page('ap'), /data-rh-confirm="Remove this line\?/);
  const created = (await one('SELECT created_at FROM field_log WHERE job_id=? ORDER BY id LIMIT 1', [job.id])).created_at;
  assert.ok((await page('log')).includes(`${field.businessTime(created)} ET`));
});

test('customers page shows Received and Billed (JSON and HTML)', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Hollis Marlowe', price: '1500' });
  await field.addAr(a.scope, { job_id: job.id, amount: '1000', paid: '600' });
  await field.addAr(a.scope, { job_id: job.id, amount: '500', paid: '0' });
  const j = await a.read('customers');
  const c = j.extra.customers.find(x => x.name === 'Hollis Marlowe');
  assert.equal(c.paid_cents, 60000);
  assert.equal(c.billed_cents, 150000);
  assert.equal(c.lifetime_cents, undefined);
  const html = await a.b.get(`/field/customers?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /<th[^>]*>Received<\/th>/);
  assert.match(html.body, /<th[^>]*>Billed<\/th>/);
  assert.match(html.body, /\$600\.00/);
  assert.match(html.body, /\$1,500\.00/);
  assert.match(html.body, /Received is the sum of payments recorded on receivables; Billed is the sum of invoice amounts\./);
  assert.doesNotMatch(html.body, /<th[^>]*>Lifetime/);
});

test('company expenses page lists bills tied to no job with a total (JSON, HTML, nav, REST tool list); the board is unchanged', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('board', { action: 'create', customer_name: 'Hollis Marlowe', price: '1500' });
  const board = async () => (await a.read('board')).kpis.find(k => k.label === 'Open value').value;
  const before = await board();
  await field.retryTx(async db => {
    await field.insertCompanyExpense(db, a.scope, { supplier: 'Office Depot', invoice_no: 'CHK-1', invoice_date: '2026-08-02', amount: '19.99' });
    await field.insertCompanyExpense(db, a.scope, { supplier: 'Ridge Crew LLC', payee: 'Sub Contractor', amount: '1,200' });
  });
  const j = await a.read('expenses');
  assert.equal(j.extra.count, 2);
  assert.equal(j.extra.total_cents, 121999);
  assert.deepEqual(j.kpis.map(k => k.label), ['Company expenses', 'Total']);
  assert.equal(j.kpis[1].value, '$1,219.99');
  assert.equal(await board(), before, 'company expenses never change the board open value');
  const html = await a.b.get(`/field/expenses?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Ridge Crew LLC/);
  assert.match(html.body, /Sub Contractor/);
  assert.match(html.body, /\$1,219\.99/);
  assert.match(html.body, /href="\/field\/expenses/, 'linked from the Jobs nav');
  const { toolList } = await import('../src/api/tools.js');
  const t = toolList().find(x => x.key === 'field/expenses');
  assert.ok(t && t.handler, 'exposed read-only over REST/MCP like every ia.js tool');
  const other = await tenant('owner-b@example.com');
  assert.equal((await other.read('expenses')).extra.count, 0, 'scoped to the project');
});
