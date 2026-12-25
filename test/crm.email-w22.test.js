// test/crm.email-w22.test.js — W2.2 (GHL parity: own sending providers, unsubscribe styles and resubscribe, test send and risk check, campaign
// stats and export, address re-check, sequences, folders, HTML import, template sharing, chat widget files and page rules). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.email-w22.test.js. All names, addresses and files are fixtures.
// Every feature is checked three ways: it works, another workspace (and another project of the same workspace) cannot reach it, and a
// login limited to "my contacts and deals only" (crm.assigned_only) sees only its own contacts.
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
const out = await import('../src/crm/email-out.js');
const prov = await import('../src/crm/email-providers.js');
const w22 = await import('../src/crm/email-w22.js');
const lib = await import('../src/crm/email-library-w22.js');
const seqs = await import('../src/crm/sequences.js');
const run = await import('../src/crm/campaign-run.js');
const health = await import('../src/crm/email-health.js');
const team = await import('../src/field/team.js');
const widgets = await import('../src/crm/chat-widget.js');

let app; let sent = []; let plan = null;
// The fake transport: records every call (message and options). `plan` is a list of results to hand out in order, then success.
const fake = async (m, o) => { sent.push({ m, o }); const r = plan && plan.length ? plan.shift() : null; return r || { sent: true, response: '250 ok FAKE' }; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { restoreHostChecker(); out.setTransport(null); prov.setMailgunFetch(null); lib.setImportFetch(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; plan = null; out.setTransport(fake, { configured: true }); prov.setMailgunFetch(null); lib.setImportFetch(null); config.crm.mailgunEnabled = false; config.crm.chatWidgetVoice = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return { workspaceId, userId, projectId, role, b, read, act, must, scope: { workspaceId, projectId, userId, role } };
}
async function tenant(name = 'owner') {
  seq += 1;
  const email = `${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w22-${seq}.example`]);
  const t = member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner' });
  t.email = email;
  return t;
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
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w22b-${seq}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: t.role });
}
const emailOn = (t) => q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email) VALUES (?,1,'00:00','00:00',0,'office@roof.example')
  ON DUPLICATE KEY UPDATE outbound_email=1, quiet_start='00:00', quiet_end='00:00', track_opens=0, sender_email='office@roof.example'`, [t.workspaceId]);
async function person(t, name, email = null, { owner = null, consent = true } = {}) {
  const c = await t.must('contacts', { action: 'create', name, email: email ?? `${name.toLowerCase().replace(/\W+/g, '.')}@rankhub-fixtures.com` });
  if (consent) await t.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Test form' });
  if (owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [owner, c.id]);
  return c;
}
async function sentDraft(t, name, email) { // one real outbound email, so a message id exists for the unsubscribe links
  const c = await person(t, name, email);
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const d = await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Hello', body: 'Hi there' });
  const r = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d.id });
  assert.equal(r.status, 'sent', JSON.stringify(r));
  await q("UPDATE crm_messages SET sent_at = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id=?", [d.id]);
  return { contact: c, conv, messageId: Number(d.id) };
}
const smtp = (extra = {}) => ({ action: 'save-provider', kind: 'smtp', label: 'Office', host: 'smtp.example.com', port: 587, username: 'office@roof.example', password: 'S3cretPass!', ...extra });
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// ---------------- sending providers (GHL-783 / 785) ----------------
test('custom SMTP: saved sealed, never shown again; refused hosts and ports; owners and admins only; another workspace sees nothing', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  const r = await a.must('email-delivery', smtp());
  const row = await one('SELECT * FROM crm_email_providers WHERE id=?', [r.id]);
  assert.equal(row.workspace_id, a.workspaceId);
  assert.ok(row.secret && !row.secret.includes('S3cretPass'), 'the password is sealed');
  const page = JSON.stringify(await a.read('email-delivery'));
  assert.ok(!page.includes('S3cretPass') && !page.includes(row.secret), 'neither the password nor its sealed form reaches the page or API');
  const listed = (await a.read('email-delivery')).extra.providers;
  assert.deepEqual([listed.length, listed[0].host, listed[0].port, listed[0].kind], [1, 'smtp.example.com', 587, 'smtp']);
  assert.equal((await a.act('email-delivery', smtp({ host: 'metadata.google.internal', label: 'Bad' }))).statusCode, 400, 'an internal name is refused');
  assert.equal((await a.act('email-delivery', smtp({ host: '169.254.169.254', label: 'Bad' }))).statusCode, 400);
  assert.equal((await a.act('email-delivery', smtp({ port: 22, label: 'Bad' }))).statusCode, 400);
  assert.equal((await a.act('email-delivery', smtp({ port: 3306, label: 'Bad' }))).statusCode, 400);
  assert.equal((await rep.act('email-delivery', smtp({ label: 'Mine' }))).statusCode, 403);
  assert.equal((await b.read('email-delivery')).extra.providers.length, 0);
  for (const act of [{ action: 'delete-provider', provider_id: r.id, confirm: '1' }, { action: 'test-provider', provider_id: r.id }, { action: 'save-provider', provider_id: r.id, kind: 'smtp', label: 'Hijack', host: 'smtp.example.com', username: 'x' }]) assert.equal((await b.act('email-delivery', act)).statusCode, 404, act.action);
  assert.equal((await one('SELECT label FROM crm_email_providers WHERE id=?', [r.id])).label, 'Office');
  // editing without a password keeps the saved one
  await a.must('email-delivery', { action: 'save-provider', provider_id: r.id, kind: 'smtp', label: 'Office 2', host: 'smtp.example.com', port: 465, username: 'office@roof.example' });
  assert.equal((await one('SELECT secret FROM crm_email_providers WHERE id=?', [r.id])).secret, row.secret);
  for (let i = 0; i < 4; i++) await a.must('email-delivery', smtp({ label: `P${i}` }));
  assert.equal((await a.act('email-delivery', smtp({ label: 'Sixth' }))).statusCode, 400, 'up to five providers');
});
test('priority and failover: the first provider that works sends; a failed one hands over to the next; the server mailbox is last; a refused address is not retried', async () => {
  const t = await tenant(); await emailOn(t);
  out.setTransport(fake, { configured: false }); // no server mailbox: only the workspace's own providers can send
  const one1 = await t.must('email-delivery', smtp({ label: 'First', host: 'smtp.first.example.com' }));
  const two = await t.must('email-delivery', smtp({ label: 'Second', host: 'smtp.second.example.com', port: 465, from_email: 'second@roof.example' }));
  const c = await person(t, 'Amy Adams');
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const draft = async (subject) => (await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject, body: 'Hi' })).id;
  // 1. both work: the first one sends, over the guarded connection, with its own host, port and password
  let d = await draft('One');
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d })).status, 'sent');
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].o.smtp.host, sent[0].o.smtp.port, sent[0].o.smtp.pass, sent[0].o.starttls], ['smtp.first.example.com', 587, 'S3cretPass!', true]);
  assert.equal(typeof sent[0].o.lookup, 'function', 'the connection runs through the network guard');
  // 2. the first fails (a login problem): the second sends
  sent = []; plan = [{ sent: false, reason: 'SMTP 535 after password authentication' }];
  d = await draft('Two');
  const r2 = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d });
  assert.equal(r2.status, 'sent');
  assert.deepEqual(sent.map((s) => s.o.smtp.host), ['smtp.first.example.com', 'smtp.second.example.com']);
  assert.equal(sent[1].o.smtp.port, 465); assert.equal(sent[1].o.starttls, false, 'implicit TLS on 465');
  assert.match((await one('SELECT provider_response FROM crm_messages WHERE id=?', [d])).provider_response, /^\[Second\]/);
  // 3. reorder: the second goes first
  await t.must('email-delivery', { action: 'reorder-providers', order: `${two.id}, ${one1.id}` });
  sent = [];
  d = await draft('Three');
  await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d });
  assert.equal(sent[0].o.smtp.host, 'smtp.second.example.com');
  assert.equal((await t.act('email-delivery', { action: 'reorder-providers', order: `${two.id}` })).statusCode, 400, 'every provider exactly once');
  // 4. a disabled provider is skipped
  await t.must('email-delivery', { action: 'save-provider', provider_id: two.id, kind: 'smtp', label: 'Second', host: 'smtp.second.example.com', port: 465, username: 'office@roof.example', enabled: '0' });
  sent = []; d = await draft('Four');
  await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d });
  assert.deepEqual(sent.map((s) => s.o.smtp.host), ['smtp.first.example.com']);
  // 5. a refused address is the address's fault: no second try (and the address is suppressed afterwards, so this goes last)
  await t.must('email-delivery', { action: 'save-provider', provider_id: two.id, kind: 'smtp', label: 'Second', host: 'smtp.second.example.com', port: 465, username: 'office@roof.example', enabled: '1' });
  sent = []; plan = [{ sent: false, reason: 'SMTP 550 after recipient' }];
  d = await draft('Five');
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d })).status, 'failed');
  assert.equal(sent.length, 1);
});
test('with no provider and no server mailbox nothing is sent; the server mailbox is still the fallback when it exists', async () => {
  const t = await tenant(); await emailOn(t);
  const c = await person(t, 'Amy Adams');
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  out.setTransport(fake, { configured: false });
  let d = (await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'A', body: 'x' })).id;
  const blocked = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d });
  assert.equal(blocked.status, 'blocked'); assert.equal(sent.length, 0);
  out.setTransport(fake, { configured: true });
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d })).status, 'sent');
  assert.equal(sent[0].o, undefined, 'the server mailbox is called with the message alone');
});
test('Mailgun: off unless the server flag is on; sealed key; fixed API host; the key never appears in a failure', async () => {
  const t = await tenant(); await emailOn(t);
  const mg = { action: 'save-provider', kind: 'mailgun', label: 'Mailgun', domain: 'mg.roof.example', region: 'us', api_key: 'abcd1234efgh5678ijkl' };
  assert.equal((await t.act('email-delivery', mg)).statusCode, 400, 'refused while CRM_MAILGUN is off');
  config.crm.mailgunEnabled = true;
  const r = await t.must('email-delivery', mg);
  assert.ok(!(await one('SELECT secret FROM crm_email_providers WHERE id=?', [r.id])).secret.includes('abcd1234'));
  assert.ok(!JSON.stringify(await t.read('email-delivery')).includes('abcd1234efgh'));
  out.setTransport(fake, { configured: false });
  const calls = [];
  prov.setMailgunFetch(async (url, init) => { calls.push({ url, init }); return calls.length === 1 ? { ok: false, status: 401, text: async () => 'Forbidden abcd1234efgh5678ijkl' } : { ok: true, status: 200, text: async () => '{"id":"<x>"}' }; });
  const c = await person(t, 'Amy Adams');
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  let d = (await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Hello', body: 'Hi' })).id;
  const first = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d });
  assert.equal(first.status, 'failed');
  const msgRow = await one('SELECT delivery_error FROM crm_messages WHERE id=?', [d]);
  assert.ok(!msgRow.delivery_error.includes('abcd1234'), 'the key is scrubbed from the stored reason');
  assert.equal(calls[0].url, 'https://api.mailgun.net/v3/mg.roof.example/messages');
  assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('api:abcd1234efgh5678ijkl').toString('base64')}`);
  assert.equal(calls[0].init.body.get('to'), 'amy.adams@rankhub-fixtures.com');
  d = (await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Again', body: 'Hi' })).id;
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d })).status, 'sent');
  config.crm.mailgunEnabled = false;
  d = (await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Off', body: 'Hi' })).id;
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d })).status, 'blocked', 'a saved Mailgun provider does nothing once the flag is off');
});

