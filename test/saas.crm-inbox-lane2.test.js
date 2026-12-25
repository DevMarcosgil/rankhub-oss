// GHL parity lane 2 (Conversations): saved and shared inbox views, response-time SLAs, and the native website chat widget.
// Real database, real app. Covers workspace isolation for every new table and the public widget's input validation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp, redactUrl } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');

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
  return { workspaceId, userId, projectId, b, read, act, must };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
// A contact with a thread and one customer message, optionally backdated by `minutesAgo`.
async function thread(t, name, channel, { minutesAgo = 0, body = 'Need a quote' } = {}) {
  const c = await t.must('contacts', { action: 'create', name, email: `${name.toLowerCase().replace(/\W+/g, '')}@example.com`, phone: '(859) 555-0123' });
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel });
  await t.must('conversations', { action: 'log-inbound', conversation_id: conv.id, subject: 'Hi', body });
  if (minutesAgo) await q('UPDATE crm_messages SET created_at=DATE_SUB(NOW(3), INTERVAL ? MINUTE) WHERE conversation_id=?', [minutesAgo, conv.id]);
  return { contact: c, conv: conv.id };
}
const names = (r) => r.extra.conversations.map((c) => c.contact_name).sort();

// ---------- GHL-040 saved and shared views ----------
test('views: a private view is only yours, a shared one is the whole workspace, filters are whitelisted, and applying one filters the inbox', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  await thread(a, 'Sms Person', 'sms'); await thread(a, 'Mail Person', 'email');
  const priv = await a.must('conversations', { action: 'save-view', name: 'Texts only', filter: 'all', channel: 'sms', evil: 'x', assigned: '1; DROP TABLE users', tag: '' });
  const row = await one('SELECT * FROM crm_inbox_views WHERE id=?', [priv.id]);
  assert.deepEqual(JSON.parse(row.filters), { filter: 'all', channel: 'sms' }, 'unknown keys and bad values were dropped before storing');
  assert.equal(row.shared, 0);
  assert.deepEqual((await m.read('conversations')).extra.views, [], 'a private view is invisible to teammates');
  assert.equal((await a.read('conversations')).extra.views.length, 1);
  assert.deepEqual(names(await a.read('conversations', `&view=${priv.id}`)), ['Sms Person'], 'the saved channel filter is applied');
  assert.equal((await a.read('conversations', `&view=${priv.id}`)).extra.activeView.name, 'Texts only');
  assert.deepEqual(names(await a.read('conversations', `&view=${priv.id}&channel=email`)), ['Sms Person'], 'a view wins over loose query filters');
  assert.deepEqual(names(await m.read('conversations', `&view=${priv.id}`)), ['Mail Person', 'Sms Person'], 'a teammate cannot apply someone else\'s private view (it is ignored)');
  const shared = await a.must('conversations', { action: 'save-view', name: 'Team: emails', filter: 'all', channel: 'email', shared: '1' });
  const seen = (await m.read('conversations', `&view=${shared.id}`)).extra;
  assert.deepEqual(seen.views.map((v) => [v.name, v.shared, v.mine]), [['Team: emails', true, false]]);
  assert.deepEqual(names({ extra: seen }), ['Mail Person']);
});

test('views: only the owner of a view or a workspace admin may change or delete it; viewers cannot save', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const m2 = await addUser(a, 'member', 'member2@example.com');
  const v = await addUser(a, 'viewer', 'viewer@example.com');
  const sv = await a.must('conversations', { action: 'save-view', name: 'Shared by owner', filter: 'unread', shared: '1' });
  assert.equal((await m.act('conversations', { action: 'save-view', view_id: sv.id, name: 'Hijack', filter: 'all', shared: '1' })).statusCode, 403);
  assert.equal((await m.act('conversations', { action: 'delete-view', view_id: sv.id })).statusCode, 403);
  const mine = await m.must('conversations', { action: 'save-view', name: 'Member shared', filter: 'mine', shared: '1' });
  assert.equal((await m2.act('conversations', { action: 'delete-view', view_id: mine.id })).statusCode, 403, 'another member cannot delete it');
  await m.must('conversations', { action: 'save-view', view_id: mine.id, name: 'Member renamed', filter: 'mine', shared: '0' });
  assert.equal((await one('SELECT name, shared FROM crm_inbox_views WHERE id=?', [mine.id])).shared, 0, 'the owner can make it private again');
  await m.must('conversations', { action: 'save-view', view_id: mine.id, name: 'Member renamed', filter: 'mine', shared: '1' });
  await a.must('conversations', { action: 'delete-view', view_id: mine.id });
  assert.equal(await one('SELECT id FROM crm_inbox_views WHERE id=?', [mine.id]), null, 'an owner/admin can delete a teammate\'s shared view');
  assert.equal((await v.act('conversations', { action: 'save-view', name: 'Viewer view', filter: 'all' })).statusCode, 403, 'viewers read only');
  assert.equal((await a.act('conversations', { action: 'save-view', name: 'Shared by owner', filter: 'all' })).statusCode, 409, 'no two views with the same name for one person');
  assert.equal((await a.act('conversations', { action: 'save-view', name: '   ', filter: 'all' })).statusCode, 400);
  assert.equal((await a.act('conversations', { action: 'save-view', name: 'x'.repeat(81), filter: 'all' })).statusCode, 400);
});

