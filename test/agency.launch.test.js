import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { clearBrandCache } = await import('../src/agency/core.js');
const { buildTrustPackage } = await import('../src/launch/phase3-scale-trust.js');
let app;
before(async () => { assert.ok(ok); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); clearBrandCache(); });

const agency = (name = 'owner') => tenant(app, name + '@example.com', { agencyOn: true });
const host = 'studio.example.com';
const visit = (url, domain = host) => app.inject({ url, headers: { host: domain } });
const action = (who, kind, command, fields = {}) => who.post('/agency/trust/' + kind + '/' + command, fields);
const ready = async a => {
  await a.post('/agency/brand', { brand_name: 'Birch Studio', primary_color: '#912389', support_email: 'help@birch.example' });
  const result = await q("INSERT INTO workspace_domains (workspace_id,domain,purpose,verify_token,verified_at) VALUES (?,?,'app',?,NOW())", [a.workspaceId, host, 'x'.repeat(32)]);
  return Number(result.insertId);
};
const draft = async (who, kind, body, previous = 0) => {
  const r = await action(who, kind, 'draft', { body, previous });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().revision;
};
const approve = (who, kind, revision) => action(who, kind, 'approve', { revision, confirm: '1' });
const publish = (who, kind, revision, domain_id) => action(who, kind, 'publish', { revision, domain_id, confirm: '1' });

test('launch view is scoped, works without global feature switches, and renders actionable setup and per-client status', async () => {
  const a = await agency();
  const other = await agency('other');
  await newSub(other, 'Foreign customer');
  await newSub(a, 'Local customer');
  const view = await a.b.get('/agency/launch');
  assert.equal(view.statusCode, 200, view.body.slice(0, 120));
  assert.match(view.body, /Local customer/);
  assert.doesNotMatch(view.body, /Foreign customer/);
  assert.match(view.body, /No client owner/);
  assert.match(view.body, /Data processing agreement/);
  assert.match(view.body, /name="_csrf"/);
  assert.match((await a.b.get('/agency')).body, /href="\/agency\/launch"/);
  const member = await addUser(app, a.workspaceId, 'member@example.com', 'member');
  assert.equal((await member.get('/agency/launch')).statusCode, 403);
  assert.equal((await member.get('/agency/audit.csv')).statusCode, 403);
});

test('the launch API creates a real client with an active agency plan and replays safely, without outbound side effects', async () => {
  const a = await agency();
  const other = await agency('other');
  await ready(a);
  await a.post('/agency/plans', { name: 'Starter', price: '89.10', apps: ['seo','crm'] });
  const { id } = await one('SELECT id FROM saas_plans WHERE workspace_id=?', [a.workspaceId]);
  const url = '/api/launch/agency/child-workspaces';
  const fields = { childBrandName: 'Pilot', domain: 'pilot.example', plan_id: id, request_id: 'client-request-abcd', confirm: '1' };
  assert.equal((await other.post(url, fields)).statusCode, 404);
  const r = await a.post(url, { ...fields, parentWorkspaceId: other.workspaceId, childPlanCode: 'internal' });
  assert.equal(r.statusCode, 201, r.body);
  const created = r.json().child;
  assert.ok(created.id);
  assert.equal(created.parent_workspace_id, a.workspaceId);
  const repeat = await a.post(url, fields);
  assert.equal(repeat.statusCode, 200, repeat.body);
  assert.equal(repeat.json().child.id, created.id);
  assert.equal((await a.post(url, { ...fields, domain: 'another.example' })).statusCode, 409);
  const row = await one('SELECT w.plan, w.parent_workspace_id, p.domain, s.monthly_cents FROM workspaces w JOIN projects p ON p.workspace_id=w.id JOIN saas_events s ON s.sub_workspace_id=w.id AND s.workspace_id=w.parent_workspace_id WHERE w.id=?', [created.id]);
  assert.equal(row.plan, 'pro');
  assert.equal(row.parent_workspace_id, a.workspaceId);
  assert.equal(Number(row.monthly_cents), 8910);
  assert.deepEqual((await q("SELECT app FROM workspace_apps WHERE workspace_id=? AND status='active' ORDER BY app", [created.id])).map(r => r.app), ['crm','seo']);
  assert.equal((await one('SELECT COUNT(*) n FROM workspace_invitations WHERE workspace_id=?', [created.id])).n, 0);
  assert.equal((await one('SELECT COUNT(*) n FROM workspaces WHERE parent_workspace_id=?', [a.workspaceId])).n, 1);
});

