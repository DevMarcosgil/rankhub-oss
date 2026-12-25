// GHL parity W7.2 (database): the email and text widgets on the CRM dashboard (GHL-378) count real message rows, and a
// workspace only sees its own. Same harness as test/crm.dashboards-w71.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const dash = async (widget = 'email_activity') => {
    const add = await b.post(`/crm/dashboard?format=json&project=${projectId}`, { action: 'add-widget', widget });
    assert.equal(add.statusCode, 200, add.body);
    const r = await b.get(`/crm/dashboard?format=json&project=${projectId}`);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().extra.sections;
  };
  return { workspaceId, projectId, userId, dash };
}

// One contact with one conversation per channel; rows are inserted straight into the tables the widgets read.
async function seedConversation(t, channel) {
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?,'manual')", [t.workspaceId, t.projectId, `Contact ${channel}`]);
  return Number((await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, c.insertId, channel])).insertId);
}
// col is one extra timestamp column set to NOW() (opened_at, bounced_at) or null.
const insertMessage = (t, convId, channel, direction, status, col = null) => q(
  `INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, sent_at${col ? ', ' + col : ''})
   VALUES (?,?,?,?,?,'person@example.com','Hello',?,NOW()${col ? ', NOW()' : ''})`,
  [t.workspaceId, t.projectId, convId, channel, direction, status]);
const kpi = (sections, key, label) => sections.find((s) => s.key === key).kpis.find((k) => k.label === label).value;

test('GHL-378: the email widget counts sent, delivered, opened, bounced and failed from the real message rows', async () => {
  const t = await tenant('w72mail@example.com');
  const conv = await seedConversation(t, 'email');
  await insertMessage(t, conv, 'email', 'outbound', 'sent', 'opened_at');   // sent, delivered, opened
  await insertMessage(t, conv, 'email', 'outbound', 'sent', 'bounced_at'); // sent, bounced: not delivered
  await insertMessage(t, conv, 'email', 'outbound', 'failed');                   // failed
  await insertMessage(t, conv, 'email', 'inbound', 'received');                 // inbound mail is not counted
  const sections = await t.dash();
  assert.equal(kpi(sections, 'email_activity', 'Emails sent'), 2);
  assert.equal(kpi(sections, 'email_activity', 'Delivered'), 1);
  assert.equal(kpi(sections, 'email_activity', 'Opened'), 1);
  assert.equal(kpi(sections, 'email_activity', 'Bounced'), 1);
  assert.equal(kpi(sections, 'email_activity', 'Failed'), 1);
});

test('GHL-378: a second workspace sees none of these messages', async () => {
  const a = await tenant('w72a@example.com');
  const conv = await seedConversation(a, 'email');
  await insertMessage(a, conv, 'email', 'outbound', 'sent');
  const b = await tenant('w72b@example.com');
  const sections = await b.dash();
  assert.equal(kpi(sections, 'email_activity', 'Emails sent'), 0);
  assert.equal(kpi(sections, 'email_activity', 'Delivered'), 0);
});

test('GHL-378: the text widget counts sent, received, failed and blocked texts, and nothing from another workspace', async () => {
  const t = await tenant('w72sms@example.com');
  const conv = await seedConversation(t, 'sms');
  await insertMessage(t, conv, 'sms', 'outbound', 'sent');
  await insertMessage(t, conv, 'sms', 'inbound', 'received');
  await insertMessage(t, conv, 'sms', 'outbound', 'failed');
  await insertMessage(t, conv, 'sms', 'outbound', 'blocked');
  const sections = await t.dash('sms_activity');
  assert.equal(kpi(sections, 'sms_activity', 'Texts sent'), 1);
  assert.equal(kpi(sections, 'sms_activity', 'Texts received'), 1);
  assert.equal(kpi(sections, 'sms_activity', 'Texts failed'), 1);
  assert.equal(kpi(sections, 'sms_activity', 'Texts blocked'), 1);
  const other = await tenant('w72sms2@example.com');
  assert.equal(kpi(await other.dash('sms_activity'), 'sms_activity', 'Texts sent'), 0);
});