test('views: workspace isolation, a view of workspace A cannot be seen, applied, changed or deleted from workspace B', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const sv = await a.must('conversations', { action: 'save-view', name: 'A shared', filter: 'closed', shared: '1' });
  assert.deepEqual((await b.read('conversations')).extra.views, []);
  assert.equal((await b.read('conversations', `&view=${sv.id}`)).extra.activeView, null);
  assert.equal((await b.act('conversations', { action: 'delete-view', view_id: sv.id })).statusCode, 404);
  assert.equal((await b.act('conversations', { action: 'save-view', view_id: sv.id, name: 'B takeover', filter: 'all' })).statusCode, 404);
  assert.equal((await one('SELECT name FROM crm_inbox_views WHERE id=?', [sv.id])).name, 'A shared');
});

test('inbox filters: assigned to me / unassigned / a teammate, contact tag, and website chat as a channel', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const one1 = await thread(a, 'Alpha', 'email'); const two = await thread(a, 'Bravo', 'sms'); await thread(a, 'Charlie', 'sms');
  await a.must('conversations', { action: 'update', conversation_id: one1.conv, assigned_to: m.userId });
  await a.must('conversations', { action: 'update', conversation_id: two.conv, assigned_to: a.userId });
  await a.must('contacts', { action: 'save-tags', contact_id: two.contact.id, tags: 'Hot' });
  assert.deepEqual(names(await a.read('conversations', '&assigned=me')), ['Bravo']);
  assert.deepEqual(names(await a.read('conversations', '&assigned=none')), ['Charlie']);
  assert.deepEqual(names(await a.read('conversations', `&assigned=${m.userId}`)), ['Alpha']);
  assert.deepEqual(names(await a.read('conversations', '&tag=hot')), ['Bravo'], 'tags match case-insensitively');
  assert.deepEqual(names(await a.read('conversations', '&tag=nothing')), []);
  assert.deepEqual(names(await a.read('conversations', "&assigned=1'%20OR%201=1")), ['Alpha', 'Bravo', 'Charlie'], 'a junk value is ignored, never run');
  const other = await tenant('owner-b@example.com');
  assert.deepEqual(names(await other.read('conversations', '&tag=hot')), [], 'workspace B sees none of A');
});