test('only direct owners can pause intake and the real plan and parent override request fields', async () => {
  const a = await agency();
  const admin = await addUser(app, a.workspaceId, 'admin@example.com');
  const other = await agency('other');
  const url = '/agency/launch/intake';
  const pause = { paused: '1', confirm: '1' };
  assert.equal((await admin.post(url, pause)).statusCode, 403);
  assert.equal((await a.post(url, pause)).statusCode, 200);
  assert.equal((await a.post('/agency/sub-accounts', { name: 'Paused', domain: 'paused.example' })).statusCode, 409);
  await newSub(other, 'Unpaused');
  assert.equal((await a.post(url, { ...pause, paused: '0' })).statusCode, 200);
  await newSub(a, 'Resumed');
  const free = await tenant(app, 'free@example.com', { plan: 'free' });
  const fake = await free.post('/api/launch/agency/child-workspaces', { parentPlanCode: 'agency', parentWorkspaceId: a.workspaceId, childBrandName: 'Fake', confirm: '1' });
  assert.equal(fake.statusCode, 403, fake.body);
  await q("UPDATE workspaces SET plan='free' WHERE id=?", [a.workspaceId]);
  assert.equal((await a.post('/agency/sub-accounts', { name: 'Downgraded', domain: 'downgraded.example' })).statusCode, 402);
});

test('public legal pages stay empty by default. Draft, approval and publication are separate and bound to a verified app host', async () => {
  const a = await agency();
  const admin = await addUser(app, a.workspaceId, 'admin@example.com');
  const id = await ready(a);
  const other = await agency('other');
  const kind = 'dpa';
  const copy = 'Reviewed sample for test client <script>alert(1)</script>';
  const revision = await draft(admin, kind, copy);
  const initial = await visit('/dpa');
  assert.equal(initial.statusCode, 200);
  assert.match(initial.body, /No approved/);
  assert.doesNotMatch(initial.body, /Reviewed sample/);
  assert.equal((await approve(admin, kind, revision)).statusCode, 403);
  assert.equal((await approve(other, kind, revision)).statusCode, 404);
  assert.equal((await publish(a, kind, revision, id)).statusCode, 409);
  assert.equal((await approve(a, kind, revision)).statusCode, 200);
  assert.doesNotMatch((await visit('/dpa')).body, /Reviewed sample/);
  assert.equal((await publish(a, kind, revision, id + 500)).statusCode, 404);
  assert.equal((await publish(a, kind, revision, id)).statusCode, 200);
  const live = await visit('/dpa');
  assert.match(live.body, /Birch Studio/);
  assert.match(live.body, /Reviewed sample/);
  assert.doesNotMatch(live.body, /<script>alert/);
  assert.doesNotMatch((await visit('/dpa?workspace_id=' + a.workspaceId, 'unknown.example')).body, /Reviewed sample/);
  assert.doesNotMatch((await visit('/terms')).body, /Reviewed sample/);
  await draft(admin, kind, 'Unreleased version remains private', revision);
  assert.match((await visit('/dpa')).body, /Reviewed sample/);
  assert.equal((await action(a, kind, 'withdraw', { revision, confirm: '1' })).statusCode, 200);
  assert.doesNotMatch((await visit('/dpa')).body, /Reviewed sample|Unreleased/);
});

test('conflicting edits and unfilled templates cannot be approved. Audit export never copies private wording or cross-tenant events', async () => {
  const a = await agency();
  const b = await agency('other');
  const first = await draft(a, 'terms', 'Confidential draft [replace with the approved plan]');
  assert.equal((await approve(a, 'terms', first)).statusCode, 400);
  const second = await draft(a, 'terms', 'Sample test of a complete policy for the current project.', first);
  assert.equal((await approve(a, 'terms', first)).statusCode, 409);
  assert.equal((await action(a, 'terms', 'draft', { body: 'Outdated editor', previous: first })).statusCode, 409);
  assert.equal((await action(a, 'terms', 'approve', { revision: second })).statusCode, 400);
  await draft(b, 'dpa', 'Other workspace document.');
  const csv = await a.get('/agency/audit.csv');
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /agency.trust.draft/);
  assert.doesNotMatch(csv.body, /Confidential draft|Other workspace document|dpa/);
  assert.equal((await action(a, 'unknown', 'draft', { body: 'Unknown document', previous: 0 })).statusCode, 400);
});

