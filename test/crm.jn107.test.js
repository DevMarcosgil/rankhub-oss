// JobNimbus parity batch 5 (communication, migration 107): the customer-email switch (default OFF), SMTP delivery
// through a fake transport, quiet hours, the daily cap, open pixel, unsubscribe, private notes, @mentions, the
// notification center and bell, email-in routing, review/referral requests and the two new pages.
// No socket is opened: email-out and notifications get fake transports.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const out = await import('../src/crm/email-out.js');
const notes = await import('../src/crm/notifications.js');
const emailIn = await import('../src/crm/email-in.js');
const rep = await import('../src/crm/reputation.js');
const { parseEmail } = await import('../src/integrations/imap.js');

let app; let sent = []; let failNext = false;
const fake = async (m) => { if (failNext) { failNext = false; return { sent: false, reason: 'SMTP 550 after RCPT' }; } sent.push(m); return { sent: true, response: '250 2.0.0 Ok: queued as FAKE1' }; };
let userMail = [];
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { out.setTransport(null); notes.setNotificationMailer(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); sent = []; userMail = []; failNext = false;
  out.setTransport(fake, { configured: true });
  notes.setNotificationMailer(async (m) => { userMail.push(m); return { sent: true }; }, { configured: true });
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q('UPDATE users SET name=? WHERE id=?', ['Olivia Owner', userId]);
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
async function addUser(t, role, email, name) {
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, name, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
// A contact with granted email consent and an email thread holding one draft.
async function draftFor(a, { name = 'Jamie Lee', email = 'jamie@rankhub-fixtures.com', body = 'Hi {{contact.first_name}}', subject = 'Your roof' } = {}) {
  const c = await a.must('contacts', { action: 'create', name, email });
  await a.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed estimate' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const d = await a.must('conversations', { action: 'draft', conversation_id: conv.id, subject, body });
  return { contact: c, conv, draft: d };
}
const settings = (a, extra) => a.b.post(`/crm/email-settings?format=json&project=${a.projectId}`, { action: 'save-email-settings', quiet_start: '00:00', quiet_end: '00:00', ...extra });

test('switch OFF (the default): email send blocks with the Settings reason and never touches SMTP', async () => {
  const a = await tenant('owner-a@example.com');
  const { draft, conv } = await draftFor(a);
  const r = await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: draft.id });
  assert.deepEqual([r.status, r.sent, r.reason], ['blocked', false, 'Outbound email is off (Settings)']);
  assert.equal(sent.length, 0, 'fake SMTP was configured, but the switch is off');
  const m = await one('SELECT status, blocked_reason FROM crm_messages WHERE id=?', [draft.id]);
  assert.deepEqual([m.status, m.blocked_reason], ['blocked', 'Outbound email is off (Settings)']);
  assert.equal((await out.emailStatus(a.workspaceId)).on, false);
});

test('only owner/admin flip the switch; ON + consent sends with our Message-ID, sender name and reply-to', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com', 'Max Member');
  assert.equal((await m.b.post(`/crm/email-settings?format=json&project=${a.projectId}`, { action: 'save-email-settings', outbound_email: '1' })).statusCode, 403);
  const s = await settings(a, { outbound_email: '1', sender_name: 'Central Roof', sender_email: 'office@roof.example', reply_to: 'crew@roof.example' });
  assert.equal(s.statusCode, 200, s.body);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_activity WHERE action='email.switch'")).n), 1, 'turning it on is recorded');
  const { draft, conv } = await draftFor(a);
  const r = await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: draft.id });
  assert.equal(r.status, 'sent', JSON.stringify(r)); assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].to, sent[0].from, sent[0].fromName, sent[0].replyTo, sent[0].subject, sent[0].text], ['jamie@rankhub-fixtures.com', 'office@roof.example', 'Central Roof', 'crew@roof.example', 'Your roof', 'Hi Jamie']);
  const row = await one('SELECT * FROM crm_messages WHERE id=?', [draft.id]);
  assert.equal(row.status, 'sent'); assert.match(row.provider_message_id, /^rh\.\d+\.[a-f0-9]{12}@roof\.example$/); assert.equal(sent[0].messageId, row.provider_message_id);
  assert.match(row.provider_response, /queued as FAKE1/); assert.ok(row.sent_at);
  assert.equal(row.open_token, null, 'track_opens is off by default: no pixel');
  assert.equal(sent[0].html, '');
  // A sent message is not a draft any more.
  assert.equal((await a.act('conversations', { action: 'send', conversation_id: conv.id, message_id: draft.id })).statusCode, 404);
  // An opt-out still rules: revoked = blocked even with the switch on (email needs no consent on file since 2026-11-13).
  const other = await draftFor(a, { name: 'Opted Out', email: 'nc@rankhub-fixtures.com' });
  await a.must('conversations', { action: 'consent', contact_id: other.contact.id, channel: 'email', status: 'revoked', source: 'Asked to stop' });
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: other.conv.id, message_id: other.draft.id })).reason, 'The contact opted out of email');
  assert.equal(sent.length, 1);
});