// ---------------- test email and risk check (D-A2-046, D-A2-109) ----------------
test('a test email goes only to the signed-in person, whatever is posted; providers have a Test button; members cannot send', async () => {
  const t = await tenant(); const admin = await addUser(t, 'admin', 'Ada Admin'); const rep = await addUser(t, 'member', 'Riley Rep');
  await t.must('campaigns', { action: 'save-campaign', name: 'Fall', channel: 'email', subject: 'Gutters', body: 'Hi {{contact.first_name}}, clean gutters?' });
  const k = await one('SELECT id FROM crm_campaigns WHERE workspace_id=?', [t.workspaceId]);
  const adminEmail = (await one('SELECT email FROM users WHERE id=?', [admin.userId])).email;
  const r = await admin.must('email-delivery', { action: 'send-test', source: `campaign:${k.id}`, to: 'victim@rankhub-fixtures.com', recipients: ['victim@rankhub-fixtures.com'] });
  assert.deepEqual([r.sent, r.to], [true, adminEmail]);
  assert.deepEqual(sent[0].m.to, [adminEmail]); assert.equal(sent[0].m.cc, undefined); assert.equal(sent[0].m.bcc, undefined);
  assert.match(sent[0].m.subject, /^\[Test\] Gutters/);
  assert.match(sent[0].m.text, /test email from RankHub/);
  assert.equal(await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?", [t.workspaceId]).then((x) => Number(x.n)), 0, 'a test is not a CRM message');
  assert.equal((await rep.act('email-delivery', { action: 'send-test', subject: 'x', body: 'y' })).statusCode, 403);
  const typed = await t.must('email-delivery', { action: 'send-test', subject: 'Typed', body: 'Plain words' });
  assert.equal(typed.to, t.email);
  assert.equal((await t.act('email-delivery', { action: 'send-test', campaign_id: 999999 })).statusCode, 404);
  // the provider Test button, and its status
  out.setTransport(fake, { configured: false });
  const p = await t.must('email-delivery', smtp());
  sent = []; plan = [{ sent: false, reason: 'SMTP 535 after password authentication' }];
  assert.equal((await t.act('email-delivery', { action: 'test-provider', provider_id: p.id })).statusCode, 502);
  assert.equal((await one('SELECT status FROM crm_email_providers WHERE id=?', [p.id])).status, 'error');
  await t.must('email-delivery', { action: 'test-provider', provider_id: p.id });
  assert.equal((await one('SELECT status FROM crm_email_providers WHERE id=?', [p.id])).status, 'ok');
  assert.equal(sent[sent.length - 1].m.to[0], t.email);
});
test('risk check: scores a draft, lists fixes, any role can run it, another workspace cannot read my campaign', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  await a.must('campaigns', { action: 'save-campaign', name: 'Shouty', channel: 'email', subject: 'ACT NOW!!! FREE ROOF', body: 'CLICK HERE https://bit.ly/x for a 100% free roof, limited time' });
  const k = await one('SELECT id FROM crm_campaigns WHERE workspace_id=?', [a.workspaceId]);
  const page = await rep.read('email-delivery', `&tab=test&action=risk-check&source=${encodeURIComponent(`campaign:${k.id}`)}`);
  assert.equal(page.extra.risk.level, 'high');
  assert.ok(page.extra.risk.issues.some((i) => i.id === 'short_links') && page.extra.risk.issues.every((i) => i.fix));
  const typed = await a.read('email-delivery', '&tab=test&action=risk-check&subject=Your+roof+check&body=Hi+Sam%2C+we+will+visit+on+Tuesday+morning+to+look+at+the+flashing+and+gutters.');
  assert.ok(['low', 'medium'].includes(typed.extra.risk.level));
  const foreign = await b.b.get(`/crm/email-delivery?format=json&project=${b.projectId}&action=risk-check&source=${encodeURIComponent(`campaign:${k.id}`)}`);
  if (foreign.statusCode === 200) assert.equal(foreign.json().extra.risk, null, 'a campaign of another workspace is not readable'); else assert.equal(foreign.statusCode, 404);
  assert.equal(sent.length, 0, 'a risk check sends nothing');
});

