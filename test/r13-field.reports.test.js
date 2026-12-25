// test/r13-field.reports.test.js — round 13 track 4: Team activity (JN #61, GHL #83) and Appointment report (GHL #82)
// on /field/activity. Counts per login; money (labor cost, commission) only with money.view; a commission only to the
// rep, owner/admin and money.edit (the log-privacy rule); an assigned-only crew counts only its jobs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-reports-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.FILE_DRIVE_PARENT_ID;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

async function calendar(t, ownerId, name) {
  const r = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, owner_user_id, booking_secret) VALUES (?,?,?,?, 'America/New_York', '{}', ?, ?)",
    [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), name, ownerId, crypto.randomBytes(32).toString('hex')]);
  return r.insertId;
}
async function appt(t, calId, contactId, status, ms, title = 'Estimate visit') {
  await q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, calId, contactId, title, ms, ms + 3600000, ms, ms + 3600000, status, crypto.randomUUID(), 'x'.repeat(64), 'y'.repeat(64)]);
}

test('team activity and appointment reports: counts, money gates, commission privacy, assigned-only', async () => {
  const t = await H.tenant();
  const rep = await H.withRole(t, 'rep@example.com', ['jobs.view', 'jobs.edit', 'money.view'], 'Ray Rep');
  const rep2 = await H.withRole(t, 'rep2@example.com', ['jobs.view', 'jobs.edit', 'money.view'], 'Rae Two');
  // The rep makes two jobs and a photo; the owner makes one job.
  const j1 = await rep.must('board', { action: 'create', customer_name: 'Ann Activity', address: '1 Fake St' });
  const j2 = await rep.must('board', { action: 'create', customer_name: 'Ben Activity', address: '2 Fake St' });
  const j3 = await t.must('board', { action: 'create', customer_name: 'Cal Owner', address: '3 Fake St' });
  const up = await rep.upload({ job_id: j1.id, stage: 'before' });
  assert.ok([200, 201].includes(up.statusCode), up.body);
  // Time: 90 min at $40/h on j1 for the rep's worker row; a commission of $250 for the rep, $100 for rep2.
  const w = await q('INSERT INTO field_workers (workspace_id, project_id, name, hourly_rate_cents, user_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Ray Rep', 4000, rep.userId]);
  const w2 = await q('INSERT INTO field_workers (workspace_id, project_id, name, hourly_rate_cents, user_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Rae Two', 4000, rep2.userId]);
  await q('INSERT INTO field_time_entries (workspace_id, project_id, job_id, worker_id, started_at, ended_at, minutes) VALUES (?,?,?,?,NOW() - INTERVAL 3 HOUR, NOW() - INTERVAL 90 MINUTE, 90)', [t.workspaceId, t.projectId, j1.id, w.insertId]);
  await q('INSERT INTO field_commission_plans (workspace_id, project_id, name, basis, rate_bp) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Std', 'price', 500]);
  const plan = await one('SELECT id FROM field_commission_plans WHERE workspace_id=?', [t.workspaceId]);
  await q('INSERT INTO field_commissions (workspace_id, project_id, job_id, worker_id, plan_id, basis_cents, computed_cents) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, j1.id, w.insertId, plan.id, 500000, 25000]);
  await q('INSERT INTO field_commissions (workspace_id, project_id, job_id, worker_id, plan_id, basis_cents, computed_cents) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, j3.id, w2.insertId, plan.id, 200000, 10000]);
  // A task assigned to the rep and done; a CRM note by the rep.
  const contact = Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [j1.id])).contact_id);
  await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, completed_at, assignee_id, job_id) VALUES (?,?,?,?,NOW(),?,?)', [t.workspaceId, t.projectId, contact, 'Call back', rep.userId, j1.id]);
  await q('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,?)', [t.workspaceId, contact, 'Left a message', rep.userId]);
  // Appointments on the rep's calendar: 2 held, 1 no-show, 1 booked; one title quotes a price.
  const cal = await calendar(t, rep.userId, 'Ray estimates');
  const now = Date.now();
  await appt(t, cal, contact, 'showed', now - 2 * 86400000); await appt(t, cal, contact, 'showed', now - 3 * 86400000, 'Quote $4,500 roof');
  await appt(t, cal, contact, 'noshow', now - 4 * 86400000); await appt(t, cal, contact, 'confirmed', now - 3600000);

  // Owner: everything.
  const o = await t.read('activity');
  const rr = o.extra.report.rows.find(r => r.user_id === rep.userId);
  assert.equal(rr.jobs_touched, 2); assert.equal(rr.jobs_created, 2); assert.equal(rr.photos, 1); assert.equal(rr.notes, 1); assert.equal(rr.tasks_done, 1);
  assert.equal(rr.minutes, 90); assert.equal(rr.hours, 1.5); assert.equal(rr.labor_cost_cents, 6000);
  assert.equal(rr.appointments_held, 2); assert.equal(rr.no_shows, 1);
  assert.equal(rr.commission_cents, 25000, 'the owner sees every commission');
  assert.equal(o.extra.report.rows.find(r => r.user_id === rep2.userId).commission_cents, 10000);
  assert.ok(o.tables[0].columns.some(c => c.key === 'commission') && o.tables[0].columns.some(c => c.key === 'labor_cost'));
  const csv = await t.b.get(`/field/activity?project=${t.projectId}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Ray Rep,2,2,1,1,1,1\.5,\$60\.00,2,1,\$250\.00/);

  // rep2 (money.view, no money.edit): own commission yes, Ray's hidden.
  const r2 = await rep2.read('activity');
  assert.equal(r2.extra.report.rows.find(r => r.user_id === rep2.userId).commission_cents, 10000);
  const rayFor2 = r2.extra.report.rows.find(r => r.user_id === rep.userId);
  assert.equal(rayFor2.commission_cents, null);
  assert.equal(rayFor2.commission, 'hidden');
  assert.doesNotMatch(JSON.stringify(rayFor2), /25000|250\.00/);

  // A login without money.view: no labor cost, no commission, no money columns, no cents in the JSON.
  const viewer = await H.withRole(t, 'viewer@example.com', ['jobs.view'], 'Vi Viewer');
  const v = await viewer.read('activity');
  const rv = v.extra.report.rows.find(r => r.user_id === rep.userId);
  assert.equal(rv.labor_cost_cents, null); assert.equal(rv.commission_cents, null); assert.equal(rv.labor_cost, ''); assert.equal(rv.commission, '');
  assert.ok(!v.tables[0].columns.some(c => ['labor_cost', 'commission'].includes(c.key)));
  assert.doesNotMatch(JSON.stringify(v.extra.report), /6000|25000|10000/);

  // Assigned-only crew: counts only its assigned job (j1), so Ray's j2 drops out of "jobs touched".
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const crew = await H.login(t, 'crew@example.com', 'Cy Crew');
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: crewRole.id });
  await team.assign(t.scope, { job_id: j1.id, user_id: crew.userId });
  const c = await crew.read('activity');
  assert.equal(c.extra.report.rows.find(r => r.user_id === rep.userId).jobs_touched, 1);

  // Appointment report.
  const a = await t.read('activity', '&tab=appointments');
  const row = a.extra.report.summary.find(s => s.owner_user_id === rep.userId);
  assert.deepEqual([row.total, row.held, row.no_show, row.booked, row.cancelled, row.show_rate], [4, 2, 1, 1, 0, '67%']);
  assert.equal(a.extra.report.totals.show_rate, '67%');
  assert.equal(a.tables.length, 2);
  assert.ok(a.extra.report.list.some(x => x.title === 'Quote $4,500 roof'));
  const va = await viewer.read('activity', '&tab=appointments');
  assert.doesNotMatch(JSON.stringify(va.extra.report.list), /4,500/, 'amounts masked without money.view');
  const html = await t.html(`/field/activity?project=${t.projectId}&tab=appointments`);
  assert.match(html, /<div class="table-wrap"><table class="data">/);
  assert.match(html, /By calendar owner/);
  // jobs.view is required.
  const none = await H.withRole(t, 'none@example.com', []);
  assert.equal((await none.get('activity')).statusCode, 403);
});