test('SMTP failure records failed + the error; quiet hours queue with a job; the daily cap queues the overflow', async () => {
  const a = await tenant('owner-a@example.com');
  await settings(a, { outbound_email: '1', email_daily_cap: '1' });
  const one1 = await draftFor(a, { name: 'First Person', email: 'first@rankhub-fixtures.com' });
  failNext = true;
  const f = await a.must('conversations', { action: 'send', conversation_id: one1.conv.id, message_id: one1.draft.id });
  assert.equal(f.status, 'failed');
  assert.match((await one('SELECT delivery_error FROM crm_messages WHERE id=?', [one1.draft.id])).delivery_error, /550/);
  const two = await draftFor(a, { name: 'Second Person', email: 'second@rankhub-fixtures.com' });
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: two.conv.id, message_id: two.draft.id })).status, 'sent', 'a failed send does not use the cap');
  const three = await draftFor(a, { name: 'Third Person', email: 'third@rankhub-fixtures.com' });
  const capped = await a.must('conversations', { action: 'send', conversation_id: three.conv.id, message_id: three.draft.id });
  assert.equal(capped.status, 'queued'); assert.match(capped.reason, /Daily email limit \(1\)/);
  const job = await one("SELECT * FROM jobs WHERE type='crm_email_send' ORDER BY id DESC LIMIT 1");
  assert.ok(job, 'a send job waits for the morning'); assert.ok(new Date(job.run_after).getTime() > Date.now());
  // Quiet hours all day (00:00-23:59): queued, not sent.
  await settings(a, { outbound_email: '1', email_daily_cap: '50', quiet_start: '00:00', quiet_end: '23:59' });
  const four = await draftFor(a, { name: 'Fourth Person', email: 'fourth@rankhub-fixtures.com' });
  const quiet = await a.must('conversations', { action: 'send', conversation_id: four.conv.id, message_id: four.draft.id });
  if (quiet.status === 'queued') assert.match(quiet.reason, /Quiet hours/); else assert.equal(quiet.status, 'sent', 'only the 23:59 minute is open');
  // The worker re-checks: with quiet hours lifted, the queued message goes out.
  await settings(a, { outbound_email: '1', email_daily_cap: '50' });
  const again = await out.deliver(a.workspaceId, three.draft.id, { fromJob: true });
  assert.equal(again.status, 'sent');
});

test('turning the switch off again stops queued mail at send time', async () => {
  const a = await tenant('owner-a@example.com');
  await settings(a, { outbound_email: '1', email_daily_cap: '1' });
  const x = await draftFor(a, { email: 'x1@rankhub-fixtures.com', name: 'X One' }); await a.must('conversations', { action: 'send', conversation_id: x.conv.id, message_id: x.draft.id });
  const y = await draftFor(a, { email: 'y1@rankhub-fixtures.com', name: 'Y One' });
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: y.conv.id, message_id: y.draft.id })).status, 'queued');
  await settings(a, { outbound_email: '0', email_daily_cap: '50' });
  const r = await out.deliver(a.workspaceId, y.draft.id, { fromJob: true });
  assert.deepEqual([r.status, r.reason], ['blocked', 'Outbound email is off (Settings)']);
});

