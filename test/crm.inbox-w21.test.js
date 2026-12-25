// test/crm.inbox-w21.test.js — W2.1 (GHL parity: conversations inbox, chat widget, snippets, team chat, attachments). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.inbox-w21.test.js. All names, addresses and files are fixtures.
// Every feature is checked three ways: it works, another workspace and another project of the same workspace cannot reach it, and a
// login limited to "my contacts and deals only" (crm.assigned_only) sees only its own contacts' conversations.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, stubHostChecker } from './helpers.js';

// *.example.com must not depend on this machine's DNS (a runner that maps it to 198.18.0.1 is refused by isPrivateIp).
const restoreHostChecker = stubHostChecker();

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const msg = await import('../src/crm/messaging.js');
const w21 = await import('../src/crm/inbox-w21.js');
const widgets = await import('../src/crm/chat-widget.js');
const cards = await import('../src/crm/thread-cards.js');
const hooks = await import('../src/crm/inbound-hooks.js');
const out = await import('../src/crm/email-out.js');
const wf = await import('../src/crm/workflows.js');
const team = await import('../src/field/team.js');
const rules = await import('../src/crm/inbox-rules-w21.js');
const mailbox = await import('../src/crm/personal-mailbox.js');
const { cleanMailbox } = mailbox;

let app; let sent = [];
const fake = async (m) => { sent.push(m); return { sent: true, response: '250 2.0.0 Ok: queued as FAKE1' }; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { restoreHostChecker(); out.setTransport(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; out.setTransport(fake, { configured: true }); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  return { workspaceId, userId, projectId, role, b, read, act, must, scope: { workspaceId, projectId, userId, role } };
}
async function tenant(name = 'owner') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${name}${seq}@example.com`, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  await q('UPDATE users SET name=? WHERE id=?', [`Olivia Owner ${seq}`, userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w21-${seq}.example`]);
  return member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner' });
}
async function addUser(t, role, name, permissions = null) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  if (permissions) { const fr = await team.createRole(t.scope, { name: `Role ${seq}`, permissions }); await team.setUserRole(t.scope, { user_id: id, role_id: fr.id }); }
  return member({ workspaceId: t.workspaceId, userId: id, projectId: t.projectId, role });
}
async function secondProject(t) {
  seq += 1;
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w21b-${seq}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: t.role });
}
const phone = () => `859-555-${String(1000 + seq++).slice(-4)}`;
async function contact(t, name, { owner = null, email = null } = {}) {
  const c = await t.must('contacts', { action: 'create', name, email: email ?? `${name.toLowerCase().replace(/\W+/g, '.')}@rankhub-fixtures.com`, phone: phone() });
  if (owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [owner, c.id]);
  return c;
}
// A conversation with one message from the contact.
async function convo(t, name, channel = 'sms', opts = {}) {
  const c = await contact(t, name, opts);
  // Website chat threads are made by the widget, not by hand: this one is inserted the way the widget does.
  const v = channel === 'chat'
    ? { id: Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'chat')", [t.workspaceId, t.projectId, c.id])).insertId) }
    : await t.must('conversations', { action: 'open', contact_id: c.id, channel });
  await t.must('conversations', { action: 'log-inbound', conversation_id: v.id, body: `Hello from ${name}`, subject: channel === 'email' ? 'Roof' : '' });
  return { contact: c, id: v.id };
}
const upload = (filename, mimetype, buffer = Buffer.from('fixture-bytes')) => ({ upload: true, filename, mimetype, buffer });
const status = async (id) => (await one('SELECT status, assigned_to, deleted_at, starred FROM crm_conversations WHERE id=?', [id]));
const listIds = async (scope, opts = {}) => (await msg.listConversations(scope, opts)).map((c) => Number(c.id)).sort((a, b) => a - b);

// ---------------- list filters, sort, bulk actions (GHL-039) ----------------
test('bulk actions: read, unread, assign, close, reopen, follow, delete and restore; deleting is for owners and admins and hides, never drops', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep'); const admin = await addUser(t, 'admin', 'Ada Admin');
  const a = await convo(t, 'Amy'); const b = await convo(t, 'Bo'); const c = await convo(t, 'Cy');
  await t.must('conversations', { action: 'bulk', op: 'close', ids: `${a.id},${b.id}` });
  assert.deepEqual([(await status(a.id)).status, (await status(b.id)).status, (await status(c.id)).status], ['closed', 'closed', 'open']);
  await t.must('conversations', { action: 'bulk', op: 'reopen', ids: String(a.id) });
  assert.equal((await status(a.id)).status, 'open');
  assert.equal((await t.must('conversations', { action: 'bulk', op: 'assign', ids: `${a.id},${c.id}`, assigned_to: String(m.userId) })).changed, 2);
  assert.equal((await status(a.id)).assigned_to, m.userId);
  await t.must('conversations', { action: 'bulk', op: 'assign', ids: String(a.id), assigned_to: '' });
  assert.equal((await status(a.id)).assigned_to, null);
  const bad = await t.act('conversations', { action: 'bulk', op: 'assign', ids: String(a.id), assigned_to: '999999' });
  assert.equal(bad.statusCode, 400);
  assert.deepEqual(await listIds(t.scope, { filter: 'unread' }), [a.id, c.id].sort((x, y) => x - y));
  await t.must('conversations', { action: 'bulk', op: 'read', ids: `${a.id},${c.id}` });
  assert.deepEqual(await listIds(t.scope, { filter: 'unread' }), []);
  await t.must('conversations', { action: 'bulk', op: 'unread', ids: String(c.id) });
  assert.deepEqual(await listIds(t.scope, { filter: 'unread' }), [c.id]);
  await t.must('conversations', { action: 'bulk', op: 'follow', ids: `${a.id},${c.id}` });
  assert.equal((await q('SELECT * FROM crm_conversation_followers WHERE user_id=?', [t.userId])).length, 2);
  await t.must('conversations', { action: 'bulk', op: 'unfollow', ids: String(a.id) });
  assert.deepEqual((await q('SELECT conversation_id FROM crm_conversation_followers WHERE user_id=?', [t.userId])).map((r) => Number(r.conversation_id)), [c.id]);
  // delete: a plain member is refused; an admin hides it; it is still in the database and comes back when the contact writes again or an admin restores it
  assert.equal((await m.act('conversations', { action: 'bulk', op: 'delete', ids: String(c.id) })).statusCode, 403);
  assert.equal((await status(c.id)).deleted_at, null);
  await admin.must('conversations', { action: 'bulk', op: 'delete', ids: String(c.id) });
  assert.notEqual((await status(c.id)).deleted_at, null);
  assert.ok(!(await listIds(t.scope, {})).includes(c.id), 'a deleted thread is not listed');
  assert.deepEqual(await listIds(admin.scope, { filter: 'deleted' }), [c.id]);
  assert.deepEqual(await listIds(m.scope, { filter: 'deleted' }), [], 'a member never sees the deleted list');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE conversation_id=?', [c.id])).n), 1, 'the messages are still there');
  await admin.must('conversations', { action: 'bulk', op: 'restore', ids: String(c.id) });
  assert.equal((await status(c.id)).deleted_at, null);
  await admin.must('conversations', { action: 'bulk', op: 'delete', ids: String(c.id) });
  const again = await t.must('conversations', { action: 'open', contact_id: c.contact.id, channel: 'sms' });
  assert.equal(again.existed, true); assert.equal((await status(c.id)).deleted_at, null, 'opening the thread restores it');
});

