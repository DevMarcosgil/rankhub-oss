// GHL lane batch B3: conversations inbox, drafts, notes, logged inbound, consent, "send" that never sends, snippets,
// campaign snapshots, unread state, assignment, tenant isolation and the three-pane page.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const msg = await import('../src/crm/messaging.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}

test('sending is off by default and no outbound path exists: send blocks with a reason and keeps the draft', async () => {
  assert.equal(config.crm.sendEnabled, false);
  assert.equal(msg.sendingStatus().enabled, false);
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Jamie Lee', email: 'jamie@rankhub-fixtures.com', phone: '(859) 555-0123' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'sms' });
  assert.equal((await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'sms' })).id, conv.id, 'one thread per contact and channel');
  await a.must('custom-fields', { action: 'save-custom-value', label: 'Office phone', value_text: '859-555-0199' });
  const d = await a.must('conversations', { action: 'draft', conversation_id: conv.id, body: 'Hi {{contact.first_name}}, call us at {{custom.office_phone}}.' });
  const draft = await one('SELECT * FROM crm_messages WHERE id=?', [d.id]);
  assert.equal(draft.body, 'Hi Jamie, call us at 859-555-0199.'); assert.equal(draft.destination, '+18595550123'); assert.equal(draft.status, 'draft');
  // No consent yet: blocked for consent.
  let sent = await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d.id });
  assert.equal(sent.sent, false); assert.match(sent.reason, /consent/i);
  // Consent granted: still blocked, because sending is off.
  await a.must('conversations', { action: 'consent', contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed estimate 10/02' });
  sent = await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d.id });
  assert.equal(sent.status, 'blocked'); assert.match(sent.reason, /Sending is off/);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE status NOT IN ('draft','blocked')")).n), 0, 'nothing reached a sent state');
  // Consent tied to the address: a changed phone needs fresh consent.
  await a.must('contacts', { action: 'update', contact_id: c.id, revision: 1, name: 'Jamie Lee', phone: '859-555-0999' });
  const d2 = await a.must('conversations', { action: 'draft', conversation_id: conv.id, body: 'New number test' });
  assert.match((await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d2.id })).reason, /different address/);
  assert.equal((await a.act('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted' })).statusCode, 400, 'consent needs a source');
});

test('inbox: notes, logged inbound, unread per user, assignment, star, close, filters and the contact panel', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Robin Park', email: 'robin@rankhub-fixtures.com' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  await m.must('conversations', { action: 'log-inbound', conversation_id: conv.id, subject: 'Leak', body: 'Water in the attic after the storm.' });
  assert.equal((await a.read('conversations', '&filter=unread')).extra.conversations.length, 1, 'owner has not read it');
  const opened = await a.read('conversations', `&c=${conv.id}`);
  assert.equal(opened.extra.thread.messages.length, 1); assert.equal(opened.extra.thread.contact.name, 'Robin Park');
  assert.equal((await a.read('conversations', '&filter=unread')).extra.conversations.length, 0, 'reading marks it read for the owner');
  assert.equal((await m.read('conversations', '&filter=unread')).extra.conversations.length, 1, 'unread is per user');
  await a.must('conversations', { action: 'note', conversation_id: conv.id, body: 'Call before noon' });
  await a.must('conversations', { action: 'update', conversation_id: conv.id, assigned_to: m.userId, starred: '1' });
  assert.equal((await m.read('conversations', '&filter=mine')).extra.conversations.length, 1);
  assert.equal((await a.read('conversations', '&filter=starred')).extra.conversations.length, 1);
  await a.must('conversations', { action: 'unread', conversation_id: conv.id });
  assert.equal((await a.read('conversations', '&filter=unread')).extra.conversations.length, 1);
  await a.must('conversations', { action: 'update', conversation_id: conv.id, status: 'closed' });
  assert.equal((await a.read('conversations')).extra.conversations.length, 0);
  assert.equal((await a.read('conversations', '&filter=closed')).extra.conversations.length, 1);
  assert.equal((await a.read('conversations', '&filter=closed&search=attic')).extra.conversations.length, 0, 'search looks at the latest preview, which is now the note');
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('conversations', `&c=${conv.id}`)).extra.thread, undefined);
  assert.equal((await b.act('conversations', { action: 'note', conversation_id: conv.id, body: 'x' })).statusCode, 404);
  assert.equal((await b.act('conversations', { action: 'open', contact_id: c.id, channel: 'sms' })).statusCode, 404);
  const outsider = await tenant('owner-c@example.com');
  assert.equal((await a.act('conversations', { action: 'update', conversation_id: conv.id, assigned_to: outsider.userId })).statusCode, 400, 'assignee must belong to the workspace');
});