test('open pixel counts opens only with track_opens; unsubscribe link suppresses the address', async () => {
  const a = await tenant('owner-a@example.com');
  await settings(a, { outbound_email: '1', track_opens: '1' });
  const { draft, conv } = await draftFor(a);
  await a.must('conversations', { action: 'send', conversation_id: conv.id, message_id: draft.id });
  const row = await one('SELECT open_token FROM crm_messages WHERE id=?', [draft.id]);
  assert.match(row.open_token, /^[a-f0-9]{32}$/); assert.match(sent[0].html, new RegExp(`/o/${row.open_token}\\.gif`));
  const anon = createBrowser(app);
  const px = await anon.get(`/o/${row.open_token}.gif`);
  assert.equal(px.statusCode, 200); assert.equal(px.headers['content-type'], 'image/gif');
  await anon.get(`/o/${row.open_token}.gif`);
  const opened = await one('SELECT opened_at, open_count FROM crm_messages WHERE id=?', [draft.id]);
  assert.ok(opened.opened_at); assert.equal(opened.open_count, 2);
  assert.equal((await anon.get(`/o/${'0'.repeat(32)}.gif`)).statusCode, 200, 'unknown token still answers the pixel');
  // Unsubscribe: GET only confirms, POST suppresses; a forged token is refused.
  const token = out.unsubscribeToken(draft.id);
  assert.equal((await anon.get(`/u/${token}`)).statusCode, 200);
  assert.equal((await one("SELECT suppressed FROM crm_consent WHERE channel='email'")).suppressed, 0, 'GET changed nothing');
  assert.equal((await anon.post(`/u/${token}`, {})).statusCode, 200);
  assert.equal((await one("SELECT suppressed FROM crm_consent WHERE channel='email'")).suppressed, 1);
  assert.equal((await anon.get(`/u/${draft.id}.${'A'.repeat(22)}`)).statusCode, 404);
});

test('campaign send: refused while OFF; ON queues one job per draft and the email carries the unsubscribe link', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Opted In', email: 'in@rankhub-fixtures.com' });
  await a.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Website form' });
  const k = await a.must('campaigns', { action: 'save-campaign', name: 'Fall check', channel: 'email', subject: 'Gutters', body: 'Hi {{contact.first_name}}' });
  await a.must('campaigns', { action: 'snapshot', campaign_id: k.id, confirm: '1' });
  const off = await a.act('campaigns', { action: 'send-campaign', campaign_id: k.id, confirm: '1' });
  assert.equal(off.statusCode, 409); assert.match(off.body, /Outbound email is off/);
  await settings(a, { outbound_email: '1' });
  const r = await a.must('campaigns', { action: 'send-campaign', campaign_id: k.id, confirm: '1' });
  assert.equal(r.queued, 1);
  const job = await one("SELECT * FROM jobs WHERE type='crm_email_send'");
  const msgId = (typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload).messageId;
  assert.equal((await out.deliver(a.workspaceId, msgId, { fromJob: true })).status, 'sent');
  assert.match(sent[0].text, /Unsubscribe: .*\/u\/\d+\.[A-Za-z0-9_-]{22}/); assert.match(sent[0].headers['List-Unsubscribe'], /^<.*\/u\//);
});