test('trust gives a limited signal, clear links, and no invented health or migration defaults', async () => {
  const model = buildTrustPackage();
  assert.equal(model.status_page.healthy, null);
  assert.equal(model.status_page.latest_migration, null);
  const view = await visit('/trust', new URL(config.appUrl).hostname);
  assert.equal(view.statusCode, 200, view.body);
  assert.match(view.body, /href="\/terms"/);
  assert.match(view.body, /href="\/status"/);
  assert.doesNotMatch(view.body, /NEEDS YOUR WORDING|System Status:|All systems normal/);
});

test('owner setup can recover a missing owner invitation, never duplicate it, leak its token or keep it after transfer', async (t) => {
  const a = await agency();
  const b = await agency('other');
  const client = await newSub(a, 'Recovery');
  const { deps } = await import('../src/agency/core.js');
  const original = deps.createInvitation;
  let deliveries = 0;
  deps.createInvitation = (args, opts) => original(args, { ...opts, mailer: async () => ({ sent: ++deliveries > 1 }) });
  t.after(() => { deps.createInvitation = original; });
  const path = '/agency/launch/clients/' + client.id + '/invite';
  const fields = { owner_email: 'client@example.com', confirm: '1' };
  assert.equal((await b.post(path, fields)).statusCode, 404);
  assert.equal((await a.post(path, { owner_email: fields.owner_email })).statusCode, 400);
  assert.equal((await a.post(path, fields)).statusCode, 409);
  const sent = await a.post(path, fields);
  assert.equal(sent.statusCode, 200, sent.body);
  assert.doesNotMatch(sent.body, /token|@example/);
  assert.equal((await a.post(path, fields)).statusCode, 409);
  assert.equal(deliveries, 2);
  assert.match((await a.b.get('/agency/launch')).body, /Invitation pending/);
  const offer = await a.post('/agency/sub-accounts/' + client.id + '/transfer', { to_agency_id: b.workspaceId });
  assert.equal((await b.post('/agency/transfers/accept', { token: offer.json().token, confirm: '1' })).statusCode, 200);
  const active = await one("SELECT COUNT(*) n FROM workspace_invitations WHERE workspace_id=? AND role='owner' AND revoked_at IS NULL", [client.id]);
  assert.equal(Number(active.n), 0);
});

test('public trust notices expire and disappear immediately if DNS verification is removed', async () => {
  const a = await agency();
  const id = await ready(a);
  const revision = await draft(a, 'notice', 'Service notice fixture.');
  await approve(a, 'notice', revision);
  assert.equal((await publish(a, 'notice', revision, 0)).statusCode, 403);
  assert.equal((await publish(a, 'notice', revision, id)).statusCode, 200);
  assert.match((await visit('/trust')).body, /Service notice fixture/);
  await q('UPDATE workspace_domains SET verified_at=NULL WHERE workspace_id=?', [a.workspaceId]);
  assert.doesNotMatch((await visit('/trust')).body, /Service notice fixture/);
  await q('UPDATE workspace_domains SET verified_at=NOW() WHERE workspace_id=?', [a.workspaceId]);
  await q('UPDATE agency_trust_revisions SET published_at=DATE_SUB(NOW(),INTERVAL 25 HOUR) WHERE workspace_id=?', [a.workspaceId]);
  assert.doesNotMatch((await visit('/trust')).body, /Service notice fixture/);
});

test('non-agency customers can audit their own workspace access without ticket notes or platform actor identifiers', async () => {
  const a = await tenant(app, 'audit@example.com', { plan: 'free' });
  const b = await agency();
  await q("INSERT INTO crm_activity (workspace_id,project_id,actor_id,action,detail) VALUES (?,0,981,'security.platform.access','internal case note'), (?,0,982,'agency.trust.publish','other')", [a.workspaceId,b.workspaceId]);
  const result = await a.b.get('/account/trust-audit');
  assert.equal(result.statusCode, 200);
  assert.match(result.body, /security.platform.access/);
  assert.doesNotMatch(result.body, /internal case note|User 981|agency.trust.publish/);
});