// ---------- GHL-043 response-time SLAs ----------
test('sla: only an owner/admin sets the target, and bad values are refused', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('conversations', { action: 'save-sla', enabled: '1', first_response_minutes: '30' })).statusCode, 403);
  for (const bad of [{ first_response_minutes: '0' }, { first_response_minutes: '20000' }, { first_response_minutes: '30', due_soon_minutes: '30' }, { first_response_minutes: 'abc' }]) {
    assert.equal((await a.act('conversations', { action: 'save-sla', enabled: '1', ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_sla_settings')).n), 0, 'nothing was stored by the refused saves');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '60', due_soon_minutes: '15' });
  const s = (await a.read('conversations', '&tab=settings')).extra.sla;
  assert.deepEqual([s.enabled, s.first_response_minutes, s.due_soon_minutes], [true, 60, 15]);
  await a.must('conversations', { action: 'save-sla', sla_form: '1', first_response_minutes: '90', due_soon_minutes: '20' });
  assert.equal((await a.read('conversations', '&tab=settings')).extra.sla.enabled, false, 'an unticked box on the settings form turns it off');
});

test('sla: threads are on track, due soon or overdue; the filter finds them; a real reply stops the clock; drafts do not', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '60', due_soon_minutes: '15' });
  const fresh = await thread(a, 'Fresh', 'sms', { minutesAgo: 5 });
  const soon = await thread(a, 'Soon', 'sms', { minutesAgo: 50 });
  const late = await thread(a, 'Late', 'email', { minutesAgo: 95 });
  const state = async () => Object.fromEntries((await a.read('conversations')).extra.conversations.map((c) => [c.contact_name, c.sla_state]));
  assert.deepEqual(await state(), { Fresh: 'on_track', Soon: 'due_soon', Late: 'overdue' });
  const rows = (await a.read('conversations')).extra.conversations;
  assert.ok(rows.find((c) => c.contact_name === 'Late').sla_minutes_left <= -34, 'overdue by about 35 minutes');
  assert.deepEqual(names(await a.read('conversations', '&sla=overdue')), ['Late']);
  assert.deepEqual(names(await a.read('conversations', '&sla=due_soon')), ['Soon']);
  // A saved view can hold the SLA filter.
  const sv = await a.must('conversations', { action: 'save-view', name: 'Overdue', filter: 'all', sla: 'overdue' });
  assert.deepEqual(names(await a.read('conversations', `&view=${sv.id}`)), ['Late']);
  // A draft is not a reply.
  await a.must('conversations', { action: 'draft', conversation_id: late.conv, subject: 'Re', body: 'On it' });
  assert.equal((await state()).Late, 'overdue');
  // A message that really went out is.
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, subject, body, status, sent_at) VALUES (?,?,?,?,'outbound','Re','Done','sent',NOW(3))", [a.workspaceId, a.projectId, late.conv, 'email']);
  assert.equal((await state()).Late, null, 'answered threads show no timer');
  // A new customer message starts a new wait.
  await a.must('conversations', { action: 'log-inbound', conversation_id: late.conv, subject: 'Re', body: 'Thanks, one more thing' });
  assert.equal((await state()).Late, 'on_track');
  // Closed threads carry no timer.
  await a.must('conversations', { action: 'update', conversation_id: soon.conv, status: 'closed' });
  assert.equal((await a.read('conversations', '&filter=closed')).extra.conversations[0].sla_state, null);
  // SLA off: no states, and the filter finds nothing instead of everything.
  await a.must('conversations', { action: 'save-sla', sla_form: '1' });
  assert.ok((await a.read('conversations')).extra.conversations.every((c) => c.sla_state === null));
  assert.deepEqual(names(await a.read('conversations', '&sla=overdue')), []);
  assert.ok(fresh);
});

test('sla: the target belongs to the workspace; workspace B is unaffected and cannot see A\'s timers', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '10', due_soon_minutes: '2' });
  await thread(a, 'A Late', 'sms', { minutesAgo: 30 }); await thread(b, 'B Late', 'sms', { minutesAgo: 30 });
  assert.equal((await b.read('conversations')).extra.conversations[0].sla_state, null, 'B never turned the SLA on');
  assert.equal((await a.read('conversations')).extra.conversations[0].sla_state, 'overdue');
  assert.equal((await b.read('conversations', '&tab=analytics')).extra.slaOverview.sla.enabled, false);
  assert.equal((await b.read('conversations', '&tab=analytics')).extra.slaOverview.awaiting, 1, 'B counts only its own waiting thread');
});

test('sla overview: reply times, share inside the target, and what is waiting right now', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '60', due_soon_minutes: '15' });
  const fast = await thread(a, 'Fast', 'email', { minutesAgo: 120 });
  const slow = await thread(a, 'Slow', 'email', { minutesAgo: 180 });
  await thread(a, 'Waiting', 'sms', { minutesAgo: 70 });
  const reply = (conv, minutesAgo) => q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, sent_at, created_at) VALUES (?,?,?,'email','outbound','Reply','sent',DATE_SUB(NOW(3), INTERVAL ? MINUTE), DATE_SUB(NOW(3), INTERVAL ? MINUTE))", [a.workspaceId, a.projectId, conv, minutesAgo, minutesAgo]);
  await reply(fast.conv, 90); // 30 minutes after it came in
  await reply(slow.conv, 60); // 120 minutes after it came in
  const o = (await a.read('conversations', '&tab=analytics')).extra.slaOverview;
  assert.equal(o.responded, 2);
  assert.ok(Math.abs(o.avg_seconds - 4500) <= 5, `average first reply ${o.avg_seconds}`);
  assert.equal(o.within_target, 1); assert.equal(o.within_target_pct, 50);
  assert.equal(o.open_overdue, 1); assert.equal(o.awaiting, 1);
  const page = await a.b.get(`/crm/conversations?project=${a.projectId}&tab=analytics`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /SLA overview/); assert.match(page.body, /Replied within target/);
});