test('filter groups, last-message direction, follower, mention and sort', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep');
  const a = await convo(t, 'Zed Sms', 'sms'); const b = await convo(t, 'Amy Email', 'email'); const c = await convo(t, 'Moe Chat', 'chat');
  await t.must('conversations', { action: 'draft', conversation_id: b.id, subject: 'Re: Roof', body: 'We can come Tuesday' }); // our draft is the latest on b
  const ids = (r) => r.map(Number).sort((x, y) => x - y);
  assert.deepEqual(await listIds(t.scope, { conds: 'channel:sms;channel:email', match: 'any' }), ids([a.id, b.id]));
  assert.deepEqual(await listIds(t.scope, { conds: 'channel:sms;channel:email', match: 'all' }), [], 'both at once is nothing');
  assert.deepEqual(await listIds(t.scope, { conds: 'channel:sms;unread:1', match: 'all' }), [a.id]);
  assert.deepEqual(await listIds(t.scope, { direction: 'in' }), ids([a.id, c.id]));
  assert.deepEqual(await listIds(t.scope, { direction: 'out' }), [b.id]);
  await q('INSERT INTO crm_conversation_followers (conversation_id, user_id, workspace_id, project_id) VALUES (?,?,?,?)', [b.id, t.userId, t.workspaceId, t.projectId]);
  assert.deepEqual(await listIds(t.scope, { follower: 'me' }), [b.id]);
  assert.deepEqual(await listIds(m.scope, { follower: 'me' }), [], 'following is per person');
  const note = await q("SELECT id FROM crm_messages WHERE conversation_id=? LIMIT 1", [c.id]);
  await q('INSERT INTO crm_message_mentions (message_id, user_id, conversation_id, workspace_id, project_id) VALUES (?,?,?,?,?)', [note[0].id, m.userId, c.id, t.workspaceId, t.projectId]);
  assert.deepEqual(await listIds(m.scope, { mention: 'me' }), [c.id]); assert.deepEqual(await listIds(t.scope, { mention: 'me' }), []);
  await t.must('conversations', { action: 'bulk', op: 'close', ids: String(a.id) });
  assert.deepEqual(await listIds(t.scope, { conds: 'status:closed' }), [a.id], 'a status condition replaces the open-only default');
  assert.deepEqual(await listIds(t.scope, {}), ids([b.id, c.id]));
  await t.must('conversations', { action: 'bulk', op: 'reopen', ids: String(a.id) });
  const names = async (sort) => (await msg.listConversations(t.scope, { sort })).map((r) => r.contact_name);
  assert.deepEqual(await names('name'), ['Amy Email', 'Moe Chat', 'Zed Sms']);
  assert.deepEqual((await names('oldest')).reverse(), await names('newest'));
  const page = await t.read('conversations', '&conds=channel:sms&sort=name');
  assert.deepEqual(page.extra.conversations.map((r) => r.contact_name), ['Zed Sms'], 'the page takes the same filters');
  const three = await t.read('conversations', '&cond_f_1=channel&cond_v_1=chat&cond_f_2=channel&cond_v_2=sms&match=any');
  assert.equal(three.extra.conversations.length, 2, 'the three condition rows on the page');
  const view = await t.must('conversations', { action: 'save-view', name: 'Their turn', filter: 'all', direction: 'in', conds: 'channel:sms', match: 'any', sort: 'name' });
  const v = await t.read('conversations', `&view=${view.id}`);
  assert.deepEqual([v.extra.direction, v.extra.conds, v.extra.sort], ['in', 'channel:sms', 'name'], 'a saved view keeps the new filters');
});

test('bulk actions and lists: another workspace and another project of the same workspace reach nothing', async () => {
  const t = await tenant(); const other = await tenant('other'); const p2 = await secondProject(t);
  const a = await convo(t, 'Amy');
  const foreign = await other.act('conversations', { action: 'bulk', op: 'close', ids: String(a.id) });
  assert.equal(foreign.statusCode, 404);
  const sibling = await p2.act('conversations', { action: 'bulk', op: 'close', ids: String(a.id) });
  assert.equal(sibling.statusCode, 404);
  assert.equal((await status(a.id)).status, 'open');
  assert.deepEqual(await listIds(other.scope, {}), []); assert.deepEqual(await listIds(p2.scope, {}), []);
  assert.equal((await other.act('conversations', { action: 'follow', conversation_id: a.id, follow: '1' })).statusCode, 404);
  assert.equal((await other.act('conversations', { action: 'append-inbound', contact_id: a.contact.id, channel: 'sms', body: 'x' })).statusCode, 404);
  await assert.rejects(() => msg.readConversation(other.scope, a.id), (e) => e.statusCode === 404);
});

