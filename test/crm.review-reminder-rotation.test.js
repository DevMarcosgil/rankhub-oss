// test/crm.review-reminder-rotation.test.js: GHL-level row D-A5-060 (W7.3). Reminder drafts for an email review request rotate
// through extra templates, behind CRM_REVIEW_REMINDER_ROTATION (default off). Written before the code.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.review-reminder-rotation.test.js.
// Contacts, names and addresses are fixtures (example.com). Outbound email stays off, so every draft is a blocked draft:
// the body is what is checked, nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const rep = await import('../src/crm/reputation.js');
const rules = await import('../src/crm/reputation-rules.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.reviewReminderRotation = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.reviewReminderRotation = false; await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  return {
    workspaceId, projectId: p.insertId, userId, b,
    scope: { workspaceId, projectId: p.insertId, userId },
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
    act: (tool, payload) => b.post(url(tool), payload),
  };
}

const LINK = 'https://g.page/r/example/review';
const MAIN = 'MAIN ask: {{review_link}}';
const FIRST = 'FIRST reminder: {{review_link}}';
const SECOND = 'SECOND reminder: {{review_link}}';

async function setup(a, extra = {}) {
  const c = await a.must('contacts', { action: 'create', name: 'Won Customer', email: 'won@rankhub-fixtures.com' });
  await a.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed contract' });
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'email', delay_hours: '0', max_reminders: '3', reminder_days: '3', daily_cap: '20', email_subject: 'Thanks', email_text: MAIN, sms_text: 'Hi', widget_min_rating: '4', ...extra });
  await rep.planRequests(a.scope, { contact_ids: [c.id], channel: 'email' });
  return c;
}
// Runs the request's drafts as if they were due: first the initial draft, then each reminder in turn.
async function runDrafts(n) {
  const r = await one("SELECT id FROM crm_review_requests WHERE kind='review' ORDER BY id DESC LIMIT 1");
  for (let i = 0; i < n; i++) {
    await q('UPDATE crm_review_requests SET due_at = NOW() - INTERVAL 1 MINUTE WHERE id=?', [r.id]);
    await rep.draftDue(r.id);
  }
  return (await q("SELECT body FROM crm_messages WHERE channel='email' AND direction='outbound' ORDER BY id")).map(m => m.body);
}

test('parse helpers: the separator splits templates, empty ones drop, more than two extras and a long one are refused', () => {
  assert.deepEqual(rules.parseReminderTemplates('one\n---\ntwo\n\n---\n').templates, ['one', 'two']);
  assert.match(rules.parseReminderTemplates('a\n---\nb\n---\nc').error, /at most 2/);
  assert.match(rules.parseReminderTemplates('x'.repeat(5001)).error, /5000/);
  assert.equal(rules.pickEmailTemplate('M', [], 1), 'M', 'no extras: the main text every time');
  assert.deepEqual([0, 1, 2, 3].map(n => rules.pickEmailTemplate('M', ['A', 'B'], n)), ['M', 'A', 'B', 'M'], 'rotation wraps back to the main text');
});

test('flag off (default): settings ignore the extra templates, and every reminder repeats the main text', async () => {
  const a = await tenant('owner-off@example.com');
  await setup(a, { reminder_email_texts: `${FIRST}\n---\n${SECOND}` });
  const stored = await one('SELECT reminder_email_texts FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [a.projectId, a.workspaceId]);
  assert.equal(stored.reminder_email_texts, null, 'nothing stored while the flag is off');
  const bodies = await runDrafts(3);
  assert.deepEqual(bodies.map(t => t.replace(LINK, '{{review_link}}')), [MAIN, MAIN, MAIN], 'unchanged behaviour');
});

test('flag on: reminder 1 takes the first extra template, reminder 2 the second, reminder 3 wraps to the main text', async () => {
  const a = await tenant('owner-on@example.com');
  config.crm.reviewReminderRotation = true;
  await setup(a, { reminder_email_texts: `${FIRST}\n---\n${SECOND}` });
  const page = await a.read('reputation', '&tab=settings');
  assert.equal(page.extra.settings.reminder_rotation, true);
  assert.equal(page.extra.settings.reminder_templates.length, 2);
  const bodies = await runDrafts(4);
  assert.deepEqual(bodies.map(t => t.replace(LINK, '{{review_link}}')), [MAIN, FIRST, SECOND, MAIN]);
});

test('flag on: more than two extra templates is refused with a message and nothing is saved', async () => {
  const a = await tenant('owner-cap@example.com');
  config.crm.reviewReminderRotation = true;
  const r = await a.act('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', reminder_email_texts: 'a\n---\nb\n---\nc', email_text: MAIN, sms_text: 'Hi', channel: 'email' });
  assert.equal(r.statusCode, 400);
  assert.match(r.body, /at most 2/);
  const stored = await one('SELECT reminder_email_texts FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [a.projectId, a.workspaceId]);
  assert.equal(stored?.reminder_email_texts ?? null, null);
});

test('tenants: another workspace and another project of the same workspace keep their own templates', async () => {
  const a = await tenant('owner-ta@example.com');
  const b = await tenant('owner-tb@example.com');
  config.crm.reviewReminderRotation = true;
  await setup(a, { reminder_email_texts: `${FIRST}\n---\n${SECOND}` });
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other brand', 'other.example.com']);
  const otherRow = await one('SELECT reminder_email_texts FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [other.insertId, a.workspaceId]);
  assert.ok(!otherRow || otherRow.reminder_email_texts === null, 'a second project has none');
  const bRow = await one('SELECT reminder_email_texts FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [b.projectId, b.workspaceId]);
  assert.ok(!bRow || bRow.reminder_email_texts === null, 'another workspace has none');
  const bPage = await b.read('reputation', '&tab=settings');
  assert.deepEqual(bPage.extra.settings.reminder_templates, []);
});

test('a viewer cannot change the reminder templates (the existing save-settings guard)', async () => {
  const a = await tenant('owner-view@example.com');
  config.crm.reviewReminderRotation = true;
  await setup(a);
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'viewer@example.com', hashPassword('longenough123'), 'viewer person', 'viewer']);
  const vb = createBrowser(app, { cookie: `rh_session=${signSession({ uid: Number(r.insertId), wid: a.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const res = await vb.post(`/crm/reputation?format=json&project=${a.projectId}`, { action: 'save-settings', review_url: LINK, reminder_email_texts: FIRST, email_text: MAIN, sms_text: 'Hi', channel: 'email' });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal((await one('SELECT reminder_email_texts FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [a.projectId, a.workspaceId])).reminder_email_texts, null);
});
