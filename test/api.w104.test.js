// W10.4 developer-platform endpoints with every flag ON (src/api/parity-w104.js, src/crm/webhooks.js searchDeliveries,
// src/api/keys.js idle expiry): countdown timers (D-A6-085), email reads (D-A6-084), the inbound-reply record (D-A6-081),
// the webhook delivery search (GHL-246) and the 90-day idle key expiry (D-A6-078). Each one: works, pages, refuses a
// read-only key and a foreign workspace or project, and sends nothing. The flags-off case is in api.w104-off.test.js.
process.env.RANKHUB_API_COUNTDOWN = '1';
process.env.RANKHUB_API_EMAIL_READ = '1';
process.env.RANKHUB_API_INBOUND_RECORD = '1';
process.env.RANKHUB_WEBHOOK_LOG_SEARCH = '1';
process.env.RANKHUB_KEY_IDLE_EXPIRY = '1';
// The idle clock starts at this date. 80 days ago: a key idle for a year still works today (it has 10 days left).
process.env.RANKHUB_KEY_IDLE_SINCE = new Date(Date.now() - 80 * 86400000).toISOString().slice(0, 10);
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits, createKey } = await import('../src/api/keys.js');

let app;
const realFetch = globalThis.fetch;
let outbound = [];
before(async () => {
  if (!ok) return;
  app = await buildApp({ logger: false });
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`outbound fetch in test: ${url}`); };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { if (!ok) return; await resetTables(); resetRateLimits(); outbound = []; });

// An account with its own workspace, a first project and an all-scope key. Optional second project in the same workspace.
async function account(email, { second = false } = {}) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: `${email.split('@')[0]}.example.com`, name: 'Main', location_code: '2840' });
  const user0 = await one('SELECT workspace_id FROM users WHERE email = ?', [email]);
  // The second project is inserted directly: the free plan's project limit would refuse it through /projects/new.
  if (second) await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?,?,?,2840)', [user0.workspace_id, 'Second', `${email.split('@')[0]}-two.example.com`]);
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const projects = await q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id', [user.workspace_id]);
  assert.equal(projects.length, second ? 2 : 1, 'the test account has the projects it needs');
  const scope = { workspaceId: user.workspace_id, projectId: projects[0].id, userId: user.id, role: 'owner' };
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
  return { H, user, projects, scope, call };
}
async function readOnlyKey(a) {
  const k = await createKey({ workspaceId: a.scope.workspaceId, userId: a.user.id, name: 'read only', scopes: ['read'], expiresDays: 30 });
  return { authorization: `Bearer ${k.raw}` };
}
// A key that acts as a viewer login (role viewer = read only). Its scopes say write, so only the role refuses it.
async function viewerKey(a) {
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,'viewer',NOW())", [a.scope.workspaceId, 'viewer@example.com', 'x', 'Viewer']);
  const k = await createKey({ workspaceId: a.scope.workspaceId, userId: u.insertId, name: 'viewer', scopes: ['read', 'run', 'write', 'publish'] });
  return { authorization: `Bearer ${k.raw}` };
}
async function contactIn(a, projectId, name = 'Test Person') {
  const r = await a.call('POST', '/api/v1/ghl/contacts/', { locationId: String(projectId), firstName: name.split(' ')[0], lastName: 'Example', email: `${name.split(' ')[0].toLowerCase()}.${projectId}@example.com` });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().contact.id;
}

