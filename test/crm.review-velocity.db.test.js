// G-07 Review velocity engine (db): the automated half of Reputation. With CRM_REVIEW_VELOCITY on, a daily
// pass (1) plans job-personalized review asks for contacts whose field job is Completed or Paid — through
// the existing planRequests path, so every ask is only ever PLANNED and later DRAFTED by the existing
// worker, never sent by this engine — and (2) records a threshold alert when the project's average rating
// drops under 4.5 stars (the workspace threshold) with enough reviews to mean it. Flag off: the pass is a
// no-op and nothing is planned or alerted. Fixtures are example.com only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const crm = await import('../src/crm/store.js');
const rep = await import('../src/crm/reputation.js');
const vel = await import('../src/crm/review-velocity.js');

before(() => { assert.ok(ok, 'test database must be available'); });
beforeEach(async () => { config.crm.reviewVelocity = false; await resetTables(); });
after(async () => { config.crm.reviewVelocity = false; await closePool(); });

async function setup(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await rep.settings(s); // creates the settings row
  await q("UPDATE crm_review_settings SET review_url='https://example.com/review' WHERE project_id=? AND workspace_id=?", [projectId, workspaceId]);
  return s;
}
const job = (s, contactId, { status = 'Paid', description = 'roof leak repair', completed = '2026-12-20', code = '26-01-Vel' } = {}) =>
  q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, description, date_completed) VALUES (?,?,?,?,?,?,?)',
    [s.workspaceId, s.projectId, code, contactId, status, description, completed]);
const review = (s, contactId, rating, i) =>
  q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, contact_id) VALUES (?,?,?, ?, ?, ?, ?, ?, ?)',
    [s.workspaceId, s.projectId, 'manual', `vel-${i}-${Math.random().toString(36).slice(2)}`, 'Pat Example', rating, 'Fixture review text.', '2026-12-15', contactId]);

test('flag off: the pass plans nothing and alerts nothing', async () => {
  const s = await setup('vel-off@example.com');
  const c = await crm.createContactTx(s, { name: 'Dana Off', email: 'dana@example.com', phone: '8595550200' });
  await job(s, c.id);
  for (let i = 0; i < 6; i++) await review(s, null, 3, i);
  const out = await vel.runVelocityPass(s);
  assert.equal(out.skipped, 'flag-off');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=?', [s.workspaceId])).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_review_velocity_alerts WHERE workspace_id=?', [s.workspaceId])).n), 0);
});

test('flag on: a Completed/Paid job gets ONE planned ask, tagged to the job, and a second pass adds none', async () => {
  config.crm.reviewVelocity = true;
  const s = await setup('vel-auto@example.com');
  const c = await crm.createContactTx(s, { name: 'Dana Auto', email: 'dana2@example.com', phone: '8595550201' });
  const j = await job(s, c.id);
  const first = await vel.runVelocityPass(s);
  assert.equal(first.autoAsk.planned, 1);
  const rows = await q('SELECT * FROM crm_review_requests WHERE workspace_id=? AND project_id=?', [s.workspaceId, s.projectId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'planned', 'planned only — the engine never sends');
  assert.equal(rows[0].source, 'velocity-auto');
  assert.equal(Number(rows[0].field_job_id), Number(j.insertId));
  const second = await vel.runVelocityPass(s);
  assert.equal(second.autoAsk.planned, 0, 'the same job is never asked twice');
});

test('the auto ask drafts through the existing worker and the draft names the job done', async () => {
  config.crm.reviewVelocity = true;
  const s = await setup('vel-draft@example.com');
  const c = await crm.createContactTx(s, { name: 'Dana Draft', email: 'dana3@example.com', phone: '8595550202' });
  await job(s, c.id, { description: 'gutter and fascia repair' });
  await vel.runVelocityPass(s);
  const req = await one('SELECT * FROM crm_review_requests WHERE workspace_id=?', [s.workspaceId]);
  await q('UPDATE crm_review_requests SET due_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [req.id]);
  await rep.draftDue(Number(req.id));
  const after1 = await one('SELECT * FROM crm_review_requests WHERE id=?', [req.id]);
  assert.equal(after1.status, 'drafted');
  const msg = await one('SELECT body, status FROM crm_messages WHERE id=?', [after1.last_message_id]);
  assert.match(msg.body, /gutter and fascia repair/, 'the draft is personalized to the job');
  assert.match(msg.body, /a repair at your place/);
  assert.notEqual(msg.status, 'sent', 'drafted, never sent by the engine');
});

test('jobs that are not finished, have no customer, or whose customer already reviewed are skipped', async () => {
  config.crm.reviewVelocity = true;
  const s = await setup('vel-skip@example.com');
  const open = await crm.createContactTx(s, { name: 'Ollie Open', email: 'ollie@example.com', phone: '8595550203' });
  await job(s, open.id, { status: 'In Progress', code: '26-02-Vel' });
  await job(s, null, { code: '26-03-Vel' });
  const done = await crm.createContactTx(s, { name: 'Rae Reviewed', email: 'rae@example.com', phone: '8595550204' });
  await job(s, done.id, { code: '26-04-Vel' });
  await review(s, done.id, 5, 1);
  const out = await vel.runVelocityPass(s);
  assert.equal(out.autoAsk.planned, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_review_requests WHERE workspace_id=?', [s.workspaceId])).n), 0);
});

test('average under 4.5 with enough reviews opens ONE alert per month; recovery resolves it', async () => {
  config.crm.reviewVelocity = true;
  const s = await setup('vel-alert@example.com');
  for (let i = 0; i < 6; i++) await review(s, null, 3, i); // average 3.0 over 6 reviews
  const a1 = await vel.evaluateAlerts(s);
  assert.equal(a1.created, 1);
  assert.equal(a1.alert.average, 3);
  const a2 = await vel.evaluateAlerts(s);
  assert.equal(a2.created, 0, 'deduped inside the month');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_review_velocity_alerts WHERE workspace_id=? AND status='open'", [s.workspaceId])).n), 1);
  for (let i = 0; i < 20; i++) await review(s, null, 5, 100 + i); // average climbs to 4.54
  const a3 = await vel.evaluateAlerts(s);
  assert.equal(a3.resolved, 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_review_velocity_alerts WHERE workspace_id=? AND status='open'", [s.workspaceId])).n), 0);
});

test('velocityReport carries the numbers the Overview panel shows', async () => {
  config.crm.reviewVelocity = true;
  const s = await setup('vel-report@example.com');
  const c = await crm.createContactTx(s, { name: 'Vic Report', email: 'vic@example.com', phone: '8595550205' });
  await job(s, c.id);
  await vel.runVelocityPass(s);
  await review(s, c.id, 5, 7);
  const r = await vel.velocityReport(s);
  assert.equal(r.enabled, true);
  assert.equal(r.total, 1);
  assert.equal(r.average, 5);
  assert.equal(r.alertActive, false);
  assert.equal(r.autoAsk, true);
  assert.equal(r.threshold, 4.5);
  assert.ok(r.openAlerts.length === 0);
});
