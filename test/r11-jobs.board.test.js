// test/r11-jobs.board.test.js — r11 track A (jobs), P1 follow-up: the Job Board's summary maps (assignees,
// checklist progress, time chips, labels, card values, next dates, other-status ids, column totals) carry only the
// jobs an assigned-only (Crew) login can see. Fixture names and addresses are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const org = await import('../src/field/jobs-org.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, read, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS board' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'board.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function login(t, email, name) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  return { userId: r.insertId, ...client(r.insertId, t.workspaceId, t.projectId) };
}

// Every object key in the tree that looks like a job id.
function numericKeys(node, out = new Set()) {
  if (Array.isArray(node)) node.forEach(n => numericKeys(n, out));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) { if (/^\d+$/.test(k)) out.add(Number(k)); numericKeys(v, out); }
  return out;
}

test('P1 follow-up: a Crew board carries no unassigned job id in jobs, assignees, totals or any summary map', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const crew = await login(t, 'crew@example.com', 'Casey Crew');
  const other = await login(t, 'other@example.com', 'Olive Other');
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: crewRole.id });
  const a = await t.must('board', { action: 'create', customer_name: 'Zinnia Zelda', address: '1 Fake St, Testville, KY', price: '1000' });
  const b = await t.must('board', { action: 'create', customer_name: 'Yarrow Yates', address: '2 Fake St, Testville, KY', price: '2500' });
  await q('UPDATE field_jobs SET date_build_start=DATE_ADD(CURDATE(), INTERVAL 3 DAY) WHERE id IN (?,?)', [a.id, b.id]);
  await t.must('job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });
  await t.must('job', { action: 'assign', job_id: b.id, user_id: other.userId, role_label: 'crew' });
  // Fill every board map for job B: checklist, time, label, card value, A/R.
  for (const j of [a, b]) {
    await t.must('job', { action: 'add-checklist', job_id: j.id, name: 'Steps', items: 'One\nTwo' });
    await t.must('job', { action: 'add-ar', job_id: j.id, description: 'Deposit', amount: '400', paid: '100' });
  }
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Wade Worker', rate: '20' });
  await t.must('job', { action: 'add-time', job_id: b.id, worker_id: w.id, date: '2026-10-01', start: '08:00', end: '10:00' });
  await t.must('job', { action: 'add-time', job_id: a.id, worker_id: w.id, date: '2026-10-01', start: '10:00', end: '11:00' });
  const label = await org.createLabel(t.scope, { name: 'Hot', color: '#cc3333' });
  await org.setJobLabels(t.scope, { job_id: b.id, label_ids: String(label.id) });
  await org.setJobLabels(t.scope, { job_id: a.id, label_ids: String(label.id) });
  const f = await org.createCustomField(t.scope, { name: 'Gate code', kind: 'text', show_on_card: '1' });
  await org.setCustomValues(t.scope, { job_id: b.id, [`cf_${f.id}`]: '4321' });
  // Owner sees B in the maps (the fixture really fills them).
  const own = (await t.read('board')).extra;
  assert.ok(own.assignees[b.id] && own.checklist_progress[b.id] && own.time_by_job[b.id] && own.labels_by_job[b.id], 'owner board maps hold job B');

  const body = await crew.read('board');
  const x = body.extra;
  assert.deepEqual(x.jobs.map(j => Number(j.id)), [a.id]);
  const keys = numericKeys(x);
  assert.ok(!keys.has(b.id), `no map is keyed by the unassigned job id (keys: ${[...keys].join(',')})`);
  for (const k of ['assignees', 'checklist_progress', 'time_by_job', 'labels_by_job', 'card_values', 'next_dates']) {
    for (const id of Object.keys(x[k] || {})) assert.equal(Number(id), a.id, `${k} holds only job A`);
  }
  assert.ok(!(x.other_status_jobs || []).map(Number).includes(b.id));
  const text = JSON.stringify(body);
  assert.ok(!text.includes(b.job_code), 'job B\'s Job ID is nowhere in the reply');
  assert.ok(!text.includes('Yarrow'), 'job B\'s customer is nowhere in the reply');
  // Column counts match the visible cards.
  const counted = x.columns.reduce((n, c) => n + Number(c.count || 0), 0);
  assert.equal(counted, x.jobs.length, 'column counts add up to the visible cards');
  assert.equal(body.kpis.find(k => k.label === 'Open jobs').value, 1);
  // The billing preset too.
  const bill = (await crew.read('board', '&preset=billing')).extra;
  assert.ok(!numericKeys(bill).has(b.id));
  assert.equal(bill.columns.reduce((n, c) => n + Number(c.count || 0), 0), bill.jobs.length);
});