// ---------- D-A6-085 countdown timers ----------
test('countdown timers: create, list, read, update, archive and unarchive over the API; a foreign project or workspace gets 404', skip, async () => {
  const a = await account('w104cd1@example.com', { second: true });
  const [p1, p2] = a.projects.map((p) => p.id);
  const made = await a.call('POST', `/api/v1/countdown-timers?project=${p1}`, { name: 'Spring sale', kind: 'fixed', ends_at: '2099-01-01T00:00', tz: 'America/New_York' });
  assert.equal(made.statusCode, 201, made.body);
  const t = made.json();
  assert.match(t.token, /^[a-f0-9]{32}$/);
  assert.equal(t.timer.name, 'Spring sale');
  const id = t.timer.id;
  const list = await a.call('GET', `/api/v1/countdown-timers?project=${p1}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().timers.length, 1);
  assert.equal((await a.call('GET', `/api/v1/countdown-timers/${id}?project=${p1}`)).json().timer.kind, 'fixed');
  const upd = await a.call('PUT', `/api/v1/countdown-timers/${id}?project=${p1}`, { name: 'Spring sale 2', kind: 'fixed', ends_at: '2099-02-01T00:00' });
  assert.equal(upd.statusCode, 200, upd.body);
  assert.equal(upd.json().timer.name, 'Spring sale 2');
  assert.equal((await a.call('POST', `/api/v1/countdown-timers/${id}/archive?project=${p1}`, {})).statusCode, 200);
  assert.equal((await a.call('GET', `/api/v1/countdown-timers?project=${p1}`)).json().timers.length, 0, 'archived timers leave the list');
  assert.equal((await a.call('GET', `/api/v1/countdown-timers?project=${p1}&archived=1`)).json().timers.length, 1);
  assert.equal((await a.call('POST', `/api/v1/countdown-timers/${id}/archive?project=${p1}`, { archived: '0' })).statusCode, 200);
  // the second project does not see the first project's timer
  assert.equal((await a.call('GET', `/api/v1/countdown-timers/${id}?project=${p2}`)).statusCode, 404);
  assert.equal((await a.call('GET', `/api/v1/countdown-timers?project=${p2}`)).json().timers.length, 0);
  assert.equal((await a.call('PUT', `/api/v1/countdown-timers/${id}?project=${p2}`, { name: 'x', kind: 'fixed', ends_at: '2099-02-01T00:00' })).statusCode, 404);
  // another workspace
  const b = await account('w104cd2@example.com');
  assert.equal((await b.call('GET', `/api/v1/countdown-timers/${id}`)).statusCode, 404);
  assert.equal((await b.call('POST', `/api/v1/countdown-timers/${id}/archive`, {})).statusCode, 404);
  assert.equal((await b.call('GET', `/api/v1/countdown-timers`)).json().timers.length, 0);
  assert.equal(Number((await one('SELECT archived_at FROM crm_countdown_timers WHERE id=?', [id])).archived_at), 0, 'the timer is unarchived');
});
test('countdown timers: a read-only key is refused on every write and the timer is unchanged', skip, async () => {
  const a = await account('w104cd3@example.com');
  const made = await a.call('POST', '/api/v1/countdown-timers', { name: 'Keep me', kind: 'fixed', ends_at: '2099-01-01T00:00' });
  const id = made.json().timer.id;
  const R = await readOnlyKey(a);
  const post = await app.inject({ method: 'POST', url: '/api/v1/countdown-timers', headers: R, payload: { name: 'Denied', kind: 'fixed', ends_at: '2099-01-01T00:00' } });
  assert.equal(post.statusCode, 403, post.body);
  assert.equal(post.json().error, 'permission_denied');
  assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/countdown-timers/${id}`, headers: R, payload: { name: 'Changed', kind: 'fixed', ends_at: '2099-01-01T00:00' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/countdown-timers/${id}/archive`, headers: R, payload: {} })).statusCode, 403);
  const V = await viewerKey(a);
  const viewerPost = await app.inject({ method: 'POST', url: '/api/v1/countdown-timers', headers: V, payload: { name: 'Viewer', kind: 'fixed', ends_at: '2099-01-01T00:00' } });
  assert.equal(viewerPost.statusCode, 403, 'a viewer login is refused even with a write-scoped key');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/countdown-timers', headers: V })).statusCode, 200, 'a viewer reads');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/countdown-timers', headers: R })).statusCode, 200, 'the same key still reads');
  assert.equal((await one('SELECT name FROM crm_countdown_timers WHERE id=?', [id])).name, 'Keep me');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_countdown_timers')).n), 1);
});

// ---------- D-A6-084 email campaign, template and statistics reads ----------
test('email reads: campaigns and templates page, read one, and stats; another project and workspace get 404', skip, async () => {
  const a = await account('w104em1@example.com', { second: true });
  const [p1, p2] = a.projects.map((p) => p.id);
  for (let i = 1; i <= 3; i++) {
    await q("INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, status) VALUES (?,?,?,'email',?,'Hello','draft')", [a.scope.workspaceId, p1, `Campaign ${i}`, `Subject ${i}`]);
  }
  const sms=await q("INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, status) VALUES (?,?,'Text blast','sms','','Hi','draft')", [a.scope.workspaceId, p1]);
  await q("INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, status) VALUES (?,?,'Other project','email','x','Hi','draft')", [a.scope.workspaceId, p2]);
  for(const suffix of ['', '/stats']){
    const hidden=await a.call('GET',`/api/v1/email/campaigns/${sms.insertId}${suffix}?project=${p1}`);
    assert.equal(hidden.statusCode,404,'Email endpoints must exclude other channels.');
  }
  const page1 = await a.call('GET', `/api/v1/email/campaigns?project=${p1}&limit=2&offset=0`);
  assert.equal(page1.statusCode, 200, page1.body);
  assert.equal(page1.json().total, 3, 'sms campaigns and other projects are not counted');
  assert.equal(page1.json().items.length, 2);
  assert.ok(page1.json().items.every((c) => c.channel === 'email'));
  const page2 = await a.call('GET', `/api/v1/email/campaigns?project=${p1}&limit=2&offset=2`);
  assert.equal(page2.json().items.length, 1);
  const first = page1.json().items[0];
  const one1 = await a.call('GET', `/api/v1/email/campaigns/${first.id}?project=${p1}`);
  assert.equal(one1.statusCode, 200, one1.body);
  assert.equal(one1.json().campaign.name, first.name);
  assert.equal(one1.json().campaign.body, undefined, 'the body is not in the campaign read');
  const stats = await a.call('GET', `/api/v1/email/campaigns/${first.id}/stats?project=${p1}`);
  assert.equal(stats.statusCode, 200, stats.body);
  assert.equal(stats.json().stats.sent, 0, 'nothing is sent by this API');
  assert.equal((await a.call('GET', `/api/v1/email/campaigns/${first.id}?project=${p2}`)).statusCode, 404);
  assert.equal((await a.call('GET', `/api/v1/email/campaigns/${first.id}/stats?project=${p2}`)).statusCode, 404);
  // templates
  await q("INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, blocks, category) VALUES (?,?,'Spring note','Hello','[{\"type\":\"text\",\"text\":\"Hi\"}]','Newsletter')", [a.scope.workspaceId, p1]);
  await q("INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, blocks, category) VALUES (?,?,'Other project note','Hello','[]','Newsletter')", [a.scope.workspaceId, p2]);
  const tl = await a.call('GET', `/api/v1/email/templates?project=${p1}&category=Newsletter`);
  assert.equal(tl.statusCode, 200, tl.body);
  assert.equal(tl.json().total, 1);
  assert.equal(tl.json().items[0].name, 'Spring note');
  assert.equal((await a.call('GET', `/api/v1/email/templates?project=${p1}&search=zzz`)).json().total, 0);
  const tid = tl.json().items[0].id;
  const tr = await a.call('GET', `/api/v1/email/templates/${tid}?project=${p1}`);
  assert.equal(tr.statusCode, 200, tr.body);
  assert.equal(tr.json().template.blocks.length, 1);
  assert.equal(tr.json().template.blocks[0].type, 'text');
  assert.equal(tr.json().template.blocks[0].text, 'Hi');
  const other = (await one("SELECT id FROM crm_email_templates WHERE name='Other project note'")).id;
  assert.equal((await a.call('GET', `/api/v1/email/templates/${other}?project=${p1}`)).statusCode, 404);
  // a second workspace sees none of it
  const b = await account('w104em2@example.com');
  assert.equal((await b.call('GET', `/api/v1/email/campaigns/${first.id}`)).statusCode, 404);
  assert.equal((await b.call('GET', `/api/v1/email/templates/${tid}`)).statusCode, 404);
  assert.equal((await b.call('GET', '/api/v1/email/campaigns')).json().total, 0);
  assert.equal(outbound.length, 0, 'nothing reached the network');
});
test('email reads: a bad project id is a 400 and an unknown campaign is a 404', skip, async () => {
  const a = await account('w104em3@example.com');
  assert.equal((await a.call('GET', '/api/v1/email/campaigns?project=abc')).statusCode, 400);
  assert.equal((await a.call('GET', '/api/v1/email/campaigns/999999')).statusCode, 404);
});

// ---------- D-A6-081 record an inbound reply, never send ----------
test('inbound record: stores a received reply on the contact thread, skips automations, sends nothing', skip, async () => {
  const a = await account('w104ib1@example.com');
  const p1 = a.projects[0].id;
  const cid = await contactIn(a, p1, 'Riley Client');
  const r = await a.call('POST', `/api/v1/conversations/inbound-messages?project=${p1}`, { contact_id: cid, channel: 'sms', body: 'Can you come Tuesday?', from: '+15555550123' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().sent, false);
  const msg = await one('SELECT * FROM crm_messages WHERE id=?', [r.json().message_id]);
  assert.equal(msg.direction, 'inbound');
  assert.equal(msg.status, 'received');
  assert.equal(msg.body, 'Can you come Tuesday?');
  assert.equal(Number(msg.conversation_id), r.json().conversation_id);
  const conv = await one('SELECT * FROM crm_conversations WHERE id=?', [r.json().conversation_id]);
  assert.equal(conv.channel, 'sms');
  assert.equal(conv.last_preview, 'Can you come Tuesday?');
  // a second reply on the same channel joins the same thread
  const r2 = await a.call('POST', `/api/v1/conversations/inbound-messages?project=${p1}`, { contact_id: cid, channel: 'sms', body: 'Morning works' });
  assert.equal(r2.json().conversation_id, r.json().conversation_id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_conversations WHERE contact_id=?', [cid])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs')).n ?? 0), 0, 'no workflow run was started');
  assert.equal(outbound.length, 0, 'no outbound request');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE direction='outbound'")).n), 0);
});
test('inbound record: validation, a read-only key, a contact of another project or workspace', skip, async () => {
  const a = await account('w104ib2@example.com', { second: true });
  const [p1, p2] = a.projects.map((p) => p.id);
  const cid = await contactIn(a, p1, 'Pat Client');
  const base = `/api/v1/conversations/inbound-messages?project=${p1}`;
  assert.equal((await a.call('POST', base, { channel: 'sms', body: 'x' })).statusCode, 400, 'contact_id required');
  assert.equal((await a.call('POST', base, { contact_id: cid, channel: 'chat', body: 'x' })).statusCode, 400, 'channel limited to sms and email');
  assert.equal((await a.call('POST', base, { contact_id: cid, channel: 'sms', body: '   ' })).statusCode, 400, 'body required');
  assert.equal((await a.call('POST', base, { contact_id: cid, channel: 'sms', body: 'x'.repeat(5001) })).statusCode, 400);
  // the contact belongs to project 1, so project 2 cannot record on it
  assert.equal((await a.call('POST', `/api/v1/conversations/inbound-messages?project=${p2}`, { contact_id: cid, channel: 'sms', body: 'x' })).statusCode, 404);
  const R = await readOnlyKey(a);
  const denied = await app.inject({ method: 'POST', url: base, headers: R, payload: { contact_id: cid, channel: 'sms', body: 'x' } });
  assert.equal(denied.statusCode, 403, denied.body);
  const V = await viewerKey(a);
  const viewerDenied = await app.inject({ method: 'POST', url: base, headers: V, payload: { contact_id: cid, channel: 'sms', body: 'x' } });
  assert.equal(viewerDenied.statusCode, 403, 'a viewer login cannot record a reply');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages')).n), 0, 'nothing was stored');
  const b = await account('w104ib3@example.com');
  assert.equal((await b.call('POST', `/api/v1/conversations/inbound-messages?project=${b.projects[0].id}`, { contact_id: cid, channel: 'sms', body: 'x' })).statusCode, 404, 'another workspace');
});

test('a recorded reply is not a customer reply: the AI sweep selects nothing for it and the campaign reply count does not move', skip, async () => {
  const { candidates } = await import('../src/ai/conversation-ai.js');
  const { campaignReport } = await import('../src/crm/campaign-run.js');
  const a = await account('w104ib4@example.com');
  const p1 = a.projects[0].id;
  const cid = await contactIn(a, p1, 'Sam Sweep');
  const bot = { workspace_id: a.scope.workspaceId, project_id: p1, channels: ['email', 'sms'], followup_hours: 0, max_followups: 0 };
  const camp = await q("INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, status) VALUES (?,?,'Sweep campaign','email','Hello','Hi','draft')", [a.scope.workspaceId, p1]);
  await q("INSERT IGNORE INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [a.scope.workspaceId, p1, cid]);
  const conv = await one("SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel='email'", [p1, cid]);
  // the campaign's own message, sent a minute ago
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, sent_at, created_at) VALUES (?,?,?,'email','outbound','sam@example.com','Hello','Hi','sent',?,DATE_SUB(NOW(3), INTERVAL 1 MINUTE),DATE_SUB(NOW(3), INTERVAL 1 MINUTE))",
    [a.scope.workspaceId, p1, conv.id, camp.insertId]);
  const r = await a.call('POST', `/api/v1/conversations/inbound-messages?project=${p1}`, { contact_id: cid, channel: 'email', body: 'Sounds good' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().conversation_id, Number(conv.id));
  const swept = await candidates(bot);
  assert.ok(!swept.replies.includes(Number(conv.id)), 'the AI sweep does not pick the recorded reply');
  assert.equal((await campaignReport(a.scope, camp.insertId)).replied, 0, 'the recorded reply is not a campaign reply');
  // control: a reply that really came from the customer is picked up by both
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, created_at) VALUES (?,?,?,'email','inbound','sam@example.com','','Yes please','received',DATE_ADD(NOW(3), INTERVAL 1 SECOND))",
    [a.scope.workspaceId, p1, conv.id]);
  assert.ok((await candidates(bot)).replies.includes(Number(conv.id)), 'control: a real customer reply is swept');
  assert.equal((await campaignReport(a.scope, camp.insertId)).replied, 1, 'control: a real customer reply counts');
  assert.equal(outbound.length, 0);
});

test('paging: whole numbers are clamped (limit 1 to 200, offset up to 100000) and anything else is a 400, never a 500', skip, async () => {
  const a = await account('w104pg1@example.com');
  const p1 = a.projects[0].id;
  const base = `/api/v1/email/templates?project=${p1}`;
  assert.equal((await a.call('GET', `${base}&limit=1.5`)).statusCode, 400);
  assert.equal((await a.call('GET', `${base}&limit=abc`)).statusCode, 400);
  assert.equal((await a.call('GET', `${base}&offset=-1`)).statusCode, 400);
  assert.equal((await a.call('GET', `${base}&offset=1e3`)).statusCode, 400);
  assert.equal((await a.call('GET', `${base}&limit=99999999999999999999999`)).json().limit, 200, 'a huge limit is clamped');
  assert.equal((await a.call('GET', `${base}&limit=0`)).json().limit, 1, 'zero is clamped up to 1');
  assert.equal((await a.call('GET', `${base}&offset=999999999`)).json().offset, 100000, 'a huge offset is clamped');
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&limit=2.5`)).statusCode, 400);
});

