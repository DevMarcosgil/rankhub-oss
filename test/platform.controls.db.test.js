import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.FEATURE_TOGGLE_PANEL = '1';
process.env.CRM_LAUNCHPAD_CHANNELS = '1';
process.env.CRM_REVIEW_WIZARD = '1';
process.env.CRM_WORKFLOW_SWITCHER = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { appsFor, appRows, setWorkspaceApps } = await import('../src/entitlements.js');

const consoleUrl = '/account/platform';
const api = '/api/platform/super-admin/workspaces';
const panel = '/settings/feature-switches';
let app, staff, other, client, second;
const login = (t, mfa = 1) => createBrowser(app, { cookie: 'rh_session=' + signSession({
  uid: t.userId, wid: t.workspaceId, sv: 0, mfa, exp: Date.now() + 3600000,
}) });
const project = async (t, name) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
  [t.workspaceId, name, name + '.example'])).insertId;
async function tenant(name, plan) {
  const email = name + '@example.com';
  const t = await createWorkspaceWithOwner({ workspaceName: name, email, plan, password: 'only-a-test-12345' });
  await q('UPDATE users SET name=?, email_verified_at=NOW(), totp_enabled_at=NOW() WHERE id=?', [name + ' Owner', t.userId]);
  return { ...t, email, browser: login(t), projectId: await project(t, name) };
}

before(async () => {
  assert.ok(ok);
  await resetTables();
  config.platformAdminUserIds = [999999];
  app = await buildApp({ logger: false });
  staff = await tenant('operator', 'internal');
  other = await tenant('other-shop', 'pro');
  client = await tenant('acme', 'pro');
  second = await project(client, 'second-shop');
  config.platformAdminUserIds = [staff.userId];
  config.supportAccessEmails = [staff.email];
});
after(async () => { await app?.close(); await closePool(); });

test('only a configured, verified internal operator with a two-factor session sees platform support', async () => {
  const settings = await staff.browser.get('/settings/security');
  assert.match(settings.body, /href="\/account\/platform"/);
  assert.doesNotMatch((await client.browser.get('/settings/security')).body, /href="\/account\/platform"/);
  assert.equal((await client.browser.get(consoleUrl)).statusCode, 403);
  assert.equal((await client.browser.get(api)).statusCode, 403);
  assert.equal((await other.browser.post(consoleUrl + '/search', { search: 'acme' })).statusCode, 403);
  config.platformAdminUserIds = [client.userId];
  assert.equal((await client.browser.get(consoleUrl)).statusCode, 403);
  assert.equal((await staff.browser.get(consoleUrl)).statusCode, 403);
  config.platformAdminUserIds = [staff.userId];
  await q('UPDATE users SET totp_enabled_at=NULL WHERE id=?', [staff.userId]);
  assert.equal((await login(staff, 0).get(consoleUrl)).statusCode, 403);
  assert.equal((await staff.browser.get(consoleUrl)).statusCode, 403);
  await q('UPDATE users SET totp_enabled_at=NOW(),email_verified_at=NULL WHERE id=?', [staff.userId]);
  assert.equal((await staff.browser.get(consoleUrl)).statusCode, 403);
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=?', [staff.userId]);
  const page = await staff.browser.get(consoleUrl);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /name="_csrf"/);
  assert.doesNotMatch(page.body, /acme/);
});

test('scoped lookup by workspace, owner name and email. No wildcard search, private query retention or credential disclosure', async () => {
  for (const search of ['acme', 'Acme Owner', client.email.toUpperCase()]) {
    const r = await staff.browser.post(consoleUrl + '/search', { search });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /acme/);
    assert.doesNotMatch(r.body, /other-shop|acme@example\.com/);
  }
  for (const search of ['', ['acme'], '%', 'a'.repeat(201)]) {
    assert.equal((await staff.browser.post(consoleUrl + '/search', { search })).statusCode, 400);
  }
  const rows = await q("SELECT * FROM platform_access_events WHERE workspace_id=? AND action='search'", [staff.workspaceId]);
  assert.equal(rows.length, 3);
  assert.doesNotMatch(JSON.stringify(rows), /acme/i);
  assert.equal((await staff.browser.get(api + '?workspace_id=' + staff.workspaceId)).statusCode, 404);
  const read = await staff.browser.get(api + '?workspace_id=' + client.workspaceId);
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().workspace.plan, 'pro');
  assert.doesNotMatch(read.body, /password|token|subscription_id|@example/);
});