// ---------- GHL-033/034 website chat ----------
const TOKEN = /^[a-f0-9]{32}$/;
async function widgetFor(t, extra = {}) {
  const w = await t.must('conversations', { action: 'save-widget', name: 'Main site', greeting: 'Hi! Ask us anything.', color: '#1f6feb', ...extra });
  assert.match(w.token, TOKEN);
  return w.token;
}
const post = (token, op, payload, headers = {}) => app.inject({ method: 'POST', url: `/wc/${token}/${op}`, payload, headers: { 'content-type': 'application/json', ...headers } });

test('chat: staff set up a widget (admin only) and get a snippet; the public script is served and escapes what was saved', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('conversations', { action: 'save-widget', name: 'x', greeting: 'Hi', color: '#1f6feb' })).statusCode, 403);
  for (const bad of [{ name: '' }, { color: 'red' }, { greeting: '' }, { allowed_origins: 'not a site!' }]) {
    assert.equal((await a.act('conversations', { action: 'save-widget', name: 'W', greeting: 'Hi', color: '#1f6feb', ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  const token = await widgetFor(a, { greeting: 'Hi </script><b>there</b>' });
  const listed = (await a.read('conversations', '&tab=settings')).extra.widgets;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].snippet, `<script async src="${config.appUrl.replace(/\/+$/, '')}/wc/${token}/widget.js"></script>`);
  assert.deepEqual((await m.read('conversations', '&tab=settings')).extra.widgets, [], 'members do not see the snippet list');
  const js = await app.inject({ method: 'GET', url: `/wc/${token}/widget.js` });
  assert.equal(js.statusCode, 200); assert.match(js.headers['content-type'], /javascript/);
  assert.ok(!js.body.includes('</script'), 'a saved greeting cannot close the script tag');
  assert.match(js.body, /rhchat/);
  assert.equal((await app.inject({ method: 'GET', url: `/wc/${'0'.repeat(32)}/widget.js` })).statusCode, 404);
  assert.notEqual((await app.inject({ method: 'GET', url: '/wc/short/widget.js' })).statusCode, 200, 'a malformed token is not even a public path');
  for (let i = 0; i < 4; i++) await a.must('conversations', { action: 'save-widget', name: `W${i}`, greeting: 'Hi', color: '#1f6feb' });
  assert.equal((await a.act('conversations', { action: 'save-widget', name: 'one too many', greeting: 'Hi', color: '#1f6feb' })).statusCode, 400, 'five widgets per project');
  await a.must('conversations', { action: 'save-widget', widget_id: listed[0].id, name: 'Main site', greeting: 'Hi', color: '#1f6feb' });
  assert.equal((await app.inject({ method: 'GET', url: `/wc/${token}/widget.js` })).statusCode, 404, 'an edit with the box unticked turns the widget off');
  assert.equal((await post(token, 'messages', { body: 'hello' })).statusCode, 404, 'and it stops taking messages');
});

test('chat: a visitor message lands in the inbox as a chat conversation, with no cookie, no CSRF token and no personal data in the URL', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const res = await post(token, 'messages', { body: 'Do you fix flat roofs?', name: 'Dana Smith', email: 'dana@rankhub-fixtures.com', phone: '(859) 555-0188', page: 'https://site.example/flat-roofs?utm_email=dana@rankhub-fixtures.com#top' });
  assert.equal(res.statusCode, 200, res.body);
  const { ok: sent, visitor, message } = res.json();
  assert.equal(sent, true); assert.match(visitor, TOKEN); assert.ok(message.id > 0);
  const list = (await a.read('conversations', '&channel=chat')).extra.conversations;
  assert.equal(list.length, 1); assert.equal(list[0].channel, 'chat'); assert.equal(list[0].contact_name, 'Dana Smith'); assert.equal(list[0].last_preview, 'Do you fix flat roofs?');
  assert.equal(list[0].unread, true);
  const contact = await one('SELECT * FROM crm_contacts WHERE id=?', [list[0].contact_id]);
  assert.equal(contact.source, 'website_chat'); assert.equal(contact.email, 'dana@rankhub-fixtures.com'); assert.equal(contact.workspace_id, a.workspaceId); assert.equal(contact.project_id, a.projectId);
  const msgs = await q('SELECT direction, status, body FROM crm_messages WHERE conversation_id=? ORDER BY id', [list[0].id]);
  assert.deepEqual(msgs.map((x) => [x.direction, x.status]), [['note', 'note'], ['inbound', 'received']]);
  assert.equal(msgs[0].body, 'Started chat on https://site.example/flat-roofs', 'the page URL kept no query string or fragment');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE body LIKE '%utm_email%' OR body LIKE '%#top%'")).n), 0);
  // A staff member sees the thread and it counts as a received message.
  const opened = (await a.read('conversations', `&c=${list[0].id}`)).extra.thread;
  assert.equal(opened.messages.filter((x) => x.direction === 'inbound').length, 1);
  // Request logs never carry the widget token or anything else from the path.
  assert.equal(redactUrl(`/wc/${token}/messages?visitor=${visitor}`), '/wc/[redacted]/messages');
  assert.ok(!JSON.stringify(res.headers).includes(visitor), 'the visitor secret is only in the body');
  assert.ok(!String(res.headers['set-cookie'] || '').includes('rh_session'), 'no session is created for a visitor');
});