// ---------- GHL-246 webhook delivery search ----------
test('webhook deliveries: search and filter by endpoint, status, event and text; another project and workspace see none', skip, async () => {
  const a = await account('w104wh1@example.com', { second: true });
  const [p1, p2] = a.projects.map((p) => p.id);
  const ep = await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret) VALUES (?,?,'Zap One','https://hooks.example.com/a','s')", [a.scope.workspaceId, p1]);
  const rows = [
    ['k1', 1, 'ok', 200, 'job.created', ''],
    ['k2', 1, 'failed', 500, 'job.created', 'HTTP 500'],
    ['k3', 1, 'retrying', null, 'contact.updated', 'Timed out after 10 s'],
    ['k4', 1, 'skipped', null, 'contact.updated', 'Endpoint is turned off'],
  ];
  for (const [key, attempt, status, code, event, error] of rows) {
    await q('INSERT INTO crm_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, event, attempt, status, status_code, ms, error) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [a.scope.workspaceId, p1, ep.insertId, key, event, attempt, status, code, 12, error]);
  }
  await q('INSERT INTO crm_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, event, attempt, status, error) VALUES (?,?,?,?,?,1,?,?)',
    [a.scope.workspaceId, p2, 0, 'other', 'job.created', 'failed', 'HTTP 500']);
  const all = await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}`);
  assert.equal(all.statusCode, 200, all.body);
  assert.equal(all.json().total, 4, 'the other project row is not counted');
  const first = all.json().items[0];
  assert.equal(first.secret, undefined, 'the list never shows an endpoint secret');
  assert.equal(first.url, undefined, 'the list never shows an endpoint URL');
  assert.equal(first.error, undefined, 'the list never shows the raw error text');
  assert.ok(Object.prototype.hasOwnProperty.call(first, 'error_class'), 'a failure carries an error class');
  const byKey = Object.fromEntries(all.json().items.map((r) => [r.delivery_key, r]));
  assert.equal(byKey.k2.error_class, 'http_status');
  assert.equal(byKey.k3.error_class, 'timeout');
  assert.equal(byKey.k1.error_class, null, 'a delivery that worked has no class');
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&status=failed`)).json().total, 1);
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&event=contact.updated`)).json().total, 2);
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&endpoint_id=${ep.insertId}`)).json().total, 4);
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&q=contact`)).json().total, 2, 'q matches the event name');
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&q=timed%20out`)).json().total, 0, 'q never searches the error text');
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&q=%25`)).json().total, 0, 'a % in the search is a literal');
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&status=weird`)).statusCode, 400);
  const page = await a.call('GET', `/api/v1/webhooks/deliveries?project=${p1}&limit=3&offset=3`);
  assert.equal(page.json().items.length, 1);
  assert.equal((await a.call('GET', `/api/v1/webhooks/deliveries?project=${p2}`)).json().total, 1);
  const b = await account('w104wh2@example.com');
  assert.equal((await b.call('GET', '/api/v1/webhooks/deliveries')).json().total, 0);
  assert.equal((await b.call('GET', `/api/v1/webhooks/deliveries?project=${p1}`)).statusCode, 404);
});