const detail = t => staff.browser.get(consoleUrl + '?workspace_id=' + t.workspaceId);
const postAccess = (data = {}) => staff.browser.post(consoleUrl + '/access', {
  workspace_id: client.workspaceId, app: 'books', decision: 'allow', revision: '0', hours: '24',
  reason: 'Support ticket 402', confirm: '1', ...data,
});
test('an override needs valid input, confirmation, CSRF and a real external target', async () => {
  for (const bad of [{ app: 'billing' }, { app: ['books'] }, { decision: 'activate' }, { confirm: 0 }, { hours: '144' },
    { workspace_id: [client.workspaceId] }, { revision: '' }, { reason: ' ' }]) {
    assert.equal((await postAccess(bad)).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal((await postAccess({ workspace_id: staff.workspaceId })).statusCode, 404);
  const badCsrf = await app.inject({ method: 'POST', url: consoleUrl + '/access', headers: { cookie: staff.browser.cookie() }, payload: {} });
  assert.equal(badCsrf.statusCode, 403);
  assert.equal((await appsFor(client.workspaceId)).has('books'), false);
});

test('concurrent overrides apply once, survive billing updates and expire back to the newest billing status', async () => {
  const responses = await Promise.all([postAccess(), postAccess()]);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [303, 409]);
  const page = await staff.browser.get(responses.find(r => r.statusCode === 303).headers.location);
  assert.match(page.body, /Support ticket 402/);
  assert.match(page.body, /data-app="books" data-effective="on"/);
  assert.equal((await appsFor(client.workspaceId)).has('books'), true);
  assert.equal((await appsFor(other.workspaceId)).has('books'), false);
  assert.match((await client.browser.get('/settings/apps')).body, /Temporary access/);
  assert.equal((await q("SELECT * FROM platform_access_events WHERE workspace_id=? AND target_workspace_id=? AND action='allow'",
    [staff.workspaceId, client.workspaceId])).length, 1);
  await setWorkspaceApps(client.workspaceId, ['books'], { provider: 'ghl', subscriptionId: 'paid-example' });
  assert.equal((await postAccess({ decision: 'pause', revision: '1' })).statusCode, 303);
  assert.equal((await appsFor(client.workspaceId)).has('books'), false);
  const row = (await appRows(client.workspaceId)).find(r => r.app === 'books');
  assert.equal(row.subscription_id, 'paid-example');
  assert.equal(row.status, 'active');
  assert.doesNotMatch((await detail(client)).body, /paid-example/);
  assert.equal((await postAccess({ decision: 'reset', revision: '2' })).statusCode, 303);
  assert.equal((await appsFor(client.workspaceId)).has('books'), true);
  assert.equal((await postAccess({ decision: 'pause', revision: '3' })).statusCode, 303);
  await q("UPDATE platform_app_overrides SET expires_at=DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE workspace_id=? AND app='books'", [client.workspaceId]);
  assert.equal((await appsFor(client.workspaceId)).has('books'), true);
  assert.match((await detail(client)).body, /data-app="books" data-effective="on"/);
});

test('a customer grant is mandatory for entry. No inherited platform powers inside a support visit', async () => {
  const enter = '/account/support-access/enter';
  const payload = { workspace_id: client.workspaceId };
  assert.doesNotMatch((await detail(client)).body, /action="\/account\/support-access\/enter"/);
  assert.equal((await staff.browser.post(enter + '?format=json', payload)).statusCode, 403);
  const grant = await client.browser.post('/settings/security/support/grant?format=json', { user_id: staff.userId, level: 'admin', hours: 1 });
  assert.equal(grant.statusCode, 200);
  assert.match((await detail(client)).body, /action="\/account\/support-access\/enter"/);
  assert.equal((await staff.browser.post(enter, payload)).statusCode, 303);
  assert.equal((await staff.browser.get(consoleUrl)).statusCode, 403);
  assert.equal((await staff.browser.get(panel + '?project=' + client.projectId)).statusCode, 403);
  assert.equal((await client.browser.post('/settings/security/support/' + grant.json().id + '/revoke', {})).statusCode, 303);
  assert.notEqual((await staff.browser.get(consoleUrl)).statusCode, 200);
});

const setDefault = (t, key, data = {}) => t.browser.post(panel + '/workspace', {
  project: t.projectId, key, expected: '1', enabled: '0', ...data,
});
test('owner defaults reach every business and leave other tenants alone. Workspace and server restrictions win', async () => {
  const key = 'ros_guarded_shell';
  const home = (t, p) => t.browser.get('/library?project=' + p);
  assert.match((await home(client, second)).body, /data-shell="ros"/);
  assert.equal((await setDefault(other, key, { project: client.projectId })).statusCode, 404);
  assert.equal((await setDefault(client, 'firecrawl_live')).statusCode, 400);
  const both = await Promise.all([setDefault(client, key), setDefault(client, key)]);
  assert.deepEqual(both.map(r => r.statusCode).sort(), [303, 409]);
  assert.doesNotMatch((await home(client, client.projectId)).body, /data-shell="ros"/);
  assert.doesNotMatch((await home(client, second)).body, /data-shell="ros"/);
  assert.match((await home(other, other.projectId)).body, /data-shell="ros"/);
  const read = await client.browser.get(panel + '?project=' + second);
  assert.match(read.body, /Off for this workspace/);
  assert.match(read.body, /Switch history/);
  assert.equal((await client.browser.post(panel, { project: second, key, enabled: '0', expected: '1' })).statusCode, 409);
  config.rosFullSuite.guardedShell = false;
  assert.equal((await setDefault(client, key, { expected: '0', enabled: '1' })).statusCode, 409);
  config.rosFullSuite.guardedShell = true;
  assert.equal((await setDefault(client, key, { expected: '0', enabled: '1' })).statusCode, 303);
  assert.match((await home(client, second)).body, /data-shell="ros"/);
});

test('workspace switches change real CRM guides. Owner-only and independent from the server switch', async () => {
  const launch = t => t.browser.get('/crm/launchpad?project=' + t.projectId);
  assert.match((await launch(client)).body, /Payments &amp; channels/);
  assert.equal((await setDefault(client, 'crm_launchpad_channels')).statusCode, 303);
  assert.doesNotMatch((await launch(client)).body, /Payments &amp; channels/);
  assert.match((await launch(other)).body, /Payments &amp; channels/);
  assert.equal(config.crm.launchpadChannels, true);
  const rep = () => client.browser.get('/crm/reputation?tab=setup&project=' + second);
  assert.match((await rep()).body, /crm-review-wizard/);
  assert.equal((await setDefault(client, 'crm_review_wizard')).statusCode, 303);
  assert.doesNotMatch((await rep()).body, /crm-review-wizard/);
  await q("UPDATE users SET role='admin' WHERE id=?", [other.userId]);
  assert.equal((await setDefault(other, 'crm_review_wizard')).statusCode, 403);
});
