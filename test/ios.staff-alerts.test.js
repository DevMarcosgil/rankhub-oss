// test/ios.staff-alerts.test.js — the spec's push events become notifications (so the bell, email prefs and both push
// channels apply): new inbound lead -> owners/admins; job assigned -> that person or the group's members, not the
// assigner; deal won -> owners/admins once; photo recap emailed -> owners/admins. All five kinds start OFF (notifications
// are off by Marcos's decision): nothing is written until a person ticks the kind. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const notes = await import('../src/crm/notifications.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const team = await import('../src/field/team.js');
const recap = await import('../src/field/photo-recap-email.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { notes.setNotificationMailer(null); await closePool(); });
beforeEach(async () => { await resetTables(); notes.setNotificationMailer(async () => ({ sent: true }), { configured: false }); });

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS alerts' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'alerts.example'])).insertId;
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member'])).insertId;
  return { workspaceId, userId, projectId, crewId, scope: { workspaceId, projectId, userId } };
}
// A person ticks the four event kinds on /crm/notifications#prefs.
const optIn = (t, userId, kinds = ['lead_new', 'job_assigned', 'bid_won', 'photo_recap']) =>
  notes.savePrefs({ workspaceId: t.workspaceId, userId }, Object.fromEntries([['prefs_push', '1'], ...kinds.flatMap((k) => [[`in_app_${k}`, '1']])]));
const rows = (kind) => q('SELECT user_id, title, url FROM crm_notifications WHERE kind = ? ORDER BY id', [kind]);

test('kinds and labels exist and fit crm_notifications.kind', async () => {
  for (const k of ['lead_new', 'job_assigned', 'bid_won', 'photo_recap', 'rank_score']) assert.ok(notes.NOTIFICATION_KINDS.includes(k), k);
  assert.ok(notes.NOTIFICATION_KINDS.every((k) => k.length <= 24), 'crm_notifications.kind is VARCHAR(24)');
  assert.ok(notes.NOTIFICATION_KINDS.every((k) => notes.KIND_LABELS[k]));
});

test('off by default: with nobody opted in, no event writes a notification', async () => {
  const t = await tenant();
  await crm.createContactTx(t.scope, { name: 'Pat Example', phone: '555-0101', source: 'form' });
  const jobId = (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Sold')", [t.workspaceId, t.projectId, '26-90-A', '90 Fake St'])).insertId;
  await team.assign(t.scope, { job_id: jobId, user_id: t.crewId, role_label: 'crew' });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_notifications WHERE kind IN ('lead_new','job_assigned','bid_won','photo_recap','rank_score')"))[0].n), 0);
});

test('new lead: an inbound source notifies owners/admins; manual and import do not', async () => {
  const t = await tenant();
  await optIn(t, t.userId);
  await crm.createContactTx(t.scope, { name: 'Pat Example', phone: '555-0101', source: 'form' });
  await crm.createContactTx(t.scope, { name: 'Manual Entry', source: 'manual' });
  await crm.createContactTx(t.scope, { name: 'Imported', source: 'import' });
  const r = await rows('lead_new');
  assert.equal(r.length, 1);
  assert.equal(Number(r[0].user_id), t.userId);
  assert.equal(r[0].title, 'New lead: Pat Example');
  assert.match(r[0].url, new RegExp(`^/crm/contacts\\?project=${t.projectId}&contact=\\d+$`));
});

test('job assigned: the person (not the assigner) or every member of the group', async () => {
  const t = await tenant();
  await optIn(t, t.crewId);
  await optIn(t, t.userId);
  const jobId = (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Sold')", [t.workspaceId, t.projectId, '26-90-A', '90 Fake St'])).insertId;
  await team.assign(t.scope, { job_id: jobId, user_id: t.crewId, role_label: 'crew' });
  await team.assign(t.scope, { job_id: jobId, user_id: t.userId, role_label: 'lead' });
  let r = await rows('job_assigned');
  assert.equal(r.length, 1);
  assert.equal(Number(r[0].user_id), t.crewId);
  assert.equal(r[0].title, 'Assigned: 26-90-A');
  assert.equal(r[0].url, `/field/job?project=${t.projectId}&job=${jobId}`);
  const g = await team.createGroup(t.scope, { name: 'Roof crew' });
  await team.addGroupMember(t.scope, { group_id: g.id, user_id: t.crewId });
  await team.assign(t.scope, { job_id: jobId, group_id: g.id, role_label: 'crew' });
  r = await rows('job_assigned');
  assert.equal(r.length, 2);
});

test('deal won: owners/admins once, even when status and stage both say won', async () => {
  const t = await tenant();
  await optIn(t, t.userId);
  const pipelineId = await crm.ensurePipeline(t.scope);
  const stage = (await q('SELECT id FROM crm_stages WHERE pipeline_id = ? ORDER BY position, id LIMIT 1', [pipelineId]))[0];
  const c = await crm.createContactTx(t.scope, { name: 'Won Customer', source: 'manual' });
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stage.id, title: 'Roof replacement' });
  await depth.setDealStatus(t.scope, { opportunity_id: deal.id, status: 'won' });
  await depth.setDealStatus(t.scope, { opportunity_id: deal.id, status: 'open' });
  await depth.setDealStatus(t.scope, { opportunity_id: deal.id, status: 'won' });
  const r = await rows('bid_won');
  assert.equal(r.length, 1);
  assert.equal(r[0].title, 'Won: Roof replacement');
});

test('photo recap: emailed recap notifies owners/admins; nothing to report notifies nobody', async () => {
  const t = await tenant();
  await optIn(t, t.userId);
  const store = { photoCounts: async () => [{ photos: 3, videos: 0, comments: 0, user: 'Casey Crew' }], jobsWithoutRecentPhotos: async () => [], listPhotos: async () => ({ items: [] }) };
  const mailer = { isConfigured: () => true, sendMail: async () => ({ sent: true }) };
  await recap.sendRecap(t.scope, { date: '2026-10-06', to: 'boss@example.com', deps: { store, mailer, baseUrl: '' } });
  const r = await rows('photo_recap');
  assert.equal(r.length, 1);
  assert.match(r[0].url, new RegExp(`^/field/feed\\?project=${t.projectId}&date=2026-10-0[56]$`));
  await recap.sendRecap(t.scope, { date: '2026-10-07', to: 'boss@example.com', deps: { store: { ...store, photoCounts: async () => [] }, mailer, baseUrl: '' } });
  assert.equal((await rows('photo_recap')).length, 1);
});