test('snippets: owner/admin edits with stale-write protection; members use them; campaigns freeze eligible drafts once', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  // W2.1: a member may make and change their OWN snippets; a snippet someone else made (the owner's, shared) stays closed to them.
  const mine = await m.must('conversations', { action: 'save-template', name: 'x', channel: 'sms', body: 'y', shared: '0' });
  assert.equal((await m.act('conversations', { action: 'save-template', template_id: mine.id, revision: 1, name: 'x2', channel: 'sms', body: 'y2', shared: '0' })).statusCode, 200);
  const t = await a.must('conversations', { action: 'save-template', name: 'On my way', channel: 'sms', body: 'Hi {{contact.first_name}}, we are on the way.' });
  await a.must('conversations', { action: 'save-template', template_id: t.id, revision: 1, name: 'On my way', channel: 'sms', body: 'Updated' });
  assert.equal((await m.act('conversations', { action: 'save-template', template_id: t.id, revision: 2, name: 'Hijack', channel: 'sms', body: 'x' })).statusCode, 403, 'a member cannot change a shared snippet that is not theirs');
  assert.equal((await m.act('conversations', { action: 'delete-template', template_id: t.id })).statusCode, 403);
  assert.equal((await a.act('conversations', { action: 'save-template', template_id: t.id, revision: 1, name: 'Stale', channel: 'sms', body: 'Stale' })).statusCode, 409);
  assert.equal((await a.read('conversations', '&tab=snippets')).extra.templates[0].body, 'Updated');
  const yes = await a.must('contacts', { action: 'create', name: 'Opted In', email: 'in@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'create', name: 'No Record', email: 'norecord@rankhub-fixtures.com' }); // email needs no consent on file (Marcos, 2026-11-13)
  const sup = await a.must('contacts', { action: 'create', name: 'Unsubscribed', email: 'out@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'create', name: 'No Email' });
  await a.must('conversations', { action: 'consent', contact_id: yes.id, channel: 'email', status: 'granted', source: 'Website form checkbox' });
  await a.must('conversations', { action: 'consent', contact_id: sup.id, channel: 'email', status: 'granted', suppressed: '1', source: 'Unsubscribed by reply' });
  assert.equal((await m.act('campaigns', { action: 'save-campaign', name: 'x', channel: 'email', subject: 's', body: 'b' })).statusCode, 403);
  const k = await a.must('campaigns', { action: 'save-campaign', name: 'Fall gutter check', channel: 'email', subject: 'Gutters', body: 'Hi {{contact.first_name}}' });
  const pv = (await a.read('campaigns', `&preview=${k.id}`)).extra.preview;
  assert.equal(pv.eligible, 2); assert.equal(pv.excluded, 2);
  assert.deepEqual(pv.rows.filter(r => r.eligibility === 'excluded').map(r => r.reason).sort(), ['Address is suppressed (unsubscribed or bounced)', 'No valid email address']);
  const snap = await a.must('campaigns', { action: 'snapshot', campaign_id: k.id, confirm: '1' });
  assert.equal(snap.eligible, 2);
  const again = await a.must('campaigns', { action: 'snapshot', campaign_id: k.id, confirm: '1' });
  assert.equal(again.already, true);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_messages WHERE campaign_id=?', [k.id])).n), 2, 'one draft per eligible contact, created once');
  assert.deepEqual((await q('SELECT body FROM crm_messages WHERE campaign_id=? ORDER BY body', [k.id])).map((m) => m.body), ['Hi No', 'Hi Opted']);
  assert.equal((await a.act('campaigns', { action: 'save-campaign', campaign_id: k.id, name: 'Edit', channel: 'email', subject: 's', body: 'b' })).statusCode, 409, 'snapshotted campaigns are frozen');
  // Texts are unchanged: a number with no consent on file is left out.
  const txt = await a.must('contacts', { action: 'create', name: 'Text Only', phone: '(502) 555-0201' });
  const ks = await a.must('campaigns', { action: 'save-campaign', name: 'Fall text', channel: 'sms', body: 'Hi {{contact.first_name}}' });
  const pvs = (await a.read('campaigns', `&preview=${ks.id}`)).extra.preview;
  assert.equal(pvs.eligible, 0);
  assert.equal(pvs.rows.find((r) => r.contact_id === txt.id)?.reason, 'No recorded consent for this channel');
});

test('three-pane page and tabs render; viewers read only', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Pane Test', email: 'pane@rankhub-fixtures.com' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const r = await a.b.get(`/crm/conversations?project=${a.projectId}&c=${conv.id}`);
  assert.equal(r.statusCode, 200);
  for (const l of ['class="crm-head"', 'Conversations', 'Snippets', 'Analytics', 'Settings', 'class="inbox"', 'inbox-list', 'inbox-thread', 'inbox-contact', 'Sending is off', '\\+ New message']) assert.match(r.body, new RegExp(l));
  for (const tab of ['snippets', 'analytics', 'settings']) assert.equal((await a.b.get(`/crm/conversations?project=${a.projectId}&tab=${tab}`)).statusCode, 200, tab);
  const empty = await a.b.get(`/crm/conversations?project=${a.projectId}&filter=unread`);
  assert.match(empty.body, /All Caught Up!/);
  assert.equal((await a.b.get(`/crm/campaigns?project=${a.projectId}`)).statusCode, 200);
  const v = await addUser(a, 'viewer', 'viewer@example.com');
  assert.equal((await v.b.get(`/crm/conversations?format=json&project=${a.projectId}`)).statusCode, 200);
  assert.equal((await v.act('conversations', { action: 'note', conversation_id: conv.id, body: 'x' })).statusCode, 403);
});