test('chat: the same visitor keeps one conversation, a new visitor gets their own, and a closed thread reopens', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const first = (await post(token, 'messages', { body: 'First' })).json();
  const again = await post(token, 'messages', { body: 'Second', visitor: first.visitor });
  assert.equal(again.statusCode, 200); assert.equal(again.json().visitor, first.visitor);
  const other = (await post(token, 'messages', { body: 'Someone else' })).json();
  assert.notEqual(other.visitor, first.visitor);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_conversations WHERE channel='chat'")).n), 2);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE direction='inbound'")).n), 3);
  const conv = (await one('SELECT conversation_id FROM crm_chat_visitors WHERE visitor_token=?', [first.visitor])).conversation_id;
  await a.must('conversations', { action: 'update', conversation_id: conv, status: 'closed' });
  await post(token, 'messages', { body: 'Still there?', visitor: first.visitor });
  assert.equal((await one('SELECT status FROM crm_conversations WHERE id=?', [conv])).status, 'open');
  assert.equal((await one('SELECT name FROM crm_contacts WHERE id=(SELECT contact_id FROM crm_conversations WHERE id=?)', [conv])).name, 'Website visitor');
  // A made-up visitor secret is never trusted: it becomes a brand new visitor.
  const forged = (await post(token, 'messages', { body: 'Hi', visitor: 'a'.repeat(32) })).json();
  assert.notEqual(forged.visitor, 'a'.repeat(32));
});

test('chat: staff replies reach the widget through the poll; notes and drafts never do; a stranger\'s secret shows nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const { visitor } = (await post(token, 'messages', { body: 'Is anyone there?', name: 'Pat' })).json();
  const conv = (await one('SELECT conversation_id FROM crm_chat_visitors WHERE visitor_token=?', [visitor])).conversation_id;
  const poll = async (v = visitor, after = 0) => (await post(token, 'poll', { visitor: v, after })).json().messages;
  assert.deepEqual((await poll()).map((x) => [x.from, x.body]), [['visitor', 'Is anyone there?']]);
  await a.must('conversations', { action: 'note', conversation_id: conv, body: 'Internal: this is a hot lead' });
  await a.must('conversations', { action: 'draft', conversation_id: conv, body: 'Unfinished draft text' });
  assert.deepEqual((await poll()).map((x) => x.from), ['visitor'], 'notes and drafts stay inside');
  await a.must('conversations', { action: 'reply', conversation_id: conv, body: 'Hi {{contact.first_name}}, yes! How can we help?' });
  const all = await poll();
  assert.deepEqual(all.map((x) => [x.from, x.body]), [['visitor', 'Is anyone there?'], ['team', 'Hi Pat, yes! How can we help?']]);
  assert.ok(!JSON.stringify(all).includes('hot lead') && !JSON.stringify(all).includes('Unfinished'));
  assert.deepEqual(await poll(visitor, all[1].id), [], 'polling after the last id returns only what is new');
  const sent = await one("SELECT status, sent_at, destination FROM crm_messages WHERE conversation_id=? AND direction='outbound' AND body LIKE 'Hi Pat%'", [conv]);
  assert.equal(sent.status, 'sent'); assert.ok(sent.sent_at); assert.equal(sent.destination, '');
  assert.deepEqual(await poll('b'.repeat(32)), [], 'an unknown secret gets nothing');
  assert.deepEqual(await poll('not-a-token'), []);
  assert.equal((await a.act('conversations', { action: 'reply', conversation_id: (await thread(a, 'Mail', 'email')).conv, body: 'x' })).statusCode, 400, 'the one-step reply is chat-only');
});

