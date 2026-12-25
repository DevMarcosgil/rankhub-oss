// r12 track 1 (log privacy, migration 128): legacy commission lines (written before 128, no subject_worker_id) are
// backfilled by job + exact rep name, unmatched ones stay hidden (fail closed), and redaction holds on the survivor
// after two jobs are merged (field_log rows travel with commission_id / subject_worker_id). Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const bc = await import('../src/field/budget-commissions.js');
const org = await import('../src/field/jobs-org.js');

const MIGRATION = path.resolve(import.meta.dirname, '..', 'migrations', '128_r12_log_privacy.sql');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, scope: { workspaceId, projectId, userId }, read: async (tool, extra = '') => { const r = await b.get(`/field/${tool}?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS backfill' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'backfill.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const SALES = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view'];
// The migration's data statements (the UPDATEs), replayed the way the migrator runs them.
async function backfill() {
  const stmts = fs.readFileSync(MIGRATION, 'utf8').split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(s => /^UPDATE/i.test(s));
  assert.equal(stmts.length, 1);
  for (const s of stmts) await q(s);
}
const legacy = (t, jobId, said) => q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, next_action, source) VALUES (?,?,?,'commission',?,'','app')", [t.workspaceId, t.projectId, jobId, said]);

test('backfill: legacy lines matched by job + exact rep name; free text, renamed, ambiguous and case-mismatched stay hidden', async () => {
  const t = await tenant();
  const a = await member(t, 'rep-a@example.com', SALES);
  const b = await member(t, 'rep-b@example.com', SALES);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  await field.createWorker(t.scope, { name: 'Twin Tam' }); await field.createWorker(t.scope, { name: 'Twin Tam' });
  const job = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '12,345', status: 'Sold' });
  const plan = await bc.createPlan(t.scope, { name: 'Ten', basis: 'revenue', rate_pct: '10' });
  // A live commission row for A so commission_id can be linked too.
  const live = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, worker_id: wa.id });
  await bc.removeCommission(t.scope, { commission_id: live.id }); // its own (new-style) lines are linked already
  const kept = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, worker_id: wa.id });
  await q("UPDATE field_log SET commission_id=NULL, subject_worker_id=NULL WHERE kind='commission'"); // as written before 128
  await legacy(t, job.id, 'Commission for Bo Birch on plan "Ten": $864.15 (Revenue $12,345.00 x 7.00%), pending');
  await legacy(t, job.id, 'Commission for Bo Birch ($864.15): pending → approved');
  await legacy(t, job.id, 'Commission for Dee Dogwood ($555.55) removed'); // free text
  await legacy(t, job.id, 'Commission for Twin Tam ($444.44) removed'); // two workers carry the name
  await legacy(t, job.id, 'Commission for ava aster ($333.33) removed'); // case differs
  await legacy(t, job.id, 'Commission for Ava Asterix ($222.22) removed'); // longer name, no worker
  await backfill();
  const rows = await q("SELECT said, commission_id, subject_worker_id FROM field_log WHERE kind='commission' AND job_id=? ORDER BY id", [job.id]);
  const by = s => rows.filter(r => r.said.includes(s));
  assert.ok(by('Ava Aster ').length >= 3 && by('Ava Aster ').every(r => Number(r.subject_worker_id) === Number(wa.id)), 'A\'s lines matched');
  assert.ok(by('Bo Birch').every(r => Number(r.subject_worker_id) === Number(wb.id)), 'B\'s lines matched');
  for (const s of ['Dee Dogwood', 'Twin Tam', 'ava aster', 'Ava Asterix']) assert.ok(by(s).every(r => r.subject_worker_id == null), `${s} stays unmatched`);
  assert.ok(rows.every(r => r.commission_id == null), 'legacy lines keep commission_id NULL (never guessed)');
  assert.ok(kept.id);
  // Re-running changes nothing.
  await backfill();
  assert.deepEqual(await q("SELECT said, commission_id, subject_worker_id FROM field_log WHERE kind='commission' AND job_id=? ORDER BY id", [job.id]), rows);

  // Rep B reads the legacy lines: A's amounts hidden; B's own shown; unmatched hidden for B and for A.
  const jb = JSON.stringify(await b.read('job', `&job=${job.id}&tab=log`));
  assert.match(jb, /864\.15/);
  for (const amt of ['1,234.50', '555.55', '444.44', '333.33', '222.22']) assert.ok(!jb.includes(amt), `rep B must not see ${amt}`);
  const ja = JSON.stringify(await a.read('job', `&job=${job.id}&tab=log`));
  assert.match(ja, /1,234\.50/);
  for (const amt of ['864.15', '555.55', '444.44', '333.33', '222.22']) assert.ok(!ja.includes(amt), `rep A must not see ${amt}`);
  const owner = JSON.stringify(await t.read('job', `&job=${job.id}&tab=log`));
  for (const amt of ['1,234.50', '864.15', '555.55', '444.44']) assert.ok(owner.includes(amt), `the owner sees ${amt}`);
});

test('merge: commission lines travel with commission_id / subject_worker_id; redaction holds on the survivor', async () => {
  const t = await tenant();
  const a = await member(t, 'rep-a@example.com', SALES);
  const b = await member(t, 'rep-b@example.com', SALES);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const keep = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '12,345', status: 'Sold' });
  const dup = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '12,345', status: 'Sold' });
  const plan = await bc.createPlan(t.scope, { name: 'Ten', basis: 'revenue', rate_pct: '10' });
  const plan7 = await bc.createPlan(t.scope, { name: 'Seven', basis: 'revenue', rate_pct: '7' });
  const ca = await bc.computeForJob(t.scope, { job_id: dup.id, plan_id: plan.id, worker_id: wa.id });
  await bc.computeForJob(t.scope, { job_id: dup.id, plan_id: plan7.id, worker_id: wb.id });
  const before = await q("SELECT id, commission_id, subject_worker_id FROM field_log WHERE kind='commission' AND job_id=? ORDER BY id", [dup.id]);
  assert.equal(before.length, 2);
  const merged = await org.mergeJobs(t.scope, { job_id: keep.id, merge_job_id: dup.id });
  assert.equal(merged.job_id, keep.id);
  const afterRows = await q(`SELECT id, commission_id, subject_worker_id FROM field_log WHERE id IN (${before.map(() => '?').join(',')}) ORDER BY id`, before.map(r => r.id));
  assert.deepEqual(afterRows, before, 'same rows, same commission_id / subject_worker_id');
  assert.equal(Number((await one('SELECT job_id FROM field_log WHERE id=?', [before[0].id])).job_id), Number(keep.id));
  assert.equal(Number(before[0].commission_id), Number(ca.id));
  for (const tab of ['log', 'timeline']) {
    const jb = JSON.stringify(await b.read('job', `&job=${keep.id}&tab=${tab}`));
    assert.ok(!jb.includes('1,234.50'), `rep B ${tab} on the survivor`);
    assert.match(jb, /864\.15/);
    assert.match(JSON.stringify(await a.read('job', `&job=${keep.id}&tab=${tab}`)), /1,234\.50/);
  }
});