// ---------------- unsubscribe styles and resubscribe (GHL-794, D-A2-042) ----------------
test('two-step unsubscribe, then the contact resubscribes with their own link; the link cannot be forged or swapped', async () => {
  const t = await tenant(); await emailOn(t);
  const x = await sentDraft(t, 'Amy Adams', 'amy@rankhub-fixtures.com');
  const un = out.unsubscribeToken(x.messageId); const re = out.resubscribeToken(x.messageId);
  const anon = createBrowser(app);
  assert.equal((await anon.get(`/u/${un}`, { 'user-agent': CHROME })).statusCode, 200);
  assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [x.contact.id])).suppressed), 0, 'a GET only asks');
  const done = await anon.post(`/u/${un}`, {});
  assert.equal(done.statusCode, 200); assert.match(done.body, /You are unsubscribed/); assert.match(done.body, /\/resub\//);
  let c = await one("SELECT suppressed, status, source FROM crm_consent WHERE contact_id=? AND channel='email'", [x.contact.id]);
  assert.deepEqual([Number(c.suppressed), c.status, c.source], [1, 'revoked', 'Unsubscribe link']);
  assert.equal((await anon.get(`/resub/${un}`)).statusCode, 404, 'the unsubscribe link is not a resubscribe link');
  assert.equal((await anon.post(`/resub/${un}`, {})).statusCode, 404);
  assert.equal((await anon.post(`/resub/${x.messageId}.AAAAAAAAAAAAAAAAAAAAAA`, {})).statusCode, 404);
  const ask = await anon.get(`/resub/${re}`);
  assert.equal(ask.statusCode, 200); assert.match(ask.body, /Subscribe again/);
  assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [x.contact.id])).suppressed), 1, 'a GET only asks');
  const back = await anon.post(`/resub/${re}`, {});
  assert.equal(back.statusCode, 200); assert.match(back.body, /subscribed again/);
  c = await one("SELECT suppressed, status, source FROM crm_consent WHERE contact_id=? AND channel='email'", [x.contact.id]);
  assert.deepEqual([Number(c.suppressed), c.status], [0, 'granted']);
  assert.ok((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='consent.resubscribed'", [t.workspaceId])).n > 0);
});
test('resubscribe is only for people who unsubscribed themselves: a spam complaint or a staff do-not-email stays in force; staff have no way to resubscribe anyone', async () => {
  const t = await tenant(); await emailOn(t);
  const x = await sentDraft(t, 'Bo Bee', 'bo@rankhub-fixtures.com');
  await health.recordBounce({ workspaceId: t.workspaceId, address: 'bo@rankhub-fixtures.com', messageId: x.messageId, kind: 'complaint', reason: 'spam', source: 'manual' });
  const anon = createBrowser(app);
  const r = await anon.post(`/resub/${out.resubscribeToken(x.messageId)}`, {});
  assert.equal(r.statusCode, 200); assert.doesNotMatch(r.body, /subscribed again/);
  assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [x.contact.id])).suppressed), 1);
  const y = await sentDraft(t, 'Cy Cole', 'cy@rankhub-fixtures.com');
  await t.must('conversations', { action: 'consent', contact_id: y.contact.id, channel: 'email', status: 'revoked', suppressed: '1', source: 'Staff note: asked by phone' });
  await anon.post(`/resub/${out.resubscribeToken(y.messageId)}`, {});
  assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [y.contact.id])).suppressed), 1);
  // there is no staff action that resubscribes (no bulk version, no "resubscribe" tool action)
  for (const action of ['resubscribe', 'resubscribe-all', 'bulk-resubscribe']) assert.equal((await t.act('email-delivery', { action })).statusCode, 400, action);
});
test('unsubscribe styles: one step unsubscribes on the click (not for a scanner), preference records a reason, the landing page and words are the workspace\'s own', async () => {
  const t = await tenant(); await emailOn(t); const rep = await addUser(t, 'member', 'Riley Rep');
  const anon = createBrowser(app);
  assert.equal((await rep.act('email-delivery', { action: 'save-unsub', unsub_mode: 'one_step' })).statusCode, 403);
  assert.equal((await t.act('email-delivery', { action: 'save-unsub', unsub_mode: 'zero_step' })).statusCode, 400);
  assert.equal((await t.act('email-delivery', { action: 'save-unsub', unsub_mode: 'one_step', unsub_redirect: 'http://example.com/bye' })).statusCode, 400);
  await t.must('email-delivery', { action: 'save-unsub', unsub_mode: 'one_step', unsub_text: 'Sorry to see you go.' });
  const x = await sentDraft(t, 'Amy Adams', 'amy@rankhub-fixtures.com'); const y = await sentDraft(t, 'Bo Bee', 'bo@rankhub-fixtures.com');
  const sup = async (c) => Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [c.contact.id])).suppressed);
  const scan = await anon.get(`/u/${out.unsubscribeToken(y.messageId)}`, { 'user-agent': 'Mozilla/5.0 (compatible; MimecastScanner/1.0)' });
  assert.equal(scan.statusCode, 200); assert.equal(await sup(y), 0, 'a scanner visit does not unsubscribe anyone');
  const click = await anon.get(`/u/${out.unsubscribeToken(x.messageId)}`, { 'user-agent': CHROME });
  assert.equal(click.statusCode, 200); assert.match(click.body, /You are unsubscribed/); assert.match(click.body, /Sorry to see you go/);
  assert.equal(await sup(x), 1);
  // a mail app's one-tap unsubscribe (RFC 8058)
  const tap = await anon.post(`/u/${out.unsubscribeToken(y.messageId)}`, { 'List-Unsubscribe': 'One-Click' });
  assert.equal(tap.statusCode, 200); assert.equal(await sup(y), 1);
  // preference page + the landing page
  await t.must('email-delivery', { action: 'save-unsub', unsub_mode: 'preference', unsub_redirect: 'https://example.com/goodbye#x' });
  const z = await sentDraft(t, 'Cy Cole', 'cy@rankhub-fixtures.com');
  const page = await anon.get(`/u/${out.unsubscribeToken(z.messageId)}`, { 'user-agent': CHROME });
  assert.match(page.body, /Why are you leaving/);
  const post = await anon.post(`/u/${out.unsubscribeToken(z.messageId)}`, { reason: 'I never signed up' });
  assert.equal(post.statusCode, 303); assert.equal(post.headers.location, 'https://example.com/goodbye');
  assert.equal(await sup(z), 1);
  assert.match((await one("SELECT detail FROM crm_activity WHERE workspace_id=? AND action='consent.unsubscribed' AND entity_id=?", [t.workspaceId, z.contact.id])).detail, /I never signed up/);
  // the choice is per workspace: another workspace keeps the default two-step page
  const other = await tenant('other'); await emailOn(other);
  const o = await sentDraft(other, 'Di Dee', 'di@rankhub-fixtures.com');
  assert.match((await anon.get(`/u/${out.unsubscribeToken(o.messageId)}`, { 'user-agent': CHROME })).body, /Stop marketing email/);
  assert.equal(await sup(o), 0);
});

// ---------------- campaign stats and export (D-A2-113, D-A2-115) ----------------
async function seedCampaign(t) {
  await t.must('campaigns', { action: 'save-campaign', name: 'Fall check', channel: 'email', subject: 'Gutters', body: 'Hi' });
  const k = await one('SELECT id FROM crm_campaigns WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  const rows = {};
  for (const [key, name, email, extra] of [['opened', 'Amy Adams', 'amy@rankhub-fixtures.com', { open_count: 2 }], ['replied', 'Bo Bee', 'bo@rankhub-fixtures.com', { open_count: 1 }], ['hard', 'Cy Cole', 'cy@rankhub-fixtures.com', { bounce_type: 'hard' }], ['soft', 'Di Dee', 'di@rankhub-fixtures.com', { bounce_type: 'soft' }], ['spam', 'Ed Eng', 'ed@rankhub-fixtures.com', { bounce_type: 'complaint' }], ['plain', '=Fay Fox', 'fay@rankhub-fixtures.com', {}]]) {
    const c = await person(t, name, email);
    const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
    const m = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, sent_at, open_count, click_count, bounce_type) VALUES (?,?,?,'email','outbound',?,'Gutters','Hi','sent',?,DATE_SUB(NOW(), INTERVAL 1 DAY),?,?,?)",
      [t.workspaceId, t.projectId, conv.id, email, k.id, extra.open_count || 0, extra.click_count || 0, extra.bounce_type || '']);
    rows[key] = { contact: c, conv, messageId: Number(m.insertId) };
  }
  await t.must('conversations', { action: 'log-inbound', conversation_id: rows.replied.conv.id, body: 'Yes please', subject: 'Re: Gutters' });
  return { id: Number(k.id), rows };
}
test('campaign results: replied, hard and soft bounces and spam complaints are counted apart; delivered excludes bounces only', async () => {
  const t = await tenant(); const other = await tenant('other');
  const k = await seedCampaign(t);
  const r = await run.campaignReport(t.scope, k.id);
  assert.deepEqual([r.sent, r.replied, r.hard_bounced, r.soft_bounced, r.complained, r.bounced, r.delivered, r.opened], [6, 1, 1, 1, 1, 2, 4, 2]);
  assert.equal(r.reply_rate, 25); assert.equal(r.complaint_rate, 25);
  await assert.rejects(() => run.campaignReport(other.scope, k.id), (e) => e.statusCode === 404);
  await q("UPDATE crm_campaigns SET status='snapshotted', snapshot_at=NOW() WHERE id=?", [k.id]);
  const html = await t.b.get(`/crm/campaigns?project=${t.projectId}&tab=stats`);
  assert.equal(html.statusCode, 200);
  const pre = await t.b.get(`/crm/campaigns?project=${t.projectId}&preview=${k.id}`);
  assert.equal(pre.statusCode, 200); assert.match(pre.body, /Spam complaints/); assert.match(pre.body, /export\.csv/);
});
test('campaign export: one row per recipient with opens, replies, bounces and unsubscribes, formula-safe; other workspaces and projects get nothing; a my-contacts-only login gets only its own', async () => {
  const t = await tenant(); const other = await tenant('other'); const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const k = await seedCampaign(t);
  await q("UPDATE crm_consent SET suppressed=1, status='revoked', source='Unsubscribe link' WHERE contact_id=? AND channel='email'", [k.rows.opened.contact.id]);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, k.rows.opened.contact.id]);
  const res = await t.b.get(`/crm/campaigns/${k.id}/export.csv?project=${t.projectId}`);
  assert.equal(res.statusCode, 200); assert.match(res.headers['content-type'], /text\/csv/); assert.match(res.headers['content-disposition'], /attachment/);
  const lines = res.body.trim().split('\r\n');
  assert.equal(lines.length, 7);
  const amy = lines.find((l) => l.includes('amy@rankhub-fixtures.com')); const bo = lines.find((l) => l.includes('bo@rankhub-fixtures.com'));
  assert.match(amy, /,yes,2,no,0,no,,no,yes$/); assert.match(bo, /,yes,1,no,0,yes,,no,no$/);
  assert.match(lines.find((l) => l.includes('ed@rankhub-fixtures.com')), /,no,0,no,0,no,,yes,no$/);
  assert.ok(lines.find((l) => l.includes('fay@rankhub-fixtures.com')).startsWith("'=Fay Fox"), 'a name that starts with = cannot run as a formula');
  const mine = await rep.b.get(`/crm/campaigns/${k.id}/export.csv?project=${t.projectId}`);
  assert.equal(mine.statusCode, 200); assert.equal(mine.body.trim().split('\r\n').length, 2, 'header plus its own contact only'); assert.ok(mine.body.includes('amy@rankhub-fixtures.com') && !mine.body.includes('bo@rankhub-fixtures.com'));
  assert.equal((await other.b.get(`/crm/campaigns/${k.id}/export.csv?project=${other.projectId}`)).statusCode, 404);
  const second = await secondProject(t);
  assert.equal((await second.b.get(`/crm/campaigns/${k.id}/export.csv?project=${second.projectId}`)).statusCode, 404, 'another project of the same workspace');
  assert.ok([301, 302, 303, 401].includes((await createBrowser(app).get(`/crm/campaigns/${k.id}/export.csv`)).statusCode), 'signed in only');
});