test('chat: the SLA clock runs on chat too and stops when staff reply', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '5', due_soon_minutes: '1' });
  const token = await widgetFor(a);
  const { visitor } = (await post(token, 'messages', { body: 'Quick question' })).json();
  const conv = (await one('SELECT conversation_id FROM crm_chat_visitors WHERE visitor_token=?', [visitor])).conversation_id;
  await q('UPDATE crm_messages SET created_at=DATE_SUB(NOW(3), INTERVAL 20 MINUTE) WHERE conversation_id=?', [conv]);
  assert.equal((await a.read('conversations', '&channel=chat')).extra.conversations[0].sla_state, 'overdue');
  await a.must('conversations', { action: 'reply', conversation_id: conv, body: 'Sorry for the wait' });
  assert.equal((await a.read('conversations', '&channel=chat')).extra.conversations[0].sla_state, null);
  assert.equal((await a.read('conversations', '&tab=analytics')).extra.slaOverview.responded, 1);
});

test('chat: every kind of bad public input is refused and stores nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const none = async () => Number((await one('SELECT COUNT(*) n FROM crm_conversations')).n) + Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n);
  const cases = [
    ['empty body', { body: '' }], ['blank body', { body: '   ' }], ['no body', {}], ['number body', { body: 5 }], ['array body', { body: ['a'] }], ['object body', { body: { a: 1 } }],
    ['too long', { body: 'x'.repeat(2001) }], ['bad email', { body: 'hi', email: 'nope' }], ['header injection email', { body: 'hi', email: 'a@b.com\nBcc: x@y.com' }],
    ['bad phone', { body: 'hi', phone: 'call; me' }], ['long name', { body: 'hi', name: 'n'.repeat(81) }], ['name as object', { body: 'hi', name: { a: 1 } }],
  ];
  for (const [label, payload] of cases) {
    const r = await post(token, 'messages', payload);
    assert.equal(r.statusCode, 400, `${label}: ${r.body}`);
  }
  assert.equal((await post(token, 'messages', ['not', 'an', 'object'])).statusCode, 400);
  assert.equal((await post(token, 'messages', JSON.stringify('just a string'))).statusCode, 400);
  assert.equal((await post(token, 'messages', { body: 'x'.repeat(9000) })).statusCode, 413, 'an 8 KB body cap');
  assert.ok([400, 415].includes((await app.inject({ method: 'POST', url: `/wc/${token}/messages`, payload: 'body=hi', headers: { 'content-type': 'text/plain' } })).statusCode));
  assert.equal(await none(), 0, 'nothing was stored by any of the refused requests');
  assert.notEqual((await post('z'.repeat(32), 'messages', { body: 'hi' })).statusCode, 200);
  assert.equal((await post('0'.repeat(32), 'messages', { body: 'hi' })).statusCode, 404);
  assert.notEqual((await post(token.toUpperCase(), 'messages', { body: 'hi' })).statusCode, 200, 'the token is lowercase hex only');
  assert.notEqual((await app.inject({ method: 'POST', url: `/wc/${token}/other`, payload: { body: 'hi' } })).statusCode, 200, 'only widget.js, messages and poll exist');
  assert.equal((await app.inject({ method: 'GET', url: `/wc/${token}/messages` })).statusCode, 404, 'messages are POST only');
  await q('DELETE FROM security_rate_limits'); // the refused requests above used up this address's per-minute allowance
  // The honeypot: a bot that fills the hidden field gets a friendly answer and nothing happens.
  const bot = await post(token, 'messages', { body: 'Buy cheap pills', website: 'http://spam.example' });
  assert.equal(bot.statusCode, 200); assert.equal(await none(), 0);
  await q('DELETE FROM security_rate_limits');
  // Markup in a name or message is stored as text, never interpreted: the page escapes it.
  const xss = await post(token, 'messages', { body: '<img src=x onerror=alert(1)>', name: '<script>alert(1)</script>' });
  assert.equal(xss.statusCode, 200);
  const contact = await one("SELECT name FROM crm_contacts WHERE source='website_chat'");
  assert.ok(!contact.name.includes('<'));
  const conv = (await a.read('conversations', '&channel=chat')).extra.conversations[0];
  const html = (await a.b.get(`/crm/conversations?project=${a.projectId}&c=${conv.id}`)).body;
  assert.ok(!html.includes('<img src=x'), 'the staff page escapes the visitor\'s markup');
  assert.match(html, /&lt;img src=x/);
});