test('notes: types, private notes hidden from members, @mentions notify (not from private notes)', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'max@example.com', 'Max Member');
  const c = await a.must('contacts', { action: 'create', name: 'Robin Park', email: 'robin@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'add-note', contact_id: c.id, body: 'Called. @Max please send the estimate.', note_type: 'call' });
  await a.must('contacts', { action: 'add-note', contact_id: c.id, body: 'Owner only: margin is thin @Max', is_private: '1' });
  const mine = await notes.listNotifications({ workspaceId: a.workspaceId, userId: m.userId });
  assert.equal(mine.length, 1, 'the private note notified nobody'); assert.equal(mine[0].kind, 'mention'); assert.match(mine[0].url, /\/crm\/contacts\?project=\d+&contact=\d+/);
  const asMember = (await m.read('contacts', `&contact=${c.id}`)).extra.notes;
  assert.equal(asMember.length, 1); assert.equal(asMember[0].note_type, 'call');
  assert.equal((await a.read('contacts', `&contact=${c.id}`)).extra.notes.length, 2, 'owner sees the private note');
  // Conversation internal note mention + bell + mark read.
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  await a.must('conversations', { action: 'note', conversation_id: conv.id, body: 'cc @max@example.com' });
  const bell = (await m.b.get('/x/notifications')).json();
  assert.equal(bell.unread, 2); assert.match(bell.items[0].href, /^\/crm\/notifications\/\d+\/open$/);
  assert.equal((await m.b.get('/x/notifications/count')).json().unread, 2);
  const page = await m.b.get(`/crm/notifications?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /class="crm-head"/); assert.match(page.body, /Mentioned in a conversation note/);
  const v = await addUser(a, 'viewer', 'vee@example.com', 'Vee Viewer');
  assert.equal((await v.b.post('/crm/notifications?format=json', { action: 'mark-all' })).statusCode, 200, 'viewers may mark their own notifications read');
  assert.equal((await m.b.post('/crm/notifications?format=json', { action: 'mark-all' })).json().result.marked, 2);
  assert.equal((await m.b.get('/x/notifications/count')).json().unread, 0);
  // Another workspace never sees these rows.
  const b = await tenant('owner-b@example.com');
  assert.equal((await notes.listNotifications({ workspaceId: b.workspaceId, userId: m.userId })).length, 0);
});

test('prefs: in-app off writes no row; email on mails our user (not a contact) after commit', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'max@example.com', 'Max Member');
  await m.b.post('/crm/notifications?format=json', { action: 'save-prefs', in_app_mention: '', email_mention: '1' });
  const c = await a.must('contacts', { action: 'create', name: 'Robin Park', email: 'robin@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'add-note', contact_id: c.id, body: '@Max look at this' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notifications WHERE user_id=?', [m.userId])).n), 0);
  assert.equal(userMail.length, 1); assert.equal(userMail[0].to, 'max@example.com'); assert.match(userMail[0].subject, /^\[Mentions\]/);
  assert.equal(sent.length, 0, 'customer transport untouched');
});

test('message_received, task_assigned and the workflow notification land in the center', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'max@example.com', 'Max Member');
  const c = await a.must('contacts', { action: 'create', name: 'Robin Park', email: 'robin@rankhub-fixtures.com' });
  const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  await m.must('conversations', { action: 'log-inbound', conversation_id: conv.id, body: 'Leak again' });
  const owner = await notes.listNotifications({ workspaceId: a.workspaceId, userId: a.userId });
  assert.equal(owner[0].kind, 'message_received', 'unassigned: owners/admins hear about it');
  await a.must('tasks', { action: 'create', contact_id: c.id, title: 'Measure the roof', assignee_id: m.userId });
  const mm = await notes.listNotifications({ workspaceId: a.workspaceId, userId: m.userId });
  assert.ok(mm.some((n) => n.kind === 'task_assigned' && /Measure the roof/.test(n.title)));
});

test('email-in: token routes to the workspace, inbound is logged once, BCC from a user is logged on recipients', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await out.ensureInboundToken(a.workspaceId);
  const c = await a.must('contacts', { action: 'create', name: 'Jamie Lee', email: 'jamie@rankhub-fixtures.com' });
  const raw = (from, to, id) => `From: ${from}\r\nTo: ${to}\r\nSubject: Leak\r\nMessage-ID: <${id}>\r\n\r\nWater again.\r\n`;
  const r1 = await emailIn.logParsed(parseEmail(raw('Jamie <jamie@rankhub-fixtures.com>', `log+${token}@example.com`, 'm1@x')));
  assert.deepEqual([r1.routed, r1.logged], [true, 1]);
  assert.equal((await emailIn.logParsed(parseEmail(raw('jamie@rankhub-fixtures.com', `log+${token}@example.com`, 'm1@x')))).logged, 0, 'same Message-ID once');
  const msg = await one("SELECT * FROM crm_messages WHERE direction='inbound'");
  assert.deepEqual([msg.status, msg.body, msg.subject, msg.external_id], ['received', 'Water again.', 'Leak', 'm1@x']);
  assert.ok((await notes.listNotifications({ workspaceId: a.workspaceId, userId: a.userId })).some((n) => n.kind === 'message_received'));
  const r2 = await emailIn.logParsed(parseEmail(raw('owner-a@example.com', 'jamie@rankhub-fixtures.com', 'm2@x').replace('To: jamie@rankhub-fixtures.com', `To: jamie@rankhub-fixtures.com\r\nBcc: log+${token}@example.com\r\nDelivered-To: log+${token}@example.com`)));
  assert.equal(r2.logged, 1);
  assert.equal((await one("SELECT status FROM crm_messages WHERE external_id='m2@x'")).status, 'logged');
  // No token and no known reply: never routed, whatever the From says.
  assert.equal((await emailIn.logParsed(parseEmail(raw('jamie@rankhub-fixtures.com', 'someone@rankhub-fixtures.com', 'm3@x')))).routed, false);
  // Another workspace's contact with the same address is untouched.
  const b = await tenant('owner-b@example.com');
  await b.must('contacts', { action: 'create', name: 'Jamie Twin', email: 'jamie@rankhub-fixtures.com' });
  await emailIn.logParsed(parseEmail(raw('jamie@rankhub-fixtures.com', `log+${token}@example.com`, 'm4@x')));
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=?', [b.workspaceId])).n), 0);
  if (!process.env.IMAP_HOST) assert.match((await emailIn.pollMailbox()).skipped, /not configured/, 'without IMAP_* the poller no-ops');
  assert.ok(c.id);
});

test('review and referral requests: email drafts block while OFF, go out over SMTP when ON', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Won Customer', email: 'won@rankhub-fixtures.com' });
  await a.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed contract' });
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/example/review', channel: 'email', delay_hours: '0', max_reminders: '0', reminder_days: '3', daily_cap: '20', email_subject: 'Thanks', email_text: 'Review: {{review_link}}', widget_min_rating: '4', referral_url: 'https://example.com/refer', referral_subject: 'Know someone?', referral_text: 'Refer: {{referral_link}}' });
  await rep.planRequests(a.scope, { contact_ids: [c.id], channel: 'email' });
  const r1 = await one("SELECT id FROM crm_review_requests WHERE kind='review'");
  await rep.draftDue(r1.id);
  const blocked = await one("SELECT status, blocked_reason FROM crm_messages WHERE body LIKE 'Review:%'");
  assert.deepEqual([blocked.status, blocked.blocked_reason], ['blocked', 'Outbound email is off (Settings)']);
  await settings(a, { outbound_email: '1' });
  await rep.planRequests(a.scope, { contact_ids: [c.id], channel: 'email', kind: 'referral' });
  const r2 = await one("SELECT id FROM crm_review_requests WHERE kind='referral'");
  const res = await rep.draftDue(r2.id);
  assert.equal(res.delivery.status, 'sent'); assert.equal(sent[0].subject, 'Know someone?'); assert.equal(sent[0].text, 'Refer: https://example.com/refer');
  assert.equal((await a.act('reputation', { action: 'plan', contact_ids: String(c.id), kind: 'referral' })).statusCode, 200);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_review_requests WHERE kind='referral'")).n), 1, 'one open referral ask per contact');
});

test('email settings page renders; SPF/DMARC check stores the result; JSON hides nothing secret', async () => {
  const a = await tenant('owner-a@example.com');
  const page = await a.b.get(`/crm/email-settings?project=${a.projectId}`);
  assert.equal(page.statusCode, 200);
  for (const s of ['class="crm-head"', 'Outbound email to customers', 'Leave it off until the owner has approved customer email', 'Email-in', 'Check SPF and DMARC']) assert.match(page.body, new RegExp(s));
  await settings(a, { sender_email: 'office@roof.example' });
  const r = await out.checkSenderDns(a.workspaceId, { resolveTxt: async (name) => (name.startsWith('_dmarc.') ? [['v=DMARC1; p=reject']] : [['v=spf1 include:mail.example -all']]) });
  assert.deepEqual([r.domain, r.spf, r.dmarc, r.dmarc_policy], ['roof.example', 'pass', 'pass', 'reject']);
  const j = (await a.b.get(`/crm/email-settings?format=json&project=${a.projectId}`)).json();
  assert.equal(j.on, false); assert.equal(j.settings.email_daily_cap, 200); assert.equal(j.settings.quiet_tz, 'America/New_York');
  assert.equal(JSON.stringify(j).includes('SMTP_PASS'), false);
  assert.equal((await a.b.post(`/crm/email-settings?format=json&project=${a.projectId}`, { action: 'save-email-settings', quiet_start: '9pm' })).statusCode, 400);
});

test('#83 probe: a Job Log @mention masks $ amounts (in-app row and email copy) for a recipient without money.view; one with money.view sees them', async () => {
  const team = await import('../src/field/team.js');
  const a = await tenant('owner-mask@example.com');
  const crew = await addUser(a, 'member', 'cody@example.com', 'Cody Crew');
  const money = await addUser(a, 'member', 'mona@example.com', 'Mona Money');
  const crewRole = await team.createRole(a.scope, { name: 'Crew mask', permissions: ['jobs.view', 'jobs.edit'] });
  const moneyRole = await team.createRole(a.scope, { name: 'Office mask', permissions: ['jobs.view', 'money.view'] });
  await team.setUserRole(a.scope, { user_id: crew.userId, role_id: crewRole.id });
  await team.setUserRole(a.scope, { user_id: money.userId, role_id: moneyRole.id });
  for (const u of [crew, money]) assert.equal((await u.b.post('/crm/notifications?format=json', { action: 'save-prefs', in_app_mention: '1', email_mention: '1' })).statusCode, 200);
  const c = await a.must('contacts', { action: 'create', name: 'Mask Customer' });
  const job = await a.must('contacts', { action: 'new-job', contact_id: c.id, description: 'Mask roof' });
  const r = await a.b.post(`/field/job?format=json&project=${a.projectId}`, { action: 'add-note', job_id: job.id, said: '@Cody @Mona deposit is $4,321.00, balance $ 1,000 due Friday' });
  assert.equal(r.statusCode, 200, r.body);
  const AMOUNT = /4,321|1,000|\$\s?\d/;
  const [cn] = await notes.listNotifications({ workspaceId: a.workspaceId, userId: crew.userId });
  assert.ok(cn, 'crew was notified'); assert.equal(cn.kind, 'mention');
  for (const f of ['title', 'body', 'url']) assert.doesNotMatch(String(cn[f] || ''), AMOUNT, `crew notification ${f}`);
  assert.match(cn.body, /\$\*\*\*/, 'amounts are masked, the rest of the note stays');
  assert.match(cn.url, /^\/field\/job\?project=\d+&job=\d+&tab=log$/);
  const [mn] = await notes.listNotifications({ workspaceId: a.workspaceId, userId: money.userId });
  assert.match(mn.body, /\$4,321\.00/, 'money.view keeps the amount');
  // Email copies (after commit): crew's has no amount, Mona's does.
  const crewMail = userMail.filter((m) => m.to === 'cody@example.com');
  const monaMail = userMail.filter((m) => m.to === 'mona@example.com');
  assert.equal(crewMail.length, 1); assert.equal(monaMail.length, 1);
  assert.doesNotMatch(crewMail[0].subject + crewMail[0].text, AMOUNT);
  assert.match(monaMail[0].text, /\$4,321\.00/);
  // The bell JSON and the notifications page for crew carry no amount either.
  assert.doesNotMatch((await crew.b.get('/x/notifications')).body, AMOUNT);
  const page = await crew.b.get(`/crm/notifications?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.doesNotMatch(page.body, /4,321/);
  // A deactivated user gets nothing.
  await team.deactivateUser(a.scope, { user_id: crew.userId });
  await a.b.post(`/field/job?format=json&project=${a.projectId}`, { action: 'add-note', job_id: job.id, said: '@Cody one more $99' });
  assert.equal((await notes.listNotifications({ workspaceId: a.workspaceId, userId: crew.userId })).length, 1);
});

test('contact note classifications are stored exactly; a private typed note stays private and does not send', async () => {
  const a = await tenant('owner-note-types@example.com');
  const m = await addUser(a, 'member', 'member-note-types@example.com', 'Fixture Member');
  const c = await a.must('contacts', { action: 'create', name: 'Fixture contact', email: 'contact-note-types@example.com' });
  for (const note_type of ['email', 'text_message', 'automation', 'legacy_unknown']) {
    await a.must('contacts', { action: 'add-note', contact_id: c.id, body: 'Fixture recorded activity', note_type,
      is_private: note_type === 'text_message' ? '1' : '0' });
  }
  const mine = (await a.read('contacts', `&contact=${c.id}`)).extra.notes;
  assert.deepEqual(mine.map(n => [n.note_type, Number(n.is_private)]), [['general', 0], ['automation', 0], ['text_message', 1], ['email', 0]]);
  const team = (await m.read('contacts', `&contact=${c.id}`)).extra.notes;
  assert.deepEqual(team.map(n => n.note_type), ['general', 'automation', 'email']);
  const page = await a.b.get(`/crm/contacts?project=${a.projectId}&contact=${c.id}`);
  assert.equal(page.statusCode, 200);
  for (const label of ['Email', 'Text message', 'Automation']) assert.ok(page.body.includes(`>${label}</option>`));
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [a.workspaceId])).n * 1, 0);
  assert.deepEqual(sent, []);
});