// ---------------- scheduled address re-check (D-A2-114) ----------------
test('address re-check: off by default; on, it re-checks addresses older than the chosen days, per workspace, sending nothing', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  const amy = await person(a, 'Amy Adams', 'amy@rankhub-fixtures.com', { consent: false }); await person(b, 'Bo Bee', 'bo@rankhub-fixtures.com', { consent: false });
  const mx = async (d) => (d === 'example.com' ? [{ exchange: 'mx.example.com', priority: 10 }] : []);
  assert.equal((await w22.reverifyDue({ resolveMx: mx })).workspaces, 0);
  assert.equal((await rep.act('email-delivery', { action: 'save-reverify', reverify_days: 90 })).statusCode, 403);
  assert.equal((await a.act('email-delivery', { action: 'save-reverify', reverify_days: 10 })).statusCode, 400);
  await a.must('email-delivery', { action: 'save-reverify', reverify_days: 90 });
  assert.equal((await a.read('email-delivery', '&tab=recheck')).extra.reverify.days, 90);
  const first = await w22.reverifyDue({ resolveMx: mx });
  assert.deepEqual([first.workspaces, first.checked], [1, 1]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_email_validations WHERE workspace_id=?', [b.workspaceId])).n), 0, 'another workspace did not turn it on');
  const row = await one('SELECT * FROM crm_email_validations WHERE workspace_id=?', [a.workspaceId]); assert.equal(row.address, 'amy@rankhub-fixtures.com');
  assert.equal((await w22.reverifyDue({ resolveMx: mx })).checked, 0, 'a fresh check is left alone');
  await q('UPDATE crm_email_validations SET checked_at=DATE_SUB(NOW(), INTERVAL 100 DAY) WHERE workspace_id=?', [a.workspaceId]);
  assert.equal((await w22.reverifyDue({ resolveMx: mx })).checked, 1, 'older than 90 days is checked again');
  await a.must('email-delivery', { action: 'save-reverify', reverify_days: 0 });
  assert.equal((await w22.reverifyDue({ resolveMx: mx })).workspaces, 0);
  assert.equal(sent.length, 0); assert.ok(amy.id);
});