test('chat: an optional list of sites decides who may embed the widget; browsers get CORS only when it is allowed', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a, { allowed_origins: 'good.example, https://www.good.example/path' });
  const bad = await post(token, 'messages', { body: 'hi' }, { origin: 'https://evil.example' });
  assert.equal(bad.statusCode, 403); assert.equal(bad.headers['access-control-allow-origin'], undefined);
  assert.equal((await post(token, 'messages', { body: 'hi' }, { origin: 'null' })).statusCode, 403);
  assert.equal((await post(token, 'messages', { body: 'hi' })).statusCode, 403, 'no Origin at all is refused when a list is set');
  assert.equal((await post(token, 'messages', { body: 'hi' }, { origin: 'https://good.example.evil.example' })).statusCode, 403);
  assert.equal((await post(token, 'poll', { visitor: 'a'.repeat(32) }, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_conversations')).n), 0);
  const good = await post(token, 'messages', { body: 'hi' }, { origin: 'https://www.good.example' });
  assert.equal(good.statusCode, 200); assert.equal(good.headers['access-control-allow-origin'], 'https://www.good.example'); assert.match(good.headers.vary, /Origin/);
  const pre = await app.inject({ method: 'OPTIONS', url: `/wc/${token}/messages`, headers: { origin: 'https://good.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.statusCode, 204); assert.equal(pre.headers['access-control-allow-origin'], 'https://good.example'); assert.match(pre.headers['access-control-allow-methods'], /POST/);
  const preBad = await app.inject({ method: 'OPTIONS', url: `/wc/${token}/messages`, headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
  assert.equal(preBad.headers['access-control-allow-origin'], undefined);
  // With no list, any site works.
  const open = await widgetFor(a, { name: 'Open' });
  assert.equal((await post(open, 'messages', { body: 'hi' }, { origin: 'https://anywhere.example' })).statusCode, 200);
});

test('chat: rate limits cap messages per address and the contacts one address can start', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await post(token, 'messages', { body: `message ${i}` })).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429], 'ten new visitors an hour per address');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_conversations WHERE channel='chat'")).n), 10);
  const limited = await post(token, 'messages', { body: 'again' });
  assert.equal(limited.statusCode, 429); assert.equal(limited.headers['retry-after'], '60');
  // One visitor chatting normally is capped per minute too.
  await q('DELETE FROM security_rate_limits');
  const { visitor } = (await post(token, 'messages', { body: 'start' })).json();
  const burst = [];
  for (let i = 0; i < 25; i++) burst.push((await post(token, 'messages', { body: `chat ${i}`, visitor })).statusCode);
  assert.equal(burst.filter((c) => c === 200).length, 19, '20 messages a minute per address, one already used');
  assert.ok(burst.slice(19).every((c) => c === 429));
});

test('chat: a visitor can never read another person\'s conversation, in the same workspace or another', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const tokA = await widgetFor(a); const tokB = await widgetFor(b);
  // A real customer already has a thread with a private staff reply.
  const victim = await a.must('contacts', { action: 'create', name: 'Victim', email: 'victim@rankhub-fixtures.com', phone: '(859) 555-0101' });
  const vconv = await a.must('conversations', { action: 'open', contact_id: victim.id, channel: 'sms' });
  await a.must('conversations', { action: 'log-inbound', conversation_id: vconv.id, body: 'My address is 12 Oak Lane' });
  // A stranger types the victim's email into the widget.
  const res = await post(tokA, 'messages', { body: 'Hello', name: 'Not Victim', email: 'victim@rankhub-fixtures.com' });
  assert.equal(res.statusCode, 200, res.body);
  const { visitor } = res.json();
  const poll = (await post(tokA, 'poll', { visitor })).json().messages;
  assert.deepEqual(poll.map((x) => x.body), ['Hello'], 'the stranger sees only their own line, nothing from the real contact\'s threads');
  const mine = await one('SELECT * FROM crm_chat_visitors WHERE visitor_token=?', [visitor]);
  assert.notEqual(Number(mine.contact_id), Number(victim.id), 'a new contact was made; the existing one was not attached');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_conversations WHERE contact_id=? AND channel='chat'", [victim.id])).n), 0);
  const notes = await q("SELECT body FROM crm_messages WHERE conversation_id=? AND direction='note'", [mine.conversation_id]);
  assert.ok(notes.some((n) => /matches an existing contact/.test(n.body)), 'staff are told so they can merge');
  assert.ok(!(await one('SELECT email FROM crm_contacts WHERE id=?', [mine.contact_id])).email, 'the claimed email is not stored on the new contact');
  // Another workspace's widget does not honor this visitor's secret, and cannot post into this workspace.
  assert.deepEqual((await post(tokB, 'poll', { visitor })).json().messages, []);
  const bPost = await post(tokB, 'messages', { body: 'From B', visitor });
  assert.equal(bPost.statusCode, 200); assert.notEqual(bPost.json().visitor, visitor, 'a secret from workspace A makes a fresh visitor in B');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_conversations WHERE workspace_id=? AND channel=?', [a.workspaceId, 'chat'])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_conversations WHERE workspace_id=? AND channel=?', [b.workspaceId, 'chat'])).n), 1);
  assert.deepEqual((await b.read('conversations', '&channel=chat')).extra.conversations.map((c) => c.last_preview), ['From B']);
  assert.deepEqual((await a.read('conversations', '&channel=chat')).extra.conversations.map((c) => c.last_preview), ['Hello']);
  // Staff of B cannot act on A's chat thread.
  assert.equal((await b.act('conversations', { action: 'reply', conversation_id: mine.conversation_id, body: 'x' })).statusCode, 404);
  // B cannot read or edit A's widget either.
  const aw = (await a.read('conversations', '&tab=settings')).extra.widgets[0];
  assert.equal((await b.act('conversations', { action: 'save-widget', widget_id: aw.id, name: 'Taken', greeting: 'Hi', color: '#000000' })).statusCode, 404);
  assert.equal((await b.read('conversations', '&tab=settings')).extra.widgets.length, 1);
});

