// r11 money track (2026-10-05): BUG-018. The Insurance tab records the ACV payment and the collected deductible as an
// A/R payment on the job, adds a credit (negative A/R line with a reason), and a repeated one-time key never posts
// twice. Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, scope: { workspaceId, projectId, userId }, post: (payload) => b.post(`/field/job?format=json&project=${projectId}`, payload), read: async (extra) => { const r = await b.get(`/field/job?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS claim' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'claim.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
const paid = async (jobId) => Number((await one('SELECT COALESCE(SUM(paid_cents),0) AS n FROM field_ar WHERE job_id=?', [jobId])).n);
const billed = async (jobId) => Number((await one('SELECT COALESCE(SUM(amount_cents),0) AS n FROM field_ar WHERE job_id=?', [jobId])).n);

async function claimJob(t) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Hal Hazel', price: '12,000', status: 'Sold' });
  const r = await t.post({ action: 'save-insurance', job_id: String(job.id), revision: '0', carrier: 'Fake Mutual', acv: '4,000', deductible: '1,000', rcv: '9,000' });
  assert.equal(r.statusCode, 200, r.body);
  return job;
}

test('BUG-018: Record ACV / deductible as payment raises the job A/R paid total by the amount; a repeated key posts once', async () => {
  const t = await tenant();
  const job = await claimJob(t);
  assert.equal(await paid(job.id), 0);
  const tab = await t.read(`&job=${job.id}&tab=insurance`);
  const keys = tab.extra.insurance.keys;
  assert.ok(keys && keys.acv && keys.deductible && keys.credit, 'the tab mints one-time keys for its forms');
  assert.equal(tab.extra.insurance.can_record, true);

  const first = await t.post({ action: 'record-claim-payment', job_id: String(job.id), kind: 'acv', idem_key: keys.acv });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(await paid(job.id), 400000, 'ACV from the claim counts as received');
  assert.equal(await billed(job.id), 0, 'nothing is billed twice');
  const again = await t.post({ action: 'record-claim-payment', job_id: String(job.id), kind: 'acv', idem_key: keys.acv });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().result.replayed, true);
  assert.equal(await paid(job.id), 400000, 'a double-click does not double-post');

  const ded = await t.post({ action: 'record-claim-payment', job_id: String(job.id), kind: 'deductible', idem_key: keys.deductible, amount: '750' });
  assert.equal(ded.statusCode, 200, ded.body);
  assert.equal(await paid(job.id), 475000, 'a typed amount wins over the claim figure');

  const profit = await (await t.b.get(`/field/profit?format=json&project=${t.projectId}`)).json();
  const row = profit.extra.jobs.find(j => Number(j.id) === Number(job.id));
  assert.equal(row.received_cents, 475000, 'Job Profit "received" includes the claim money');
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Insurance: %payment received%'", [job.id]);
  assert.equal(log.length, 2);
});

test('BUG-018: a credit is a negative A/R line with its reason, posted once per key; money.edit is required', async () => {
  const t = await tenant();
  const job = await claimJob(t);
  const key = 'credit-key-0001';
  const bad = await t.post({ action: 'credit-claim', job_id: String(job.id), amount: '200', reason: 'Gutter line denied' });
  assert.equal(bad.statusCode, 400, 'no key, no write');
  const r1 = await t.post({ action: 'credit-claim', job_id: String(job.id), amount: '200', reason: 'Gutter line denied', idem_key: key });
  assert.equal(r1.statusCode, 200, r1.body);
  const r2 = await t.post({ action: 'credit-claim', job_id: String(job.id), amount: '200', reason: 'Gutter line denied', idem_key: key });
  assert.equal(r2.statusCode, 200, r2.body);
  const lines = await q("SELECT * FROM field_ar WHERE job_id=? AND invoice_no LIKE 'Credit:%'", [job.id]);
  assert.equal(lines.length, 1);
  assert.equal(Number(lines[0].amount_cents), -20000);
  assert.match(lines[0].invoice_no, /Gutter line denied/);
  const reuse = await t.post({ action: 'record-claim-payment', job_id: String(job.id), kind: 'acv', idem_key: key });
  assert.equal(reuse.statusCode, 409, 'a key used for a credit cannot post a payment');

  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'lead@example.com', hashPassword('longenough123'), 'Lead', 'member']);
  const role = await team.createRole(t.scope, { name: 'Lead', permissions: ['jobs.view', 'jobs.edit', 'money.view'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const lead = client(r.insertId, t.workspaceId, t.projectId);
  const denied = await lead.post({ action: 'record-claim-payment', job_id: String(job.id), kind: 'acv', idem_key: 'lead-key-00001' });
  assert.equal(denied.statusCode, 403);
  assert.equal(await paid(job.id), 0);
});