// ---------------- sequences (D-A2-047) ----------------
const steps = [{ subject: 'Hello {{contact.first_name}}', body: 'First note.', delay_days: 0 }, { subject: 'Following up', body: 'Second note.', delay_days: 2 }, { subject: 'Last one', body: 'Third note.', delay_days: 3 }];
async function sequence(t, name = 'Fall follow-up', extra = {}) {
  const r = await t.must('email-sequences', { action: 'save-sequence', name, steps, ...extra });
  await t.must('email-sequences', { action: 'set-sequence-status', sequence_id: r.id, status: 'active' });
  return r.id;
}
const later = (days, secs = 5) => new Date(Date.now() + days * 86400000 + secs * 1000);
test('a sequence sends its steps in order, plain text with the unsubscribe line, each after its wait', async () => {
  const t = await tenant(); await emailOn(t);
  const sid = await sequence(t);
  const amy = await person(t, 'Amy Adams', 'amy@rankhub-fixtures.com');
  const r = await t.must('email-sequences', { action: 'enroll', sequence_id: sid, contact_ids: [amy.id] });
  assert.deepEqual([r.enrolled, r.skipped.length], [1, 0]);
  assert.deepEqual(await seqs.runDue({ now: later(0) }), { due: 1, sent: 1, replied: 0, stopped: 0, done: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].m.subject, 'Hello Amy'); assert.match(sent[0].m.text, /^First note\./); assert.match(sent[0].m.text, /Unsubscribe: \S*\/u\/\d+\./);
  assert.match(sent[0].m.headers['List-Unsubscribe'], /\/u\//);
  const m1 = await one('SELECT sequence_id, source_type, source_name, status FROM crm_messages WHERE workspace_id=? ORDER BY id LIMIT 1', [t.workspaceId]);
  assert.deepEqual([Number(m1.sequence_id), m1.source_type, m1.source_name, m1.status], [sid, 'sequence', 'Fall follow-up', 'sent']);
  assert.equal((await seqs.runDue({ now: later(1) })).due, 0, 'step two waits two days');
  assert.equal((await seqs.runDue({ now: later(2) })).sent, 1); assert.equal(sent[1].m.subject, 'Following up');
  assert.equal((await seqs.runDue({ now: later(6) })).done, 1); assert.equal(sent[2].m.subject, 'Last one');
  const e = (await t.read('email-sequences', `&sequence=${sid}`)).extra.enrollments[0];
  assert.deepEqual([e.state, e.step_index], ['done', 3]);
  assert.equal((await seqs.runDue({ now: later(30) })).due, 0);
  assert.equal(sent.length, 3, 'nothing more is ever sent');
});
test('stop on reply: the contact writing back ends the run before the next step; without the setting it carries on', async () => {
  const t = await tenant(); await emailOn(t);
  const sid = await sequence(t); const keep = await sequence(t, 'No stop', { stop_on_reply: '0' });
  const amy = await person(t, 'Amy Adams', 'amy@rankhub-fixtures.com'); const bo = await person(t, 'Bo Bee', 'bo@rankhub-fixtures.com');
  await t.must('email-sequences', { action: 'enroll', sequence_id: sid, contact_ids: [amy.id] });
  await t.must('email-sequences', { action: 'enroll', sequence_id: keep, contact_ids: [bo.id] });
  await seqs.runDue({ now: later(0) });
  assert.equal(sent.length, 2);
  const conv = await t.must('conversations', { action: 'open', contact_id: amy.id, channel: 'email' });
  const convBo = await t.must('conversations', { action: 'open', contact_id: bo.id, channel: 'email' });
  await t.must('conversations', { action: 'log-inbound', conversation_id: conv.id, body: 'Thanks, call me', subject: 'Re: Hello' });
  await t.must('conversations', { action: 'log-inbound', conversation_id: convBo.id, body: 'Thanks', subject: 'Re: Hello' });
  const tally = await seqs.runDue({ now: later(2) });
  assert.deepEqual([tally.replied, tally.sent], [1, 1], 'Amy stopped; Bo (stop-on-reply off) got step two');
  const states = Object.fromEntries((await q('SELECT contact_id, state, stop_reason FROM crm_sequence_enrollments WHERE workspace_id=?', [t.workspaceId])).map((r) => [r.contact_id, r]));
  assert.deepEqual([states[amy.id].state, states[amy.id].stop_reason], ['replied', 'The contact replied']);
  assert.equal(states[bo.id].state, 'active');
  assert.equal(sent.filter((s) => [].concat(s.m.to)[0] === 'amy@rankhub-fixtures.com').length, 1, 'Amy got step one only');
});
test('one sequence per contact; an opted-out contact is not enrolled; paused sequences send nothing; the outbound switch and unsubscribes stop a run with the reason written down', async () => {
  const t = await tenant(); await emailOn(t);
  const a = await sequence(t); const b = await sequence(t, 'Second');
  const amy = await person(t, 'Amy Adams', 'amy@rankhub-fixtures.com'); const nope = await person(t, 'Nina OptedOut', 'nina@rankhub-fixtures.com', { consent: false });
  await t.must('conversations', { action: 'consent', contact_id: nope.id, channel: 'email', status: 'revoked', source: 'Asked not to be emailed' });
  assert.equal((await t.must('email-sequences', { action: 'enroll', sequence_id: a, contact_ids: [amy.id, nope.id] })).enrolled, 1);
  const again = await t.must('email-sequences', { action: 'enroll', sequence_id: b, contact_ids: [amy.id, nope.id] });
  assert.equal(again.enrolled, 0);
  assert.deepEqual(again.skipped.map((s) => s.reason), ['Already in a sequence', 'The contact opted out of email']);
  await t.must('email-sequences', { action: 'set-sequence-status', sequence_id: a, status: 'paused' });
  assert.equal((await seqs.runDue({ now: later(0) })).due, 0); assert.equal(sent.length, 0);
  await t.must('email-sequences', { action: 'set-sequence-status', sequence_id: a, status: 'active' });
  await q("UPDATE crm_consent SET suppressed=1, status='revoked', source='Unsubscribe link' WHERE contact_id=? AND channel='email'", [amy.id]);
  const r = await seqs.runDue({ now: later(0) });
  assert.equal(r.stopped, 1); assert.equal(sent.length, 0, 'an unsubscribed contact is never mailed');
  assert.match((await one('SELECT stop_reason FROM crm_sequence_enrollments WHERE contact_id=?', [amy.id])).stop_reason, /consent|suppressed|unsubscribed/i);
  // she is free again: a stopped contact can join another sequence
  await t.must('conversations', { action: 'consent', contact_id: amy.id, channel: 'email', status: 'granted', source: 'Re-consented by form' });
  assert.equal((await t.must('email-sequences', { action: 'enroll', sequence_id: b, contact_ids: [amy.id] })).enrolled, 1);
  await q('UPDATE crm_workspace_settings SET outbound_email=0 WHERE workspace_id=?', [t.workspaceId]);
  assert.equal((await seqs.runDue({ now: later(0) })).stopped, 1);
  assert.match((await one("SELECT stop_reason FROM crm_sequence_enrollments WHERE contact_id=? AND sequence_id=?", [amy.id, b])).stop_reason, /Outbound email is off/);
  assert.equal(sent.length, 0);
});
test('email needs no consent on file (Marcos, 2026-11-13): a contact with none is mailed and enrolled; the unsubscribe link and an opt-out still stop every email', async () => {
  const t = await tenant(); await emailOn(t);
  const nora = await person(t, 'Nora NoRecord', 'nora@rankhub-fixtures.com', { consent: false });
  const conv = await t.must('conversations', { action: 'open', contact_id: nora.id, channel: 'email' });
  const d = await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Your estimate', body: 'Hi Nora' });
  const r = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d.id });
  assert.equal(r.status, 'sent', JSON.stringify(r)); assert.equal(sent.length, 1);
  assert.equal(await one('SELECT 1 AS x FROM crm_consent WHERE contact_id=?', [nora.id]), null, 'sending records no consent');
  // She had no consent row; the link in that email still unsubscribes her, and nothing reaches her after that.
  assert.equal((await out.unsubscribe(out.unsubscribeToken(Number(d.id))))?.unsubscribed, true);
  const d2 = await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Again', body: 'Hi again' });
  const r2 = await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d2.id });
  assert.equal(r2.status, 'blocked'); assert.equal(r2.reason, 'Address is suppressed (unsubscribed or bounced)'); assert.equal(sent.length, 1);
  // Sequences: no record is enrolled; an opt-out a person recorded, or the unsubscribe, is not.
  const s = await sequence(t);
  const fred = await person(t, 'Fred Free', 'fred@rankhub-fixtures.com', { consent: false });
  const olga = await person(t, 'Olga Out', 'olga@rankhub-fixtures.com', { consent: false });
  await t.must('conversations', { action: 'consent', contact_id: olga.id, channel: 'email', status: 'revoked', source: 'Asked not to be emailed' });
  const e = await t.must('email-sequences', { action: 'enroll', sequence_id: s, contact_ids: [fred.id, olga.id, nora.id] });
  assert.equal(e.enrolled, 1);
  assert.deepEqual(e.skipped.map((x) => x.reason), ['The contact opted out of email', 'Address is suppressed (unsubscribed or bounced)']);
});
test('sequences are workspace- and project-scoped; members cannot write; a my-contacts-only login enrols and sees only its own contacts', async () => {
  const t = await tenant(); await emailOn(t); const other = await tenant('other'); const second = await secondProject(t);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const sid = await sequence(t);
  const mine = await person(t, 'Mine Owned', 'mine@rankhub-fixtures.com', { owner: rep.userId }); const theirs = await person(t, 'Other Person', 'other@rankhub-fixtures.com');
  assert.equal((await rep.act('email-sequences', { action: 'enroll', sequence_id: sid, contact_ids: [mine.id] })).statusCode, 403, 'enrolling is an owner/admin action');
  // the library function itself also honours the restriction (API keys, workflows and other callers reach it directly)
  const out1 = await seqs.enroll(rep.scope, { sequence_id: sid, contact_ids: [mine.id, theirs.id] });
  assert.deepEqual([out1.enrolled, out1.skipped.map((s) => [s.contact_id, s.reason])], [1, [[theirs.id, 'Contact not found']]]);
  await seqs.enroll(t.scope, { sequence_id: sid, contact_ids: [theirs.id] });
  assert.deepEqual((await seqs.listEnrollments(rep.scope, { sequence_id: sid })).map((e) => e.contact_id), [mine.id]);
  assert.equal((await seqs.listEnrollments(t.scope, { sequence_id: sid })).length, 2);
  const page = await rep.read('email-sequences', `&sequence=${sid}`);
  assert.deepEqual(page.extra.enrollments.map((e) => e.contact_id), [mine.id]);
  const find = await rep.read('email-sequences', `&sequence=${sid}&find=person`);
  assert.equal(find.extra.found.length, 0, 'the contact picker only offers its own contacts');
  const theirEnrollment = (await seqs.listEnrollments(t.scope, { sequence_id: sid })).find((e) => e.contact_id === theirs.id);
  await assert.rejects(() => seqs.stopEnrollment(rep.scope, { enrollment_id: theirEnrollment.id }), (e) => e.statusCode === 404);
  assert.equal((await rep.act('email-sequences', { action: 'save-sequence', name: 'x', steps })).statusCode, 403);
  // isolation
  assert.equal((await other.act('email-sequences', { action: 'enroll', sequence_id: sid, contact_ids: [mine.id] })).statusCode, 404);
  assert.equal((await second.act('email-sequences', { action: 'set-sequence-status', sequence_id: sid, status: 'paused' })).statusCode, 404);
  assert.equal((await second.act('email-sequences', { action: 'delete-sequence', sequence_id: sid, confirm: '1' })).statusCode, 404);
  assert.equal((await other.read('email-sequences')).extra.sequences.length, 0);
  assert.equal((await second.read('email-sequences')).extra.sequences.length, 0);
  assert.equal((await t.act('email-sequences', { action: 'save-sequence', name: 'Bad', steps: [{ subject: 'x', body: 'y', delay_days: 400 }] })).statusCode, 400);
  // deleting stops everyone in it
  await t.must('email-sequences', { action: 'delete-sequence', sequence_id: sid, confirm: '1' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_sequence_enrollments WHERE state='active'")).n), 0);
});

// ---------------- folders (D-A2-117) ----------------
test('folders nest four deep with breadcrumbs, hold templates, campaigns and sequences, and deleting one moves its contents up; no cross-project or cross-workspace reach', async () => {
  const t = await tenant(); const other = await tenant('other'); const second = await secondProject(t); const rep = await addUser(t, 'member', 'Riley Rep');
  const mk = async (name, parent = null, kind = 'template') => (await t.must('email-library', { action: 'save-folder', kind, name, parent_id: parent ?? '' })).id;
  const f1 = await mk('Fall'); const f2 = await mk('Roofing', f1); const f3 = await mk('Leads', f2); const f4 = await mk('Hot', f3);
  assert.equal((await t.act('email-library', { action: 'save-folder', kind: 'template', name: 'Too deep', parent_id: f4 })).statusCode, 400);
  assert.equal((await t.act('email-library', { action: 'save-folder', kind: 'template', name: 'fall' })).statusCode, 409, 'same name at the same level');
  const cf = await mk('Fall', null, 'campaign'); assert.ok(cf, 'the same name in another kind is fine');
  const view = await t.read('email-library', `&kind=template&folder=${f3}`);
  assert.deepEqual(view.extra.folders.path.map((p) => p.name), ['Fall', 'Roofing', 'Leads']);
  assert.deepEqual(view.extra.folders.children.map((c) => c.name), ['Hot']);
  // move a folder under its own child: refused
  assert.equal((await t.act('email-library', { action: 'save-folder', kind: 'template', folder_id: f1, name: 'Fall', parent_id: f3 })).statusCode, 400);
  // items
  const tplId = Number((await q("INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, blocks) VALUES (?,?,'Spring','Hi','[]')", [t.workspaceId, t.projectId])).insertId);
  await t.must('campaigns', { action: 'save-campaign', name: 'Winter', channel: 'email', subject: 'Snow', body: 'Hi' });
  const campId = Number((await one('SELECT id FROM crm_campaigns WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).id);
  await t.must('email-library', { action: 'move-item', kind: 'campaign', item_id: campId, folder_id: cf });
  assert.equal(Number((await one('SELECT folder_id FROM crm_campaigns WHERE id=?', [campId])).folder_id), cf);
  assert.equal((await second.act('email-library', { action: 'move-item', kind: 'campaign', item_id: campId, folder_id: '' })).statusCode, 404);
  await t.must('email-library', { action: 'move-item', kind: 'template', item_id: tplId, folder_id: f3 });
  assert.equal(Number((await one('SELECT folder_id FROM crm_email_templates WHERE id=?', [tplId])).folder_id), f3);
  const sid = await sequence(t, 'Seq in folder');
  const sf = await mk('Seqs', null, 'sequence');
  await t.must('email-library', { action: 'move-item', kind: 'sequence', item_id: sid, folder_id: sf });
  assert.equal((await t.read('email-sequences', `&folder=${sf}`)).extra.sequences.length, 1);
  assert.equal((await t.act('email-library', { action: 'move-item', kind: 'sequence', item_id: sid, folder_id: f3 })).statusCode, 404, 'a template folder is not a sequence folder');
  // isolation
  assert.equal((await second.act('email-library', { action: 'move-item', kind: 'template', item_id: tplId, folder_id: '' })).statusCode, 404);
  assert.equal((await second.act('email-library', { action: 'delete-folder', folder_id: f1, confirm: '1' })).statusCode, 404);
  assert.equal((await other.act('email-library', { action: 'save-folder', kind: 'template', name: 'x', folder_id: f1 })).statusCode, 404);
  assert.equal((await second.read('email-library', '&kind=template')).extra.folders.children.length, 0);
  assert.equal((await rep.act('email-library', { action: 'save-folder', kind: 'template', name: 'Mine' })).statusCode, 403);
  // delete the middle folder: its folder and items move up
  await t.must('email-library', { action: 'delete-folder', folder_id: f3, confirm: '1' });
  assert.equal(Number((await one('SELECT folder_id FROM crm_email_templates WHERE id=?', [tplId])).folder_id), f2);
  assert.equal(Number((await one('SELECT parent_id FROM crm_email_folders WHERE id=?', [f4])).parent_id), f2);
});

// ---------------- HTML import (D-A2-116) ----------------
const DIRTY = '<html><head><title>Fall Special</title><style>.x{color:red}</style><script>alert(1)</script></head><body onload="x()"><h1 style="color:#123456;background:url(javascript:alert(1))">Fall gutters</h1><p>Book <a href="javascript:alert(1)">now</a> or <a href="https://example.com/book" onclick="x()">online</a></p><img src="https://example.com/i.png" onerror="x()"><form action="https://evil.example"><input name="a"></form><iframe src="https://evil.example"></iframe></body></html>';
test('HTML import cleans the page into one editable block, never stores a script, and rejects empty, oversized and non-owner imports', async () => {
  const t = await tenant(); const other = await tenant('other'); const rep = await addUser(t, 'member', 'Riley Rep');
  const r = await t.must('email-library', { action: 'import-html', source: 'mailchimp', html: DIRTY });
  const row = await one('SELECT * FROM crm_email_templates WHERE id=?', [r.id]);
  assert.deepEqual([row.name, row.subject, Number(row.workspace_id), Number(row.project_id)], ['Fall Special', 'Fall Special', t.workspaceId, t.projectId]);
  for (const bad of ['<script', 'alert(1)', 'onload', 'onclick', 'onerror', 'javascript:', '<style', '<iframe', '<form', '<input', 'evil.example']) assert.ok(!row.blocks.includes(bad), bad);
  const blocks = JSON.parse(row.blocks);
  assert.equal(blocks.length, 1); assert.equal(blocks[0].type, 'html'); assert.ok(blocks[0].html.includes('Fall gutters') && blocks[0].html.includes('href="https://example.com/book"'));
  assert.equal((await t.act('email-library', { action: 'import-html', html: '   ' })).statusCode, 400);
  assert.equal((await t.act('email-library', { action: 'import-html', html: '<script>alert(1)</script>' })).statusCode, 400);
  assert.equal((await t.act('email-library', { action: 'import-html', html: `<p>${'a'.repeat(310 * 1024)}</p>` })).statusCode, 400);
  assert.equal((await t.act('email-library', { action: 'import-html', html: `<p>${'b&c '.repeat(30000)}</p>` })).statusCode, 400, 'too large even after cleaning');
  assert.equal((await rep.act('email-library', { action: 'import-html', html: DIRTY })).statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_email_templates WHERE workspace_id=?', [other.workspaceId])).n), 0);
  assert.equal((await t.act('email-library', { action: 'import-html', html: DIRTY, folder_id: 999999 })).statusCode, 404);
});
test('importing from a web address goes through the network guard: https only, no private hosts, size and type limits; the fetcher is never called for a refused address', async () => {
  const t = await tenant(); let calls = 0;
  lib.setImportFetch(async () => { calls += 1; return { text: DIRTY }; });
  for (const url of ['http://example.com/a', 'https://127.0.0.1/a', 'https://localhost/a', 'https://169.254.169.254/latest/meta-data', 'https://user:pw@rankhub-fixtures.com/a', 'https://example.com:8443/a', 'https://intranet/a', 'https://printer.local/a', 'file:///etc/passwd']) {
    assert.equal((await t.act('email-library', { action: 'import-html', url })).statusCode, 400, url);
  }
  assert.equal(calls, 0);
  const good = await t.must('email-library', { action: 'import-html', source: 'url', url: 'https://mailchi.mp/abc/fall' });
  assert.equal(calls, 1); assert.ok(good.id);
  // the real fetcher refuses names that resolve to private addresses (checked on every connection)
  lib.setImportFetch(null);
  const err = await t.act('email-library', { action: 'import-html', url: 'https://printer.internal.example.invalid/a' });
  assert.equal(err.statusCode, 502, 'unreachable or private: a plain error, nothing fetched');
});

// ---------------- template sharing (D-A2-118) ----------------
test('share by link: a copy lands in the other account; links expire, can be withdrawn and are limited; push copies to this account\'s other projects only', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const second = await secondProject(a); const rep = await addUser(a, 'member', 'Riley Rep');
  const blocks = JSON.stringify([{ type: 'heading', text: 'Fall gutters', level: 1, align: 'left' }, { type: 'text', text: 'Book now', align: 'left' }]);
  const tplId = Number((await q("INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, blocks) VALUES (?,?,'Fall promo','Gutters','Promotion',?)", [a.workspaceId, a.projectId, blocks])).insertId);
  assert.equal((await rep.act('email-library', { action: 'create-share', template_id: tplId })).statusCode, 403);
  assert.equal((await b.act('email-library', { action: 'create-share', template_id: tplId })).statusCode, 404, 'only the owner account can share it');
  const s = await a.must('email-library', { action: 'create-share', template_id: tplId });
  assert.match(s.url, /\/crm\/email-template-share\/[a-f0-9]{32}$/);
  assert.equal((await a.read('email-library', '&tab=share')).extra.shares.length, 1);
  const redirect = await b.b.get(s.url.replace(/^https?:\/\/[^/]+/, ''));
  assert.equal(redirect.statusCode, 303); assert.match(redirect.headers.location, /tab=share&share=/);
  assert.ok([301, 302, 303, 401].includes((await createBrowser(app).get(s.url.replace(/^https?:\/\/[^/]+/, ''))).statusCode), 'you must be signed in');
  const info = await b.read('email-library', `&tab=share&share=${s.token}`);
  assert.deepEqual([info.extra.shareInfo.name, info.extra.shareInfo.subject], ['Fall promo', 'Gutters']);
  const got = await b.must('email-library', { action: 'accept-share', token: s.url });
  const copy = await one('SELECT * FROM crm_email_templates WHERE id=?', [got.id]);
  assert.deepEqual([Number(copy.workspace_id), Number(copy.project_id), copy.name, JSON.parse(copy.blocks).length], [b.workspaceId, b.projectId, 'Shared: Fall promo', 2]);
  assert.equal((await one('SELECT uses FROM crm_template_shares WHERE token=?', [s.token])).uses, 1);
  await q("UPDATE crm_email_templates SET name='Edited later' WHERE id=?", [tplId]);
  assert.equal((await one('SELECT name FROM crm_email_templates WHERE id=?', [got.id])).name, 'Shared: Fall promo', 'it is a copy');
  // withdrawn, expired, junk
  const s2 = await a.must('email-library', { action: 'create-share', template_id: tplId });
  const id2 = (await one('SELECT id FROM crm_template_shares WHERE token=?', [s2.token])).id;
  await a.must('email-library', { action: 'revoke-share', share_id: id2 });
  assert.equal((await b.act('email-library', { action: 'accept-share', token: s2.token })).statusCode, 404);
  const s3 = await a.must('email-library', { action: 'create-share', template_id: tplId });
  await q("UPDATE crm_template_shares SET expires_at='2000-01-01 00:00:00' WHERE token=?", [s3.token]);
  assert.equal((await b.act('email-library', { action: 'accept-share', token: s3.token })).statusCode, 404);
  for (const token of ['', 'nope', '../etc/passwd', 'A'.repeat(32)]) assert.equal((await b.act('email-library', { action: 'accept-share', token })).statusCode, 400, token);
  assert.equal((await b.read('email-library', `&tab=share&share=${s3.token}`)).extra.shareInfo, null);
  await q('UPDATE crm_template_shares SET uses=25 WHERE token=?', [s.token]);
  assert.equal((await b.act('email-library', { action: 'accept-share', token: s.token })).statusCode, 404, 'the use limit');
  // push to another project of the same workspace
  const pushed = await a.must('email-library', { action: 'push-template', template_id: tplId, project_ids: [second.projectId] });
  assert.equal(pushed.copied.length, 1);
  assert.equal(Number((await one('SELECT project_id FROM crm_email_templates WHERE id=?', [pushed.copied[0].template_id])).project_id), second.projectId);
  assert.equal((await a.act('email-library', { action: 'push-template', template_id: tplId, project_ids: [b.projectId] })).statusCode, 404, 'never into another account');
  assert.equal((await a.act('email-library', { action: 'push-template', template_id: tplId, project_ids: [a.projectId] })).statusCode, 400, 'not to itself');
  assert.equal((await second.act('email-library', { action: 'push-template', template_id: tplId, project_ids: [a.projectId] })).statusCode, 404, 'the template belongs to the other project');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_email_templates WHERE workspace_id=?', [b.workspaceId])).n), 1);
});

// ---------------- chat widget: files, voice notes, page rules (D-A2-078, D-A2-081) ----------------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture-image-bytes')]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('fixture-voice-bytes')]);
async function widgetFor(t, name = 'Site chat', extra = {}) {
  const r = await t.must('conversations', { action: 'save-widget', tab: 'settings', name, greeting: 'Hi', color: '#1f6feb', allowed_origins: '', ...extra });
  return one('SELECT * FROM crm_chat_widgets WHERE id=?', [r.id]);
}
async function visitorChat(token) {
  const r = await app.inject({ method: 'POST', url: `/wc/${token}/messages`, payload: { visitor: '', body: 'Hello there', name: 'Vic Visitor', page: 'https://example.com/pricing' } });
  assert.equal(r.statusCode, 200, r.body); return r.json();
}
const upload = async (token, visitor, body, type, name = 'file') => { await q('DELETE FROM security_rate_limits'); return app.inject({ method: 'POST', url: `/wc/${token}/file?name=${encodeURIComponent(name)}`, payload: body, headers: { 'content-type': type, 'x-rh-visitor': visitor } }); };
test('a visitor sends a picture and a voice note; staff open the picture and play the note; everything else is refused', async () => {
  const t = await tenant(); const w = await widgetFor(t);
  const first = await visitorChat(w.token);
  const png = await upload(w.token, first.visitor, PNG, 'image/png', '../../roof<b>.png');
  assert.equal(png.statusCode, 200, png.body);
  const voice = await upload(w.token, first.visitor, WEBM, 'audio/webm;codecs=opus', 'Voice note');
  assert.equal(voice.statusCode, 200, voice.body);
  const rows = await q('SELECT f.*, m.direction, m.body FROM crm_message_files f JOIN crm_messages m ON m.id=f.message_id ORDER BY f.id');
  assert.deepEqual(rows.map((r) => [r.mime, r.direction, r.channel, r.status, Number(r.workspace_id)]), [['image/png', 'inbound', 'chat', 'ready', t.workspaceId], ['audio/webm', 'inbound', 'chat', 'ready', t.workspaceId]]);
  assert.ok(!/[\\/<>]/.test(rows[0].name) && rows[0].name.endsWith('.png'), rows[0].name);
  assert.equal(rows[1].body, 'Voice note'); assert.equal(rows[1].name, 'Voice note.webm');
  const opened = await t.b.get(`/crm/conversations/file/${rows[0].id}?project=${t.projectId}&inline=1`);
  assert.equal(opened.statusCode, 200); assert.equal(opened.headers['content-type'], 'image/png'); assert.equal(opened.headers['x-content-type-options'], 'nosniff'); assert.match(opened.headers['content-security-policy'], /sandbox/);
  const thread = await t.b.get(`/crm/conversations?project=${t.projectId}&c=${rows[0].conversation_id ?? (await one('SELECT conversation_id FROM crm_messages WHERE id=?', [rows[0].message_id])).conversation_id}`);
  assert.equal(thread.statusCode, 200); assert.match(thread.body, /<audio controls/); assert.match(thread.body, /<img src="\/crm\/conversations\/file\//);
  // refused
  const bad = [[Buffer.from('<script>alert(1)</script>'), 'text/html'], [Buffer.from('<svg onload=alert(1)>'), 'image/svg+xml'], [Buffer.from('MZ fake program'), 'application/octet-stream'], [Buffer.from('<script>alert(1)</script>'), 'image/png'], [PNG, 'audio/webm'], [Buffer.alloc(0), 'image/png']];
  for (const [body, type] of bad) assert.equal((await upload(w.token, first.visitor, body, type)).statusCode, 400, type);
  assert.ok([400, 413].includes((await upload(w.token, first.visitor, Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 + 2048)]), 'image/png')).statusCode), 'over 5 MB');
  config.crm.chatWidgetVoice = false;
  assert.equal((await upload(w.token, first.visitor, WEBM, 'audio/webm')).statusCode, 400, 'voice notes can be switched off');
  assert.equal((await upload(w.token, first.visitor, PNG, 'image/png')).statusCode, 200, 'pictures still work');
});
test('chat files: a visitor needs an existing chat on THIS widget; the secret is not accepted in the URL; a disabled or foreign widget refuses; the per-chat file limit holds; assigned-only logins cannot open another contact\'s file', async () => {
  const t = await tenant(); const other = await tenant('other'); const second = await secondProject(t);
  const w = await widgetFor(t); const w2 = await widgetFor(t, 'Other widget'); const foreign = await widgetFor(other, 'Foreign');
  const first = await visitorChat(w.token);
  assert.equal((await upload(w.token, '', PNG, 'image/png')).statusCode, 400, 'no chat yet');
  assert.equal((await upload(w.token, 'f'.repeat(32), PNG, 'image/png')).statusCode, 400, 'unknown visitor');
  assert.equal((await upload(w2.token, first.visitor, PNG, 'image/png')).statusCode, 400, 'a visitor of another widget');
  assert.equal((await upload(foreign.token, first.visitor, PNG, 'image/png')).statusCode, 400, 'a visitor of another workspace');
  const inUrl = await app.inject({ method: 'POST', url: `/wc/${w.token}/file?visitor=${first.visitor}`, payload: PNG, headers: { 'content-type': 'image/png' } });
  assert.equal(inUrl.statusCode, 400, 'the visitor secret travels in a header only');
  const gone = await widgetFor(t, 'Gone'); const goneChat = await visitorChat(gone.token);
  await q('UPDATE crm_chat_widgets SET enabled=0 WHERE id=?', [gone.id]);
  assert.equal((await upload(gone.token, goneChat.visitor, PNG, 'image/png')).statusCode, 404);
  const restricted = await widgetFor(t, 'Restricted'); await q('UPDATE crm_chat_widgets SET allowed_origins=? WHERE id=?', ['allowed.example.com', restricted.id]);
  const rchat = await visitorChat(restricted.token).catch(() => null); // the chat message itself needs an allowed origin
  assert.equal(rchat, null);
  const rv = await app.inject({ method: 'POST', url: `/wc/${restricted.token}/file`, payload: PNG, headers: { 'content-type': 'image/png', origin: 'https://evil.example.com', 'x-rh-visitor': first.visitor } });
  assert.equal(rv.statusCode, 403);
  // the per-chat limit
  const ok1 = await upload(w.token, first.visitor, PNG, 'image/png'); assert.equal(ok1.statusCode, 200);
  await q(`INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) SELECT workspace_id, project_id, message_id, 'x.png', 'image/png', 10, storage_key, 'ready', 'chat' FROM crm_message_files WHERE workspace_id=? LIMIT 1`, [t.workspaceId]);
  for (let i = 0; i < 19; i++) await q(`INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) SELECT workspace_id, project_id, message_id, 'x.png', 'image/png', 10, storage_key, 'ready', 'chat' FROM crm_message_files WHERE workspace_id=? LIMIT 1`, [t.workspaceId]);
  assert.equal((await upload(w.token, first.visitor, PNG, 'image/png')).statusCode, 429);
  // staff access: another workspace, another project, a my-contacts-only login
  const file = await one('SELECT id FROM crm_message_files WHERE workspace_id=? ORDER BY id LIMIT 1', [t.workspaceId]);
  assert.equal((await other.b.get(`/crm/conversations/file/${file.id}?project=${other.projectId}`)).statusCode, 404);
  assert.equal((await second.b.get(`/crm/conversations/file/${file.id}?project=${second.projectId}`)).statusCode, 404);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  assert.equal((await rep.b.get(`/crm/conversations/file/${file.id}?project=${t.projectId}`)).statusCode, 404, 'the visitor is not this login\'s contact');
  assert.equal((await t.b.get(`/crm/conversations/file/${file.id}?project=${t.projectId}`)).statusCode, 200);
  assert.ok([301, 302, 303, 401].includes((await createBrowser(app).get(`/crm/conversations/file/${file.id}`)).statusCode));
});
test('a widget takes at most 200 files or 250 MB of visitor uploads a day, however many chats; the cap is per widget', async () => {
  const t = await tenant(); const w = await widgetFor(t); const w2 = await widgetFor(t, 'Other widget');
  const a = await visitorChat(w.token); const b = await visitorChat(w.token); const c = await visitorChat(w2.token); const d = await visitorChat(w.token); // a fresh chat: the per-chat limit (20) is not in play for it
  const ok1 = await upload(w.token, a.visitor, PNG, 'image/png'); assert.equal(ok1.statusCode, 200);
  const base = await one('SELECT message_id, storage_key FROM crm_message_files WHERE workspace_id=? LIMIT 1', [t.workspaceId]);
  const bMsg = await one("SELECT conversation_id FROM crm_chat_visitors WHERE visitor_token=?", [b.visitor]);
  const bMessage = await one("SELECT id FROM crm_messages WHERE conversation_id=? AND direction='inbound' LIMIT 1", [bMsg.conversation_id]);
  // 199 more files in the other visitor's chat of the SAME widget: one short of the cap in total, so one more is fine, then none
  for (let i = 0; i < 198; i++) await q("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel) VALUES (?,?,?,'x.png','image/png',10,?,'ready','chat')", [t.workspaceId, t.projectId, bMessage.id, base.storage_key]);
  assert.equal((await upload(w.token, a.visitor, PNG, 'image/png')).statusCode, 200, 'the 200th file is accepted');
  const over = await upload(w.token, a.visitor, PNG, 'image/png');
  assert.equal(over.statusCode, 429); assert.equal(over.json().error, 'daily_limit');
  assert.equal((await upload(w.token, d.visitor, PNG, 'image/png')).statusCode, 429, 'the cap belongs to the widget, not to one chat');
  assert.equal((await upload(w2.token, c.visitor, PNG, 'image/png')).statusCode, 200, 'another widget is not affected');
  // a day later the cap is open again
  await q("UPDATE crm_message_files SET created_at=DATE_SUB(NOW(), INTERVAL 2 DAY) WHERE workspace_id=?", [t.workspaceId]);
  assert.equal((await upload(w.token, a.visitor, PNG, 'image/png')).statusCode, 200);
  // the byte cap
  await q("UPDATE crm_message_files SET size_bytes=? WHERE id=(SELECT id FROM (SELECT MAX(id) AS id FROM crm_message_files WHERE workspace_id=?) x)", [250 * 1024 * 1024, t.workspaceId]);
  const big = await upload(w.token, d.visitor, PNG, 'image/png');
  assert.equal(big.statusCode, 429); assert.equal(big.json().error, 'daily_limit');
});
test('page-specific widgets: the page rule is saved, the script of any widget of the project carries every rule so only the matching one shows; other projects and workspaces are not in it', async () => {
  const t = await tenant(); const other = await tenant('other'); const second = await secondProject(t); const rep = await addUser(t, 'member', 'Riley Rep');
  const wide = await widgetFor(t, 'Site-wide'); const pricing = await widgetFor(t, 'Pricing');
  await t.must('conversations', { action: 'save-widget', tab: 'settings', widget_id: pricing.id, enabled: '1', name: 'Pricing', greeting: 'Hi', color: '#1f6feb', allowed_origins: '', pages: '/pricing\n/services/*' });
  assert.deepEqual((await t.read('conversations', '&tab=settings')).extra.widgets.find((w) => Number(w.id) === Number(pricing.id)).pages, ['/pricing', '/services/*']);
  const foreign = await widgetFor(other, 'Foreign'); const sibling = await widgetFor(second, 'Sibling project');
  const js = (await app.inject({ url: `/wc/${wide.token}/widget.js` })).body;
  const cfg = JSON.parse(/var CFG = (\{.*\});/.exec(js)[1]);
  assert.deepEqual(cfg.pages, []);
  assert.deepEqual(cfg.routes.map((r) => [r.token, r.pages]), [[wide.token, []], [pricing.token, ['/pricing', '/services/*']]]);
  assert.ok(!js.includes(foreign.token) && !js.includes(sibling.token));
  assert.deepEqual(JSON.parse(/var CFG = (\{.*\});/.exec((await app.inject({ url: `/wc/${pricing.token}/widget.js` })).body)[1]).pages, ['/pricing', '/services/*']);
  // an edit that sends no "pages" keeps them; blank clears; junk is refused
  await t.must('conversations', { action: 'save-widget', tab: 'settings', widget_id: pricing.id, enabled: '1', name: 'Pricing', greeting: 'Hello', color: '#1f6feb', allowed_origins: '' });
  assert.equal((await widgets.listWidgets(t.scope)).find((w) => Number(w.id) === Number(pricing.id)).pages.length, 2);
  assert.equal((await t.act('conversations', { action: 'save-widget', tab: 'settings', widget_id: pricing.id, enabled: '1', name: 'Pricing', greeting: 'Hello', color: '#1f6feb', allowed_origins: '', pages: '<script>' })).statusCode, 400);
  await t.must('conversations', { action: 'save-widget', tab: 'settings', widget_id: pricing.id, enabled: '1', name: 'Pricing', greeting: 'Hello', color: '#1f6feb', allowed_origins: '', pages: '' });
  assert.equal((await widgets.listWidgets(t.scope)).find((w) => Number(w.id) === Number(pricing.id)).pages.length, 0);
  assert.equal((await rep.act('conversations', { action: 'save-widget', tab: 'settings', widget_id: wide.id, name: 'x', greeting: 'x', color: '#1f6feb', pages: '/x' })).statusCode, 403);
  assert.equal((await other.act('conversations', { action: 'save-widget', tab: 'settings', widget_id: wide.id, name: 'x', greeting: 'x', color: '#1f6feb', pages: '/x' })).statusCode, 404);
});

// ---------------- the pages themselves ----------------
test('the three new pages render in the browser view for an owner and read-only for a member, and show up in the tool list', async () => {
  const t = await tenant(); const rep = await addUser(t, 'member', 'Riley Rep');
  for (const [tool, tabs] of [['email-delivery', ['providers', 'unsubscribe', 'test', 'recheck']], ['email-sequences', ['']], ['email-library', ['folders', 'import', 'share']]]) {
    for (const tab of tabs) for (const who of [t, rep]) {
      const r = await who.b.get(`/crm/${tool}?project=${t.projectId}${tab ? `&tab=${tab}` : ''}`);
      assert.equal(r.statusCode, 200, `${tool} ${tab} ${who.role}: ${r.body.slice(0, 200)}`);
      assert.doesNotMatch(r.body, /S3cretPass|\[object Object\]/);
    }
  }
  assert.equal((await rep.act('email-library', { action: 'import-html', html: DIRTY })).statusCode, 403);
});