test('chat: one visitor is capped at 300 messages and gets a friendly stop, not an error page', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await widgetFor(a);
  const { visitor } = (await post(token, 'messages', { body: 'start' })).json();
  await q('UPDATE crm_chat_visitors SET message_count=300 WHERE visitor_token=?', [visitor]);
  const r = await post(token, 'messages', { body: 'one more', visitor });
  assert.equal(r.statusCode, 429); assert.equal(r.json().error, 'chat_limit'); assert.match(r.json().message, /limit/);
});

test('chat: the staff page renders the new views bar, filters, SLA chip and settings panels', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('conversations', { action: 'save-sla', sla_form: '1', enabled: '1', first_response_minutes: '10', due_soon_minutes: '2' });
  const token = await widgetFor(a);
  const { visitor } = (await post(token, 'messages', { body: 'Page test' })).json();
  const conv = (await one('SELECT conversation_id FROM crm_chat_visitors WHERE visitor_token=?', [visitor])).conversation_id;
  await q('UPDATE crm_messages SET created_at=DATE_SUB(NOW(3), INTERVAL 40 MINUTE) WHERE conversation_id=?', [conv]);
  await a.must('conversations', { action: 'save-view', name: 'My chats', filter: 'all', channel: 'chat', shared: '1' });
  const inbox = (await a.b.get(`/crm/conversations?project=${a.projectId}&c=${conv}`)).body;
  for (const l of ['Saved views', 'My chats', 'Save these filters as a view', 'Website chat', 'sla-overdue', 'Overdue ', 'Send reply', 'name="assigned"', 'name="sla"']) assert.ok(inbox.includes(l), l);
  assert.ok(!inbox.includes('Log as received'), 'a chat thread has no manual "log as received"');
  const settings = (await a.b.get(`/crm/conversations?project=${a.projectId}&tab=settings`)).body;
  for (const l of ['Response-time target', 'Website chat', `/wc/${token}/widget.js`, 'Create widget']) assert.ok(settings.includes(l), l);
  const viewer = await addUser(a, 'viewer', 'viewer@example.com');
  const vs = (await viewer.b.get(`/crm/conversations?project=${a.projectId}&tab=settings`)).body;
  assert.ok(!vs.includes(`/wc/${token}/widget.js`), 'viewers do not get the snippet');
});

test('chat: a signed-in staff POST still needs its CSRF token; only the three widget paths are exempt', async () => {
  const a = await tenant('owner-a@example.com');
  const raw = await app.inject({ method: 'POST', url: `/crm/conversations?project=${a.projectId}`, payload: { action: 'save-view', name: 'x', filter: 'all' }, headers: { cookie: `rh_session=${session(a.userId, a.workspaceId)}` } });
  assert.equal(raw.statusCode, 403, 'CSRF is still enforced for staff');
  const token = await widgetFor(a);
  assert.equal((await app.inject({ method: 'POST', url: `/wc/${token}/messages`, payload: { body: 'hello' }, headers: { 'content-type': 'application/json' } })).statusCode, 200);
  assert.notEqual((await app.inject({ method: 'POST', url: `/wc/${token}/widget.js`, payload: {}, headers: { 'content-type': 'application/json' } })).statusCode, 200);
});
