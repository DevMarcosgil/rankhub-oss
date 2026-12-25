// test/crm.launchpad-channels.test.js: GHL-007..009 (W7.3). The Launchpad gets a "Payments & channels" group behind
// CRM_LAUNCHPAD_CHANNELS (default off). Each step ticks only from this project's own rows: Stripe keys saved, a Facebook or
// Instagram connection, a verified sending domain, a phone number. Another workspace or another project never ticks them.
// Written before the code. Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.launchpad-channels.test.js.
// Names, domains and keys are fixtures (example.com, placeholder key text). No real key, no real number.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchpadSteps } = await import('../src/tools/crm-launchpad.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.launchpadChannels = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.launchpadChannels = false; await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  return {
    workspaceId, userId, projectId: p.insertId, b,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
  };
}
const stepOf = (groups, key) => groups.flatMap(g => g.steps).find(s => s.key === key);
const CHANNEL_KEYS = ['stripe', 'social', 'domain', 'number'];

// Records that the four channel steps read. Each is written for one (workspace, project) pair.
async function addChannelRows(workspaceId, projectId, tag) {
  await q("INSERT INTO crm_pay_accounts (workspace_id, project_id, provider, hook_token, sealed_keys, key_hint, mode, online_enabled, methods, save_cards, statement_descriptor, updated_by) VALUES (?,?,'stripe',?,?,?,'test',0,'card',0,'',NULL)",
    [workspaceId, projectId, `hook-${tag}-${projectId}`, '{"fixture":"placeholder"}', 'test ••••']);
  await q('INSERT INTO project_connections (workspace_id, project_id, kind, encrypted_config) VALUES (?,?,?,?)', [workspaceId, projectId, 'meta', '{}']);
  await q("INSERT INTO crm_sending_domains (workspace_id, project_id, domain, status) VALUES (?,?,?,'verified')", [workspaceId, projectId, `mail-${tag}-${projectId}.example.com`]);
  await q("INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, token, kind, source) VALUES (?,?,?,'Main',?,'local','fixture')",
    [workspaceId, projectId, `+1502555${String(1000 + projectId).slice(-4)}`, `tok-${tag}-${projectId}`]);
}

test('flag off by default: the Launchpad is exactly the three original groups', async () => {
  const a = await tenant('lp-off@example.com');
  const vm = await a.read('launchpad');
  assert.deepEqual(vm.extra.groups.map(g => g.title), ['Foundational setup', 'Sales & conversations', 'Website & monetization']);
  for (const k of CHANNEL_KEYS) assert.equal(stepOf(vm.extra.groups, k), undefined, k);
});

test('flag on: the channel group appears with the payment steps and Google Business Profile, all open for a new brand, each linking to its setup page', async () => {
  const a = await tenant('lp-on@example.com');
  config.crm.launchpadChannels = true;
  const groups = await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId });
  const g = groups.find(x => x.key === 'channels');
  assert.ok(g, 'channel group present');
  assert.equal(g.title, 'Payments & channels');
  // Batch S GHL-008 added gbp. It is workspace-wide (gbp_audits.cid), so it is not one of the project-scoped CHANNEL_KEYS.
  assert.deepEqual(g.steps.map(s => s.key), [...CHANNEL_KEYS, 'gbp']);
  for (const s of g.steps) { assert.equal(s.done, false, s.key); assert.match(s.href, new RegExp(`project=${a.projectId}`), s.key); }
});

test('each channel step ticks from its own record, and only for the project that owns it', async () => {
  const a = await tenant('lp-tick@example.com');
  config.crm.launchpadChannels = true;
  await addChannelRows(a.workspaceId, a.projectId, 'a');
  const groups = await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId });
  for (const k of CHANNEL_KEYS) assert.equal(stepOf(groups, k).done, true, k);
  assert.equal(stepOf(groups, 'gbp').done, false, 'no Google Business Profile audit yet');
  await q('INSERT INTO gbp_audits (cid, label) VALUES (?,?)', [String(a.workspaceId), 'fixture audit']);
  assert.equal(stepOf(await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId }), 'gbp').done, true, 'gbp');
  // A Stripe row with no saved keys does not tick Stripe.
  await q("UPDATE crm_pay_accounts SET sealed_keys=NULL WHERE workspace_id=? AND project_id=?", [a.workspaceId, a.projectId]);
  assert.equal(stepOf(await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId }), 'stripe').done, false, 'stripe without keys');
  // An unverified sending domain does not tick the domain step.
  await q("UPDATE crm_sending_domains SET status='pending' WHERE workspace_id=? AND project_id=?", [a.workspaceId, a.projectId]);
  assert.equal(stepOf(await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId }), 'domain').done, false, 'pending domain');
});

test('tenants: another workspace, and another project in the same workspace, never tick this project\'s channel steps', async () => {
  const a = await tenant('lp-tenant-a@example.com');
  const b = await tenant('lp-tenant-b@example.com');
  config.crm.launchpadChannels = true;
  await addChannelRows(b.workspaceId, b.projectId, 'b');
  // Second project in workspace A, holding the rows. Project A itself must stay open.
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other brand', 'other.example.com']);
  await addChannelRows(a.workspaceId, other.insertId, 'o');
  const groupsA = await launchpadSteps({ workspaceId: a.workspaceId, projectId: a.projectId });
  for (const k of CHANNEL_KEYS) assert.equal(stepOf(groupsA, k).done, false, `workspace A project ${k}`);
  const groupsB = await launchpadSteps({ workspaceId: b.workspaceId, projectId: a.projectId });
  for (const k of CHANNEL_KEYS) assert.equal(stepOf(groupsB, k).done, false, `workspace B id against project A ${k}`);
  const page = await a.read('launchpad');
  assert.equal(stepOf(page.extra.groups, 'stripe').done, false, 'the page reads the same rows: stripe is not ticked for workspace A');
});

test('reading the channel steps writes nothing', async () => {
  const a = await tenant('lp-readonly@example.com');
  config.crm.launchpadChannels = true;
  const before = Number((await one('SELECT COUNT(*) n FROM crm_activity')).n);
  await a.read('launchpad');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_activity')).n), before, 'no activity row written by reading the guide');
});