test('a login limited to my contacts and deals sees only its contacts\' conversations: list, search, thread, bulk, files, filters', async () => {
  const t = await tenant();
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const mine = await convo(t, 'Mine Owned', 'email', { owner: rep.userId });
  const other = await convo(t, 'Other Person', 'email');
  const draft = await msg.saveDraft(t.scope, { conversation_id: other.id, subject: 'Quote', body: 'See attached', attachments: [upload('quote.pdf', 'application/pdf')] });
  const file = (await q('SELECT id FROM crm_message_files WHERE message_id=?', [draft.id]))[0];
  assert.deepEqual(await listIds(rep.scope, {}), [mine.id]); assert.deepEqual(await listIds(t.scope, {}), [mine.id, other.id].sort((x, y) => x - y));
  for (const opts of [{ search: 'Other' }, { search: 'Hello from Other' }, { conds: 'channel:email', match: 'any' }, { filter: 'unread' }, { sort: 'name' }, { direction: 'in' }]) assert.ok(!(await listIds(rep.scope, opts)).includes(other.id), JSON.stringify(opts));
  await assert.rejects(() => msg.readConversation(rep.scope, other.id), (e) => e.statusCode === 404);
  await assert.rejects(() => msg.saveDraft(rep.scope, { conversation_id: other.id, subject: 's', body: 'b' }), (e) => e.statusCode === 404);
  await assert.rejects(() => msg.addNote(rep.scope, { conversation_id: other.id, body: 'n' }), (e) => e.statusCode === 404);
  await assert.rejects(() => msg.appendInbound(rep.scope, { contact_id: other.contact.id, channel: 'sms', body: 'x' }), (e) => e.statusCode === 404);
  await assert.rejects(() => w21.bulkConversations(rep.scope, { op: 'close', ids: [other.id] }), (e) => e.statusCode === 404);
  const mixed = await w21.bulkConversations(rep.scope, { op: 'close', ids: [mine.id, other.id] });
  assert.deepEqual([mixed.changed, mixed.skipped], [1, 1]); assert.equal((await status(other.id)).status, 'open'); assert.equal((await status(mine.id)).status, 'closed');
  const page = await rep.read('conversations', `&c=${other.id}`);
  assert.equal(page.extra.thread, undefined, 'the thread of somebody else\'s contact does not open'); assert.ok(page.extra.conversations.every((r) => r.id !== other.id));
  assert.equal((await rep.b.get(`/crm/conversations/file/${file.id}?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await t.b.get(`/crm/conversations/file/${file.id}?project=${t.projectId}`)).statusCode, 200);
  assert.equal((await rep.read('conversations', '&tab=team')).extra.chats.length, 0, 'team chat has no contact data, so it still works');
});

// ---------------- the thread: first unread, source, cards (D-A2-049, D-A2-050, GHL-044, GHL-045) ----------------
test('opening a thread reports where this person had read up to, and the first unread message', async () => {
  const t = await tenant(); const a = await convo(t, 'Amy');
  await t.must('conversations', { action: 'log-inbound', conversation_id: a.id, body: 'second' });
  const first = await msg.readConversation(t.scope, a.id);
  assert.equal(first.prevReadId, 0); assert.equal(first.firstUnreadId, first.messages[0].id);
  const second = await msg.readConversation(t.scope, a.id);
  assert.equal(second.prevReadId, first.messages[1].id); assert.equal(second.firstUnreadId, null);
  await t.must('conversations', { action: 'log-inbound', conversation_id: a.id, body: 'third' });
  const third = await msg.readConversation(t.scope, a.id, { markRead: false });
  assert.equal(third.firstUnreadId, third.messages[2].id);
  const html = await t.b.get(`/crm/conversations?project=${t.projectId}&c=${a.id}`);
  assert.equal(html.statusCode, 200);
});

test('every message says where it came from: a person, the website chat, a webhook, the API', async () => {
  const t = await tenant(); const a = await convo(t, 'Amy');
  const m1 = (await q('SELECT source_type FROM crm_messages WHERE conversation_id=?', [a.id]))[0];
  assert.equal(m1.source_type, 'person');
  const d = await t.must('conversations', { action: 'draft', conversation_id: a.id, body: 'hi' });
  assert.equal((await one('SELECT source_type FROM crm_messages WHERE id=?', [d.id])).source_type, 'person');
  const viaApi = await msg.saveDraft({ ...t.scope, via: 'api' }, { conversation_id: a.id, body: 'from a script' });
  assert.equal((await one('SELECT source_type FROM crm_messages WHERE id=?', [viaApi.id])).source_type, 'api');
  const read = await msg.readConversation(t.scope, a.id);
  assert.ok(read.messages.every((x) => typeof x.source === 'string'));
  assert.equal(read.messages.find((x) => x.id === viaApi.id).source, 'Added through the API');
});

test('thread cards: an invoice, a do-not-disturb change with who made it, form answers with the form\'s labels; money only with money access', async () => {
  const t = await tenant(); const a = await convo(t, 'Amy', 'email', { email: 'amy@rankhub-fixtures.com' });
  await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, public_token) VALUES (?,?,'invoice','INV-1','draft',?,12345,?)", [t.workspaceId, t.projectId, a.contact.id, 'f'.repeat(32)]);
  await t.must('conversations', { action: 'consent', conversation_id: a.id, contact_id: a.contact.id, channel: 'email', status: 'revoked', source: 'Asked by phone', suppressed: '1' });
  const stage = (await q('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE p.project_id=? LIMIT 1', [t.projectId]).catch(() => []))[0];
  const form = await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields) VALUES (?,?,?,?,?,?)', ['e'.repeat(64), t.workspaceId, t.projectId, 'Roof quiz', stage?.id || 1, JSON.stringify([{ key: 'age', label: 'How old is the roof?' }])]);
  await q('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, answers) VALUES (?,?,?,?,?,?,?,?)', [form.insertId, t.workspaceId, t.projectId, 'k'.repeat(36), 'h'.repeat(64), a.contact.id, null, JSON.stringify({ age: '18 years' })]);
  const full = await cards.threadCards(t.scope, a.contact, { canMoney: true });
  const types = full.map((c) => c.type).sort(); assert.deepEqual(types, ['dnd', 'form', 'invoice']);
  assert.match(full.find((c) => c.type === 'invoice').lines.join(' '), /123\.45/);
  assert.ok(full.find((c) => c.type === 'invoice').links.some((l) => /doc=\d+/.test(l.href)), 'open / send the invoice from the thread');
  assert.match(full.find((c) => c.type === 'dnd').lines.join(' '), /By Olivia Owner/);
  assert.deepEqual(full.find((c) => c.type === 'form').answers, [{ label: 'How old is the roof?', value: '18 years' }]);
  const noMoney = await cards.threadCards(t.scope, a.contact, { canMoney: false });
  assert.ok(!JSON.stringify(noMoney.find((c) => c.type === 'invoice')).includes('123.45')); assert.deepEqual(noMoney.find((c) => c.type === 'invoice').links, []);
  const other = await tenant('other'); const hidden = await cards.threadCards(other.scope, a.contact, { canMoney: true });
  assert.ok(!hidden.some((c) => ['invoice', 'dnd', 'form'].includes(c.type) && c.title !== 'No invoice yet'), 'another workspace sees none of it');
  const thread = (await t.read('conversations', `&c=${a.id}`)).extra.thread;
  assert.ok(thread.cards.length >= 3);
});

// ---------------- composer: CC / BCC, attachments, limits (GHL-027, D-A2-002) ----------------
async function emailReady(t, name = 'Jamie Lee') {
  const c = await t.must('contacts', { action: 'create', name, email: 'jamie@rankhub-fixtures.com' });
  await t.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed estimate' });
  const v = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  await t.b.post(`/crm/email-settings?format=json&project=${t.projectId}`, { action: 'save-email-settings', quiet_start: '00:00', quiet_end: '00:00', outbound_email: '1', email_daily_cap: '50' });
  return { contact: c, id: v.id };
}
test('email with CC, BCC and attachments: stored on the draft, sent to every address, files arrive as attachments', async () => {
  const t = await tenant(); const e = await emailReady(t);
  const pdf = Buffer.from('%PDF-1.4 fixture');
  const d = await msg.saveDraft(t.scope, { conversation_id: e.id, subject: 'Quote', body: 'Attached', cc: 'Boss@rankhub-fixtures.com, sales@rankhub-fixtures.com', bcc: 'files@rankhub-fixtures.com', attachments: [upload('quote.pdf', 'application/pdf', pdf), upload('roof.png', 'image/png')] });
  const row = await one('SELECT cc, bcc FROM crm_messages WHERE id=?', [d.id]);
  assert.deepEqual([row.cc, row.bcc], ['boss@rankhub-fixtures.com, sales@rankhub-fixtures.com', 'files@rankhub-fixtures.com']);
  assert.equal((await q('SELECT * FROM crm_message_files WHERE message_id=?', [d.id])).length, 2);
  const r = await out.deliver(t.workspaceId, d.id, { fromJob: true });
  assert.equal(r.status, 'sent', JSON.stringify(r));
  assert.deepEqual(sent[0].cc, ['boss@rankhub-fixtures.com', 'sales@rankhub-fixtures.com']); assert.deepEqual(sent[0].bcc, ['files@rankhub-fixtures.com']);
  assert.deepEqual(sent[0].attachments.map((a) => a.filename), ['quote.pdf', 'roof.png']); assert.ok(sent[0].attachments[0].content.equals(pdf));
  const thread = await msg.readConversation(t.scope, e.id);
  const shown = thread.messages.find((x) => x.id === d.id); assert.deepEqual(shown.files.map((f) => f.name), ['quote.pdf', 'roof.png']);
  const dl = await t.b.get(`/crm/conversations/file/${shown.files[0].id}?project=${t.projectId}`);
  assert.equal(dl.statusCode, 200); assert.equal(dl.headers['content-type'], 'application/pdf'); assert.match(dl.headers['content-disposition'], /^attachment;/); assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  const anon = await app.inject({ method: 'GET', url: `/crm/conversations/file/${shown.files[0].id}?project=${t.projectId}` });
  assert.ok([301, 302, 303, 401].includes(anon.statusCode), 'signed in only');
  const other = await tenant('other');
  assert.equal((await other.b.get(`/crm/conversations/file/${shown.files[0].id}?project=${other.projectId}`)).statusCode, 404);
});

test('composer limits: a bad CC address, too many files, a file too big or the wrong type for the channel, and a web page are all refused with the reason', async () => {
  const t = await tenant(); const e = await emailReady(t); const s = await convo(t, 'Sam Sms', 'sms'); const chat = await convo(t, 'Cy Chat', 'chat');
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', cc: 'ok@rankhub-fixtures.com, nope' }), (x) => x.statusCode === 400 && /CC: "nope"/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', bcc: 'x' }), (x) => /BCC/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', attachments: Array.from({ length: 11 }, (_, i) => upload(`f${i}.pdf`, 'application/pdf')) }), (x) => /up to 10/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', attachments: [upload('page.html', 'text/html')] }), (x) => /cannot be attached/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', attachments: [upload('run.exe', 'application/octet-stream')] }), (x) => /not allowed/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: e.id, subject: 's', body: 'b', attachments: [upload('liar.pdf', 'image/png')] }), (x) => x.statusCode === 400);
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: s.id, body: 'b', attachments: [upload('big.jpg', 'image/jpeg', Buffer.alloc(6 * 1048576, 1))] }), (x) => /5 MB each/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: s.id, body: 'b', attachments: [upload('doc.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')] }), (x) => /pictures .* PDFs only/.test(x.message));
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: chat.id, body: 'b', attachments: [upload('a.png', 'image/png')] }), (x) => /text only/.test(x.message));
  const okSms = await msg.saveDraft(t.scope, { conversation_id: s.id, body: 'Photo', attachments: [upload('roof.jpg', 'image/jpeg')], cc: 'ignored@rankhub-fixtures.com' });
  assert.equal((await one('SELECT cc FROM crm_messages WHERE id=?', [okSms.id])).cc, '', 'CC is email only');
  assert.equal((await q('SELECT * FROM crm_message_files WHERE message_id=?', [okSms.id])).length, 1);
  assert.equal((await q('SELECT * FROM crm_message_files WHERE workspace_id=?', [t.workspaceId])).length, 1, 'a refused draft stored no file rows');
  const empty = await msg.saveDraft(t.scope, { conversation_id: s.id, body: 'No file picked', attachments: upload('', 'application/octet-stream', Buffer.alloc(0)) });
  assert.equal((await q('SELECT * FROM crm_message_files WHERE message_id=?', [empty.id])).length, 0, 'an empty file input is not an attachment');
});

test('a text with a file gets a signed public link the provider can fetch; it works for that file only, expires, and cannot be forged', async () => {
  const t = await tenant(); const s = await convo(t, 'Sam Sms', 'sms');
  const d = await msg.saveDraft(t.scope, { conversation_id: s.id, body: 'Photo', attachments: [upload('roof.png', 'image/png', Buffer.from('png-bytes'))] });
  const f = (await q('SELECT id FROM crm_message_files WHERE message_id=?', [d.id]))[0];
  const path = w21.publicFileUrl(Number(f.id)).replace(/^https?:\/\/[^/]+/, '');
  assert.match(path, /^\/cf\/\d+\.\d+\.[A-Za-z0-9_-]{43}$/);
  const ok = await app.inject({ method: 'GET', url: path });
  assert.equal(ok.statusCode, 200); assert.equal(ok.headers['content-type'], 'image/png'); assert.equal(ok.body, 'png-bytes');
  assert.equal((await app.inject({ method: 'GET', url: path.replace(/\.[A-Za-z0-9_-]{43}$/, `.${'A'.repeat(43)}`) })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: path.replace(`/cf/${f.id}.`, `/cf/${Number(f.id) + 1}.`) })).statusCode, 404);
  const old = rules.signLink(config.sessionSecret, 'dl', Number(f.id), Math.floor(Date.now() / 1000) - 10);
  assert.equal((await app.inject({ method: 'GET', url: `/cf/${old}` })).statusCode, 410);
  const up = rules.signLink(config.sessionSecret, 'up', Number(f.id), Math.floor(Date.now() / 1000) + 600);
  assert.equal((await app.inject({ method: 'GET', url: `/cf/${up}` })).statusCode, 404, 'an upload link is not a download link');
});

// ---------------- signed upload API (D-A2-051) ----------------
test('signed-URL upload: initiate, PUT the bytes, complete, attach to a draft; every wrong turn is refused', async () => {
  const t = await tenant(); const other = await tenant('other'); const m = await addUser(t, 'member', 'Riley Rep'); const e = await emailReady(t);
  const bad = await t.act('conversations', { action: 'upload-start', channel: 'sms', filename: 'doc.docx', size: 10 }); assert.equal(bad.statusCode, 400);
  assert.equal((await t.act('conversations', { action: 'upload-start', channel: 'email', filename: 'a.pdf', size: 0 })).statusCode, 400);
  assert.equal((await t.act('conversations', { action: 'upload-start', channel: 'email', filename: 'a.pdf', size: 30 * 1048576 })).statusCode, 400, 'over the email limit');
  const start = await t.must('conversations', { action: 'upload-start', channel: 'email', filename: 'quote.pdf', size: 12, mime: 'application/pdf' });
  assert.equal(start.method, 'PUT'); assert.match(start.upload_url, /\/api\/v1\/conversations\/upload\/\d+\.\d+\.[A-Za-z0-9_-]{43}$/);
  const url = start.upload_url.replace(/^https?:\/\/[^/]+/, '');
  assert.equal((await t.act('conversations', { action: 'upload-complete', upload_id: start.upload_id })).statusCode, 409, 'complete before the bytes arrive');
  const big = await app.inject({ method: 'PUT', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(13, 1) });
  assert.equal(big.statusCode, 413, 'more than announced');
  const put = await app.inject({ method: 'PUT', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('%PDF-1 12345') });
  assert.equal(put.statusCode, 200, put.body); assert.equal(put.json().uploaded, true);
  assert.equal((await app.inject({ method: 'PUT', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('again') })).statusCode, 404, 'one upload per link');
  assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/conversations/upload/1.1234567890.${'A'.repeat(43)}`, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, 'the link takes PUT only');
  assert.equal((await m.act('conversations', { action: 'upload-complete', upload_id: start.upload_id })).statusCode, 404, 'another person cannot finish it');
  assert.equal((await other.act('conversations', { action: 'upload-complete', upload_id: start.upload_id })).statusCode, 404, 'another workspace cannot finish it');
  const done = await t.must('conversations', { action: 'upload-complete', upload_id: start.upload_id }); assert.equal(done.status, 'ready');
  assert.equal((await m.act('conversations', { action: 'draft', conversation_id: e.id, subject: 's', body: 'b', attachment_ids: String(start.upload_id) })).statusCode, 404, 'it is the starter\'s file');
  const d = await t.must('conversations', { action: 'draft', conversation_id: e.id, subject: 'Quote', body: 'Attached', attachment_ids: String(start.upload_id) });
  assert.equal((await q('SELECT message_id FROM crm_message_files WHERE id=?', [start.upload_id]))[0].message_id, d.id);
  assert.equal((await t.act('conversations', { action: 'draft', conversation_id: e.id, subject: 's', body: 'b', attachment_ids: String(start.upload_id) })).statusCode, 404, 'a file goes on one message');
  const exp = rules.signLink(config.sessionSecret, 'up', start.upload_id, Math.floor(Date.now() / 1000) - 5);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/conversations/upload/${exp}`, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('x') })).statusCode, 410);
});

// ---------------- inbound message API (GHL-049) ----------------
test('inbound message API and the inbound webhook add a message to the contact\'s thread; they only record, in their own project', async () => {
  const t = await tenant(); const p2 = await secondProject(t); const other = await tenant('other');
  const c = await t.must('contacts', { action: 'create', name: 'Amy Hook', email: 'amy.hook@rankhub-fixtures.com', phone: '859-555-0111' });
  const viaId = await t.must('conversations', { action: 'append-inbound', contact_id: c.id, channel: 'sms', body: 'Texted from my other phone' });
  const row = await one('SELECT direction, status, channel, source_type FROM crm_messages WHERE id=?', [viaId.id]);
  assert.deepEqual([row.direction, row.status, row.channel], ['inbound', 'received', 'sms']);
  const viaEmail = await msg.appendInbound(t.scope, { email: 'AMY.HOOK@rankhub-fixtures.com', channel: 'email', body: 'Replied by email', subject: 'Roof' });
  assert.equal(viaEmail.contact_id, c.id);
  const viaPhone = await msg.appendInbound(t.scope, { phone: '(859) 555-0111', channel: 'sms', body: 'By phone number' });
  assert.equal(viaPhone.contact_id, c.id);
  await assert.rejects(() => msg.appendInbound(t.scope, { channel: 'sms', body: 'x' }), (e) => e.statusCode === 400);
  await assert.rejects(() => msg.appendInbound(t.scope, { email: 'nobody@rankhub-fixtures.com', channel: 'sms', body: 'x' }), (e) => e.statusCode === 404);
  await assert.rejects(() => msg.appendInbound(p2.scope, { contact_id: c.id, channel: 'sms', body: 'x' }), (e) => e.statusCode === 404);
  await assert.rejects(() => msg.appendInbound(other.scope, { contact_id: c.id, channel: 'sms', body: 'x' }), (e) => e.statusCode === 404);
  assert.equal((await q("SELECT * FROM crm_messages WHERE direction='outbound'")).length, 0, 'nothing is sent or drafted');
  // the webhook
  const on = await hooks.createHook(t.scope, { name: 'Zapier inbox', append_message: '1' });
  const off = await hooks.createHook(t.scope, { name: 'Plain hook' });
  const post = (h, body) => app.inject({ method: 'POST', url: `/hooks/in/${h.token}`, payload: body });
  const r1 = await post(on, { email: 'amy.hook@rankhub-fixtures.com', message: 'Hello from Zapier', subject: 'Via Zap' });
  assert.equal(r1.statusCode, 200, r1.body); assert.ok(r1.json().message_id);
  const m1 = await one('SELECT channel, direction, source_type, source_name, body FROM crm_messages WHERE id=?', [r1.json().message_id]);
  assert.deepEqual([m1.channel, m1.direction, m1.source_type, m1.source_name, m1.body], ['email', 'inbound', 'webhook', 'Zapier inbox', 'Hello from Zapier']);
  assert.equal((await post(off, { email: 'amy.hook@rankhub-fixtures.com', message: 'Not recorded' })).json().message_id, undefined);
  assert.equal((await post(on, { email: 'stranger@rankhub-fixtures.com', message: 'No such contact' })).json().message_id, undefined);
  assert.equal((await post(on, { email: 'amy.hook@rankhub-fixtures.com' })).json().message_id, undefined, 'no message, nothing added');
  const hook2 = await hooks.createHook(p2.scope, { name: 'Other project', append_message: '1' });
  assert.equal((await post(hook2, { email: 'amy.hook@rankhub-fixtures.com', message: 'Wrong project' })).json().message_id, undefined, 'a hook reaches only its own project\'s contacts');
  assert.equal((await q("SELECT * FROM crm_messages WHERE body='Not recorded' OR body='Wrong project' OR body='No such contact'")).length, 0);
});

// ---------------- snippets: folders, access, search, files (GHL-035, F-127, D-A2-052) ----------------
test('snippet folders, personal and shared snippets, search, and who may change what', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep'); const m2 = await addUser(t, 'member', 'Sam Sales'); const admin = await addUser(t, 'admin', 'Ada Admin');
  const folder = await t.must('conversations', { action: 'save-folder', name: 'Leaks' });
  assert.equal((await t.act('conversations', { action: 'save-folder', name: 'Leaks' })).statusCode, 409, 'one folder name once');
  assert.equal((await m.act('conversations', { action: 'save-folder', name: 'Mine' })).statusCode, 403, 'folders are for owners and admins');
  const shared = await t.must('conversations', { action: 'save-template', name: 'Leak reply', channel: 'sms', body: 'We can fix your leak', folder_id: String(folder.id) });
  const personal = await m.must('conversations', { action: 'save-template', name: 'My opener', channel: 'sms', body: 'Hi, Riley here about the leak', shared: '0' });
  assert.deepEqual((await msg.listTemplates(m.scope)).map((x) => x.name).sort(), ['Leak reply', 'My opener']);
  assert.deepEqual((await msg.listTemplates(m2.scope)).map((x) => x.name), ['Leak reply'], 'a personal snippet is its author\'s');
  assert.deepEqual((await msg.listTemplates(admin.scope)).map((x) => x.name).sort(), ['Leak reply', 'My opener'], 'an admin sees all');
  assert.deepEqual((await msg.listTemplates(t.scope, undefined, { search: 'OPENER' })).map((x) => x.name), ['My opener']);
  assert.deepEqual((await msg.listTemplates(t.scope, undefined, { search: 'leak' })).map((x) => x.name).sort(), ['Leak reply', 'My opener'], 'the search reads the text too');
  assert.deepEqual((await msg.listTemplates(t.scope, undefined, { folder: String(folder.id) })).map((x) => x.name), ['Leak reply']);
  assert.deepEqual((await msg.listTemplates(t.scope, undefined, { folder: 'none' })).map((x) => x.name), ['My opener']);
  const row = await one('SELECT revision FROM crm_message_templates WHERE id=?', [shared.id]);
  assert.equal((await m.act('conversations', { action: 'save-template', template_id: shared.id, revision: row.revision, name: 'Hijack', channel: 'sms', body: 'x' })).statusCode, 403);
  assert.equal((await m.act('conversations', { action: 'delete-template', template_id: shared.id })).statusCode, 403);
  assert.equal((await m2.act('conversations', { action: 'save-template', template_id: personal.id, revision: 1, name: 'Hijack', channel: 'sms', body: 'x' })).statusCode, 404, 'someone else\'s personal snippet does not exist for them');
  const mine = await one('SELECT revision FROM crm_message_templates WHERE id=?', [personal.id]);
  await m.must('conversations', { action: 'save-template', template_id: personal.id, revision: mine.revision, name: 'My opener v2', channel: 'sms', body: 'Hi again', shared: '0' });
  await admin.must('conversations', { action: 'save-template', template_id: shared.id, revision: row.revision, name: 'Leak reply v2', channel: 'sms', body: 'We can fix it', folder_id: String(folder.id) });
  await t.must('conversations', { action: 'delete-folder', folder_id: folder.id });
  assert.equal((await one('SELECT folder_id FROM crm_message_templates WHERE id=?', [shared.id])).folder_id, null, 'deleting a folder keeps its snippets');
  assert.equal((await t.act('conversations', { action: 'save-template', name: 'Bad folder', channel: 'sms', body: 'x', folder_id: '999999' })).statusCode, 400);
  await m.must('conversations', { action: 'delete-template', template_id: personal.id });
  assert.equal((await q('SELECT * FROM crm_message_templates WHERE id=?', [personal.id])).length, 0);
});

test('snippets: another workspace and another project of the same workspace cannot see, change or delete them', async () => {
  const t = await tenant(); const other = await tenant('other'); const p2 = await secondProject(t);
  const s = await t.must('conversations', { action: 'save-template', name: 'Quote follow-up', channel: 'sms', body: 'Following up' });
  const f = await t.must('conversations', { action: 'save-folder', name: 'Quotes' });
  assert.deepEqual(await msg.listTemplates(other.scope), []); assert.deepEqual(await msg.listTemplates(p2.scope), []);
  assert.deepEqual(await w21.listFolders(other.scope), []); assert.deepEqual(await w21.listFolders(p2.scope), []);
  assert.equal((await other.act('conversations', { action: 'delete-template', template_id: s.id })).statusCode, 404);
  assert.equal((await p2.act('conversations', { action: 'delete-template', template_id: s.id })).statusCode, 404);
  assert.equal((await other.act('conversations', { action: 'delete-folder', folder_id: f.id })).statusCode, 404);
  assert.equal((await p2.act('conversations', { action: 'save-template', name: 'X', channel: 'sms', body: 'x', folder_id: String(f.id) })).statusCode, 400, 'a folder of another project cannot be used');
  assert.equal((await q('SELECT * FROM crm_message_templates WHERE id=?', [s.id])).length, 1);
});

test('a snippet carries files onto the draft, and a workflow draft step can use a snippet and says it came from the workflow', async () => {
  const t = await tenant();
  const snip = await msg.saveTemplate(t.scope, { name: 'Photo reply', channel: 'sms', body: 'Here is the photo', attachments: [upload('roof.png', 'image/png', Buffer.from('p'))] });
  assert.equal((await w21.snippetFiles(t.scope, snip.id)).length, 1);
  const s = await convo(t, 'Sam Sms', 'sms');
  const d = await t.must('conversations', { action: 'draft', conversation_id: s.id, body: 'Here is the photo', snippet_id: String(snip.id) });
  assert.deepEqual((await q('SELECT name FROM crm_message_files WHERE message_id=?', [d.id])).map((r) => r.name), ['roof.png']);
  const p2 = await secondProject(t);
  const c2 = await p2.must('contacts', { action: 'create', name: 'Other Project', phone: '859-555-0199' });
  const v2 = await p2.must('conversations', { action: 'open', contact_id: c2.id, channel: 'sms' });
  const d2 = await p2.must('conversations', { action: 'draft', conversation_id: v2.id, body: 'x', snippet_id: String(snip.id) });
  assert.equal((await q('SELECT * FROM crm_message_files WHERE message_id=?', [d2.id])).length, 0, 'another project\'s snippet files do not follow');
  // workflow step
  const errs = wf.stepConfigErrors({ steps: [{ id: 'a', type: 'draft_sms', config: {} }] }); assert.equal(errs.length, 1);
  assert.deepEqual(wf.stepConfigErrors({ steps: [{ id: 'a', type: 'draft_sms', config: { snippet_id: String(snip.id) } }, { id: 'b', type: 'draft_email', config: { snippet_id: '4' } }] }), []);
  const cid = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Wanda Flow', 'wanda@rankhub-fixtures.com', '859-555-0123'])).insertId;
  const flow = await wf.createWorkflow(t.scope, { name: 'Photo follow-up' });
  await wf.saveDraft(t.scope, { workflow_id: flow.id, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'draft_sms', config: { snippet_id: String(snip.id) } }] } });
  await wf.publish(t.scope, { workflow_id: flow.id });
  await wf.enrollManual(t.scope, { workflow_id: flow.id, contact_ids: String(cid) });
  for (let i = 0; i < 8; i++) { const r = await tick({ budgetMs: 10000, limit: 50 }); if (!r.ran) break; }
  const m = (await q("SELECT * FROM crm_messages WHERE workspace_id=? AND source_type='workflow'", [t.workspaceId]))[0];
  assert.ok(m, 'the step made a draft'); assert.equal(m.body, 'Here is the photo'); assert.equal(m.source_name, 'Photo follow-up');
  assert.deepEqual((await q('SELECT name FROM crm_message_files WHERE message_id=?', [m.id])).map((r) => r.name), ['roof.png']);
  const shown = (await msg.readConversation(t.scope, m.conversation_id)).messages.find((x) => x.id === m.id);
  assert.equal(shown.source, 'Sent by workflow "Photo follow-up"');
});

test('GHL-531: workflow email from a saved snippet keeps its attachment and never queues sending', async task => {
  const original = config.crm.workflowEmailSend;
  task.after(() => { config.crm.workflowEmailSend = original; });
  const t = await tenant();
  const recipient = await contact(t, 'Workflow Recipient');
  const snippet = await msg.saveTemplate(t.scope, {
    name: 'Roof inspection packet', channel: 'email', subject: 'Roof inspection packet', body: 'The packet is ready.',
    attachments: [upload('packet.pdf', 'application/pdf', Buffer.from('%PDF-fixture'))],
  });
  const { tx } = await import('../src/crm/store.js');
  const { setOutboundEmail } = await import('../src/crm/doc-email.js');
  config.crm.workflowEmailSend = true;
  await setOutboundEmail(t.scope, true);
  const step = { id: 'draft', type: 'draft_email', config: { snippet_id: String(snippet.id) } };
  const run = { id: 1, seq: 0, workspace_id: t.workspaceId, project_id: t.projectId, contact_id: recipient.id };
  const result = await tx(db => wf.executeStep(db, t.scope, run, step, { steps: [step] }));
  assert.equal(result.outcome, 'blocked');
  const draft = await one('SELECT id, status, subject, body FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel=?', [t.workspaceId, t.projectId, 'email']);
  assert.equal(draft.status, 'blocked');
  assert.equal(draft.subject, 'Roof inspection packet');
  assert.equal(draft.body, 'The packet is ready.');
  assert.deepEqual((await q('SELECT name FROM crm_message_files WHERE message_id=?', [draft.id])).map(f => f.name), ['packet.pdf']);
  assert.equal((await q('SELECT id FROM jobs WHERE workspace_id=? AND type=?', [t.workspaceId, out.SEND_JOB])).length, 0);
  assert.deepEqual(sent, []);
});

// ---------------- team chat (GHL-038) ----------------
test('team chat: direct chats are one per pair, only members read or write, messages notify the others, unread clears when read', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep'); const third = await addUser(t, 'member', 'Sam Sales'); const viewer = await addUser(t, 'viewer', 'Vic Viewer');
  const other = await tenant('other'); const p2 = await secondProject(t);
  const chat = await t.must('conversations', { action: 'chat-open', user_id: m.userId });
  assert.equal((await m.must('conversations', { action: 'chat-open', user_id: t.userId })).id, chat.id, 'one chat per pair, from either side');
  assert.equal((await t.act('conversations', { action: 'chat-open', user_id: t.userId })).statusCode, 400);
  assert.equal((await t.act('conversations', { action: 'chat-open', user_id: 999999 })).statusCode, 404);
  await t.must('conversations', { action: 'chat-send', chat_id: chat.id, body: 'Can you call the Lee roof job?' });
  assert.equal((await q("SELECT * FROM crm_notifications WHERE user_id=? AND kind='message_received'", [m.userId])).length, 1);
  assert.equal((await q('SELECT * FROM crm_notifications WHERE user_id=?', [t.userId])).length, 0, 'not the sender');
  assert.equal((await w21.listChats(m.scope))[0].unread, true);
  assert.equal((await w21.chatUnreadCount(m.scope)), 1);
  const page = await m.read('conversations', `&tab=team&chat=${chat.id}`);
  assert.equal(page.extra.chat.messages.length, 1); assert.equal(page.extra.chat.messages[0].body, 'Can you call the Lee roof job?');
  assert.equal((await w21.listChats(m.scope))[0].unread, false, 'opening it marks it read');
  assert.equal((await w21.listChats(third.scope)).length, 0);
  for (const who of [third, other, p2]) await assert.rejects(() => w21.readChat(who.scope, chat.id), (e) => e.statusCode === 404);
  for (const who of [third, other, p2]) await assert.rejects(() => w21.sendChatMessage(who.scope, { chat_id: chat.id, body: 'sneaky' }), (e) => e.statusCode === 404);
  assert.equal((await q('SELECT * FROM crm_team_chat_messages')).length, 1);
  await assert.rejects(() => w21.sendChatMessage(t.scope, { chat_id: chat.id, body: '   ' }), (e) => e.statusCode === 400);
  await assert.rejects(() => w21.sendChatMessage(t.scope, { chat_id: chat.id, body: 'x'.repeat(4001) }), (e) => e.statusCode === 400);
  const html = await t.must('conversations', { action: 'chat-send', chat_id: chat.id, body: '<img src=x onerror=alert(1)>' });
  const rendered = await t.b.get(`/crm/conversations?project=${t.projectId}&tab=team&chat=${chat.id}`);
  assert.ok(!rendered.body.includes('<img src=x onerror'), 'chat text is escaped'); assert.ok(html.id);
  const vchat = await t.must('conversations', { action: 'chat-open', user_id: viewer.userId });
  await assert.rejects(() => w21.sendChatMessage(viewer.scope, { chat_id: vchat.id, body: 'hi' }), (e) => e.statusCode === 403);
  assert.equal((await w21.readChat(viewer.scope, vchat.id)).messages.length, 0, 'a viewer can read');
});

test('team chat groups: members only, the creator or an admin adds people, anyone can leave and then cannot read', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep'); const s = await addUser(t, 'member', 'Sam Sales'); const n = await addUser(t, 'member', 'Nia New');
  const g = await t.must('conversations', { action: 'chat-group', name: 'Roof crew', member_ids: [m.userId, s.userId] });
  assert.equal((await t.act('conversations', { action: 'chat-group', name: 'Alone', member_ids: [] })).statusCode, 400);
  assert.equal((await t.act('conversations', { action: 'chat-group', name: '', member_ids: [m.userId] })).statusCode, 400);
  assert.equal((await t.act('conversations', { action: 'chat-group', name: 'Ghost', member_ids: [999999] })).statusCode, 404);
  assert.equal((await w21.listChats(m.scope))[0].title, 'Roof crew');
  assert.equal((await m.act('conversations', { action: 'chat-add', chat_id: g.id, user_id: n.userId })).statusCode, 403, 'a member who did not make the group cannot add');
  await t.must('conversations', { action: 'chat-add', chat_id: g.id, user_id: n.userId });
  assert.equal((await w21.readChat(n.scope, g.id)).members.length, 4);
  await m.must('conversations', { action: 'chat-leave', chat_id: g.id });
  await assert.rejects(() => w21.readChat(m.scope, g.id), (e) => e.statusCode === 404);
  const direct = await t.must('conversations', { action: 'chat-open', user_id: s.userId });
  assert.equal((await t.act('conversations', { action: 'chat-add', chat_id: direct.id, user_id: n.userId })).statusCode, 400, 'a direct chat stays two people');
  assert.equal((await s.act('conversations', { action: 'chat-leave', chat_id: direct.id })).statusCode, 400);
});

// ---------------- website chat widget ----------------
async function widgetFixture(t, extra = {}) {
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','roof_age','Roof age','text')", [t.workspaceId, t.projectId]);
  const w = await widgets.saveWidget(t.scope, { name: 'Main site', greeting: 'Hi', color: '#112233', mode: 'chat', ...extra });
  return w;
}
test('widget settings: saved, validated, kept when an edit does not mention them; the script carries the pre-chat field labels and the hours', async () => {
  const t = await tenant(); const w = await widgetFixture(t);
  await widgets.saveWidget(t.scope, { widget_id: w.id, name: 'Main site', greeting: 'Hi', color: '#112233', enabled: '1', settings_form: '1', office_on: '1', office_tz: 'America/New_York', office_mon: '09:00-17:00', offline_message: 'Back soon', intro: 'Welcome', thanks: 'Thanks!', sms_phone: '859-555-0142', form_fields: 'roof_age', sound: '1', ga4: '1' });
  let list = await widgets.listWidgets(t.scope);
  assert.deepEqual([list[0].w21.office.on, list[0].w21.office.days.mon, list[0].w21.fields, list[0].w21.sound, list[0].w21.ga4], [true, '09:00-17:00', ['roof_age'], true, true]);
  await widgets.saveWidget(t.scope, { widget_id: w.id, name: 'Main site renamed', greeting: 'Hi', color: '#112233', enabled: '1' });
  list = await widgets.listWidgets(t.scope); assert.equal(list[0].name, 'Main site renamed'); assert.equal(list[0].w21.office.on, true, 'an edit without the new settings keeps them');
  const bad = [{ office_on: '1' }, { office_tz: 'Nope/Zone' }, { form_fields: 'not_a_field' }, { form_fields: 'a,b,c,d,e,f' }, { facebook_url: 'http://facebook.com/x' }, { intro: 'x'.repeat(201) }];
  for (const b of bad) await assert.rejects(() => widgets.saveWidget(t.scope, { widget_id: w.id, name: 'x', greeting: 'Hi', color: '#112233', settings_form: '1', ...b }), (e) => e.statusCode === 400, JSON.stringify(b));
  const js = await app.inject({ method: 'GET', url: `/wc/${w.token}/widget.js` });
  assert.equal(js.statusCode, 200); assert.match(js.body, /Roof age/); assert.match(js.body, /function officeOpen/); assert.match(js.body, /Welcome/);
  const viaTool = await t.act('conversations', { action: 'save-widget', tab: 'settings', widget_id: w.id, name: 'Via page', greeting: 'Hi', color: '#112233', enabled: '1', settings_form: '1', office_tz: 'Nope/Zone' });
  assert.equal(viaTool.statusCode, 400);
  const member = await addUser(t, 'member', 'Riley Rep');
  assert.equal((await member.act('conversations', { action: 'save-widget', name: 'Mine', greeting: 'Hi', color: '#112233' })).statusCode, 403, 'owner or admin');
  const preset = await t.must('conversations', { action: 'widget-preset', preset: 'quote' });
  assert.equal((await widgets.listWidgets(t.scope)).find((x) => x.id === preset.id).mode, 'email_sms');
  assert.equal((await t.act('conversations', { action: 'widget-preset', preset: 'nope' })).statusCode, 400);
  const other = await tenant('other'); assert.deepEqual(await widgets.listWidgets(other.scope), []);
  await assert.rejects(() => widgets.saveWidget(other.scope, { widget_id: w.id, name: 'Steal', greeting: 'Hi', color: '#112233' }), (e) => e.statusCode === 404);
});

test('visitor messages: pre-chat custom fields land on the new contact (only the asked-for keys), and the message says it came from the widget', async () => {
  const t = await tenant(); const w = await widgetFixture(t, {});
  await widgets.saveWidget(t.scope, { widget_id: w.id, name: 'Main site', greeting: 'Hi', color: '#112233', enabled: '1', settings_form: '1', form_fields: 'roof_age' });
  const r = await widgets.receiveVisitorMessage(w.token, undefined, { body: 'Do you fix flat roofs?', name: 'Vic Visitor', fields: { roof_age: ' 20 <b>years</b> ', other_key: 'ignored' }, form: true }, { ip: '10.0.0.1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const vals = await q('SELECT f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.workspace_id=?', [t.workspaceId]);
  assert.deepEqual(vals.map((v) => v.field_key), ['roof_age'], 'only the key the widget asks for');
  assert.ok(!/[<>]/.test(vals[0].value_text) && /20/.test(vals[0].value_text), 'plain text only');
  const m = (await q("SELECT source_type, source_name FROM crm_messages WHERE direction='inbound' AND workspace_id=?", [t.workspaceId]))[0];
  assert.deepEqual([m.source_type, m.source_name], ['widget', 'Main site']);
  assert.equal((await q("SELECT * FROM crm_chat_events WHERE kind='form'")).length, 1);
});

test('likely bots and surges are held for review, not dropped; release delivers them, dismiss discards; nobody else can touch them', async () => {
  const t = await tenant(); const w = await widgetFixture(t); const other = await tenant('other'); const p2 = await secondProject(t);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=?', [t.workspaceId])).n);
  const hp = await widgets.receiveVisitorMessage(w.token, undefined, { body: 'cheap roofs', name: 'Bot', website: 'http://spam.example' }, { ip: '10.0.0.2' });
  assert.deepEqual([hp.status, hp.body], [200, { ok: true }], 'the sender sees the same answer a delivered message gets');
  await widgets.receiveVisitorMessage(w.token, undefined, { body: 'http://a.example http://b.example http://c.example' }, { ip: '10.0.0.3' });
  await widgets.receiveVisitorMessage(w.token, undefined, { body: 'We had a hail storm', name: 'Real Surge Person' }, { ip: '10.0.0.4', surge: true });
  const held = await w21.listFlagged(t.scope); assert.deepEqual(held.map((h) => h.reason).sort(), ['honeypot', 'links', 'surge']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=?', [t.workspaceId])).n), before, 'nothing reached the inbox');
  assert.deepEqual(await w21.listFlagged(other.scope), []); assert.deepEqual(await w21.listFlagged(p2.scope), []);
  assert.deepEqual(await widgets.dismissFlagged(other.scope, { ids: [held[0].id] }), { dismissed: 0 }); assert.deepEqual(await widgets.releaseFlagged(p2.scope, { ids: [held[0].id] }), { released: 0, held_still: 0 });
  assert.equal((await w21.listFlagged(t.scope)).length, 3);
  const surge = held.find((h) => h.reason === 'surge');
  const rel = await widgets.releaseFlagged(t.scope, { reason: 'surge' }); assert.equal(rel.released, 1);
  assert.equal((await w21.listFlagged(t.scope, 'released')).length, 1);
  const conv = (await q("SELECT c.name FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id WHERE v.channel='chat' AND v.workspace_id=?", [t.workspaceId]));
  assert.deepEqual(conv.map((c) => c.name), ['Real Surge Person']); assert.ok(surge.id);
  assert.deepEqual(await widgets.releaseFlagged(t.scope, { reason: 'surge' }), { released: 0, held_still: 0 }, 'a released message is not released twice');
  const dis = await t.must('conversations', { action: 'dismiss-flagged', reason: 'honeypot' }); assert.equal(dis.dismissed, 1);
  await assert.rejects(() => widgets.releaseFlagged(t.scope, {}), (e) => e.statusCode === 400);
  const member = await addUser(t, 'member', 'Riley Rep');
  assert.equal((await member.act('conversations', { action: 'release-flagged', reason: 'links' })).statusCode, 403);
  assert.equal((await w21.listFlagged(t.scope)).length, 1);
});

test('widget Insights: page loads and opens are counted per widget, chats and answered ones come from the inbox; events are checked like messages', async () => {
  const t = await tenant(); const w = await widgetFixture(t, { allowed_origins: 'site.example' }); const other = await tenant('other');
  assert.equal((await widgets.recordWidgetEvent(w.token, 'https://site.example', 'load')).status, 200); assert.equal((await widgets.recordWidgetEvent(w.token, 'https://site.example', 'load')).status, 200);
  assert.equal((await widgets.recordWidgetEvent(w.token, 'https://site.example', 'open')).status, 200);
  assert.equal((await widgets.recordWidgetEvent(w.token, 'https://evil.example', 'load')).status, 403);
  assert.equal((await widgets.recordWidgetEvent(w.token, 'https://site.example', 'hack')).status, 400);
  assert.equal((await widgets.recordWidgetEvent('f'.repeat(32), 'https://site.example', 'load')).status, 404);
  const route = await app.inject({ method: 'POST', url: `/wc/${w.token}/event`, headers: { origin: 'https://site.example', 'content-type': 'application/json' }, payload: { kind: 'open' } });
  assert.equal(route.statusCode, 200); assert.equal(route.headers['access-control-allow-origin'], 'https://site.example');
  const a = await widgets.receiveVisitorMessage(w.token, 'https://site.example', { body: 'Question one' }, { ip: '10.1.0.1' });
  await widgets.receiveVisitorMessage(w.token, 'https://site.example', { body: 'Question two' }, { ip: '10.1.0.2' });
  const convId = (await one("SELECT id FROM crm_conversations WHERE channel='chat' AND workspace_id=? ORDER BY id LIMIT 1", [t.workspaceId])).id;
  await msg.sendChatReply(t.scope, { conversation_id: convId, body: 'Yes we do' });
  const ins = (await w21.widgetInsights(t.scope, 30)).widgets[0];
  assert.deepEqual([ins.loads, ins.opens, ins.chats, ins.answered], [2, 2, 2, 1]); assert.ok(ins.avg_response_seconds >= 0);
  assert.deepEqual((await w21.widgetInsights(other.scope, 30)).widgets, [], 'another workspace sees none');
  assert.ok(a.body.visitor);
  const poll = await widgets.pollVisitor(w.token, 'https://site.example', { visitor: a.body.visitor, after: 0 });
  assert.ok(poll.body.messages.some((x) => x.from === 'team' && x.body === 'Yes we do'));
});

// ---------------- personal mailbox (D-A2-020, off by default) ----------------
test('personal mailbox: off unless the flag is set; with it on, only the person\'s own connection, host checked, password sealed, only contact mail is logged', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep');
  assert.equal(mailbox.personalInboxEnabled(), false);
  assert.equal((await t.act('conversations', { action: 'mailbox-connect', address: 'me@rankhub-fixtures.com', host: 'imap.example.com', password: 'app-pass' })).statusCode, 409);
  const was = config.crm.personalInbox; config.crm.personalInbox = true;
  try {
    for (const host of ['localhost', '10.0.0.5', 'db.internal', 'printer.local']) assert.equal((await t.act('conversations', { action: 'mailbox-connect', address: 'me@rankhub-fixtures.com', host, password: 'p' })).statusCode, 400, host);
    const c = await t.must('contacts', { action: 'create', name: 'Amy Mail', email: 'amy.mail@rankhub-fixtures.com' });
    await mailbox.connectMailbox(t.scope, { address: 'ME@rankhub-fixtures.com', host: 'imap.example.com', password: 'app-pass' });
    {
      const box = (await q('SELECT * FROM crm_user_mailboxes WHERE user_id=?', [t.userId]))[0];
      assert.ok(!box.secret.includes('app-pass'), 'sealed, not plain'); assert.equal(box.address, 'me@rankhub-fixtures.com');
      assert.deepEqual((await mailbox.listMailboxes(m.scope)), [], 'another person\'s mailboxes are not listed');
      assert.deepEqual((await mailbox.listMailboxes(t.scope)).map((b) => b.address), ['me@rankhub-fixtures.com']);
      await assert.rejects(() => mailbox.disconnectMailbox(m.scope, { mailbox_id: box.id }), (e) => e.statusCode === 404);
      const raw = ['From: Amy Mail <amy.mail@rankhub-fixtures.com>', 'To: me@rankhub-fixtures.com', 'Subject: Roof question', 'Message-ID: <abc@rankhub-fixtures.com>', 'Date: Mon, 02 Nov 2026 10:00:00 +0000', '', 'Can you come Tuesday?'].join('\r\n');
      const stranger = ['From: Spam <spam@example.org>', 'To: me@rankhub-fixtures.com', 'Subject: Buy now', 'Message-ID: <zzz@example.org>', '', 'hello'].join('\r\n');
      // The IMAP wire itself is covered by the email-in tests; here the routing is checked through logParsed, which the poller calls per message.
      const { logParsed } = await import('../src/crm/email-in.js');
      const { parseEmail } = await import('../src/integrations/imap.js');
      const ok = await logParsed(parseEmail(raw), { workspaceId: t.workspaceId, mailbox: { projectId: t.projectId, userId: t.userId, address: 'me@rankhub-fixtures.com' }, source: { type: 'mailbox', name: 'me@rankhub-fixtures.com' } });
      assert.equal(ok.logged, 1);
      const none = await logParsed(parseEmail(stranger), { workspaceId: t.workspaceId, mailbox: { projectId: t.projectId, userId: t.userId, address: 'me@rankhub-fixtures.com' }, source: { type: 'mailbox', name: 'me@rankhub-fixtures.com' } });
      assert.equal(none.logged, 0, 'mail about nobody in the CRM is left alone');
      const logged = (await q("SELECT direction, source_type, source_name FROM crm_messages WHERE workspace_id=? AND channel='email'", [t.workspaceId]))[0];
      assert.deepEqual([logged.direction, logged.source_type, logged.source_name], ['inbound', 'mailbox', 'me@rankhub-fixtures.com']);
      assert.ok(c.id);
      await mailbox.disconnectMailbox(t.scope, { mailbox_id: box.id });
    }
  } finally { config.crm.personalInbox = was; }
  assert.ok(cleanMailbox({ address: 'a@rankhub-fixtures.com', host: 'imap.example.com', password: 'x' }).value);
});

// ---------------- personal mailbox: whose contacts it may reach ----------------
let parseEmailRaw; let logParsed;
async function loadMail() { logParsed = (await import('../src/crm/email-in.js')).logParsed; parseEmailRaw = (await import('../src/integrations/imap.js')).parseEmail; }
const mail = (from, to, id) => parseEmailRaw(['From: ' + from, 'To: ' + to, 'Subject: Roof', 'Message-ID: <' + id + '@example.com>', 'Date: Mon, 02 Nov 2026 10:00:00 +0000', '', 'Body ' + id].join('\r\n'));
const boxOf = (t, address = 'me@rankhub-fixtures.com') => ({ workspaceId: t.workspaceId, mailbox: { projectId: t.projectId, userId: t.userId, address }, source: { type: 'mailbox', name: address } });

test('personal mailbox: mail for a contact in another project is not logged; the same kind of contact in this project is', async () => {
  await loadMail();
  const t = await tenant(); const p2 = await secondProject(t);
  await t.must('contacts', { action: 'create', name: 'Here', email: 'here@rankhub-fixtures.com' });
  await p2.must('contacts', { action: 'create', name: 'There', email: 'there@rankhub-fixtures.com' });
  assert.equal((await logParsed(mail('there@rankhub-fixtures.com', 'me@rankhub-fixtures.com', 'a1'), boxOf(t))).logged, 0);
  assert.equal((await logParsed(mail('me@rankhub-fixtures.com', 'there@rankhub-fixtures.com', 'a3'), boxOf(t))).logged, 0, 'an outbound copy to another project\'s contact is skipped too');
  assert.equal((await logParsed(mail('here@rankhub-fixtures.com', 'me@rankhub-fixtures.com', 'a2'), boxOf(t))).logged, 1);
  assert.equal((await q("SELECT * FROM crm_messages WHERE workspace_id=? AND channel='email'", [t.workspaceId])).length, 1);
});
test('personal mailbox: a login limited to my contacts does not log onto a contact it cannot see', async () => {
  await loadMail();
  const t = await tenant(); const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  await contact(t, 'Mine Owned', { owner: rep.userId, email: 'mine@rankhub-fixtures.com' }); await contact(t, 'Other Person', { email: 'other@rankhub-fixtures.com' });
  const b = { workspaceId: t.workspaceId, mailbox: { projectId: t.projectId, userId: rep.userId, address: 'rep@rankhub-fixtures.com' }, source: { type: 'mailbox', name: 'rep@rankhub-fixtures.com' } };
  assert.equal((await logParsed(mail('other@rankhub-fixtures.com', 'rep@rankhub-fixtures.com', 'b1'), b)).logged, 0);
  assert.equal((await logParsed(mail('rep@rankhub-fixtures.com', 'other@rankhub-fixtures.com', 'b2'), b)).logged, 0, 'an outbound copy to a hidden contact is skipped too');
  assert.equal((await logParsed(mail('mine@rankhub-fixtures.com', 'rep@rankhub-fixtures.com', 'b3'), b)).logged, 1);
});
test('personal mailbox: a From naming another user is not that user\'s outbound copy; only the mailbox address is ours, attributed to the mailbox owner', async () => {
  await loadMail();
  const t = await tenant(); const boss = await addUser(t, 'admin', 'Ada Admin');
  await t.must('contacts', { action: 'create', name: 'Amy', email: 'amy@rankhub-fixtures.com' });
  const adminEmail = (await one('SELECT email FROM users WHERE id=?', [boss.userId])).email;
  const spoof = parseEmailRaw(['From: ' + adminEmail, 'To: amy@rankhub-fixtures.com', 'Subject: Hi', 'Message-ID: <c1@rankhub-fixtures.com>', '', 'spoofed'].join('\r\n'));
  assert.equal((await logParsed(spoof, boxOf(t))).logged, 0, 'From a user address to a contact is not filed as that user\'s');
  assert.equal((await logParsed(mail('me@rankhub-fixtures.com', 'amy@rankhub-fixtures.com', 'c2'), boxOf(t))).logged, 1);
  const m = await one("SELECT direction, created_by FROM crm_messages WHERE workspace_id=? AND channel='email'", [t.workspaceId]);
  assert.deepEqual([m.direction, m.created_by], ['outbound', t.userId]);
  assert.equal((await q("SELECT * FROM crm_messages WHERE created_by=?", [boss.userId])).length, 0, 'nothing is attributed to the spoofed user');
});
test('personal mailbox: a deactivated user\'s mailbox is not polled and is marked paused; the port is 993 only', async () => {
  const t = await tenant(); const m = await addUser(t, 'member', 'Riley Rep');
  const was = config.crm.personalInbox; config.crm.personalInbox = true;
  try {
    const rowId = Number((await q('INSERT INTO crm_user_mailboxes (workspace_id, project_id, user_id, address, host, port, username, secret) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, m.userId, 'rep@rankhub-fixtures.com', 'imap.example.com', 993, 'rep@rankhub-fixtures.com', '{}'])).insertId);
    await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [m.userId]);
    let connected = 0;
    const r = await mailbox.pollOne((await q('SELECT * FROM crm_user_mailboxes WHERE id=?', [rowId]))[0], { connect: async () => { connected += 1; throw new Error('must not connect'); } });
    assert.deepEqual([r.skipped, connected], ['no CRM access', 0]);
    assert.equal((await one('SELECT status FROM crm_user_mailboxes WHERE id=?', [rowId])).status, 'paused');
    for (const port of [22, 25, 143]) assert.ok(cleanMailbox({ address: 'a@rankhub-fixtures.com', host: 'imap.example.com', port, password: 'x' }).error, String(port));
    assert.ok(cleanMailbox({ address: 'a@rankhub-fixtures.com', host: 'imap.example.com', port: 993, password: 'x' }).value);
  } finally { config.crm.personalInbox = was; }
});