test('the receiving agency can start a new subscription after transfer while the old plan history stays private', async () => {
  const a = await agency();
  const b = await agency('other');
  const oldPlan = (await a.post('/agency/plans', { name: 'Old', price: '90' })).json();
  const newPlan = (await b.post('/agency/plans', { name: 'New', price: '54' })).json();
  const sub = await newSub(a, 'Transferred', { plan_id: oldPlan.id });
  const offer = await a.post('/agency/sub-accounts/' + sub.id + '/transfer', { to_agency_id: b.workspaceId });
  assert.equal((await b.post('/agency/transfers/accept', { token: offer.json().token, confirm: '1' })).statusCode, 200);
  await q("UPDATE workspaces SET name='Private after transfer' WHERE id=? AND parent_workspace_id=?", [sub.id,b.workspaceId]);
  const { agencyAuditLog } = await import('../src/agency/ops.js');
  assert.doesNotMatch(JSON.stringify(await agencyAuditLog(a.workspaceId)), /Private after transfer/);
  const changed = await b.post('/agency/sub-accounts/' + sub.id + '/plan', { plan_id: newPlan.id });
  assert.equal(changed.statusCode, 200, changed.body);
  const subscription = await one('SELECT * FROM saas_subscriptions WHERE sub_workspace_id=?', [sub.id]);
  assert.equal(subscription.workspace_id, b.workspaceId);
  assert.equal(subscription.plan_id, newPlan.id);
  assert.equal((await one('SELECT plan_id FROM saas_events WHERE sub_workspace_id=? AND workspace_id=? AND kind=?', [sub.id, a.workspaceId, 'start'])).plan_id, oldPlan.id);
  assert.equal((await a.post('/agency/sub-accounts/' + sub.id + '/plan/cancel')).statusCode, 404);
});

test('public trust and agency provisioning do not need a selected project, but the rest of Pack D still does', async () => {
  const a = await agency();
  const admin = await addUser(app, a.workspaceId, 'admin@example.com');
  const plan = (await a.post('/agency/plans', { name: 'New client', price: '45' })).json();
  await ready(a);
  await q('DELETE FROM projects WHERE workspace_id=?', [a.workspaceId]);
  const path = '/api/launch/agency/child-workspaces';
  const fields = { childBrandName: 'Start', domain: 'start.example', confirm: '1', plan_id: plan.id, request_id: 'request-from-new-agency' };
  assert.equal((await a.get('/trust')).statusCode, 200);
  assert.equal((await a.get('/api/launch/plans')).statusCode, 404);
  assert.equal((await admin.post(path, fields)).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: path, payload: fields })).statusCode, 401);
  assert.equal((await a.post(path, fields)).statusCode, 201);
});

test('two simultaneous client requests produce one child and one recurring event', async () => {
  const a = await agency();
  await ready(a);
  const plan = (await a.post('/agency/plans', { name: 'A', price: '99' })).json();
  const { provisionClient } = await import('../src/agency/launch.js');
  const auth = { kind: 'session', user: a.user, workspace: { id: a.workspaceId } };
  const input = { childBrandName: 'Rapid', domain: 'rapid.example', request_id: 'agency-client-retry', plan_id: plan.id, confirm: true };
  const results = await Promise.all([provisionClient(auth, input), provisionClient(auth, input)]);
  assert.equal(results[0].child.id, results[1].child.id);
  assert.equal(results.filter(r => r.replayed).length, 1);
  assert.equal((await one('SELECT COUNT(*) n FROM saas_events WHERE workspace_id=?', [a.workspaceId])).n, 1);
});

test('only the configured internal owner with an MFA platform session can release on the app hostname', async t => {
  const previous = [config.trustPlatformWorkspaceId, config.platformAdminUserIds];
  t.after(() => { [config.trustPlatformWorkspaceId, config.platformAdminUserIds] = previous; });
  const a = await tenant(app, 'platform@example.com', { plan: 'internal', agencyOn: true });
  const { changeDocument } = await import('../src/agency/trust.js');
  const id = await draft(a, 'terms', 'Confirmed platform terms for this test.');
  await approve(a, 'terms', id);
  config.trustPlatformWorkspaceId = a.workspaceId;
  config.platformAdminUserIds = [a.userId];
  const auth = { kind: 'session', workspace: { id: a.workspaceId, plan: 'internal' }, user: { ...a.user, email_verified_at: new Date() } };
  const release = () => changeDocument(auth, 'terms', 'publish', { revision: id, confirm: true, domain_id: 0 });
  await assert.rejects(release, { status: 403 });
  auth.mfa = true;
  await q('UPDATE users SET totp_enabled_at=NOW(),email_verified_at=NOW() WHERE id=? AND workspace_id=?', [a.userId,a.workspaceId]);
  await release();
  assert.match((await visit('/terms', new URL(config.appUrl).hostname)).body, /Confirmed platform terms/);
  assert.doesNotMatch((await visit('/terms')).body, /Confirmed platform terms/);
});
