// GHL parity W7.2 (GHL-334, database): /crm/messaging-analytics shows sent, delivered, failed and bounced email and text by day,
// with delivery and error rates. Flag CRM_MESSAGING_ANALYTICS (config.crm.messagingAnalytics), default off: the page is only
// registered and listed with the flag on. Isolation: another workspace, another project of the same workspace, and an
// assigned-only login (W1.7) each see only what they may see.
process.env.CRM_MESSAGING_ANALYTICS = '1'; // the page is mounted and listed at start-up with the flag on (test/crm.w72-messaging-analytics-off.test.js covers off)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/messaging-analytics?format=json&project=${projectId}${extra}`;
  const read = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, projectId, userId, b, read, url };
}
async function conversation(t, name, owner = null, channel = 'email') {
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source, owner_id) VALUES (?,?,?,'manual',?)", [t.workspaceId, t.projectId, name, owner]);
  return Number((await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, c.insertId, channel])).insertId);
}
// One outbound row. extra: SQL fragment for one optional column set to NOW() (bounced_at) and the carrier report (provider_response).
const msg = (t, convId, channel, status, { bounced = false, delivered = false, direction = 'outbound' } = {}) => q(
  `INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, sent_at, provider_response${bounced ? ', bounced_at' : ''})
   VALUES (?,?,?,?,?,'x@example.com','Hello',?,NOW(),?${bounced ? ', NOW()' : ''})`,
  [t.workspaceId, t.projectId, convId, channel, direction, status, delivered ? 'delivered' : '']);
const kpi = (vm, label) => vm.kpis.find((k) => k.label === label)?.value;

test('GHL-334: the page counts sent, delivered, failed and bounced by channel, with delivery and error rates', async () => {
  const t = await tenant('w72ma@example.com');
  const e = await conversation(t, 'Email Ann', null, 'email');
  const s = await conversation(t, 'Text Bo', null, 'sms');
  await msg(t, e, 'email', 'sent');                    // delivered
  await msg(t, e, 'email', 'sent', { bounced: true }); // sent, bounced: not delivered
  await msg(t, e, 'email', 'failed');                  // never went out
  await msg(t, e, 'email', 'received', { direction: 'inbound' }); // inbound is not counted
  await msg(t, s, 'sms', 'sent', { delivered: true }); // carrier reported delivered
  await msg(t, s, 'sms', 'sent');                      // no carrier report: not delivered
  await msg(t, s, 'sms', 'failed');                    // carrier undelivered
  await msg(t, s, 'sms', 'blocked');                   // held back: not counted
  const vm = await t.read();
  assert.equal(vm.state, 'ok');
  assert.equal(kpi(vm, 'Emails sent'), 2);
  assert.equal(kpi(vm, 'Email delivery rate'), '50%');
  assert.equal(kpi(vm, 'Email error rate'), '66.7%', '(1 failed + 1 bounced) / (2 sent + 1 failed)');
  assert.equal(kpi(vm, 'Texts sent'), 2);
  assert.equal(kpi(vm, 'Text delivery rate'), '50%');
  assert.equal(kpi(vm, 'Text error rate'), '33.3%', '1 failed / (2 sent + 1 failed)');
  const rows = vm.tables[0].rows;
  assert.equal(rows.length, 2, 'one row per channel for the day');
  assert.equal(rows.find((r) => r.label === 'Email').failed, 1);
  assert.equal(rows.find((r) => r.label === 'Text').delivered, 1);
});

test('GHL-334: with nothing sent in the window the page says so; no rate is invented', async () => {
  const t = await tenant('w72mz@example.com');
  const vm = await t.read();
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /No email or text was sent/);
  assert.equal(vm.kpis, undefined);
});

test('GHL-334: another workspace and another project of the same workspace see none of these messages', async () => {
  const a = await tenant('w72ma-a@example.com');
  await msg(a, await conversation(a, 'Ann', null, 'email'), 'email', 'sent');
  const other = await tenant('w72ma-b@example.com');
  assert.equal((await other.read()).state, 'empty');
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId);
  const r = await a.b.get(`/crm/messaging-analytics?format=json&project=${p2}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().state, 'empty', 'the second project has no messages of its own');
});

test('GHL-334: an assigned-only login sees only messages on its own contacts', async () => {
  const t = await tenant('w72ma-rep@example.com');
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'rep72@example.com', 'Riley Rep', hashPassword('longenough123'), 'member'])).insertId);
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const role = await team.createRole(scope, { name: 'Rep', permissions: ['jobs.view', 'crm.assigned_only'] });
  await team.setUserRole(scope, { user_id: id, role_id: role.id });
  const rep = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  await msg(t, await conversation(t, 'Mine', id, 'email'), 'email', 'sent');
  await msg(t, await conversation(t, 'Theirs', t.userId, 'email'), 'email', 'sent');
  await msg(t, await conversation(t, 'Unowned', null, 'email'), 'email', 'sent');
  const asRep = (await rep.get(t.url())).json();
  assert.equal(kpi(asRep, 'Emails sent'), 1, 'only the message on the contact it owns');
  assert.equal(kpi(await t.read(), 'Emails sent'), 3, 'the owner sees all three');
});

test('GHL-334: the window is capped, so a typed start date of the year 2000 does not read old messages', async () => {
  const t = await tenant('w72macap@example.com');
  const e = await conversation(t, 'Cap Ann', null, 'email');
  await msg(t, e, 'email', 'sent');
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, sent_at) VALUES (?,?,?,'email','outbound','x@example.com','Old','sent',DATE_SUB(NOW(), INTERVAL 800 DAY))", [t.workspaceId, t.projectId, e]);
  assert.equal(kpi(await t.read('&from=2000-01-01'), 'Emails sent'), 1, 'the 800-day-old message is outside the cap');
  const { capWindow, MAX_DAYS } = await import('../src/crm/messaging-analytics.js');
  const now = Date.parse('2026-11-13T00:00:00Z');
  assert.equal(capWindow({ from: new Date(0), to: null }, now).from.getTime(), now - MAX_DAYS * 86400000);
  const inside = { from: new Date(now - 86400000), to: null };
  assert.equal(capWindow(inside, now), inside, 'a window already inside the cap is untouched');
});
